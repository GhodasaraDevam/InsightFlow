import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { RetrievalService } from "../src/modules/search/retrieval.service.js";
import {
  type RawVectorSearchResult,
  type RawLexicalSearchResult,
  type ResolvedGenerationsResult,
  SearchError,
} from "../src/modules/search/search.types.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { buildEmbeddingProfileId } from "../src/modules/embeddings/embedding-profile.js";

describe("Phase 5.0.5: Local Hybrid Retrieval (Local Vector + Local BM25 + RRF) Unit Tests", () => {
  const ollamaProfileId = buildEmbeddingProfileId("ollama", "nomic-embed-text", 768, "v1");
  const testUserId = new Types.ObjectId();
  const docAId = new Types.ObjectId();
  const docBId = new Types.ObjectId();
  const chunkGenA = "chunk-gen-docA-active";
  const chunkGenB = "chunk-gen-docB-active";
  const embGenA = "emb-gen-docA-active";
  const embGenB = "emb-gen-docB-active";

  const chunk1Id = new Types.ObjectId(); // vector only
  const chunk2Id = new Types.ObjectId(); // lexical only
  const chunk3Id = new Types.ObjectId(); // in both channels
  const chunk4Id = new Types.ObjectId(); // lower rank candidate

  const defaultResolved: ResolvedGenerationsResult = {
    generations: [
      {
        documentId: docAId,
        documentName: "Document A",
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: ollamaProfileId,
        dimensions: 768,
      },
      {
        documentId: docBId,
        documentName: "Document B",
        chunkGenerationId: chunkGenB,
        embeddingGenerationId: embGenB,
        embeddingProfileId: ollamaProfileId,
        dimensions: 768,
      },
    ],
    activeEmbeddingGenerationIds: [embGenA, embGenB],
    documentIds: [docAId, docBId],
    documentMap: new Map([
      [docAId.toString(), { id: docAId.toString(), name: "Document A" }],
      [docBId.toString(), { id: docBId.toString(), name: "Document B" }],
    ]),
  };

  const createMockRetrievalService = (overrides: {
    retrievalEngine?: "atlas" | "local";
    mockVectorResults?: RawVectorSearchResult[];
    mockLexicalResults?: RawLexicalSearchResult[];
    onAtlasVector?: () => void;
    onAtlasLexical?: () => void;
    onLocalVector?: () => void;
    onLocalLexical?: () => void;
    vectorError?: Error;
    lexicalError?: Error;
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

    const mockAtlasVector: any = {
      getIndexName: () => "vector_index_document_embeddings",
      executeVectorSearch: async () => {
        overrides.onAtlasVector?.();
        if (overrides.vectorError) throw overrides.vectorError;
        return overrides.mockVectorResults ?? [];
      },
    };

    const mockAtlasLexical: any = {
      getIndexName: () => "search_index_document_chunks",
      executeLexicalSearch: async () => {
        overrides.onAtlasLexical?.();
        if (overrides.lexicalError) throw overrides.lexicalError;
        return overrides.mockLexicalResults ?? [];
      },
    };

    const mockLocalVector: any = {
      executeVectorSearch: async () => {
        overrides.onLocalVector?.();
        if (overrides.vectorError) throw overrides.vectorError;
        return overrides.mockVectorResults ?? [];
      },
    };

    const mockLocalBM25: any = {
      executeLexicalSearch: async () => {
        overrides.onLocalLexical?.();
        if (overrides.lexicalError) throw overrides.lexicalError;
        return overrides.mockLexicalResults ?? [];
      },
    };

    return new RetrievalService({
      retrievalEngine: overrides.retrievalEngine ?? "local",
      queryEmbeddingService: mockEmbedder,
      generationResolver: mockResolver,
      vectorSearchService: mockAtlasVector,
      lexicalSearchService: mockAtlasLexical,
      localVectorSearchService: mockLocalVector,
      localBM25SearchService: mockLocalBM25,
      defaultTopK: 5,
      maxTopK: 50,
      rrfK: 60,
    });
  };

  describe("1. RRF Reciprocal Rank Calculation and Fusion", () => {
    test("combines vector and BM25 candidate lists, summing 1/(k+rank) for shared candidates", async () => {
      // chunk3Id appears at vector rank 1 (score 0.95) and lexical rank 2 (score 3.2)
      // chunk1Id appears only at vector rank 2 (score 0.85)
      // chunk2Id appears only at lexical rank 1 (score 4.5)
      const vectorResults: RawVectorSearchResult[] = [
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk3Id,
          chunkIndex: 0,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: ollamaProfileId,
          score: 0.95,
          chunkDoc: { content: "Shared chunk content (Vector Rank 1)" },
          doc: { displayName: "Document A", isDeleted: false },
        },
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk1Id,
          chunkIndex: 1,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: ollamaProfileId,
          score: 0.85,
          chunkDoc: { content: "Vector only chunk content (Vector Rank 2)" },
          doc: { displayName: "Document A", isDeleted: false },
        },
      ];

      const lexicalResults: RawLexicalSearchResult[] = [
        {
          _id: chunk2Id,
          documentId: docBId,
          generationId: chunkGenB,
          chunkIndex: 0,
          content: "Lexical only chunk content (Lexical Rank 1)",
          score: 4.5,
          doc: { displayName: "Document B", isDeleted: false },
        },
        {
          _id: chunk3Id,
          documentId: docAId,
          generationId: chunkGenA,
          chunkIndex: 0,
          content: "Shared chunk content (Lexical Rank 2)",
          score: 3.2,
          doc: { displayName: "Document A", isDeleted: false },
        },
      ];

      const origFind = (DocumentModel as any).find;
      (DocumentModel as any).find = () => ({
        select: () => [
          { _id: docAId, isDeleted: false, activeChunkGenerationId: chunkGenA },
          { _id: docBId, isDeleted: false, activeChunkGenerationId: chunkGenB },
        ],
      });

      try {
        const service = createMockRetrievalService({
          retrievalEngine: "local",
          mockVectorResults: vectorResults,
          mockLexicalResults: lexicalResults,
        });

        const response = await service.search(testUserId, {
          query: "hybrid test query",
          mode: "hybrid",
          topK: 5,
        });

        assert.strictEqual(response.results.length, 3);

        // Candidate 1: chunk3Id (shared)
        // Score: 1/(60+1) + 1/(60+2) = 1/61 + 1/62 = 0.0163934 + 0.0161290 = 0.032522
        const first = response.results[0];
        assert.strictEqual(first.chunkId, chunk3Id.toString());
        assert.strictEqual(first.rankingMethod, "rrf");
        assert.strictEqual(first.score, Math.round((1 / 61 + 1 / 62) * 1_000_000) / 1_000_000);
        assert.strictEqual(first.vectorRank, 1);
        assert.strictEqual(first.lexicalRank, 2);
        assert.strictEqual(first.vectorScore, 0.95);
        assert.strictEqual(first.lexicalScore, 3.2);

        // Candidate 2: chunk2Id (lexical rank 1)
        // Score: 1/(60+1) = 0.016393
        const second = response.results[1];
        assert.strictEqual(second.chunkId, chunk2Id.toString());
        assert.strictEqual(second.score, Math.round((1 / 61) * 1_000_000) / 1_000_000);
        assert.strictEqual(second.lexicalRank, 1);
        assert.strictEqual(second.vectorRank, undefined);
        assert.strictEqual(second.lexicalScore, 4.5);
        assert.strictEqual(second.vectorScore, undefined);

        // Candidate 3: chunk1Id (vector rank 2)
        // Score: 1/(60+2) = 0.016129
        const third = response.results[2];
        assert.strictEqual(third.chunkId, chunk1Id.toString());
        assert.strictEqual(third.score, Math.round((1 / 62) * 1_000_000) / 1_000_000);
        assert.strictEqual(third.vectorRank, 2);
        assert.strictEqual(third.lexicalRank, undefined);
        assert.strictEqual(third.vectorScore, 0.85);
        assert.strictEqual(third.lexicalScore, undefined);

        // Lineage and citation metadata preserved
        assert.strictEqual(first.chunkGenerationId, chunkGenA);
        assert.strictEqual(first.embeddingGenerationId, embGenA);
        assert.strictEqual(first.embeddingProfileId, ollamaProfileId);
        assert.strictEqual(second.chunkGenerationId, chunkGenB);
        assert.strictEqual(second.embeddingGenerationId, embGenB);
      } finally {
        (DocumentModel as any).find = origFind;
      }
    });

    test("handles documents appearing in only one result list gracefully", async () => {
      const vectorResults: RawVectorSearchResult[] = [
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk1Id,
          chunkIndex: 0,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: ollamaProfileId,
          score: 0.91,
          chunkDoc: { content: "Only vector result" },
          doc: { displayName: "Document A", isDeleted: false },
        },
      ];

      const origFind = (DocumentModel as any).find;
      (DocumentModel as any).find = () => ({
        select: () => [{ _id: docAId, isDeleted: false, activeChunkGenerationId: chunkGenA }],
      });

      try {
        const service = createMockRetrievalService({
          retrievalEngine: "local",
          mockVectorResults: vectorResults,
          mockLexicalResults: [], // empty lexical
        });

        const response = await service.search(testUserId, {
          query: "vector only hybrid",
          mode: "hybrid",
        });

        assert.strictEqual(response.results.length, 1);
        assert.strictEqual(response.results[0].chunkId, chunk1Id.toString());
        assert.strictEqual(response.results[0].vectorRank, 1);
        assert.strictEqual(response.results[0].lexicalRank, undefined);
        assert.strictEqual(response.results[0].score, Math.round((1 / 61) * 1_000_000) / 1_000_000);
      } finally {
        (DocumentModel as any).find = origFind;
      }
    });

    test("avoids duplicate chunks in fused results", async () => {
      // Chunk appears in both channels
      const vectorResults: RawVectorSearchResult[] = [
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk3Id,
          chunkIndex: 0,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: ollamaProfileId,
          score: 0.92,
          chunkDoc: { content: "Unique chunk" },
          doc: { displayName: "Document A", isDeleted: false },
        },
      ];

      const lexicalResults: RawLexicalSearchResult[] = [
        {
          _id: chunk3Id,
          documentId: docAId,
          generationId: chunkGenA,
          chunkIndex: 0,
          content: "Unique chunk",
          score: 3.8,
          doc: { displayName: "Document A", isDeleted: false },
        },
      ];

      const origFind = (DocumentModel as any).find;
      (DocumentModel as any).find = () => ({
        select: () => [{ _id: docAId, isDeleted: false, activeChunkGenerationId: chunkGenA }],
      });

      try {
        const service = createMockRetrievalService({
          retrievalEngine: "local",
          mockVectorResults: vectorResults,
          mockLexicalResults: lexicalResults,
        });

        const response = await service.search(testUserId, {
          query: "deduplication test",
          mode: "hybrid",
        });

        assert.strictEqual(response.results.length, 1, "Must contain exactly 1 deduplicated chunk item");
        assert.strictEqual(response.results[0].chunkId, chunk3Id.toString());
      } finally {
        (DocumentModel as any).find = origFind;
      }
    });

    test("applies topK after fusion strictly", async () => {
      const vectorResults: RawVectorSearchResult[] = [
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk1Id,
          chunkIndex: 0,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: ollamaProfileId,
          score: 0.9,
          chunkDoc: { content: "Item 1" },
          doc: { displayName: "Document A", isDeleted: false },
        },
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk4Id,
          chunkIndex: 1,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: ollamaProfileId,
          score: 0.8,
          chunkDoc: { content: "Item 2" },
          doc: { displayName: "Document A", isDeleted: false },
        },
      ];

      const lexicalResults: RawLexicalSearchResult[] = [
        {
          _id: chunk2Id,
          documentId: docBId,
          generationId: chunkGenB,
          chunkIndex: 0,
          content: "Item 3",
          score: 4.0,
          doc: { displayName: "Document B", isDeleted: false },
        },
        {
          _id: chunk3Id,
          documentId: docBId,
          generationId: chunkGenB,
          chunkIndex: 1,
          content: "Item 4",
          score: 3.5,
          doc: { displayName: "Document B", isDeleted: false },
        },
      ];

      const origFind = (DocumentModel as any).find;
      (DocumentModel as any).find = () => ({
        select: () => [
          { _id: docAId, isDeleted: false, activeChunkGenerationId: chunkGenA },
          { _id: docBId, isDeleted: false, activeChunkGenerationId: chunkGenB },
        ],
      });

      try {
        const service = createMockRetrievalService({
          retrievalEngine: "local",
          mockVectorResults: vectorResults,
          mockLexicalResults: lexicalResults,
        });

        // Request topK = 2
        const response = await service.search(testUserId, {
          query: "topK slicing",
          mode: "hybrid",
          topK: 2,
        });

        assert.strictEqual(response.results.length, 2, "Must return exactly topK results");
      } finally {
        (DocumentModel as any).find = origFind;
      }
    });
  });

  describe("2. Engine Isolation and Routing", () => {
    test("when RETRIEVAL_ENGINE=local, executes LocalVectorSearchService and LocalBM25SearchService, NEVER Atlas services", async () => {
      let atlasVectorCalled = false;
      let atlasLexicalCalled = false;
      let localVectorCalled = false;
      let localLexicalCalled = false;

      const origFind = (DocumentModel as any).find;
      (DocumentModel as any).find = () => ({
        select: () => [{ _id: docAId, isDeleted: false, activeChunkGenerationId: chunkGenA }],
      });

      try {
        const service = createMockRetrievalService({
          retrievalEngine: "local",
          onAtlasVector: () => { atlasVectorCalled = true; },
          onAtlasLexical: () => { atlasLexicalCalled = true; },
          onLocalVector: () => { localVectorCalled = true; },
          onLocalLexical: () => { localLexicalCalled = true; },
          mockVectorResults: [
            {
              _id: new Types.ObjectId(),
              documentId: docAId,
              chunkId: chunk1Id,
              chunkIndex: 0,
              chunkGenerationId: chunkGenA,
              embeddingGenerationId: embGenA,
              embeddingProfileId: ollamaProfileId,
              score: 0.9,
              chunkDoc: { content: "Local Vector" },
              doc: { displayName: "Doc A", isDeleted: false },
            },
          ],
          mockLexicalResults: [],
        });

        const response = await service.search(testUserId, {
          query: "Engine isolation check",
          mode: "hybrid",
        });

        assert.strictEqual(atlasVectorCalled, false, "Atlas $vectorSearch must NEVER be called in local engine");
        assert.strictEqual(atlasLexicalCalled, false, "Atlas $search must NEVER be called in local engine");
        assert.strictEqual(localVectorCalled, true, "Local vector search must be called");
        assert.strictEqual(localLexicalCalled, true, "Local BM25 search must be called");
        assert.strictEqual(response.results.length, 1);
      } finally {
        (DocumentModel as any).find = origFind;
      }
    });

    test("when RETRIEVAL_ENGINE=atlas, executes AtlasVectorSearchService and AtlasLexicalSearchService, NEVER local services", async () => {
      let atlasVectorCalled = false;
      let atlasLexicalCalled = false;
      let localVectorCalled = false;
      let localLexicalCalled = false;

      const origFind = (DocumentModel as any).find;
      (DocumentModel as any).find = () => ({
        select: () => [{ _id: docAId, isDeleted: false, activeChunkGenerationId: chunkGenA }],
      });

      try {
        const service = createMockRetrievalService({
          retrievalEngine: "atlas",
          onAtlasVector: () => { atlasVectorCalled = true; },
          onAtlasLexical: () => { atlasLexicalCalled = true; },
          onLocalVector: () => { localVectorCalled = true; },
          onLocalLexical: () => { localLexicalCalled = true; },
          mockVectorResults: [
            {
              _id: new Types.ObjectId(),
              documentId: docAId,
              chunkId: chunk1Id,
              chunkIndex: 0,
              chunkGenerationId: chunkGenA,
              embeddingGenerationId: embGenA,
              embeddingProfileId: ollamaProfileId,
              score: 0.9,
              chunkDoc: { content: "Atlas Vector" },
              doc: { displayName: "Doc A", isDeleted: false },
            },
          ],
          mockLexicalResults: [],
        });

        const response = await service.search(testUserId, {
          query: "Atlas engine check",
          mode: "hybrid",
        });

        assert.strictEqual(atlasVectorCalled, true, "Atlas $vectorSearch must be called in atlas engine");
        assert.strictEqual(atlasLexicalCalled, true, "Atlas $search must be called in atlas engine");
        assert.strictEqual(localVectorCalled, false, "Local vector search must NEVER be called in atlas engine");
        assert.strictEqual(localLexicalCalled, false, "Local BM25 search must NEVER be called in atlas engine");
        assert.strictEqual(response.results.length, 1);
      } finally {
        (DocumentModel as any).find = origFind;
      }
    });

    test("local vector mode (mode='vector') continues to route to local cosine retrieval", async () => {
      let localVectorCalled = false;
      let localBM25Called = false;

      const service = createMockRetrievalService({
        retrievalEngine: "local",
        onLocalVector: () => { localVectorCalled = true; },
        onLocalLexical: () => { localBM25Called = true; },
        mockVectorResults: [
          {
            _id: new Types.ObjectId(),
            documentId: docAId,
            chunkId: chunk1Id,
            chunkIndex: 0,
            chunkGenerationId: chunkGenA,
            embeddingGenerationId: embGenA,
            embeddingProfileId: ollamaProfileId,
            score: 0.95,
            chunkDoc: { content: "Pure local vector" },
            doc: { displayName: "Doc A", isDeleted: false },
          },
        ],
      });

      const response = await service.search(testUserId, {
        query: "Pure vector query",
        mode: "vector",
      });

      assert.strictEqual(localVectorCalled, true);
      assert.strictEqual(localBM25Called, false, "BM25 must NOT be invoked in pure vector mode");
      assert.strictEqual(response.results.length, 1);
      assert.strictEqual(response.results[0].rankingMethod, "vector");
    });
  });
});
