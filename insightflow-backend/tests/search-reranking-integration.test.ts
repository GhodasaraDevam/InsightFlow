import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { RetrievalService } from "../src/modules/search/retrieval.service.js";
import { RerankingService } from "../src/modules/search/reranking/reranking.service.js";
import { MockRerankerProvider } from "../src/modules/search/reranking/providers/mock-reranker.provider.js";
import {
  type RawVectorSearchResult,
  type RawLexicalSearchResult,
  type ResolvedGenerationsResult,
} from "../src/modules/search/search.types.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { getDefaultEmbeddingProfile } from "../src/modules/embeddings/embedding-profile.js";
import { GroundedAnswerService } from "../src/modules/rag/grounded-answer.service.js";
import { ContextAssemblyService } from "../src/modules/rag/context-assembly.service.js";

describe("Phase 4.10: Search Reranking Integration & Grounded RAG Tests", () => {
  const profile = getDefaultEmbeddingProfile();
  const testUserId = new Types.ObjectId();
  const docAId = new Types.ObjectId();
  const chunkGenA = "chunk-gen-active-A";
  const embGenA = "emb-gen-active-A";

  const chunk1Id = new Types.ObjectId();
  const chunk2Id = new Types.ObjectId();

  const defaultResolved: ResolvedGenerationsResult = {
    generations: [
      {
        documentId: docAId,
        documentName: "Cloud Master Agreement.pdf",
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        dimensions: 1536,
      },
    ],
    activeEmbeddingGenerationIds: [embGenA],
    documentIds: [docAId],
    documentMap: new Map([
      [docAId.toString(), { id: docAId.toString(), name: "Cloud Master Agreement.pdf" }],
    ]),
  };

  let mockRerankerProvider: MockRerankerProvider;
  let rerankService: RerankingService;
  let originalRerankerEnabled: boolean;

  beforeEach(async () => {
    const { env } = await import("../src/config/env.js");
    originalRerankerEnabled = env.RERANKER_ENABLED;
    (env as any).RERANKER_ENABLED = true;

    mockRerankerProvider = new MockRerankerProvider();
    rerankService = new RerankingService({
      provider: mockRerankerProvider,
      candidateLimit: 10,
      defaultTopK: 5,
    });
  });

  afterEach(async () => {
    const { env } = await import("../src/config/env.js");
    (env as any).RERANKER_ENABLED = originalRerankerEnabled;
  });

  const createIntegrationService = (overrides: {
    mockVectorResults?: RawVectorSearchResult[];
    mockLexicalResults?: RawLexicalSearchResult[];
    liveDocsOverride?: any[];
  }) => {
    const mockEmbedder: any = {
      resolveProfile: () => profile,
      prepareQuery: (q: string) => ({ normalizedQuery: q.trim(), tokenEstimate: 5 }),
      generateQueryEmbedding: async () => ({
        vector: new Array(1536).fill(0.01),
        model: profile.model,
        dimensions: 1536,
      }),
    };

    const mockResolver: any = {
      resolveActiveGenerations: async () => defaultResolved,
    };

    const mockVectorSearcher: any = {
      getIndexName: () => "vector_index_document_embeddings",
      executeVectorSearch: async () => overrides.mockVectorResults ?? [],
    };

    const mockLexicalSearcher: any = {
      getIndexName: () => "search_index_document_chunks",
      executeLexicalSearch: async () => overrides.mockLexicalResults ?? [],
    };

    // Mock DocumentModel.find for live document cutover safety
    const origFind = DocumentModel.find;
    (DocumentModel as any).find = () => {
      const liveDocs = overrides.liveDocsOverride ?? [
        {
          _id: docAId,
          isDeleted: false,
          activeChunkGenerationId: chunkGenA,
        },
      ];
      return {
        select: async () => liveDocs,
      };
    };

    const service = new RetrievalService({
      retrievalEngine: "atlas",
      queryEmbeddingService: mockEmbedder,
      generationResolver: mockResolver,
      vectorSearchService: mockVectorSearcher,
      lexicalSearchService: mockLexicalSearcher,
      rerankingService: rerankService,
      defaultTopK: 5,
      maxTopK: 50,
      vectorCandidateLimit: 10,
      lexicalCandidateLimit: 10,
      rerankerCandidateLimit: 10,
      rrfK: 60,
    });

    return { service, cleanup: () => { (DocumentModel as any).find = origFind; } };
  };

  test("1. Vector search without reranking preserves pure vector search behavior and cosine score", async () => {
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.88,
        chunkDoc: { content: "Text 1", pageStart: 1, pageEnd: 1 },
      },
    ];

    const { service, cleanup } = createIntegrationService({ mockVectorResults: mockVector });
    try {
      const res = await service.search(testUserId, {
        query: "test query",
        mode: "vector",
        rerank: false,
      });

      assert.strictEqual(res.results.length, 1);
      assert.strictEqual(res.results[0].chunkId, chunk1Id.toString());
      assert.strictEqual(res.results[0].score, 0.88);
      assert.strictEqual(res.results[0].rerankScore, undefined);
      assert.strictEqual(res.results[0].rerankRank, undefined);
      assert.strictEqual(res.results[0].rankingMethod, "vector");

      const diag = service.getLastDiagnostics();
      assert.strictEqual(diag?.mode, "vector");
      assert.strictEqual(diag?.rerankApplied, undefined);
    } finally {
      cleanup();
    }
  });

  test("2. Hybrid search without reranking preserves RRF fused score and rankingMethod 'rrf'", async () => {
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.85,
        chunkDoc: { content: "Text 1", pageStart: 1, pageEnd: 1 },
      },
    ];

    const mockLexical: RawLexicalSearchResult[] = [
      {
        _id: chunk2Id,
        documentId: docAId,
        generationId: chunkGenA,
        chunkIndex: 1,
        content: "Text 2",
        score: 5.0,
        pageStart: 2,
        pageEnd: 2,
      },
    ];

    const { service, cleanup } = createIntegrationService({
      mockVectorResults: mockVector,
      mockLexicalResults: mockLexical,
    });

    try {
      const res = await service.search(testUserId, {
        query: "test query",
        mode: "hybrid",
        rerank: false,
      });

      assert.strictEqual(res.results.length, 2);
      assert.strictEqual(res.results[0].rerankScore, undefined);
      assert.strictEqual(res.results[0].rankingMethod, "rrf");
      // Score is RRF score in range (0.0, 1.0)
      assert.ok(res.results[0].score > 0.0 && res.results[0].score < 0.1);
    } finally {
      cleanup();
    }
  });

  test("3. Vector search with reranking re-orders candidates and populates rerankScore and rerankRank", async () => {
    // Vector search returned chunk1 (score 0.9) and chunk2 (score 0.8)
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.90,
        chunkDoc: { content: "Cloud uptime SLA and downtime credit rates", pageStart: 1, pageEnd: 1 },
      },
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk2Id,
        chunkIndex: 1,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.80,
        chunkDoc: { content: "Mutual TLS cryptographic certificate validation using OCSP", pageStart: 2, pageEnd: 2 },
      },
    ];

    // Force cross-encoder to heavily favor chunk2
    mockRerankerProvider.setScoreOverride(chunk2Id.toString(), 0.98);
    mockRerankerProvider.setScoreOverride(chunk1Id.toString(), 0.25);

    const { service, cleanup } = createIntegrationService({ mockVectorResults: mockVector });

    try {
      const res = await service.search(testUserId, {
        query: "mutual TLS certificate OCSP",
        mode: "vector",
        rerank: true,
        topK: 2,
      });

      assert.strictEqual(res.results.length, 2);
      // Chunk 2 was re-ordered to rank 1
      assert.strictEqual(res.results[0].chunkId, chunk2Id.toString());
      assert.strictEqual(res.results[0].rerankRank, 1);
      assert.strictEqual(res.results[0].rerankScore, 0.98);
      assert.strictEqual(res.results[0].score, 0.80); // Original cosine similarity score preserved!
      assert.strictEqual(res.results[0].rankingMethod, "rerank");

      // Chunk 1 is at rank 2
      assert.strictEqual(res.results[1].chunkId, chunk1Id.toString());
      assert.strictEqual(res.results[1].rerankRank, 2);
      assert.strictEqual(res.results[1].rerankScore, 0.25);
      assert.strictEqual(res.results[1].score, 0.90);

      const diag = service.getLastDiagnostics();
      assert.strictEqual(diag?.rerankApplied, true);
      assert.strictEqual(diag?.rerankCandidateCount, 2);
      assert.ok(typeof diag?.rerankLatencyMs === "number");
    } finally {
      cleanup();
    }
  });

  test("4. Hybrid search with reranking applies RRF first, validates generations, then reranks", async () => {
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.85,
        chunkDoc: { content: "SLA uptime guarantees", pageStart: 1, pageEnd: 1 },
      },
    ];

    const mockLexical: RawLexicalSearchResult[] = [
      {
        _id: chunk2Id,
        documentId: docAId,
        generationId: chunkGenA,
        chunkIndex: 1,
        content: "Cryptographic ciphers specification",
        score: 4.5,
        pageStart: 2,
        pageEnd: 2,
      },
    ];

    mockRerankerProvider.setScoreOverride(chunk2Id.toString(), 0.95);
    mockRerankerProvider.setScoreOverride(chunk1Id.toString(), 0.35);

    const { service, cleanup } = createIntegrationService({
      mockVectorResults: mockVector,
      mockLexicalResults: mockLexical,
    });

    try {
      const res = await service.search(testUserId, {
        query: "cryptographic ciphers",
        mode: "hybrid",
        rerank: true,
        topK: 2,
      });

      assert.strictEqual(res.results.length, 2);
      assert.strictEqual(res.results[0].chunkId, chunk2Id.toString());
      assert.strictEqual(res.results[0].rerankRank, 1);
      assert.strictEqual(res.results[0].rerankScore, 0.95);
      // Fused RRF score is preserved in score
      assert.ok(res.results[0].score > 0.0);
      assert.strictEqual(res.results[0].rankingMethod, "rerank");

      const diag = service.getLastDiagnostics();
      assert.strictEqual(diag?.mode, "hybrid");
      assert.strictEqual(diag?.rerankApplied, true);
    } finally {
      cleanup();
    }
  });

  test("5. Hybrid search with minScore is rejected with HTTP 400 even when rerank is true", async () => {
    const { service, cleanup } = createIntegrationService({});
    try {
      await assert.rejects(
        async () => {
          await service.search(testUserId, {
            query: "test",
            mode: "hybrid",
            minScore: 0.5,
            rerank: true,
          });
        },
        (err: any) => {
          assert.strictEqual(err.statusCode, 400);
          assert.ok(err.message.includes("minScore is a cosine similarity threshold"));
          return true;
        }
      );
    } finally {
      cleanup();
    }
  });

  test("6. Stale generation chunk is eliminated before reranking is ever invoked", async () => {
    const staleChunkId = new Types.ObjectId();
    const staleGenId = "chunk-gen-stale-999";

    const mockLexical: RawLexicalSearchResult[] = [
      {
        _id: staleChunkId,
        documentId: docAId,
        generationId: staleGenId, // Stale generation!
        chunkIndex: 0,
        content: "Stale generation text",
        score: 10.0,
      },
    ];

    const { service, cleanup } = createIntegrationService({
      mockVectorResults: [],
      mockLexicalResults: mockLexical,
    });

    try {
      const res = await service.search(testUserId, {
        query: "test",
        mode: "hybrid",
        rerank: true,
      });

      assert.strictEqual(res.results.length, 0);
    } finally {
      cleanup();
    }
  });

  test("7. Soft-deleted document is eliminated before reranking", async () => {
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.95,
        chunkDoc: { content: "Deleted document content" },
      },
    ];

    // Live doc is soft deleted
    const { service, cleanup } = createIntegrationService({
      mockVectorResults: mockVector,
      liveDocsOverride: [
        {
          _id: docAId,
          isDeleted: true, // Deleted!
          activeChunkGenerationId: chunkGenA,
        },
      ],
    });

    try {
      const res = await service.search(testUserId, {
        query: "test",
        mode: "hybrid",
        rerank: true,
      });

      assert.strictEqual(res.results.length, 0);
    } finally {
      cleanup();
    }
  });

  test("8. Grounded RAG receives reranked chunks in order and assigns [S1] to top reranked item", async () => {
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.90,
        chunkDoc: { content: "SLA uptime commitments", pageStart: 1, pageEnd: 1 },
      },
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk2Id,
        chunkIndex: 1,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.80,
        chunkDoc: { content: "Mutual TLS cryptographic certificates", pageStart: 2, pageEnd: 2 },
      },
    ];

    mockRerankerProvider.setScoreOverride(chunk2Id.toString(), 0.99);
    mockRerankerProvider.setScoreOverride(chunk1Id.toString(), 0.10);

    const { service: retrievalSvc, cleanup } = createIntegrationService({
      mockVectorResults: mockVector,
    });

    const contextAssembly = new ContextAssemblyService({ minScore: 0.0 });
    const ragService = new GroundedAnswerService({
      retrieval: retrievalSvc,
      contextAssembly,
    });

    try {
      const prep = await ragService.prepareGroundedContext(testUserId, {
        query: "mutual TLS certificates",
        mode: "vector",
        rerank: true,
      });

      assert.strictEqual(prep.isInsufficientEvidence, false);
      if (!prep.isInsufficientEvidence) {
        // Source [S1] should correspond to the highest-scoring reranked chunk (chunk2Id)
        const s1 = prep.assembled.sourceRegistry.get("S1");
        assert.ok(s1);
        assert.strictEqual(s1.chunkId, chunk2Id.toString());
        assert.ok(s1.text.includes("Mutual TLS cryptographic certificates"));

        // Source [S2] should correspond to chunk1Id
        const s2 = prep.assembled.sourceRegistry.get("S2");
        assert.ok(s2);
        assert.strictEqual(s2.chunkId, chunk1Id.toString());
      }
    } finally {
      cleanup();
    }
  });

  test("9. Mode-aware RAG context thresholding triggers Insufficient Evidence when all reranked chunks fall below minRerankScore", async () => {
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.90,
        chunkDoc: { content: "Some low relevance text", pageStart: 1, pageEnd: 1 },
      },
    ];

    // Reranker assigns low score 0.15
    mockRerankerProvider.setScoreOverride(chunk1Id.toString(), 0.15);

    const { service: retrievalSvc, cleanup } = createIntegrationService({
      mockVectorResults: mockVector,
    });

    const contextAssembly = new ContextAssemblyService();
    const ragService = new GroundedAnswerService({
      retrieval: retrievalSvc,
      contextAssembly,
    });

    try {
      // Require minRerankScore: 0.50
      const prep = await ragService.prepareGroundedContext(testUserId, {
        query: "mutual TLS certificates",
        mode: "vector",
        rerank: true,
        minRerankScore: 0.50,
      });

      assert.strictEqual(prep.isInsufficientEvidence, true);
      assert.strictEqual(prep.insufficientResult?.insufficientEvidence, true);
      assert.strictEqual(prep.insufficientResult?.citations.length, 0);
    } finally {
      cleanup();
    }
  });

  test("10. Rejects rerank request when RERANKER_ENABLED is false", async () => {
    const { service: retrievalSvc, cleanup } = createIntegrationService({
      mockVectorResults: [],
    });

    // Temporarily ensure RERANKER_ENABLED is false
    const { env } = await import("../src/config/env.js");
    const originalEnabled = env.RERANKER_ENABLED;
    (env as any).RERANKER_ENABLED = false;

    try {
      await assert.rejects(
        async () => {
          await retrievalSvc.search(testUserId, {
            query: "test query",
            rerank: true,
          });
        },
        (err: any) => {
          assert.strictEqual(err.statusCode, 400);
          assert.ok(err.message.includes("Cross-encoder reranking is currently disabled"));
          return true;
        }
      );
    } finally {
      (env as any).RERANKER_ENABLED = originalEnabled;
      cleanup();
    }
  });

  test("11. semanticSearchSchema rejects disallowed reranker models", async () => {
    const { semanticSearchSchema } = await import("../src/modules/search/search.validator.js");

    assert.throws(
      () => {
        semanticSearchSchema.parse({
          query: "valid query",
          rerank: true,
          rerankerModel: "malicious-arbitrary-model",
        });
      },
      (err: any) => {
        assert.ok(err.message.includes("Invalid rerankerModel"));
        return true;
      }
    );
  });
});
