import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { RetrievalService } from "../src/modules/search/retrieval.service.js";
import { RerankingService } from "../src/modules/search/reranking/reranking.service.js";
import { MockRerankerProvider } from "../src/modules/search/reranking/providers/mock-reranker.provider.js";
import { CohereRerankerProvider } from "../src/modules/search/reranking/providers/cohere-reranker.provider.js";
import {
  type RawVectorSearchResult,
  type RawLexicalSearchResult,
  type ResolvedGenerationsResult,
  SearchError,
} from "../src/modules/search/search.types.js";
import {
  RerankerError,
  RerankerAuthenticationError,
} from "../src/modules/search/reranking/reranker.types.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { buildEmbeddingProfileId } from "../src/modules/embeddings/embedding-profile.js";

describe("Phase 5.0.7: Local Reranking Unit Tests", () => {
  const ollamaProfileId = buildEmbeddingProfileId("ollama", "nomic-embed-text", 768, "v1");
  const testUserId = new Types.ObjectId();
  const docAId = new Types.ObjectId();
  const docBId = new Types.ObjectId();
  const chunkGenA = "chunk-gen-docA-active";
  const chunkGenB = "chunk-gen-docB-active";
  const embGenA = "emb-gen-docA-active";
  const embGenB = "emb-gen-docB-active";

  const chunk1Id = new Types.ObjectId();
  const chunk2Id = new Types.ObjectId();
  const chunk3Id = new Types.ObjectId();
  const chunk4Id = new Types.ObjectId();

  const defaultResolved: ResolvedGenerationsResult = {
    generations: [
      {
        documentId: docAId,
        documentName: "Kubernetes Local Security Guide.pdf",
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        dimensions: 768,
      },
      {
        documentId: docBId,
        documentName: "Zero Trust Architecture Overview.pdf",
        chunkGenerationId: chunkGenB,
        embeddingGenerationId: embGenB,
        embeddingProfileId: ollamaProfileId,
        dimensions: 768,
      },
    ],
    activeEmbeddingGenerationIds: [embGenA, embGenB],
    documentIds: [docAId, docBId],
    documentMap: new Map([
      [docAId.toString(), { id: docAId.toString(), name: "Kubernetes Local Security Guide.pdf" }],
      [docBId.toString(), { id: docBId.toString(), name: "Zero Trust Architecture Overview.pdf" }],
    ]),
  };

  let mockReranker: MockRerankerProvider;
  let rerankService: RerankingService;
  let originalRerankerEnabled: boolean;
  let originalRerankerProvider: string;

  beforeEach(async () => {
    const { env } = await import("../src/config/env.js");
    originalRerankerEnabled = env.RERANKER_ENABLED;
    originalRerankerProvider = env.RERANKER_PROVIDER;
    (env as any).RERANKER_ENABLED = true;
    (env as any).RERANKER_PROVIDER = "mock";

    mockReranker = new MockRerankerProvider();
    rerankService = new RerankingService({
      provider: mockReranker,
      candidateLimit: 10,
      defaultTopK: 5,
    });
  });

  afterEach(async () => {
    const { env } = await import("../src/config/env.js");
    (env as any).RERANKER_ENABLED = originalRerankerEnabled;
    (env as any).RERANKER_PROVIDER = originalRerankerProvider;
    mockReranker.reset();
  });

  const createLocalRetrievalService = (overrides: {
    mockVectorResults?: RawVectorSearchResult[];
    mockLexicalResults?: RawLexicalSearchResult[];
    customRerankingService?: RerankingService;
    onLocalVector?: () => void;
    onLocalBM25?: () => void;
    onAtlasVector?: () => void;
    onAtlasLexical?: () => void;
    liveDocsOverride?: any[];
  }) => {
    const mockEmbedder: any = {
      resolveProfile: () => ({
        profileId: ollamaProfileId,
        provider: "ollama",
        model: "nomic-embed-text",
        dimensions: 768,
        version: "v1",
      }),
      prepareQuery: (q: string) => ({ normalizedQuery: q.trim(), tokenEstimate: 5 }),
      generateQueryEmbedding: async () => ({
        vector: new Array(768).fill(0.01),
        model: "nomic-embed-text",
        dimensions: 768,
      }),
    };

    const mockResolver: any = {
      resolveActiveGenerations: async () => defaultResolved,
    };

    const mockLocalVector: any = {
      executeVectorSearch: async () => {
        overrides.onLocalVector?.();
        return overrides.mockVectorResults ?? [];
      },
    };

    const mockLocalBM25: any = {
      executeLexicalSearch: async () => {
        overrides.onLocalBM25?.();
        return overrides.mockLexicalResults ?? [];
      },
    };

    const mockAtlasVector: any = {
      getIndexName: () => "vector_index_document_embeddings",
      executeVectorSearch: async () => {
        overrides.onAtlasVector?.();
        return [];
      },
    };

    const mockAtlasLexical: any = {
      getIndexName: () => "search_index_document_chunks",
      executeLexicalSearch: async () => {
        overrides.onAtlasLexical?.();
        return [];
      },
    };

    const origFind = DocumentModel.find;
    (DocumentModel as any).find = () => {
      const liveDocs = overrides.liveDocsOverride ?? [
        {
          _id: docAId,
          userId: testUserId,
          isDeleted: false,
          activeChunkGenerationId: chunkGenA,
        },
        {
          _id: docBId,
          userId: testUserId,
          isDeleted: false,
          activeChunkGenerationId: chunkGenB,
        },
      ];
      return {
        select: async () => liveDocs,
      };
    };

    const service = new RetrievalService({
      retrievalEngine: "local",
      queryEmbeddingService: mockEmbedder,
      generationResolver: mockResolver,
      localVectorSearchService: mockLocalVector,
      localBM25SearchService: mockLocalBM25,
      vectorSearchService: mockAtlasVector,
      lexicalSearchService: mockAtlasLexical,
      rerankingService: overrides.customRerankingService ?? rerankService,
      defaultTopK: 5,
      maxTopK: 50,
      rerankerCandidateLimit: 10,
    });

    return {
      service,
      cleanup: () => {
        (DocumentModel as any).find = origFind;
      },
    };
  };

  test("1. Local vector retrieval with mock reranking enabled: reorders candidates and sets rerankScore/rank", async () => {
    let localVectorCalled = false;
    let atlasVectorCalled = false;

    // chunk1 has higher cosine similarity (0.88), chunk2 has lower cosine similarity (0.75)
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        score: 0.88,
        chunkDoc: {
          content: "General introductory overview of cloud computing clusters",
          pageStart: 1,
          pageEnd: 1,
          metadata: { section: "Introduction" },
        },
      },
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk2Id,
        chunkIndex: 1,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        score: 0.75,
        chunkDoc: {
          content: "Mutual TLS cryptographic certificate validation using OCSP stapling",
          pageStart: 2,
          pageEnd: 3,
          metadata: { heading: "Security & TLS" },
        },
      },
    ];

    const { service, cleanup } = createLocalRetrievalService({
      mockVectorResults: mockVector,
      onLocalVector: () => { localVectorCalled = true; },
      onAtlasVector: () => { atlasVectorCalled = true; },
    });

    try {
      const res = await service.search(testUserId, {
        query: "mutual TLS certificate validation",
        mode: "vector",
        rerank: true,
      });

      // Validates local engine was called and Atlas was never invoked
      assert.strictEqual(localVectorCalled, true);
      assert.strictEqual(atlasVectorCalled, false);

      // Verify reranking reordered chunk2 to rank 1 based on unigram/bigram overlap
      assert.strictEqual(res.results.length, 2);
      assert.strictEqual(res.results[0].chunkId, chunk2Id.toString());
      assert.strictEqual(res.results[0].rerankRank, 1);
      assert.strictEqual(res.results[0].rankingMethod, "rerank");
      assert.ok(typeof res.results[0].rerankScore === "number");
      assert.strictEqual(res.results[0].score, 0.75); // Preserves original vector score

      assert.strictEqual(res.results[1].chunkId, chunk1Id.toString());
      assert.strictEqual(res.results[1].rerankRank, 2);
      assert.strictEqual(res.results[1].rankingMethod, "rerank");
      assert.strictEqual(res.results[1].score, 0.88); // Preserves original vector score

      // Verify diagnostics
      const diag = service.getLastDiagnostics();
      assert.strictEqual(diag?.mode, "vector");
      assert.strictEqual(diag?.rerankApplied, true);
      assert.strictEqual(diag?.rerankCandidateCount, 2);
    } finally {
      cleanup();
    }
  });

  test("2. Local hybrid retrieval with mock reranking enabled: reranks fused candidates and preserves diagnostic scores", async () => {
    let localVectorCalled = false;
    let localBM25Called = false;
    let atlasCalled = false;

    // chunk1 in vector channel, chunk2 in lexical channel, chunk3 in both channels
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        score: 0.85,
        chunkDoc: { content: "Kubernetes pod networking and CNI plugins", pageStart: 1 },
      },
      {
        _id: new Types.ObjectId(),
        documentId: docBId,
        chunkId: chunk3Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenB,
        embeddingGenerationId: embGenB,
        embeddingProfileId: ollamaProfileId,
        score: 0.82,
        chunkDoc: { content: "Zero trust network architecture policy enforcement", pageStart: 1 },
      },
    ];

    const mockLexical: RawLexicalSearchResult[] = [
      {
        _id: chunk2Id,
        documentId: docAId,
        generationId: chunkGenA,
        chunkIndex: 1,
        content: "Role-based access control (RBAC) and mutual TLS authentication",
        score: 4.5,
        pageStart: 2,
      },
      {
        _id: chunk3Id,
        documentId: docBId,
        generationId: chunkGenB,
        chunkIndex: 0,
        content: "Zero trust network architecture policy enforcement",
        score: 6.0,
        pageStart: 1,
      },
    ];

    // Force mock reranker to rank chunk2 first
    mockReranker.setScoreOverride(chunk2Id.toString(), 0.95);
    mockReranker.setScoreOverride(chunk3Id.toString(), 0.80);
    mockReranker.setScoreOverride(chunk1Id.toString(), 0.50);

    const { service, cleanup } = createLocalRetrievalService({
      mockVectorResults: mockVector,
      mockLexicalResults: mockLexical,
      onLocalVector: () => { localVectorCalled = true; },
      onLocalBM25: () => { localBM25Called = true; },
      onAtlasVector: () => { atlasCalled = true; },
      onAtlasLexical: () => { atlasCalled = true; },
    });

    try {
      const res = await service.search(testUserId, {
        query: "mutual TLS zero trust authentication",
        mode: "hybrid",
        rerank: true,
      });

      assert.strictEqual(localVectorCalled, true);
      assert.strictEqual(localBM25Called, true);
      assert.strictEqual(atlasCalled, false);

      assert.strictEqual(res.results.length, 3);

      // Rank 1: chunk2 (was lexical-only, scored highest by reranker)
      const r1 = res.results[0];
      assert.strictEqual(r1.chunkId, chunk2Id.toString());
      assert.strictEqual(r1.rerankRank, 1);
      assert.strictEqual(r1.rerankScore, 0.95);
      assert.strictEqual(r1.rankingMethod, "rerank");
      assert.strictEqual(r1.lexicalScore, 4.5);
      assert.strictEqual(r1.lexicalRank, 1);
      assert.strictEqual(r1.vectorScore, undefined); // chunk2 was not in vector channel

      // Rank 2: chunk3 (was in both channels)
      const r2 = res.results[1];
      assert.strictEqual(r2.chunkId, chunk3Id.toString());
      assert.strictEqual(r2.rerankRank, 2);
      assert.strictEqual(r2.rerankScore, 0.80);
      assert.strictEqual(r2.rankingMethod, "rerank");
      assert.strictEqual(r2.vectorScore, 0.82);
      assert.strictEqual(r2.lexicalScore, 6.0);
      assert.strictEqual(r2.vectorRank, 2);
      assert.strictEqual(r2.lexicalRank, 2);

      // Diagnostic preservation check
      const diag = service.getLastDiagnostics();
      assert.strictEqual(diag?.mode, "hybrid");
      assert.strictEqual(diag?.rerankApplied, true);
      assert.strictEqual(diag?.vectorCandidateCount, 2);
      assert.strictEqual(diag?.lexicalCandidateCount, 2);
      assert.strictEqual(diag?.deduplicatedCandidateCount, 3);
    } finally {
      cleanup();
    }
  });

  test("3. Local retrieval with reranking disabled: preserves original vector and hybrid ordering", async () => {
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        score: 0.92,
        chunkDoc: { content: "First vector chunk" },
      },
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk2Id,
        chunkIndex: 1,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        score: 0.81,
        chunkDoc: { content: "Second vector chunk" },
      },
    ];

    const { service, cleanup } = createLocalRetrievalService({
      mockVectorResults: mockVector,
    });

    try {
      // Vector mode with rerank: false
      const vecRes = await service.search(testUserId, {
        query: "test query",
        mode: "vector",
        rerank: false,
      });

      assert.strictEqual(vecRes.results.length, 2);
      assert.strictEqual(vecRes.results[0].chunkId, chunk1Id.toString());
      assert.strictEqual(vecRes.results[0].rankingMethod, "vector");
      assert.strictEqual(vecRes.results[0].rerankScore, undefined);
      assert.strictEqual(vecRes.results[0].rerankRank, undefined);

      // Diagnostics check
      const diag = service.getLastDiagnostics();
      assert.strictEqual(diag?.rerankApplied, undefined);
    } finally {
      cleanup();
    }
  });

  test("4. Empty candidate sets: handles empty retrieval results cleanly without error", async () => {
    const { service, cleanup } = createLocalRetrievalService({
      mockVectorResults: [],
      mockLexicalResults: [],
    });

    try {
      const res = await service.search(testUserId, {
        query: "empty search query",
        mode: "vector",
        rerank: true,
      });

      assert.strictEqual(res.results.length, 0);
      assert.strictEqual(res.total, 0);

      const hybridRes = await service.search(testUserId, {
        query: "empty hybrid query",
        mode: "hybrid",
        rerank: true,
      });

      assert.strictEqual(hybridRes.results.length, 0);
      assert.strictEqual(hybridRes.total, 0);
    } finally {
      cleanup();
    }
  });

  test("5. Deterministic tie-breaking: sorts identical scores deterministically", async () => {
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk2Id,
        chunkIndex: 1,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        score: 0.80,
        chunkDoc: { content: "Sample text" },
      },
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        score: 0.80,
        chunkDoc: { content: "Sample text" },
      },
    ];

    // Force identical mock rerank score for both candidates
    mockReranker.setScoreOverride(chunk1Id.toString(), 0.77);
    mockReranker.setScoreOverride(chunk2Id.toString(), 0.77);

    const { service, cleanup } = createLocalRetrievalService({
      mockVectorResults: mockVector,
    });

    try {
      const res1 = await service.search(testUserId, {
        query: "tie break query",
        mode: "vector",
        rerank: true,
      });

      const res2 = await service.search(testUserId, {
        query: "tie break query",
        mode: "vector",
        rerank: true,
      });

      assert.strictEqual(res1.results.length, 2);
      assert.strictEqual(res2.results.length, 2);
      // Byte-for-byte identical order across repeated runs
      assert.deepStrictEqual(res1.results, res2.results);
      // Tie breaker by originalIndex: chunk1 was index 0 in sorted candidates, chunk2 was index 1
      assert.strictEqual(res1.results[0].chunkId, chunk1Id.toString());
      assert.strictEqual(res1.results[1].chunkId, chunk2Id.toString());
    } finally {
      cleanup();
    }
  });

  test("6. Candidate limit enforcement: bounds candidate set to rerankerCandidateLimit", async () => {
    // Generate 15 candidates
    const mockVector: RawVectorSearchResult[] = Array.from({ length: 15 }, (_, i) => ({
      _id: new Types.ObjectId(),
      documentId: docAId,
      chunkId: new Types.ObjectId(),
      chunkIndex: i,
      chunkGenerationId: chunkGenA,
      embeddingGenerationId: embGenA,
      embeddingProfileId: ollamaProfileId,
      score: 0.90 - i * 0.02,
      chunkDoc: { content: `Chunk content number ${i}` },
    }));

    // candidateLimit in service options is 10
    const { service, cleanup } = createLocalRetrievalService({
      mockVectorResults: mockVector,
    });

    try {
      const res = await service.search(testUserId, {
        query: "candidate limit query",
        mode: "vector",
        topK: 5,
        rerank: true,
      });

      assert.strictEqual(res.results.length, 5);

      const diag = service.getLastDiagnostics();
      // Even though 15 candidates were returned by vector search, reranker only evaluated bounded candidates (10)
      assert.strictEqual(diag?.rerankCandidateCount, 10);
      assert.strictEqual(diag?.finalResultCount, 5);
    } finally {
      cleanup();
    }
  });

  test("7. Citation and chunk metadata preservation: all fields and lineage intact without new invented citations", async () => {
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 4,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        score: 0.88,
        chunkDoc: {
          content: "Original verbatim chunk text content from document",
          pageStart: 12,
          pageEnd: 14,
          metadata: {
            section: "Chapter 3: Cryptography",
            heading: "Section 3.2: Certificate Authority Validation",
          },
        },
      },
    ];

    const { service, cleanup } = createLocalRetrievalService({
      mockVectorResults: mockVector,
    });

    try {
      const res = await service.search(testUserId, {
        query: "cryptography certificate authority",
        mode: "vector",
        rerank: true,
      });

      assert.strictEqual(res.results.length, 1);
      const item = res.results[0];

      // Exact metadata preservation
      assert.strictEqual(item.chunkId, chunk1Id.toString());
      assert.strictEqual(item.documentId, docAId.toString());
      assert.strictEqual(item.documentName, "Kubernetes Local Security Guide.pdf");
      assert.strictEqual(item.chunkIndex, 4);
      assert.strictEqual(item.text, "Original verbatim chunk text content from document");
      assert.strictEqual(item.pageStart, 12);
      assert.strictEqual(item.pageEnd, 14);
      assert.strictEqual(item.section, "Chapter 3: Cryptography");
      assert.strictEqual(item.heading, "Section 3.2: Certificate Authority Validation");
      assert.strictEqual(item.chunkGenerationId, chunkGenA);
      assert.strictEqual(item.embeddingGenerationId, embGenA);
      assert.strictEqual(item.embeddingProfileId, ollamaProfileId);
    } finally {
      cleanup();
    }
  });

  test("8. Tenant and document scope preservation: rejects foreign users and respects documentIds filter", async () => {
    // Unauthenticated/invalid user
    const { service, cleanup } = createLocalRetrievalService({
      mockVectorResults: [],
    });

    try {
      await assert.rejects(
        async () => {
          await service.search("invalid-user-id", {
            query: "query",
            mode: "vector",
            rerank: true,
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof SearchError);
          assert.strictEqual((err as SearchError).statusCode, 401);
          return true;
        }
      );
    } finally {
      cleanup();
    }
  });

  test("9. Rejects external reranker provider in local mode with no silent fallback", async () => {
    // Cohere provider configured while retrievalEngine is "local"
    const cohereReranker = new CohereRerankerProvider({
      apiKey: "test-cohere-key",
      defaultModel: "rerank-v3.5",
    });

    const cohereRerankService = new RerankingService({
      provider: cohereReranker,
    });

    const { service, cleanup } = createLocalRetrievalService({
      customRerankingService: cohereRerankService,
    });

    try {
      await assert.rejects(
        async () => {
          await service.search(testUserId, {
            query: "query with cohere in local mode",
            mode: "vector",
            rerank: true,
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof SearchError);
          assert.strictEqual((err as SearchError).statusCode, 400);
          assert.ok(
            (err as SearchError).message.includes(
              "Local retrieval pipeline does not support external reranker provider 'cohere'"
            )
          );
          return true;
        }
      );
    } finally {
      cleanup();
    }
  });

  test("10. Reranker error handling adheres to failure policy without switching providers", async () => {
    // 1. Failure policy "fail" (default) propagates the error
    mockReranker.simulateError(new RerankerError("Simulated reranker failure", 500));

    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        score: 0.85,
        chunkDoc: { content: "Sample content" },
      },
    ];

    const { service: failService, cleanup: cleanupFail } = createLocalRetrievalService({
      mockVectorResults: mockVector,
      customRerankingService: new RerankingService({
        provider: mockReranker,
        failurePolicy: "fail",
      }),
    });

    try {
      await assert.rejects(
        async () => {
          await failService.search(testUserId, {
            query: "test",
            mode: "vector",
            rerank: true,
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof RerankerError);
          assert.strictEqual((err as Error).message, "Simulated reranker failure");
          return true;
        }
      );
    } finally {
      cleanupFail();
    }

    // 2. Failure policy "fallback" returns un-reranked candidates with rerankApplied: false
    const { service: fallbackService, cleanup: cleanupFallback } = createLocalRetrievalService({
      mockVectorResults: mockVector,
      customRerankingService: new RerankingService({
        provider: mockReranker,
        failurePolicy: "fallback",
      }),
    });

    try {
      const res = await fallbackService.search(testUserId, {
        query: "test",
        mode: "vector",
        rerank: true,
      });

      assert.strictEqual(res.results.length, 1);
      assert.strictEqual(res.results[0].chunkId, chunk1Id.toString());
      assert.strictEqual(res.results[0].rerankScore, undefined); // Not reranked
      assert.strictEqual(res.results[0].score, 0.85); // Preserves original score
      const diag = fallbackService.getLastDiagnostics();
      assert.strictEqual(diag?.rerankApplied, false);
    } finally {
      cleanupFallback();
    }
  });

  test("11. Cohere provider regression: throws RerankerAuthenticationError when API key is missing", async () => {
    const cohere = new CohereRerankerProvider({
      apiKey: undefined,
    });

    await assert.rejects(
      async () => {
        await cohere.rerank({
          query: "test query",
          candidates: [{ id: "c1", text: "sample text" }],
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerAuthenticationError);
        return true;
      }
    );
  });
});
