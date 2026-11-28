import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";
import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { ChunkGeneration } from "../src/modules/document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../src/modules/document-chunks/chunk-generation.types.js";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";
import { EmbeddingGeneration } from "../src/modules/embeddings/embedding-generation.model.js";
import { EmbeddingGenerationStatus } from "../src/modules/embeddings/embedding-generation.types.js";
import { DocumentEmbedding } from "../src/modules/embeddings/document-embedding.model.js";
import { getDefaultEmbeddingProfile, sanitizeProfileKey } from "../src/modules/embeddings/embedding-profile.js";
import { ProcessingStatus, StorageProvider } from "../src/modules/documents/document.constants.js";
import { retrievalService } from "../src/modules/search/retrieval.service.js";
import { atlasVectorSearchService, buildVectorSearchPipeline } from "../src/modules/search/vector-search.service.js";
import { SearchError, type RawVectorSearchResult } from "../src/modules/search/search.types.js";

describe("Phase 4.5: Retrieval Service Unit & Integration Tests", () => {
  const testEmail = "retrieval-test@insightflow.io";
  let testUserId: Types.ObjectId;
  let testDocId: Types.ObjectId;
  let chunkGenId: string;
  let embGenId: string;
  let chunk1Id: Types.ObjectId;
  let chunk2Id: Types.ObjectId;

  const profile = getDefaultEmbeddingProfile();
  const profileKey = sanitizeProfileKey(profile.profileId);

  before(async () => {
    await connectTestDb();
    await cleanupTestData(testEmail);

    const user = await User.create({
      email: testEmail,
      passwordHash: "hashed_pass",
      fullName: "Retrieval User",
    });
    testUserId = user._id;

    chunkGenId = `chunk-gen-retrieval-${Date.now()}`;
    embGenId = `emb-gen-retrieval-${Date.now()}`;

    const doc = await DocumentModel.create({
      userId: testUserId,
      originalName: "master-services.pdf",
      displayName: "Master Services Agreement",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 4096,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "msa-key",
      storagePath: "msa-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGenId,
      activeEmbeddingGenerations: {
        [profileKey]: embGenId,
      },
    });
    testDocId = doc._id;

    await ChunkGeneration.create({
      generationId: chunkGenId,
      documentId: testDocId,
      userId: testUserId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 2,
      stagedChunkCount: 2,
      isMigration: false,
    });

    await EmbeddingGeneration.create({
      embeddingGenerationId: embGenId,
      userId: testUserId,
      documentId: testDocId,
      chunkGenerationId: chunkGenId,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: 1536,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 2,
      jobId: new Types.ObjectId(),
    });

    const chunk1 = await DocumentChunk.create({
      userId: testUserId,
      documentId: testDocId,
      generationId: chunkGenId,
      chunkIndex: 0,
      content: "Payment shall be made within thirty (30) days of invoice receipt.",
      pageStart: 2,
      pageEnd: 2,
      metadata: {
        section: "Article 4",
        heading: "Payment Terms",
      },
    });
    chunk1Id = chunk1._id;

    const chunk2 = await DocumentChunk.create({
      userId: testUserId,
      documentId: testDocId,
      generationId: chunkGenId,
      chunkIndex: 1,
      content: "Either party may terminate this agreement upon sixty (60) days notice.",
      pageStart: 5,
      pageEnd: 6,
      metadata: {
        section: "Article 8",
        heading: "Termination",
      },
    });
    chunk2Id = chunk2._id;
  });

  after(async () => {
    await cleanupTestData(testEmail);
    await disconnectTestDb();
  });

  test("1. Returns ranked, traceable source chunks with controlled aggregation fixture", async () => {
    // Stub vector searcher executeVectorSearch with controlled fixture
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async () => [
        {
          _id: new Types.ObjectId(),
          documentId: testDocId,
          chunkId: chunk1Id,
          chunkIndex: 0,
          chunkGenerationId: chunkGenId,
          embeddingGenerationId: embGenId,
          embeddingProfileId: profile.profileId,
          score: 0.891234,
          chunkDoc: {
            content: "Payment shall be made within thirty (30) days of invoice receipt.",
            pageStart: 2,
            pageEnd: 2,
            metadata: {
              section: "Article 4",
              heading: "Payment Terms",
            },
          },
          doc: {
            displayName: "Master Services Agreement",
            originalName: "master-services.pdf",
            isDeleted: false,
          },
        },
        {
          _id: new Types.ObjectId(),
          documentId: testDocId,
          chunkId: chunk2Id,
          chunkIndex: 1,
          chunkGenerationId: chunkGenId,
          embeddingGenerationId: embGenId,
          embeddingProfileId: profile.profileId,
          score: 0.654321,
          chunkDoc: {
            content: "Either party may terminate this agreement upon sixty (60) days notice.",
            pageStart: 5,
            pageEnd: 6,
            metadata: {
              section: "Article 8",
              heading: "Termination",
            },
          },
          doc: {
            displayName: "Master Services Agreement",
            originalName: "master-services.pdf",
            isDeleted: false,
          },
        },
      ];

      const response = await retrievalService.search(testUserId, {
        query: "What are the payment terms and invoice due dates?",
        documentIds: [testDocId.toString()],
        topK: 5,
      });

      assert.strictEqual(response.query, "What are the payment terms and invoice due dates?");
      assert.strictEqual(response.total, 2);
      assert.strictEqual(response.results.length, 2);

      const topResult = response.results[0];
      assert.strictEqual(topResult.chunkId, chunk1Id.toString());
      assert.strictEqual(topResult.documentId, testDocId.toString());
      assert.strictEqual(topResult.documentName, "Master Services Agreement");
      assert.strictEqual(topResult.chunkIndex, 0);
      assert.strictEqual(
        topResult.text,
        "Payment shall be made within thirty (30) days of invoice receipt."
      );
      assert.strictEqual(topResult.pageStart, 2);
      assert.strictEqual(topResult.pageEnd, 2);
      assert.strictEqual(topResult.section, "Article 4");
      assert.strictEqual(topResult.heading, "Payment Terms");
      assert.strictEqual(topResult.score, 0.8912);
      assert.strictEqual(topResult.chunkGenerationId, chunkGenId);
      assert.strictEqual(topResult.embeddingGenerationId, embGenId);
      assert.strictEqual(topResult.embeddingProfileId, profile.profileId);

      // Verify no leak of sensitive internal data
      assert.strictEqual((topResult as any).embedding, undefined);
      assert.strictEqual((topResult as any).inputHash, undefined);
      assert.strictEqual((topResult as any).storagePath, undefined);
      assert.strictEqual((topResult as any).storageKey, undefined);
      assert.strictEqual((topResult as any).leaseToken, undefined);
      assert.strictEqual((topResult as any).jobId, undefined);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("2. Enforces deterministic tie-breaking when similarity scores are equal", async () => {
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      // Return 3 items with identical scores in arbitrary order
      atlasVectorSearchService.executeVectorSearch = async () => [
        {
          _id: new Types.ObjectId(),
          documentId: testDocId,
          chunkId: chunk2Id,
          chunkIndex: 1,
          chunkGenerationId: chunkGenId,
          embeddingGenerationId: embGenId,
          embeddingProfileId: profile.profileId,
          score: 0.85,
          chunkDoc: { content: "Text chunk 1", pageStart: 5, pageEnd: 6 },
          doc: { displayName: "MSA", originalName: "msa.pdf", isDeleted: false },
        },
        {
          _id: new Types.ObjectId(),
          documentId: testDocId,
          chunkId: chunk1Id,
          chunkIndex: 0,
          chunkGenerationId: chunkGenId,
          embeddingGenerationId: embGenId,
          embeddingProfileId: profile.profileId,
          score: 0.85,
          chunkDoc: { content: "Text chunk 0", pageStart: 2, pageEnd: 2 },
          doc: { displayName: "MSA", originalName: "msa.pdf", isDeleted: false },
        },
      ];

      const response = await retrievalService.search(testUserId, {
        query: "Equal score test",
        documentIds: [testDocId.toString()],
      });

      assert.strictEqual(response.results.length, 2);
      // ChunkIndex 0 must stably precede ChunkIndex 1 when scores are equal!
      assert.strictEqual(response.results[0].chunkIndex, 0);
      assert.strictEqual(response.results[1].chunkIndex, 1);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("3. Safely returns empty results when user has no active documents without calling vector search", async () => {
    const freshUser = await User.create({
      email: "fresh-user@insightflow.io",
      passwordHash: "pass",
      fullName: "Fresh User",
    });

    let vectorSearchCalled = false;
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async () => {
        vectorSearchCalled = true;
        return [];
      };

      const response = await retrievalService.search(freshUser._id, {
        query: "What is anything?",
      });

      assert.strictEqual(response.results.length, 0);
      assert.strictEqual(response.total, 0);
      assert.strictEqual(vectorSearchCalled, false, "Vector search should not be called when user has no active embeddings");
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
      await User.deleteOne({ _id: freshUser._id });
    }
  });

  test("4. Validates topK and minScore boundaries server-side", async () => {
    // Invalid topK <= 0
    await assert.rejects(
      async () =>
        retrievalService.search(testUserId, {
          query: "Test",
          topK: 0,
        }),
      (err: unknown) =>
        err instanceof SearchError &&
        err.statusCode === 400 &&
        err.message.includes("topK must be a positive integer")
    );

    // Invalid topK > max
    await assert.rejects(
      async () =>
        retrievalService.search(testUserId, {
          query: "Test",
          topK: 999,
        }),
      (err: unknown) =>
        err instanceof SearchError &&
        err.statusCode === 400 &&
        err.message.includes("topK exceeds maximum permitted limit")
    );

    // Invalid minScore
    await assert.rejects(
      async () =>
        retrievalService.search(testUserId, {
          query: "Test",
          minScore: -0.5,
        }),
      (err: unknown) =>
        err instanceof SearchError &&
        err.statusCode === 400 &&
        err.message.includes("minScore must be a number between 0.0 and 1.0")
    );
  });

  test("5. Rejects a document with an inconsistent active-generation manifest at resolution time", async () => {
    const corruptedDoc = await DocumentModel.create({
      userId: testUserId,
      originalName: "manifest-inconsistent.pdf",
      displayName: "Inconsistent Manifest Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-incon-${Date.now()}`,
      storagePath: `p-incon-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "cg-incon-1",
      activeEmbeddingGenerations: {
        [profileKey]: "emb-gen-corrupted-pointer", // Points to nonexistent or conflicting generation
      },
    });

    await ChunkGeneration.create({
      generationId: "cg-incon-1",
      documentId: corruptedDoc._id,
      userId: testUserId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 1,
      stagedChunkCount: 1,
      isMigration: false,
    });

    // Embedding generation says "emb-gen-actual-active", but doc manifest says "emb-gen-corrupted-pointer"
    await EmbeddingGeneration.create({
      embeddingGenerationId: "emb-gen-actual-active",
      userId: testUserId,
      documentId: corruptedDoc._id,
      chunkGenerationId: "cg-incon-1",
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: 1536,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 1,
      jobId: new Types.ObjectId(),
    });

    await assert.rejects(
      async () =>
        retrievalService.search(testUserId, {
          query: "Test manifest inconsistency",
          documentIds: [corruptedDoc._id.toString()],
        }),
      (err: unknown) =>
        err instanceof SearchError &&
        err.statusCode === 422 &&
        err.message.includes("Active embedding generation mismatch")
    );
  });

  test("6. Generation cutover between resolution and aggregation: stale E1 results are eliminated", async () => {
    const cutoverDoc = await DocumentModel.create({
      userId: testUserId,
      originalName: "cutover-timing.pdf",
      displayName: "Cutover Timing Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-timing-${Date.now()}`,
      storagePath: `p-timing-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "cg-timing-1",
      activeEmbeddingGenerations: {
        [profileKey]: "emb-gen-timing-E1",
      },
    });

    await ChunkGeneration.create({
      generationId: "cg-timing-1",
      documentId: cutoverDoc._id,
      userId: testUserId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 1,
      stagedChunkCount: 1,
      isMigration: false,
    });

    // E1 is initially ACTIVE
    const embGen1 = await EmbeddingGeneration.create({
      embeddingGenerationId: "emb-gen-timing-E1",
      userId: testUserId,
      documentId: cutoverDoc._id,
      chunkGenerationId: "cg-timing-1",
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: 1536,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 1,
      jobId: new Types.ObjectId(),
    });

    const chunk = await DocumentChunk.create({
      userId: testUserId,
      documentId: cutoverDoc._id,
      generationId: "cg-timing-1",
      chunkIndex: 0,
      content: "Cutover timing test content",
    });

    await DocumentEmbedding.create({
      userId: testUserId,
      documentId: cutoverDoc._id,
      chunkGenerationId: "cg-timing-1",
      embeddingGenerationId: "emb-gen-timing-E1",
      chunkId: chunk._id,
      chunkIndex: 0,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: 1536,
      embedding: new Array(1536).fill(0.01),
      inputHash: "hash-timing-1",
    });

    // Simulate cutover happening right between resolution and vector search:
    // Before vector search executes, E1 status is updated to SUPERSEDED, and E2 becomes ACTIVE
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async (options) => {
        // Cutover occurs! E1 is superseded
        await EmbeddingGeneration.updateOne(
          { _id: embGen1._id },
          { $set: { status: EmbeddingGenerationStatus.SUPERSEDED, supersededAt: new Date() } }
        );
        await DocumentModel.updateOne(
          { _id: cutoverDoc._id },
          { $set: { [`activeEmbeddingGenerations.${profileKey}`]: "emb-gen-timing-E2" } }
        );

        // Execute authoritative aggregation pipeline stages against local MongoDB,
        // replacing Atlas-specific $vectorSearch with candidate filter match and score
        const pipeline = buildVectorSearchPipeline(options);
        const postSearchStages = pipeline.filter(
          (stage: any) => !stage.$vectorSearch && !stage.$set?.score
        );

        return DocumentEmbedding.aggregate<RawVectorSearchResult>([
          { $match: options.filter },
          { $set: { score: 0.95 } },
          ...postSearchStages,
        ]).exec();
      };

      const response = await retrievalService.search(testUserId, {
        query: "What about cutover timing?",
        documentIds: [cutoverDoc._id.toString()],
      });

      // Stale E1 results must be dropped by the database-level lookup on active embedding generation!
      assert.strictEqual(
        response.results.length,
        0,
        "Search must not return results from E1 after E2 has become the active embedding generation"
      );
      assert.strictEqual(response.total, 0);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("7. Rejects retrieval when embedding generation is active in collection but unreferenced in document manifest", async () => {
    const unrefDoc = await DocumentModel.create({
      userId: testUserId,
      originalName: "unref-manifest.pdf",
      displayName: "Unref Manifest Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `k-unref-${Date.now()}`,
      storagePath: `p-unref-${Date.now()}`,
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "cg-unref-1",
      activeEmbeddingGenerations: {}, // empty: profile key is not set
    });

    await ChunkGeneration.create({
      generationId: "cg-unref-1",
      documentId: unrefDoc._id,
      userId: testUserId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 1,
      stagedChunkCount: 1,
      isMigration: false,
    });

    await EmbeddingGeneration.create({
      embeddingGenerationId: "emb-gen-unref-active",
      userId: testUserId,
      documentId: unrefDoc._id,
      chunkGenerationId: "cg-unref-1",
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: 1536,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 1,
      jobId: new Types.ObjectId(),
    });

    await assert.rejects(
      async () =>
        retrievalService.search(testUserId, {
          query: "Unreferenced active manifest",
          documentIds: [unrefDoc._id.toString()],
        }),
      (err: unknown) =>
        err instanceof SearchError &&
        err.statusCode === 422 &&
        err.message.includes("Active embedding generation mismatch")
    );
  });
});
