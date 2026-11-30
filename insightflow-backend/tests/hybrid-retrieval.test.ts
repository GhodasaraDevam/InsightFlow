import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { RetrievalService } from "../src/modules/search/retrieval.service.js";
import {
  AtlasSearchIndexNotFoundError,
  VectorIndexNotFoundError,
  type RawVectorSearchResult,
  type RawLexicalSearchResult,
  type ResolvedGenerationsResult,
} from "../src/modules/search/search.types.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { getDefaultEmbeddingProfile } from "../src/modules/embeddings/embedding-profile.js";

describe("Phase 4.9: Hybrid Retrieval (BM25 + Vector Search + RRF) Integration Tests", () => {
  const profile = getDefaultEmbeddingProfile();
  const testUserId = new Types.ObjectId();
  const docAId = new Types.ObjectId();
  const docBId = new Types.ObjectId();
  const chunkGenA = "chunk-gen-docA-active";
  const chunkGenB = "chunk-gen-docB-active";
  const embGenA = "emb-gen-docA-active";
  const embGenB = "emb-gen-docB-active";

  const chunk1Id = new Types.ObjectId(); // semantic only
  const chunk2Id = new Types.ObjectId(); // lexical only
  const chunk3Id = new Types.ObjectId(); // present in both channels
  const chunk4Id = new Types.ObjectId(); // stale chunk

  const defaultResolved: ResolvedGenerationsResult = {
    generations: [
      {
        documentId: docAId,
        documentName: "Document A",
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        dimensions: 1536,
      },
      {
        documentId: docBId,
        documentName: "Document B",
        chunkGenerationId: chunkGenB,
        embeddingGenerationId: embGenB,
        embeddingProfileId: profile.profileId,
        dimensions: 1536,
      },
    ],
    activeEmbeddingGenerationIds: [embGenA, embGenB],
    documentIds: [docAId, docBId],
    documentMap: new Map([
      [docAId.toString(), { id: docAId.toString(), name: "Document A" }],
      [docBId.toString(), { id: docBId.toString(), name: "Document B" }],
    ]),
  };

  const createMockService = (overrides: {
    mockResolved?: ResolvedGenerationsResult;
    mockVectorResults?: RawVectorSearchResult[];
    mockLexicalResults?: RawLexicalSearchResult[];
    vectorError?: Error;
    lexicalError?: Error;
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
      resolveActiveGenerations: async () => overrides.mockResolved ?? defaultResolved,
    };

    const mockVectorSearcher: any = {
      getIndexName: () => "vector_index_document_embeddings",
      executeVectorSearch: async () => {
        if (overrides.vectorError) throw overrides.vectorError;
        return overrides.mockVectorResults ?? [];
      },
    };

    const mockLexicalSearcher: any = {
      getIndexName: () => "search_index_document_chunks",
      executeLexicalSearch: async () => {
        if (overrides.lexicalError) throw overrides.lexicalError;
        return overrides.mockLexicalResults ?? [];
      },
    };

    const service = new RetrievalService({
      retrievalEngine: "atlas",
      queryEmbeddingService: mockEmbedder,
      generationResolver: mockResolver,
      vectorSearchService: mockVectorSearcher,
      lexicalSearchService: mockLexicalSearcher,
      defaultTopK: 5,
      maxTopK: 50,
      vectorCandidateLimit: 10,
      lexicalCandidateLimit: 10,
      rrfK: 60,
    });

    return { service, mockVectorSearcher, mockLexicalSearcher };
  };

  test("1. Fuses semantic-only, lexical-only, and dual-channel candidates with RRF ordering", async () => {
    // chunk3 appears in both (rank 1 in vector, rank 2 in lexical)
    // chunk1 appears only in vector (rank 2 in vector)
    // chunk2 appears only in lexical (rank 1 in lexical)
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk3Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.95,
        chunkDoc: {
          content: "Payment and termination terms",
        },
        doc: { displayName: "Document A", isDeleted: false },
      },
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 1,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.88,
        chunkDoc: {
          content: "What happens upon agreement expiration?",
        },
        doc: { displayName: "Document A", isDeleted: false },
      },
    ];

    const mockLexical: RawLexicalSearchResult[] = [
      {
        _id: chunk2Id,
        documentId: docBId,
        generationId: chunkGenB,
        chunkIndex: 0,
        content: "Section 8.2 termination notice requirements",
        score: 14.5,
        doc: { displayName: "Document B", isDeleted: false },
      },
      {
        _id: chunk3Id,
        documentId: docAId,
        generationId: chunkGenA,
        chunkIndex: 0,
        content: "Payment and termination terms",
        score: 11.2,
        doc: { displayName: "Document A", isDeleted: false },
      },
    ];

    const { service } = createMockService({
      mockVectorResults: mockVector,
      mockLexicalResults: mockLexical,
    });

    // Mock live document cutover safety query
    const originalFind = DocumentModel.find;
    try {
      (DocumentModel as any).find = () => ({
        select: async () => [
          { _id: docAId, isDeleted: false, activeChunkGenerationId: chunkGenA },
          { _id: docBId, isDeleted: false, activeChunkGenerationId: chunkGenB },
        ],
      });

      const res = await service.search(testUserId, {
        query: "termination notice",
        mode: "hybrid",
        topK: 5,
      });

      assert.strictEqual(res.total, 3);
      assert.strictEqual(res.results.length, 3);

      // Expected RRF scores:
      // chunk3 (both): 1/(60+1) + 1/(60+2) = 1/61 + 1/62 ≈ 0.032522
      // chunk2 (lexical 1): 1/(60+1) = 1/61 ≈ 0.016393
      // chunk1 (vector 2): 1/(60+2) = 1/62 ≈ 0.016129
      assert.strictEqual(res.results[0].chunkId, chunk3Id.toString());
      assert.strictEqual(res.results[0].score, 0.032522);
      assert.strictEqual(res.results[0].text, "Payment and termination terms");

      assert.strictEqual(res.results[1].chunkId, chunk2Id.toString());
      assert.strictEqual(res.results[1].score, 0.016393);
      assert.strictEqual(res.results[1].text, "Section 8.2 termination notice requirements");

      assert.strictEqual(res.results[2].chunkId, chunk1Id.toString());
      assert.strictEqual(res.results[2].score, 0.016129);

      // Diagnostics check
      const diag = service.getLastDiagnostics();
      assert.ok(diag);
      assert.strictEqual(diag?.mode, "hybrid");
      assert.strictEqual(diag?.vectorCandidateCount, 2);
      assert.strictEqual(diag?.lexicalCandidateCount, 2);
      assert.strictEqual(diag?.deduplicatedCandidateCount, 3);
      assert.strictEqual(diag?.finalResultCount, 3);
    } finally {
      DocumentModel.find = originalFind;
    }
  });

  test("2. Stale chunk rejection: eliminates candidate with outdated generationId", async () => {
    // chunk4 has generationId "chunk-gen-old-superseded"
    const mockLexical: RawLexicalSearchResult[] = [
      {
        _id: chunk4Id,
        documentId: docAId,
        generationId: "chunk-gen-old-superseded",
        chunkIndex: 0,
        content: "Outdated text from previous extraction",
        score: 20.0,
        doc: { displayName: "Document A", isDeleted: false },
      },
    ];

    const { service } = createMockService({
      mockVectorResults: [],
      mockLexicalResults: mockLexical,
    });

    const originalFind = DocumentModel.find;
    try {
      (DocumentModel as any).find = () => ({
        select: async () => [
          { _id: docAId, isDeleted: false, activeChunkGenerationId: chunkGenA },
        ],
      });

      const res = await service.search(testUserId, {
        query: "outdated text",
        mode: "hybrid",
      });

      // chunk4 must be discarded because its generation does not match active chunkGenA
      assert.strictEqual(res.total, 0);
      assert.deepStrictEqual(res.results, []);
    } finally {
      DocumentModel.find = originalFind;
    }
  });

  test("3. Concurrent cutover race: eliminates candidate if live Document changed activeChunkGenerationId", async () => {
    // Candidate chunk was retrieved with generation chunkGenA, but live document cutover to chunkGenANew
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
        chunkDoc: { content: "Text before cutover" },
        doc: { displayName: "Document A", isDeleted: false },
      },
    ];

    const { service } = createMockService({
      mockVectorResults: mockVector,
      mockLexicalResults: [],
    });

    const originalFind = DocumentModel.find;
    try {
      // Simulate live document having cutover to a new generation
      (DocumentModel as any).find = () => ({
        select: async () => [
          { _id: docAId, isDeleted: false, activeChunkGenerationId: "chunk-gen-A-NEW" },
        ],
      });

      const res = await service.search(testUserId, {
        query: "cutover test",
        mode: "hybrid",
      });

      assert.strictEqual(res.total, 0);
      assert.deepStrictEqual(res.results, []);
    } finally {
      DocumentModel.find = originalFind;
    }
  });

  test("4. Deleted document rejection: eliminates candidate if live Document is soft-deleted", async () => {
    const mockLexical: RawLexicalSearchResult[] = [
      {
        _id: chunk2Id,
        documentId: docBId,
        generationId: chunkGenB,
        chunkIndex: 0,
        content: "Deleted doc chunk",
        score: 15.0,
        doc: { displayName: "Document B", isDeleted: false },
      },
    ];

    const { service } = createMockService({
      mockVectorResults: [],
      mockLexicalResults: mockLexical,
    });

    const originalFind = DocumentModel.find;
    try {
      (DocumentModel as any).find = () => ({
        select: async () => [
          { _id: docBId, isDeleted: true, activeChunkGenerationId: chunkGenB },
        ],
      });

      const res = await service.search(testUserId, {
        query: "deleted doc test",
        mode: "hybrid",
      });

      assert.strictEqual(res.total, 0);
      assert.deepStrictEqual(res.results, []);
    } finally {
      DocumentModel.find = originalFind;
    }
  });

  test("5. Cross-tenant candidate rejection: candidate referencing another tenant document is dropped", async () => {
    const rogueDocId = new Types.ObjectId();
    const mockLexical: RawLexicalSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: rogueDocId,
        generationId: "rogue-gen",
        chunkIndex: 0,
        content: "Other tenant data",
        score: 25.0,
      },
    ];

    const { service } = createMockService({
      mockVectorResults: [],
      mockLexicalResults: mockLexical,
    });

    const originalFind = DocumentModel.find;
    try {
      // liveDocMap will not find rogueDocId because find filters by userId
      (DocumentModel as any).find = () => ({
        select: async () => [],
      });

      const res = await service.search(testUserId, {
        query: "tenant isolation test",
        mode: "hybrid",
      });

      assert.strictEqual(res.total, 0);
      assert.deepStrictEqual(res.results, []);
    } finally {
      DocumentModel.find = originalFind;
    }
  });

  test("6. Failure policy: fails hybrid request if vector search fails (no silent incomplete fallback)", async () => {
    const { service } = createMockService({
      vectorError: new VectorIndexNotFoundError("vector_index_document_embeddings"),
      mockLexicalResults: [
        {
          _id: chunk2Id,
          documentId: docBId,
          generationId: chunkGenB,
          chunkIndex: 0,
          content: "Lexical chunk",
          score: 10.0,
        },
      ],
    });

    await assert.rejects(
      async () => {
        await service.search(testUserId, {
          query: "vector failure test",
          mode: "hybrid",
        });
      },
      (err: any) => {
        assert.ok(err instanceof VectorIndexNotFoundError);
        assert.strictEqual(err.statusCode, 503);
        return true;
      }
    );
  });

  test("7. Failure policy: fails hybrid request if lexical search fails (no silent incomplete fallback)", async () => {
    const { service } = createMockService({
      mockVectorResults: [
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk1Id,
          chunkIndex: 0,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: profile.profileId,
          score: 0.9,
          chunkDoc: { content: "Vector chunk" },
        },
      ],
      lexicalError: new AtlasSearchIndexNotFoundError("search_index_document_chunks"),
    });

    await assert.rejects(
      async () => {
        await service.search(testUserId, {
          query: "lexical failure test",
          mode: "hybrid",
        });
      },
      (err: any) => {
        assert.ok(err instanceof AtlasSearchIndexNotFoundError);
        assert.strictEqual(err.statusCode, 503);
        return true;
      }
    );
  });

  test("8. Both channels empty: returns empty result set with total 0", async () => {
    const { service } = createMockService({
      mockVectorResults: [],
      mockLexicalResults: [],
    });

    const res = await service.search(testUserId, {
      query: "empty test",
      mode: "hybrid",
    });

    assert.strictEqual(res.total, 0);
    assert.deepStrictEqual(res.results, []);
  });

  test("9. Backward-compatible default vector mode: preserves pure vector search", async () => {
    let lexicalCalled = false;
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.91234,
        chunkDoc: { content: "Pure vector search chunk" },
        doc: { displayName: "Document A", isDeleted: false },
      },
    ];

    const { service, mockLexicalSearcher } = createMockService({
      mockVectorResults: mockVector,
    });

    mockLexicalSearcher.executeLexicalSearch = async () => {
      lexicalCalled = true;
      return [];
    };

    // Mode is omitted -> defaults to "vector"
    const res = await service.search(testUserId, {
      query: "pure vector query",
    });

    assert.strictEqual(lexicalCalled, false); // lexical was never invoked!
    assert.strictEqual(res.total, 1);
    assert.strictEqual(res.results[0].chunkId, chunk1Id.toString());
    assert.strictEqual(res.results[0].score, 0.9123); // rounded to 4 decimals for vector mode
  });

  test("10. Vector mode with minScore: passes minScore to vector search and preserves filtering", async () => {
    let capturedMinScore: number | undefined;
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
        chunkDoc: { content: "Chunk above minScore threshold" },
        doc: { displayName: "Document A", isDeleted: false },
      },
    ];

    const { service, mockVectorSearcher } = createMockService({
      mockVectorResults: mockVector,
    });

    const origExecute = mockVectorSearcher.executeVectorSearch;
    mockVectorSearcher.executeVectorSearch = async (opts: any) => {
      capturedMinScore = opts.minScore;
      return origExecute(opts);
    };

    const res = await service.search(testUserId, {
      query: "high confidence query",
      mode: "vector",
      minScore: 0.80,
    });

    assert.strictEqual(capturedMinScore, 0.80);
    assert.strictEqual(res.total, 1);
    assert.strictEqual(res.results[0].score, 0.85);
  });

  test("11. Hybrid mode with minScore: explicitly rejects with HTTP 400 validation error", async () => {
    const { service } = createMockService({});

    await assert.rejects(
      async () => {
        await service.search(testUserId, {
          query: "hybrid query with minScore",
          mode: "hybrid",
          minScore: 0.75,
        });
      },
      (err: any) => {
        assert.strictEqual(err.statusCode, 400);
        assert.ok(err.message.includes("minScore is a cosine similarity threshold"));
        assert.ok(err.message.includes("mode='hybrid'"));
        return true;
      }
    );
  });

  test("12. Existing callers omitting mode: minScore works normally in default vector mode", async () => {
    let capturedMinScore: number | undefined;
    const mockVector: RawVectorSearchResult[] = [
      {
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: chunk1Id,
        chunkIndex: 0,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: profile.profileId,
        score: 0.72,
        chunkDoc: { content: "Default mode chunk" },
        doc: { displayName: "Document A", isDeleted: false },
      },
    ];

    const { service, mockVectorSearcher } = createMockService({
      mockVectorResults: mockVector,
    });

    mockVectorSearcher.executeVectorSearch = async (opts: any) => {
      capturedMinScore = opts.minScore;
      return mockVector;
    };

    // mode omitted -> defaults to vector
    const res = await service.search(testUserId, {
      query: "caller omitting mode",
      minScore: 0.70,
    });

    assert.strictEqual(capturedMinScore, 0.70);
    assert.strictEqual(res.total, 1);
    assert.strictEqual(res.results[0].score, 0.72);
  });

  test("13. Low-scoring candidate set: vector search returning empty array yields total 0", async () => {
    const { service } = createMockService({
      mockVectorResults: [], // simulating vector search stage $match filtering all low-scoring chunks
    });

    const res = await service.search(testUserId, {
      query: "low scoring query",
      mode: "vector",
      minScore: 0.95,
    });

    assert.strictEqual(res.total, 0);
    assert.deepStrictEqual(res.results, []);
  });
});
