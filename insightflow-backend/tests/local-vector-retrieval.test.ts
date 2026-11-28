import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import {
  computeCosineSimilarity,
  validateQueryVector,
  isValidStoredVector,
} from "../src/modules/search/cosine-similarity.util.js";
import {
  LocalVectorSearchService,
  type LocalVectorSearchDependencies,
} from "../src/modules/search/local-vector-search.service.js";
import { RetrievalService } from "../src/modules/search/retrieval.service.js";
import {
  SearchError,
  type RawVectorSearchResult,
  type ResolvedGenerationsResult,
} from "../src/modules/search/search.types.js";
import { buildEmbeddingProfileId } from "../src/modules/embeddings/embedding-profile.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";

describe("Phase 5.0.4: Local Vector Retrieval Unit Tests", () => {
  const ollamaProfileId = buildEmbeddingProfileId("ollama", "nomic-embed-text", 768, "v1");
  const testUserId = new Types.ObjectId();
  const docAId = new Types.ObjectId();
  const docBId = new Types.ObjectId();
  const chunkGenA = "chunk-gen-docA-active";
  const chunkGenB = "chunk-gen-docB-active";
  const embGenA = "emb-gen-docA-active";
  const embGenB = "emb-gen-docB-active";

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

  // Helper to create unit vector in 768 dimensions with value at specific coordinate
  const createTestVector = (dims = 768, fillVal = 0.01): number[] => {
    return new Array(dims).fill(fillVal);
  };

  describe("Cosine Similarity Mathematical Verification (Requirements 1-7)", () => {
    test("1. Correct cosine similarity: computes accurate dot/norm similarity", () => {
      const a = [1, 2, 3];
      const b = [2, 4, 6]; // Parallel vector
      const sim = computeCosineSimilarity(a, b);
      assert.strictEqual(Math.round(sim * 10000) / 10000, 1.0);

      const c = [1, 0];
      const d = [1, 1];
      const sim2 = computeCosineSimilarity(c, d);
      assert.strictEqual(Math.round(sim2 * 10000) / 10000, 0.7071);
    });

    test("2. Orthogonal vectors produce exactly 0.0 similarity", () => {
      const a = [1, 0, 0];
      const b = [0, 1, 0];
      const sim = computeCosineSimilarity(a, b);
      assert.strictEqual(sim, 0.0);
    });

    test("3. Identical vectors produce exactly 1.0 similarity", () => {
      const a = [0.123, -0.456, 0.789];
      const b = [0.123, -0.456, 0.789];
      const sim = computeCosineSimilarity(a, b);
      assert.strictEqual(sim, 1.0);
    });

    test("4. Opposite vectors produce exactly -1.0 similarity", () => {
      const a = [1, 2, 3];
      const b = [-1, -2, -3];
      const sim = computeCosineSimilarity(a, b);
      assert.strictEqual(sim, -1.0);
    });

    test("5. Zero-magnitude vectors are rejected with SearchError", () => {
      const zeroVec = [0, 0, 0];
      const normalVec = [1, 2, 3];

      assert.throws(
        () => computeCosineSimilarity(zeroVec, normalVec),
        (err: unknown) => err instanceof SearchError && err.statusCode === 400
      );

      assert.throws(
        () => validateQueryVector(zeroVec),
        (err: unknown) =>
          err instanceof SearchError &&
          err.statusCode === 400 &&
          err.message.includes("zero magnitude")
      );

      assert.strictEqual(isValidStoredVector(zeroVec, 3), false);
    });

    test("6. Non-finite values (NaN, Infinity) are rejected with SearchError", () => {
      const nanVec = [1, Number.NaN, 3];
      const infVec = [1, Number.POSITIVE_INFINITY, 3];
      const normalVec = [1, 2, 3];

      assert.throws(
        () => computeCosineSimilarity(nanVec, normalVec),
        (err: unknown) => err instanceof SearchError && err.statusCode === 400
      );

      assert.throws(
        () => computeCosineSimilarity(infVec, normalVec),
        (err: unknown) => err instanceof SearchError && err.statusCode === 400
      );

      assert.throws(
        () => validateQueryVector(nanVec),
        (err: unknown) => err instanceof SearchError && err.statusCode === 400
      );

      assert.strictEqual(isValidStoredVector(nanVec, 3), false);
      assert.strictEqual(isValidStoredVector(infVec, 3), false);
    });

    test("7. Dimension mismatch is rejected with SearchError", () => {
      const vec2 = [1, 2];
      const vec3 = [1, 2, 3];

      assert.throws(
        () => computeCosineSimilarity(vec2, vec3),
        (err: unknown) =>
          err instanceof SearchError &&
          err.statusCode === 400 &&
          err.message.includes("Vector dimension mismatch")
      );

      assert.throws(
        () => validateQueryVector(vec2, 3),
        (err: unknown) =>
          err instanceof SearchError &&
          err.statusCode === 400 &&
          err.message.includes("does not match expected dimensions")
      );

      assert.strictEqual(isValidStoredVector(vec2, 3), false);
    });
  });

  describe("Local Vector Retrieval Service (Requirements 8-18)", () => {
    // Helper to create mock Mongoose model queries
    const createMockDeps = (options: {
      embeddings?: any[];
      chunks?: any[];
      docs?: any[];
      onEmbeddingQuery?: (filter: any, select: any, sort: any, limit: number) => void;
    }): LocalVectorSearchDependencies => {
      const mockEmbeddingModel = {
        find: (filter: any) => {
          let selectedFields = "";
          let sortFields = {};
          let limitCount = 500;
          const chain = {
            select: (fields: string) => {
              selectedFields = fields;
              return chain;
            },
            sort: (s: any) => {
              sortFields = s;
              return chain;
            },
            limit: (l: number) => {
              limitCount = l;
              return chain;
            },
            lean: async () => {
              options.onEmbeddingQuery?.(filter, selectedFields, sortFields, limitCount);
              return options.embeddings ?? [];
            },
          };
          return chain;
        },
      } as any;

      const mockChunkModel = {
        find: (filter: any) => {
          const chain = {
            select: () => chain,
            lean: async () => options.chunks ?? [],
          };
          return chain;
        },
      } as any;

      const mockDocModel = {
        find: (filter: any) => {
          const chain = {
            select: () => chain,
            lean: async () => options.docs ?? [],
          };
          return chain;
        },
      } as any;

      return {
        documentEmbeddingModel: mockEmbeddingModel,
        documentChunkModel: mockChunkModel,
        documentModel: mockDocModel,
      };
    };

    test("8. Correct descending ranking: orders candidates by highest similarity score first", async () => {
      const chunk1Id = new Types.ObjectId();
      const chunk2Id = new Types.ObjectId();
      const chunk3Id = new Types.ObjectId();

      const queryVector = [1, 0, 0];
      // Candidate 1: parallel [1, 0, 0] -> score 1.0
      // Candidate 2: angle [1, 1, 0] -> score ~0.7071
      // Candidate 3: orthogonal [0, 1, 0] -> score 0.0
      const mockEmbeddings = [
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk3Id,
          chunkIndex: 2,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: "ollama:nomic-embed-text:3:v1",
          dimensions: 3,
          embedding: [0, 1, 0], // lowest score
        },
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk1Id,
          chunkIndex: 0,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: "ollama:nomic-embed-text:3:v1",
          dimensions: 3,
          embedding: [1, 0, 0], // highest score
        },
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk2Id,
          chunkIndex: 1,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: "ollama:nomic-embed-text:3:v1",
          dimensions: 3,
          embedding: [1, 1, 0], // middle score
        },
      ];

      const mockChunks = [
        {
          _id: chunk1Id,
          documentId: docAId,
          generationId: chunkGenA,
          chunkIndex: 0,
          content: "Content 1 (highest score)",
        },
        {
          _id: chunk2Id,
          documentId: docAId,
          generationId: chunkGenA,
          chunkIndex: 1,
          content: "Content 2 (middle score)",
        },
        {
          _id: chunk3Id,
          documentId: docAId,
          generationId: chunkGenA,
          chunkIndex: 2,
          content: "Content 3 (lowest score)",
        },
      ];

      const mockDocs = [
        {
          _id: docAId,
          displayName: "Document A",
          isDeleted: false,
          activeChunkGenerationId: chunkGenA,
        },
      ];

      const service = new LocalVectorSearchService(500, createMockDeps({
        embeddings: mockEmbeddings,
        chunks: mockChunks,
        docs: mockDocs,
      }));

      const results = await service.executeVectorSearch({
        queryVector,
        topK: 10,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:3:v1",
        },
      });

      assert.strictEqual(results.length, 3);
      assert.strictEqual(results[0].chunkId.toString(), chunk1Id.toString());
      assert.strictEqual(results[0].score, 1.0);
      assert.strictEqual(results[1].chunkId.toString(), chunk2Id.toString());
      assert.ok(results[1].score > 0.7 && results[1].score < 0.71);
      assert.strictEqual(results[2].chunkId.toString(), chunk3Id.toString());
      assert.strictEqual(results[2].score, 0.0);
    });

    test("9. TopK behavior: strictly limits returned results to topK", async () => {
      const candidates = Array.from({ length: 10 }, (_, i) => ({
        _id: new Types.ObjectId(),
        documentId: docAId,
        chunkId: new Types.ObjectId(),
        chunkIndex: i,
        chunkGenerationId: chunkGenA,
        embeddingGenerationId: embGenA,
        embeddingProfileId: "ollama:nomic-embed-text:2:v1",
        dimensions: 2,
        embedding: [1, i * 0.1],
      }));

      const chunks = candidates.map((c) => ({
        _id: c.chunkId,
        documentId: docAId,
        generationId: chunkGenA,
        chunkIndex: c.chunkIndex,
        content: `Chunk ${c.chunkIndex}`,
      }));

      const docs = [
        {
          _id: docAId,
          displayName: "Doc A",
          isDeleted: false,
          activeChunkGenerationId: chunkGenA,
        },
      ];

      const service = new LocalVectorSearchService(500, createMockDeps({
        embeddings: candidates,
        chunks,
        docs,
      }));

      const results = await service.executeVectorSearch({
        queryVector: [1, 0],
        topK: 3,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
        },
      });

      assert.strictEqual(results.length, 3);
    });

    test("10. Deterministic tie-breaking: ties broken by documentId asc, chunkIndex asc, chunkId asc", async () => {
      const chunkIdA = new Types.ObjectId("000000000000000000000001");
      const chunkIdB = new Types.ObjectId("000000000000000000000002");
      const chunkIdC = new Types.ObjectId("000000000000000000000003");
      const docSmall = new Types.ObjectId("111111111111111111111111");
      const docLarge = new Types.ObjectId("222222222222222222222222");

      // Identical embeddings -> identical scores
      const embeddings = [
        {
          _id: new Types.ObjectId(),
          documentId: docLarge,
          chunkId: chunkIdC,
          chunkIndex: 0,
          chunkGenerationId: "cg-1",
          embeddingGenerationId: "eg-1",
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
          dimensions: 2,
          embedding: [1, 0],
        },
        {
          _id: new Types.ObjectId(),
          documentId: docSmall,
          chunkId: chunkIdB,
          chunkIndex: 1,
          chunkGenerationId: "cg-1",
          embeddingGenerationId: "eg-1",
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
          dimensions: 2,
          embedding: [1, 0],
        },
        {
          _id: new Types.ObjectId(),
          documentId: docSmall,
          chunkId: chunkIdA,
          chunkIndex: 0,
          chunkGenerationId: "cg-1",
          embeddingGenerationId: "eg-1",
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
          dimensions: 2,
          embedding: [1, 0],
        },
      ];

      const chunks = [
        { _id: chunkIdA, documentId: docSmall, generationId: "cg-1", chunkIndex: 0, content: "First" },
        { _id: chunkIdB, documentId: docSmall, generationId: "cg-1", chunkIndex: 1, content: "Second" },
        { _id: chunkIdC, documentId: docLarge, generationId: "cg-1", chunkIndex: 0, content: "Third" },
      ];

      const docs = [
        { _id: docSmall, displayName: "Doc Small", isDeleted: false, activeChunkGenerationId: "cg-1" },
        { _id: docLarge, displayName: "Doc Large", isDeleted: false, activeChunkGenerationId: "cg-1" },
      ];

      const service = new LocalVectorSearchService(500, createMockDeps({
        embeddings,
        chunks,
        docs,
      }));

      const results = await service.executeVectorSearch({
        queryVector: [1, 0],
        topK: 5,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
        },
      });

      assert.strictEqual(results.length, 3);
      // First must be docSmall, chunkIndex 0
      assert.strictEqual(results[0].documentId.toString(), docSmall.toString());
      assert.strictEqual(results[0].chunkIndex, 0);
      assert.strictEqual(results[0].chunkId.toString(), chunkIdA.toString());

      // Second must be docSmall, chunkIndex 1
      assert.strictEqual(results[1].documentId.toString(), docSmall.toString());
      assert.strictEqual(results[1].chunkIndex, 1);
      assert.strictEqual(results[1].chunkId.toString(), chunkIdB.toString());

      // Third must be docLarge, chunkIndex 0
      assert.strictEqual(results[2].documentId.toString(), docLarge.toString());
      assert.strictEqual(results[2].chunkIndex, 0);
      assert.strictEqual(results[2].chunkId.toString(), chunkIdC.toString());
    });

    test("11. Tenant isolation: MongoDB query strictly scopes by authenticated userId", async () => {
      let capturedFilter: any = null;
      const service = new LocalVectorSearchService(500, createMockDeps({
        embeddings: [],
        onEmbeddingQuery: (filter) => {
          capturedFilter = filter;
        },
      }));

      await service.executeVectorSearch({
        queryVector: [1, 0],
        topK: 5,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
        },
      });

      assert.ok(capturedFilter);
      assert.strictEqual(capturedFilter.userId.toString(), testUserId.toString());
    });

    test("12. Deleted document exclusion: excludes candidates whose document is soft-deleted", async () => {
      const chunkId = new Types.ObjectId();
      const embeddings = [
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId,
          chunkIndex: 0,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
          dimensions: 2,
          embedding: [1, 0],
        },
      ];
      const chunks = [
        { _id: chunkId, documentId: docAId, generationId: chunkGenA, chunkIndex: 0, content: "Deleted chunk" },
      ];
      // Document is marked deleted
      const docs = [
        { _id: docAId, displayName: "Deleted Doc", isDeleted: true, activeChunkGenerationId: chunkGenA },
      ];

      const service = new LocalVectorSearchService(500, createMockDeps({
        embeddings,
        chunks,
        docs,
      }));

      const results = await service.executeVectorSearch({
        queryVector: [1, 0],
        topK: 5,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
        },
      });

      assert.strictEqual(results.length, 0);
    });

    test("13. Inactive chunk generation exclusion: excludes candidate when document has cut over to new chunk generation", async () => {
      const chunkId = new Types.ObjectId();
      const embeddings = [
        {
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId,
          chunkIndex: 0,
          chunkGenerationId: "old-chunk-gen",
          embeddingGenerationId: embGenA,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
          dimensions: 2,
          embedding: [1, 0],
        },
      ];
      const chunks = [
        { _id: chunkId, documentId: docAId, generationId: "old-chunk-gen", chunkIndex: 0, content: "Old chunk" },
      ];
      // Document now points to new active chunk gen
      const docs = [
        { _id: docAId, displayName: "Doc", isDeleted: false, activeChunkGenerationId: "new-chunk-gen-active" },
      ];

      const service = new LocalVectorSearchService(500, createMockDeps({
        embeddings,
        chunks,
        docs,
      }));

      const results = await service.executeVectorSearch({
        queryVector: [1, 0],
        topK: 5,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
        },
      });

      assert.strictEqual(results.length, 0);
    });

    test("14. Inactive embedding generation exclusion: filters strictly by active generation IDs", async () => {
      let capturedFilter: any = null;
      const service = new LocalVectorSearchService(500, createMockDeps({
        embeddings: [],
        onEmbeddingQuery: (filter) => {
          capturedFilter = filter;
        },
      }));

      await service.executeVectorSearch({
        queryVector: [1, 0],
        topK: 5,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
          embeddingGenerationId: { $in: ["active-gen-1", "active-gen-2"] } as any,
        },
      });

      assert.ok(capturedFilter);
      assert.deepStrictEqual(capturedFilter.embeddingGenerationId, {
        $in: ["active-gen-1", "active-gen-2"],
      });
    });

    test("15. Exact embedding profile filtering: ignores candidates with differing profile ID or dimensions", async () => {
      const chunk1Id = new Types.ObjectId();
      const chunk2Id = new Types.ObjectId();
      const chunk3Id = new Types.ObjectId();

      const embeddings = [
        {
          // Mismatched profile
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk1Id,
          chunkIndex: 0,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: "openai:text-embedding-3-small:1536:v1",
          dimensions: 1536,
          embedding: new Array(1536).fill(0.01),
        },
        {
          // Corrupted dimensions
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk2Id,
          chunkIndex: 1,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: "ollama:nomic-embed-text:3:v1",
          dimensions: 3,
          embedding: [1, 0], // length 2 instead of 3
        },
        {
          // Valid matching profile
          _id: new Types.ObjectId(),
          documentId: docAId,
          chunkId: chunk3Id,
          chunkIndex: 2,
          chunkGenerationId: chunkGenA,
          embeddingGenerationId: embGenA,
          embeddingProfileId: "ollama:nomic-embed-text:3:v1",
          dimensions: 3,
          embedding: [1, 0, 0],
        },
      ];

      const chunks = [
        { _id: chunk3Id, documentId: docAId, generationId: chunkGenA, chunkIndex: 2, content: "Valid chunk" },
      ];
      const docs = [
        { _id: docAId, displayName: "Doc A", isDeleted: false, activeChunkGenerationId: chunkGenA },
      ];

      const service = new LocalVectorSearchService(500, createMockDeps({
        embeddings,
        chunks,
        docs,
      }));

      const results = await service.executeVectorSearch({
        queryVector: [1, 0, 0],
        topK: 5,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:3:v1",
        },
      });

      assert.strictEqual(results.length, 1);
      assert.strictEqual(results[0].chunkId.toString(), chunk3Id.toString());
    });

    test("16. Explicit document filters: passes documentId filter directly to candidate query", async () => {
      let capturedFilter: any = null;
      const service = new LocalVectorSearchService(500, createMockDeps({
        embeddings: [],
        onEmbeddingQuery: (filter) => {
          capturedFilter = filter;
        },
      }));

      await service.executeVectorSearch({
        queryVector: [1, 0],
        topK: 5,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
          documentId: docAId,
        },
      });

      assert.ok(capturedFilter);
      assert.strictEqual(capturedFilter.documentId.toString(), docAId.toString());
    });

    test("17. Candidate cap enforcement: strictly limits MongoDB find to configured limit", async () => {
      let capturedLimit = 0;
      let capturedSort: any = null;
      const service = new LocalVectorSearchService(250, createMockDeps({
        embeddings: [],
        onEmbeddingQuery: (filter, select, sort, limit) => {
          capturedLimit = limit;
          capturedSort = sort;
        },
      }));

      await service.executeVectorSearch({
        queryVector: [1, 0],
        topK: 10,
        candidateLimit: 250,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
        },
      });

      assert.strictEqual(capturedLimit, 250);
      assert.deepStrictEqual(capturedSort, { documentId: 1, chunkIndex: 1 });
    });

    test("18. Empty result handling: returns empty array cleanly when no candidates match", async () => {
      const service = new LocalVectorSearchService(500, createMockDeps({
        embeddings: [],
      }));

      const results = await service.executeVectorSearch({
        queryVector: [1, 0],
        topK: 5,
        filter: {
          userId: testUserId,
          embeddingProfileId: "ollama:nomic-embed-text:2:v1",
        },
      });

      assert.deepStrictEqual(results, []);
    });
  });

  describe("Engine Selection and Isolation (Requirements 19-21)", () => {
    test("19. Atlas engine selection remains unchanged: invokes Atlas Vector Search when RETRIEVAL_ENGINE='atlas'", async () => {
      let atlasCalled = false;
      const mockAtlasSearcher: any = {
        getIndexName: () => "vector_index_document_embeddings",
        executeVectorSearch: async () => {
          atlasCalled = true;
          return [
            {
              _id: new Types.ObjectId(),
              documentId: docAId,
              chunkId: new Types.ObjectId(),
              chunkIndex: 0,
              chunkGenerationId: chunkGenA,
              embeddingGenerationId: embGenA,
              embeddingProfileId: "openai:text-embedding-3-small:1536:v1",
              score: 0.95,
              chunkDoc: { content: "Atlas content" },
              doc: { displayName: "Document A" },
            },
          ];
        },
      };

      const mockLocalSearcher: any = {
        executeVectorSearch: async () => {
          throw new Error("Local vector search should not be called in atlas mode");
        },
      };

      const mockEmbedder: any = {
        resolveProfile: () => ({
          provider: "openai",
          model: "text-embedding-3-small",
          dimensions: 1536,
          version: "v1",
          profileId: "openai:text-embedding-3-small:1536:v1",
        }),
        prepareQuery: (q: string) => ({
          rawQuery: q,
          normalizedQuery: q,
          profile: {
            provider: "openai",
            model: "text-embedding-3-small",
            dimensions: 1536,
            version: "v1",
            profileId: "openai:text-embedding-3-small:1536:v1",
          },
          estimatedTokens: 5,
        }),
        generateQueryEmbedding: async () => ({
          query: "test",
          vector: new Array(1536).fill(0.01),
          profile: {
            provider: "openai",
            model: "text-embedding-3-small",
            dimensions: 1536,
            version: "v1",
            profileId: "openai:text-embedding-3-small:1536:v1",
          },
        }),
      };

      const mockResolver: any = {
        resolveActiveGenerations: async () => ({
          generations: [
            {
              documentId: docAId,
              documentName: "Document A",
              chunkGenerationId: chunkGenA,
              embeddingGenerationId: embGenA,
              embeddingProfileId: "openai:text-embedding-3-small:1536:v1",
              dimensions: 1536,
            },
          ],
          activeEmbeddingGenerationIds: [embGenA],
          documentIds: [docAId],
          documentMap: new Map([[docAId.toString(), { id: docAId.toString(), name: "Document A" }]]),
        }),
      };

      const service = new RetrievalService({
        retrievalEngine: "atlas",
        vectorSearchService: mockAtlasSearcher,
        localVectorSearchService: mockLocalSearcher,
        queryEmbeddingService: mockEmbedder,
        generationResolver: mockResolver,
      });

      const response = await service.search(testUserId, {
        query: "Atlas test query",
      });

      assert.strictEqual(atlasCalled, true);
      assert.strictEqual(response.results.length, 1);
      assert.strictEqual(response.results[0].text, "Atlas content");
    });

    test("20. Local mode never invokes Atlas $vectorSearch or $search", async () => {
      let atlasVectorCalled = false;
      let atlasLexicalCalled = false;
      let localCalled = false;

      const mockAtlasSearcher: any = {
        getIndexName: () => "vector_index_document_embeddings",
        executeVectorSearch: async () => {
          atlasVectorCalled = true;
          throw new Error("Atlas $vectorSearch must never be called in local mode");
        },
      };

      const mockAtlasLexical: any = {
        getIndexName: () => "search_index_document_chunks",
        executeLexicalSearch: async () => {
          atlasLexicalCalled = true;
          throw new Error("Atlas $search must never be called in local mode");
        },
      };

      const mockLocalSearcher: any = {
        executeVectorSearch: async () => {
          localCalled = true;
          return [
            {
              _id: new Types.ObjectId(),
              documentId: docAId,
              chunkId: new Types.ObjectId(),
              chunkIndex: 0,
              chunkGenerationId: chunkGenA,
              embeddingGenerationId: embGenA,
              embeddingProfileId: ollamaProfileId,
              score: 0.88,
              chunkDoc: { content: "Local content" },
              doc: { displayName: "Document A" },
            },
          ];
        },
      };

      const mockEmbedder: any = {
        resolveProfile: () => ({
          provider: "ollama",
          model: "nomic-embed-text",
          dimensions: 768,
          version: "v1",
          profileId: ollamaProfileId,
        }),
        prepareQuery: (q: string) => ({
          rawQuery: q,
          normalizedQuery: q,
          profile: {
            provider: "ollama",
            model: "nomic-embed-text",
            dimensions: 768,
            version: "v1",
            profileId: ollamaProfileId,
          },
          estimatedTokens: 5,
        }),
        generateQueryEmbedding: async () => ({
          query: "test",
          vector: new Array(768).fill(0.01),
          profile: {
            provider: "ollama",
            model: "nomic-embed-text",
            dimensions: 768,
            version: "v1",
            profileId: ollamaProfileId,
          },
        }),
      };

      const mockResolver: any = {
        resolveActiveGenerations: async () => defaultResolved,
      };

      const service = new RetrievalService({
        retrievalEngine: "local",
        vectorSearchService: mockAtlasSearcher,
        localVectorSearchService: mockLocalSearcher,
        lexicalSearchService: mockAtlasLexical,
        queryEmbeddingService: mockEmbedder,
        generationResolver: mockResolver,
      });

      const response = await service.search(testUserId, {
        query: "Local test query",
      });

      assert.strictEqual(atlasVectorCalled, false, "Atlas $vectorSearch was unexpectedly called");
      assert.strictEqual(atlasLexicalCalled, false, "Atlas $search was unexpectedly called");
      assert.strictEqual(localCalled, true, "Local vector search must be invoked");
      assert.strictEqual(response.results.length, 1);
      assert.strictEqual(response.results[0].text, "Local content");
    });

    test("21. Local hybrid mode combines local vector retrieval and local BM25 retrieval via RRF without calling Atlas", async () => {
      let atlasVectorCalled = false;
      let atlasLexicalCalled = false;
      let localVectorCalled = false;
      let localBM25Called = false;

      const mockAtlasSearcher: any = {
        getIndexName: () => "vector_index_document_embeddings",
        executeVectorSearch: async () => {
          atlasVectorCalled = true;
          return [];
        },
      };

      const mockAtlasLexical: any = {
        getIndexName: () => "search_index_document_chunks",
        executeLexicalSearch: async () => {
          atlasLexicalCalled = true;
          return [];
        },
      };

      const mockLocalVectorSearcher: any = {
        executeVectorSearch: async () => {
          localVectorCalled = true;
          return [
            {
              _id: new Types.ObjectId(),
              documentId: docAId,
              chunkId: new Types.ObjectId(),
              chunkIndex: 0,
              chunkGenerationId: chunkGenA,
              embeddingGenerationId: embGenA,
              embeddingProfileId: ollamaProfileId,
              score: 0.95,
              chunkDoc: { content: "Local vector content" },
              doc: { displayName: "Document A", isDeleted: false },
            },
          ];
        },
      };

      const mockLocalBM25Searcher: any = {
        executeLexicalSearch: async () => {
          localBM25Called = true;
          return [
            {
              _id: new Types.ObjectId(),
              documentId: docAId,
              generationId: chunkGenA,
              chunkIndex: 1,
              content: "Local BM25 content",
              score: 2.5,
              doc: { displayName: "Document A", isDeleted: false },
            },
          ];
        },
      };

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

      // Mock live Document.find for post-fusion safety checks
      const origFind = (DocumentModel as any).find;
      (DocumentModel as any).find = () => ({
        select: () => [
          { _id: docAId, isDeleted: false, activeChunkGenerationId: chunkGenA },
          { _id: docBId, isDeleted: false, activeChunkGenerationId: chunkGenB },
        ],
      });

      try {
        const service = new RetrievalService({
          retrievalEngine: "local",
          vectorSearchService: mockAtlasSearcher,
          localVectorSearchService: mockLocalVectorSearcher,
          lexicalSearchService: mockAtlasLexical,
          localBM25SearchService: mockLocalBM25Searcher,
          queryEmbeddingService: mockEmbedder,
          generationResolver: mockResolver,
        });

        const response = await service.search(testUserId, {
          query: "Hybrid query in local mode",
          mode: "hybrid",
        });

        assert.strictEqual(atlasVectorCalled, false, "Atlas $vectorSearch must not be called");
        assert.strictEqual(atlasLexicalCalled, false, "Atlas $search must not be called");
        assert.strictEqual(localVectorCalled, true, "Local vector search must be invoked");
        assert.strictEqual(localBM25Called, true, "Local BM25 search must be invoked");
        assert.strictEqual(response.results.length, 2);
        assert.strictEqual(response.results[0].rankingMethod, "rrf");
      } finally {
        (DocumentModel as any).find = origFind;
      }
    });
  });
});
