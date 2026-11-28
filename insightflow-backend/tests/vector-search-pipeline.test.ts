import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import {
  buildVectorSearchPipeline,
  AtlasVectorSearchService,
} from "../src/modules/search/vector-search.service.js";
import {
  VectorIndexNotFoundError,
  VectorSearchUnavailableError,
  VectorSearchExecutionError,
} from "../src/modules/search/search.types.js";
import { DocumentEmbedding } from "../src/modules/embeddings/document-embedding.model.js";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { EmbeddingGeneration } from "../src/modules/embeddings/embedding-generation.model.js";
import { EmbeddingGenerationStatus } from "../src/modules/embeddings/embedding-generation.types.js";
import { StorageProvider, ProcessingStatus } from "../src/modules/documents/document.constants.js";
import { connectTestDb, disconnectTestDb } from "./test-helper.js";

describe("Phase 4.5: Atlas Vector Search Pipeline & Error Handling Tests", () => {
  const testUserId = new Types.ObjectId();
  const testDocId1 = new Types.ObjectId();
  const testDocId2 = new Types.ObjectId();
  const testProfileId = "openai:text-embedding-3-small:1536:v1";
  const dummyVector = new Array(1536).fill(0.02);

  before(async () => {
    await connectTestDb();
  });

  after(async () => {
    await disconnectTestDb();
  });

  test("1. Builds strict Atlas Vector Search pipeline with required filter fields", () => {
    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: testUserId,
        embeddingProfileId: testProfileId,
        embeddingGenerationId: "emb-gen-123",
        documentId: testDocId1,
      },
      minScore: 0.75,
    });

    // Stage 0: $vectorSearch
    const stage0 = pipeline[0] as unknown as {
      $vectorSearch: {
        index: string;
        path: string;
        queryVector: number[];
        numCandidates: number;
        limit: number;
        filter: Record<string, unknown>;
      };
    };

    assert.ok(stage0.$vectorSearch, "Stage 0 must be $vectorSearch");
    assert.strictEqual(stage0.$vectorSearch.index, "vector_index_document_embeddings");
    assert.strictEqual(stage0.$vectorSearch.path, "embedding");
    assert.strictEqual(stage0.$vectorSearch.limit, 5);
    assert.strictEqual(stage0.$vectorSearch.numCandidates, 50);
    assert.strictEqual(stage0.$vectorSearch.queryVector.length, 1536);

    // Filters must match the Atlas search index fields
    assert.strictEqual(stage0.$vectorSearch.filter.userId, testUserId);
    assert.strictEqual(stage0.$vectorSearch.filter.embeddingProfileId, testProfileId);
    assert.strictEqual(stage0.$vectorSearch.filter.embeddingGenerationId, "emb-gen-123");
    assert.strictEqual(stage0.$vectorSearch.filter.documentId, testDocId1);

    // Stage 1: Attach score
    const stage1 = pipeline[1] as unknown as { $set: { score: Record<string, unknown> } };
    assert.deepStrictEqual(stage1.$set.score, { $meta: "vectorSearchScore" });

    // Stage 2: Min score match
    const stage2 = pipeline[2] as unknown as { $match: { score: Record<string, unknown> } };
    assert.deepStrictEqual(stage2.$match.score, { $gte: 0.75 });

    // Join with document_chunks
    const chunkLookup = pipeline.find(
      (s: any) => s.$lookup && s.$lookup.from === "document_chunks"
    );
    assert.ok(chunkLookup, "Must include $lookup from document_chunks");

    // Join with documents
    const docLookup = pipeline.find(
      (s: any) => s.$lookup && s.$lookup.from === "documents"
    );
    assert.ok(docLookup, "Must include $lookup from documents");

    // Soft-delete exclusion
    const softDeleteMatch = pipeline.find(
      (s: any) => s.$match && s.$match["doc.isDeleted"] === false
    );
    assert.ok(softDeleteMatch, "Must exclude soft-deleted documents via doc.isDeleted: false");

    // Deterministic tie-breaking sort
    const sortStage = pipeline.find((s: any) => s.$sort);
    assert.deepStrictEqual(sortStage, {
      $sort: {
        score: -1,
        documentId: 1,
        chunkIndex: 1,
        chunkId: 1,
      },
    });

    // Projection does NOT project raw embedding
    const projectStage: any = pipeline[pipeline.length - 1];
    assert.ok(projectStage.$project, "Final stage must be $project");
    assert.strictEqual(projectStage.$project.embedding, undefined, "Must NOT project raw embedding array");
  });

  test("2. Supports multi-document and multi-generation filtering using $in", () => {
    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 10,
      numCandidates: 100,
      filter: {
        userId: testUserId,
        embeddingProfileId: testProfileId,
        embeddingGenerationId: { $in: ["gen-1", "gen-2"] },
        documentId: { $in: [testDocId1, testDocId2] },
      },
    });

    const stage0 = pipeline[0] as unknown as {
      $vectorSearch: { filter: Record<string, any> };
    };
    assert.deepStrictEqual(stage0.$vectorSearch.filter.embeddingGenerationId, {
      $in: ["gen-1", "gen-2"],
    });
    assert.deepStrictEqual(stage0.$vectorSearch.filter.documentId, {
      $in: [testDocId1, testDocId2],
    });
  });

  test("3. Enforces mandatory tenant filtering and rejects missing userId", () => {
    assert.throws(
      () =>
        buildVectorSearchPipeline({
          indexName: "vector_index_document_embeddings",
          queryVector: dummyVector,
          topK: 5,
          numCandidates: 50,
          filter: {
            userId: null as unknown as Types.ObjectId,
            embeddingProfileId: testProfileId,
          },
        }),
      (err: Error) => err.message.includes("filter.userId is required")
    );
  });

  test("4. Omit minScore stage when minScore is 0", () => {
    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: testUserId,
        embeddingProfileId: testProfileId,
      },
      minScore: 0.0,
    });

    const scoreMatch = pipeline.find(
      (s: any) => s.$match && s.$match.score !== undefined
    );
    assert.strictEqual(scoreMatch, undefined, "Score $match stage should not exist when minScore is 0");
  });

  test("5. Classifies missing vector search index error as VectorIndexNotFoundError (HTTP 503)", async () => {
    const service = new AtlasVectorSearchService("test_index");

    const originalAggregate = DocumentEmbedding.aggregate;
    try {
      // Stub aggregate to throw MongoServerError for missing index
      (DocumentEmbedding as any).aggregate = () => ({
        exec: async () => {
          const err = new Error(
            "PlanExecutor error during aggregation :: caused by :: Vector search index 'test_index' not found"
          );
          (err as any).code = 6046200;
          (err as any).codeName = "IndexNotFound";
          throw err;
        },
      });

      await assert.rejects(
        async () =>
          service.executeVectorSearch({
            indexName: "test_index",
            queryVector: dummyVector,
            topK: 5,
            numCandidates: 50,
            filter: {
              userId: testUserId,
              embeddingProfileId: testProfileId,
            },
          }),
        (err: unknown) =>
          err instanceof VectorIndexNotFoundError &&
          err.statusCode === 503 &&
          err.message.includes("not available or not yet initialized")
      );
    } finally {
      DocumentEmbedding.aggregate = originalAggregate;
    }
  });

  test("6. Classifies unrecognized $vectorSearch stage as VectorSearchUnavailableError (HTTP 503)", async () => {
    const service = new AtlasVectorSearchService("test_index");

    const originalAggregate = DocumentEmbedding.aggregate;
    try {
      (DocumentEmbedding as any).aggregate = () => ({
        exec: async () => {
          const err = new Error("Unrecognized pipeline stage name: '$vectorSearch'");
          (err as any).code = 40324;
          throw err;
        },
      });

      await assert.rejects(
        async () =>
          service.executeVectorSearch({
            indexName: "test_index",
            queryVector: dummyVector,
            topK: 5,
            numCandidates: 50,
            filter: {
              userId: testUserId,
              embeddingProfileId: testProfileId,
            },
          }),
        (err: unknown) =>
          err instanceof VectorSearchUnavailableError &&
          err.statusCode === 503 &&
          err.message.includes("MongoDB Atlas Vector Search is not available")
      );
    } finally {
      DocumentEmbedding.aggregate = originalAggregate;
    }
  });

  test("7. Classifies generic execution error as VectorSearchExecutionError (HTTP 500)", async () => {
    const service = new AtlasVectorSearchService("test_index");

    const originalAggregate = DocumentEmbedding.aggregate;
    try {
      (DocumentEmbedding as any).aggregate = () => ({
        exec: async () => {
          throw new Error("Connection pool timeout during aggregation execution");
        },
      });

      await assert.rejects(
        async () =>
          service.executeVectorSearch({
            indexName: "test_index",
            queryVector: dummyVector,
            topK: 5,
            numCandidates: 50,
            filter: {
              userId: testUserId,
              embeddingProfileId: testProfileId,
            },
          }),
        (err: unknown) =>
          err instanceof VectorSearchExecutionError &&
          err.statusCode === 500 &&
          err.message.includes("Connection pool timeout")
      );
    } finally {
      DocumentEmbedding.aggregate = originalAggregate;
    }
  });

  test("8. Rejects query vector dimension mismatch before executing pipeline", () => {
    assert.throws(
      () =>
        buildVectorSearchPipeline({
          indexName: "vector_index_document_embeddings",
          queryVector: new Array(3072).fill(0.01), // 3072 instead of 1536
          topK: 5,
          numCandidates: 50,
          filter: {
            userId: testUserId,
            embeddingProfileId: testProfileId,
          },
        }),
      (err: Error) =>
        err.message.includes("queryVector dimension (3072) does not match index dimensions (1536)")
    );
  });

  test("9. Secure chunk lookup: embedding referencing another user's chunk is eliminated", async () => {
    const userA = new Types.ObjectId();
    const userB = new Types.ObjectId();
    const docA = await DocumentModel.create({
      userId: userA,
      originalName: "docA.pdf",
      displayName: "Doc A",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-${Date.now()}`,
      storagePath: `p-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "gen-a-1",
    });

    // Chunk created by User B!
    const chunkB = await DocumentChunk.create({
      userId: userB,
      documentId: docA._id,
      generationId: "gen-a-1",
      chunkIndex: 0,
      content: "Private text from user B",
    });

    // Embedding created by User A referencing User B's chunk!
    const embDoc = await DocumentEmbedding.create({
      userId: userA,
      documentId: docA._id,
      chunkGenerationId: "gen-a-1",
      embeddingGenerationId: "emb-gen-1",
      chunkId: chunkB._id,
      chunkIndex: 0,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      embedding: dummyVector,
      inputHash: "hash-1",
    });

    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: userA,
        embeddingProfileId: testProfileId,
      },
    });

    // Test secure join stages on real collection
    const joinStages = pipeline.slice(3); // Lookup, unwind, match, sort, project
    const results = await DocumentEmbedding.aggregate([
      { $match: { _id: embDoc._id } },
      ...joinStages,
    ]);

    assert.strictEqual(
      results.length,
      0,
      "Embedding referencing another user's chunk must be dropped by secure lookup unwind"
    );

    await DocumentEmbedding.deleteOne({ _id: embDoc._id });
    await DocumentChunk.deleteOne({ _id: chunkB._id });
    await DocumentModel.deleteOne({ _id: docA._id });
  });

  test("10. Secure chunk lookup: embedding referencing a chunk from another document is eliminated", async () => {
    const userA = new Types.ObjectId();
    const doc1 = await DocumentModel.create({
      userId: userA,
      originalName: "doc1.pdf",
      displayName: "Doc 1",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k1-${Date.now()}`,
      storagePath: `p1-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "gen-1",
    });

    const doc2 = await DocumentModel.create({
      userId: userA,
      originalName: "doc2.pdf",
      displayName: "Doc 2",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k2-${Date.now()}`,
      storagePath: `p2-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "gen-2",
    });

    // Chunk belonging to doc2
    const chunkDoc2 = await DocumentChunk.create({
      userId: userA,
      documentId: doc2._id,
      generationId: "gen-2",
      chunkIndex: 0,
      content: "Text from doc 2",
    });

    // Embedding claiming to belong to doc1, but pointing to chunk from doc2
    const embCorrupted = await DocumentEmbedding.create({
      userId: userA,
      documentId: doc1._id,
      chunkGenerationId: "gen-1",
      embeddingGenerationId: "emb-gen-1",
      chunkId: chunkDoc2._id,
      chunkIndex: 0,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      embedding: dummyVector,
      inputHash: "hash-corr",
    });

    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: userA,
        embeddingProfileId: testProfileId,
      },
    });

    const joinStages = pipeline.slice(3);
    const results = await DocumentEmbedding.aggregate([
      { $match: { _id: embCorrupted._id } },
      ...joinStages,
    ]);

    assert.strictEqual(
      results.length,
      0,
      "Embedding referencing chunk from another document must be eliminated"
    );

    await DocumentEmbedding.deleteOne({ _id: embCorrupted._id });
    await DocumentChunk.deleteOne({ _id: chunkDoc2._id });
    await DocumentModel.deleteMany({ _id: { $in: [doc1._id, doc2._id] } });
  });

  test("11. Secure chunk lookup: embedding referencing superseded chunk generation is eliminated", async () => {
    const userA = new Types.ObjectId();
    const doc = await DocumentModel.create({
      userId: userA,
      originalName: "doc.pdf",
      displayName: "Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-${Date.now()}`,
      storagePath: `p-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "gen-current",
    });

    // Chunk from superseded generation
    const chunkOld = await DocumentChunk.create({
      userId: userA,
      documentId: doc._id,
      generationId: "gen-old",
      chunkIndex: 0,
      content: "Old chunk text",
    });

    // Embedding records chunkGenerationId: "gen-current", but chunk has generationId: "gen-old"
    const emb = await DocumentEmbedding.create({
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: "gen-current",
      embeddingGenerationId: "emb-gen-1",
      chunkId: chunkOld._id,
      chunkIndex: 0,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      embedding: dummyVector,
      inputHash: "hash-old",
    });

    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: userA,
        embeddingProfileId: testProfileId,
      },
    });

    const joinStages = pipeline.slice(3);
    const results = await DocumentEmbedding.aggregate([
      { $match: { _id: emb._id } },
      ...joinStages,
    ]);

    assert.strictEqual(
      results.length,
      0,
      "Embedding referencing superseded chunk generation must be eliminated"
    );

    await DocumentEmbedding.deleteOne({ _id: emb._id });
    await DocumentChunk.deleteOne({ _id: chunkOld._id });
    await DocumentModel.deleteOne({ _id: doc._id });
  });

  test("12. Secure document lookup: embedding referencing soft-deleted document is eliminated", async () => {
    const userA = new Types.ObjectId();
    const doc = await DocumentModel.create({
      userId: userA,
      originalName: "deleted.pdf",
      displayName: "Deleted Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-del-${Date.now()}`,
      storagePath: `p-del-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "gen-del",
      isDeleted: true,
      deletedAt: new Date(),
    });

    const chunk = await DocumentChunk.create({
      userId: userA,
      documentId: doc._id,
      generationId: "gen-del",
      chunkIndex: 0,
      content: "Deleted chunk text",
    });

    const emb = await DocumentEmbedding.create({
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: "gen-del",
      embeddingGenerationId: "emb-del",
      chunkId: chunk._id,
      chunkIndex: 0,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      embedding: dummyVector,
      inputHash: "hash-del",
    });

    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: userA,
        embeddingProfileId: testProfileId,
      },
    });

    const joinStages = pipeline.slice(3);
    const results = await DocumentEmbedding.aggregate([
      { $match: { _id: emb._id } },
      ...joinStages,
    ]);

    assert.strictEqual(
      results.length,
      0,
      "Embedding referencing deleted document must be eliminated by document lookup"
    );

    await DocumentEmbedding.deleteOne({ _id: emb._id });
    await DocumentChunk.deleteOne({ _id: chunk._id });
    await DocumentModel.deleteOne({ _id: doc._id });
  });

  test("13. Concurrent cutover protection: embedding referencing document whose activeChunkGenerationId changed is eliminated", async () => {
    const userA = new Types.ObjectId();
    const doc = await DocumentModel.create({
      userId: userA,
      originalName: "cutover.pdf",
      displayName: "Cutover Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-cut-${Date.now()}`,
      storagePath: `p-cut-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "gen-v2-new", // Cutover happened! Document is now on v2
    });

    // Chunk from v1
    const chunkV1 = await DocumentChunk.create({
      userId: userA,
      documentId: doc._id,
      generationId: "gen-v1-old",
      chunkIndex: 0,
      content: "V1 chunk text",
    });

    // Embedding from v1
    const embV1 = await DocumentEmbedding.create({
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: "gen-v1-old",
      embeddingGenerationId: "emb-v1-old",
      chunkId: chunkV1._id,
      chunkIndex: 0,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      embedding: dummyVector,
      inputHash: "hash-v1",
    });

    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: userA,
        embeddingProfileId: testProfileId,
      },
    });

    const joinStages = pipeline.slice(3);
    const results = await DocumentEmbedding.aggregate([
      { $match: { _id: embV1._id } },
      ...joinStages,
    ]);

    assert.strictEqual(
      results.length,
      0,
      "Embedding from old generation must be eliminated when document activeChunkGenerationId changed"
    );

    await DocumentEmbedding.deleteOne({ _id: embV1._id });
    await DocumentChunk.deleteOne({ _id: chunkV1._id });
    await DocumentModel.deleteOne({ _id: doc._id });
  });

  test("14. Valid active generation E1 passes all secure joins and produces complete result", async () => {
    const userA = new Types.ObjectId();
    const doc = await DocumentModel.create({
      userId: userA,
      originalName: "valid.pdf",
      displayName: "Valid Document",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-valid-${Date.now()}`,
      storagePath: `p-valid-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "chunk-gen-valid",
    });

    const chunk = await DocumentChunk.create({
      userId: userA,
      documentId: doc._id,
      generationId: "chunk-gen-valid",
      chunkIndex: 0,
      content: "Valid chunk content for testing",
      pageStart: 1,
      pageEnd: 1,
      metadata: { section: "Sec 1", heading: "Heading 1" },
    });

    const embGen = await EmbeddingGeneration.create({
      embeddingGenerationId: "emb-gen-valid",
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: "chunk-gen-valid",
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      profileVersion: "v1",
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 1,
      jobId: new Types.ObjectId(),
    });

    const emb = await DocumentEmbedding.create({
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: "chunk-gen-valid",
      embeddingGenerationId: "emb-gen-valid",
      chunkId: chunk._id,
      chunkIndex: 0,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      embedding: dummyVector,
      inputHash: "hash-valid",
    });

    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: userA,
        embeddingProfileId: testProfileId,
      },
    });

    const firstLookupIdx = pipeline.findIndex((s: any) => s.$lookup);
    const joinStages = pipeline.slice(firstLookupIdx);
    const results = await DocumentEmbedding.aggregate([
      { $match: { _id: emb._id } },
      ...joinStages,
    ]);

    assert.strictEqual(results.length, 1, "Valid active embedding record must pass all joins");
    assert.strictEqual(results[0].chunkDoc.content, "Valid chunk content for testing");
    assert.strictEqual(results[0].doc.displayName, "Valid Document");
    assert.strictEqual(results[0].embeddingGenerationId, "emb-gen-valid");

    await DocumentEmbedding.deleteOne({ _id: emb._id });
    await EmbeddingGeneration.deleteOne({ _id: embGen._id });
    await DocumentChunk.deleteOne({ _id: chunk._id });
    await DocumentModel.deleteOne({ _id: doc._id });
  });

  test("15. Critical race prevention: E1 is rejected after E2 replaces it for profile P on same chunk generation C", async () => {
    const userA = new Types.ObjectId();
    const commonChunkGen = `chunk-gen-common-${Date.now()}`;

    // 1. Document D has active chunk generation C
    const doc = await DocumentModel.create({
      userId: userA,
      originalName: "race.pdf",
      displayName: "Race Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-race-${Date.now()}`,
      storagePath: `p-race-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: commonChunkGen, // Active chunk generation C does NOT change!
    });

    const chunk = await DocumentChunk.create({
      userId: userA,
      documentId: doc._id,
      generationId: commonChunkGen,
      chunkIndex: 0,
      content: "Content from common chunk generation C",
    });

    // 2. Initial embedding generation E1 was active for profile P
    const embGenE1 = await EmbeddingGeneration.create({
      embeddingGenerationId: "emb-gen-E1",
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: commonChunkGen,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      profileVersion: "v1",
      status: EmbeddingGenerationStatus.SUPERSEDED, // E1 was superseded by cutover!
      expectedChunkCount: 1,
      jobId: new Types.ObjectId(),
    });

    // Embedding record persisted under E1
    const embE1 = await DocumentEmbedding.create({
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: commonChunkGen,
      embeddingGenerationId: "emb-gen-E1",
      chunkId: chunk._id,
      chunkIndex: 0,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      embedding: dummyVector,
      inputHash: "hash-e1",
    });

    // 3. Replacement embedding generation E2 became active for profile P on same chunk generation C
    const embGenE2 = await EmbeddingGeneration.create({
      embeddingGenerationId: "emb-gen-E2",
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: commonChunkGen,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      profileVersion: "v1",
      status: EmbeddingGenerationStatus.ACTIVE, // E2 is now ACTIVE
      expectedChunkCount: 1,
      jobId: new Types.ObjectId(),
    });

    // 4. Stale search attempts to retrieve using E1
    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: userA,
        embeddingProfileId: testProfileId,
      },
    });

    const firstLookupIdx = pipeline.findIndex((s: any) => s.$lookup);
    const joinStages = pipeline.slice(firstLookupIdx);
    const results = await DocumentEmbedding.aggregate([
      { $match: { _id: embE1._id } },
      ...joinStages,
    ]);

    // Critical Invariant: E1 must be rejected because its status in embedding_generations is now superseded!
    assert.strictEqual(
      results.length,
      0,
      "A search must not return results from E1 after E2 has become the active embedding generation for the same document and profile"
    );

    await DocumentEmbedding.deleteOne({ _id: embE1._id });
    await EmbeddingGeneration.deleteMany({ _id: { $in: [embGenE1._id, embGenE2._id] } });
    await DocumentChunk.deleteOne({ _id: chunk._id });
    await DocumentModel.deleteOne({ _id: doc._id });
  });

  test("16. Multi-profile independence: E1 for profile P remains valid when profile Q is activated", async () => {
    const userA = new Types.ObjectId();
    const commonChunkGen = `chunk-gen-multi-prof-${Date.now()}`;
    const profileP = "openai:text-embedding-3-small:1536:v1";
    const profileQ = "mock:mock-model:1536:v1";

    const doc = await DocumentModel.create({
      userId: userA,
      originalName: "multi-profile.pdf",
      displayName: "Multi Profile Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-mp-${Date.now()}`,
      storagePath: `p-mp-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: commonChunkGen,
    });

    const chunk = await DocumentChunk.create({
      userId: userA,
      documentId: doc._id,
      generationId: commonChunkGen,
      chunkIndex: 0,
      content: "Multi profile content",
    });

    // Generation for profile P: ACTIVE
    const embGenP = await EmbeddingGeneration.create({
      embeddingGenerationId: "emb-gen-P",
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: commonChunkGen,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profileP,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      profileVersion: "v1",
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 1,
      jobId: new Types.ObjectId(),
    });

    // Generation for profile Q: ACTIVE (activated concurrently)
    const embGenQ = await EmbeddingGeneration.create({
      embeddingGenerationId: "emb-gen-Q",
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: commonChunkGen,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profileQ,
      provider: "mock",
      model: "mock-model",
      dimensions: 1536,
      profileVersion: "v1",
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 1,
      jobId: new Types.ObjectId(),
    });

    const embP = await DocumentEmbedding.create({
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: commonChunkGen,
      embeddingGenerationId: "emb-gen-P",
      chunkId: chunk._id,
      chunkIndex: 0,
      embeddingProfileId: profileP,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      embedding: dummyVector,
      inputHash: "hash-p",
    });

    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: userA,
        embeddingProfileId: profileP, // Searching profile P
      },
    });

    const firstLookupIdx = pipeline.findIndex((s: any) => s.$lookup);
    const joinStages = pipeline.slice(firstLookupIdx);
    const results = await DocumentEmbedding.aggregate([
      { $match: { _id: embP._id } },
      ...joinStages,
    ]);

    assert.strictEqual(
      results.length,
      1,
      "E1 for profile P must remain valid when profile Q is activated on the same document"
    );
    assert.strictEqual(results[0].embeddingProfileId, profileP);

    await DocumentEmbedding.deleteOne({ _id: embP._id });
    await EmbeddingGeneration.deleteMany({ _id: { $in: [embGenP._id, embGenQ._id] } });
    await DocumentChunk.deleteOne({ _id: chunk._id });
    await DocumentModel.deleteOne({ _id: doc._id });
  });

  test("17. Stale embedding-generation record with FAILED or ABANDONED status is eliminated", async () => {
    const userA = new Types.ObjectId();
    const doc = await DocumentModel.create({
      userId: userA,
      originalName: "failed.pdf",
      displayName: "Failed Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-fail-${Date.now()}`,
      storagePath: `p-fail-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "chunk-gen-f",
    });

    const chunk = await DocumentChunk.create({
      userId: userA,
      documentId: doc._id,
      generationId: "chunk-gen-f",
      chunkIndex: 0,
      content: "Failed gen chunk",
    });

    const embGenFailed = await EmbeddingGeneration.create({
      embeddingGenerationId: "emb-gen-failed",
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: "chunk-gen-f",
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      profileVersion: "v1",
      status: EmbeddingGenerationStatus.FAILED, // FAILED status
      expectedChunkCount: 1,
      jobId: new Types.ObjectId(),
    });

    const emb = await DocumentEmbedding.create({
      userId: userA,
      documentId: doc._id,
      chunkGenerationId: "chunk-gen-f",
      embeddingGenerationId: "emb-gen-failed",
      chunkId: chunk._id,
      chunkIndex: 0,
      embeddingProfileId: testProfileId,
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      embedding: dummyVector,
      inputHash: "hash-fail",
    });

    const pipeline = buildVectorSearchPipeline({
      indexName: "vector_index_document_embeddings",
      queryVector: dummyVector,
      topK: 5,
      numCandidates: 50,
      filter: {
        userId: userA,
        embeddingProfileId: testProfileId,
      },
    });

    const firstLookupIdx = pipeline.findIndex((s: any) => s.$lookup);
    const joinStages = pipeline.slice(firstLookupIdx);
    const results = await DocumentEmbedding.aggregate([
      { $match: { _id: emb._id } },
      ...joinStages,
    ]);

    assert.strictEqual(
      results.length,
      0,
      "Embedding with FAILED or non-active generation status must be eliminated"
    );

    await DocumentEmbedding.deleteOne({ _id: emb._id });
    await EmbeddingGeneration.deleteOne({ _id: embGenFailed._id });
    await DocumentChunk.deleteOne({ _id: chunk._id });
    await DocumentModel.deleteOne({ _id: doc._id });
  });
});
