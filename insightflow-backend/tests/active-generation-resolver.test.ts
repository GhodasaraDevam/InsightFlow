import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";
import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { ChunkGeneration } from "../src/modules/document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../src/modules/document-chunks/chunk-generation.types.js";
import { EmbeddingGeneration } from "../src/modules/embeddings/embedding-generation.model.js";
import { EmbeddingGenerationStatus } from "../src/modules/embeddings/embedding-generation.types.js";
import { getDefaultEmbeddingProfile, sanitizeProfileKey } from "../src/modules/embeddings/embedding-profile.js";
import { activeGenerationResolverService } from "../src/modules/search/active-generation-resolver.service.js";
import { ActiveGenerationResolutionError } from "../src/modules/search/search.types.js";
import { ProcessingStatus, StorageProvider } from "../src/modules/documents/document.constants.js";

describe("Phase 4.5: Active Generation Resolver Unit & Integration Tests", () => {
  const testEmailA = "resolver-user-a@insightflow.io";
  const testEmailB = "resolver-user-b@insightflow.io";

  let userAId: Types.ObjectId;
  let userBId: Types.ObjectId;

  const profile = getDefaultEmbeddingProfile();
  const profileKey = sanitizeProfileKey(profile.profileId);

  before(async () => {
    await connectTestDb();
    await cleanupTestData(testEmailA);
    await cleanupTestData(testEmailB);

    const userA = await User.create({
      email: testEmailA,
      passwordHash: "hashed_pass_a",
      fullName: "Resolver User A",
    });
    userAId = userA._id;

    const userB = await User.create({
      email: testEmailB,
      passwordHash: "hashed_pass_b",
      fullName: "Resolver User B",
    });
    userBId = userB._id;
  });

  after(async () => {
    await cleanupTestData(testEmailA);
    await cleanupTestData(testEmailB);
    await disconnectTestDb();
  });

  test("1. Rejects malformed document IDs with HTTP 400", async () => {
    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userAId,
          profile,
          documentIds: ["invalid-hex-id-1234"],
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 400 &&
        err.message.includes("Malformed document ID")
    );
  });

  test("2. Rejects request exceeding maximum allowed document filters with HTTP 400", async () => {
    const tooManyDocs = Array.from({ length: 51 }, () => new Types.ObjectId().toString());
    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userAId,
          profile,
          documentIds: tooManyDocs,
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 400 &&
        err.message.includes("Cannot search more than")
    );
  });

  test("3. Cross-user document privacy: requesting another user's document returns 404 without leaking existence", async () => {
    // Document owned by User B
    const docB = await DocumentModel.create({
      userId: userBId,
      originalName: "secret-b.pdf",
      displayName: "Secret B",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1024,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "key-b-1",
      storagePath: "path-b-1",
      processingStatus: ProcessingStatus.COMPLETED,
    });

    // User A attempts to search docB
    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userAId,
          profile,
          documentIds: [docB._id.toString()],
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 404 &&
        err.message.includes("One or more requested documents were not found or are not accessible")
    );
  });

  test("4. Ignores soft-deleted documents", async () => {
    const deletedDoc = await DocumentModel.create({
      userId: userAId,
      originalName: "deleted.pdf",
      displayName: "Deleted Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1024,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "del-key",
      storagePath: "del-path",
      processingStatus: ProcessingStatus.COMPLETED,
      isDeleted: true,
      deletedAt: new Date(),
    });

    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userAId,
          profile,
          documentIds: [deletedDoc._id.toString()],
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 404
    );
  });

  test("5. Missing active generation for explicitly requested document throws HTTP 422", async () => {
    const docWithoutEmbs = await DocumentModel.create({
      userId: userAId,
      originalName: "no-embeddings.pdf",
      displayName: "No Embeddings",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1024,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "no-emb-key",
      storagePath: "no-emb-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: "chunk-gen-123",
    });

    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userAId,
          profile,
          documentIds: [docWithoutEmbs._id.toString()],
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 422 &&
        err.message.includes("has no active embeddings")
    );
  });

  test("6. Resolves valid active generation for single document", async () => {
    const chunkGenId = `chunk-gen-${Date.now()}`;
    const embGenId = `emb-gen-${Date.now()}`;

    const doc = await DocumentModel.create({
      userId: userAId,
      originalName: "contract.pdf",
      displayName: "Contract Agreement",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 2048,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "contract-key",
      storagePath: "contract-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGenId,
      activeEmbeddingGenerations: {
        [profileKey]: embGenId,
      },
    });

    await ChunkGeneration.create({
      generationId: chunkGenId,
      documentId: doc._id,
      userId: userAId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 5,
      stagedChunkCount: 5,
      isMigration: false,
    });

    await EmbeddingGeneration.create({
      embeddingGenerationId: embGenId,
      userId: userAId,
      documentId: doc._id,
      chunkGenerationId: chunkGenId,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: profile.dimensions,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 5,
      jobId: new Types.ObjectId(),
    });

    const resolution = await activeGenerationResolverService.resolveActiveGenerations({
      userId: userAId,
      profile,
      documentIds: [doc._id.toString()],
    });

    assert.strictEqual(resolution.generations.length, 1);
    assert.strictEqual(resolution.activeEmbeddingGenerationIds.length, 1);
    assert.strictEqual(resolution.activeEmbeddingGenerationIds[0], embGenId);
    assert.strictEqual(resolution.generations[0]?.documentName, "Contract Agreement");
    assert.strictEqual(resolution.generations[0]?.chunkGenerationId, chunkGenId);
    assert.strictEqual(resolution.generations[0]?.dimensions, 1536);
  });

  test("7. Active versus superseded generations: rejects superseded generations", async () => {
    const chunkGenId = `chunk-gen-superseded-${Date.now()}`;
    const embGenId = `emb-gen-superseded-${Date.now()}`;

    const doc = await DocumentModel.create({
      userId: userAId,
      originalName: "superseded.pdf",
      displayName: "Superseded Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 2048,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "sup-key",
      storagePath: "sup-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGenId,
    });

    // Embedding generation is marked SUPERSEDED
    await EmbeddingGeneration.create({
      embeddingGenerationId: embGenId,
      userId: userAId,
      documentId: doc._id,
      chunkGenerationId: chunkGenId,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: profile.dimensions,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.SUPERSEDED,
      expectedChunkCount: 5,
      jobId: new Types.ObjectId(),
    });

    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userAId,
          profile,
          documentIds: [doc._id.toString()],
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 422
    );
  });

  test("8. Lineage mismatch: rejects when document activeChunkGenerationId does not match embedding generation", async () => {
    const oldChunkGenId = `chunk-gen-old-${Date.now()}`;
    const newChunkGenId = `chunk-gen-new-${Date.now()}`;
    const embGenId = `emb-gen-lineage-${Date.now()}`;

    const doc = await DocumentModel.create({
      userId: userAId,
      originalName: "lineage.pdf",
      displayName: "Lineage Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 2048,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "lin-key",
      storagePath: "lin-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: newChunkGenId, // document advanced to new chunk generation!
      activeEmbeddingGenerations: {
        [profileKey]: embGenId,
      },
    });

    // Chunk generation for old is ACTIVE
    await ChunkGeneration.create({
      generationId: oldChunkGenId,
      documentId: doc._id,
      userId: userAId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 5,
      stagedChunkCount: 5,
      isMigration: false,
    });

    // But embedding generation points to old chunk generation
    await EmbeddingGeneration.create({
      embeddingGenerationId: embGenId,
      userId: userAId,
      documentId: doc._id,
      chunkGenerationId: oldChunkGenId,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: profile.dimensions,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 5,
      jobId: new Types.ObjectId(),
    });

    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userAId,
          profile,
          documentIds: [doc._id.toString()],
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 422 &&
        err.message.includes("lineage mismatch")
    );
  });

  test("9. Dimension mismatch: rejects embedding generation with conflicting dimensions", async () => {
    const chunkGenId = `chunk-gen-dims-${Date.now()}`;
    const embGenId = `emb-gen-dims-${Date.now()}`;

    const doc = await DocumentModel.create({
      userId: userAId,
      originalName: "dims.pdf",
      displayName: "Dims Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 2048,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "dims-key",
      storagePath: "dims-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGenId,
      activeEmbeddingGenerations: {
        [profileKey]: embGenId,
      },
    });

    await ChunkGeneration.create({
      generationId: chunkGenId,
      documentId: doc._id,
      userId: userAId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 5,
      stagedChunkCount: 5,
      isMigration: false,
    });

    // Embedding generation has 3072 dimensions, but profile expects 1536
    await EmbeddingGeneration.create({
      embeddingGenerationId: embGenId,
      userId: userAId,
      documentId: doc._id,
      chunkGenerationId: chunkGenId,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: 3072,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 5,
      jobId: new Types.ObjectId(),
    });

    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userAId,
          profile,
          documentIds: [doc._id.toString()],
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 422 &&
        err.message.includes("dimension mismatch")
    );
  });

  test("10. Resolves multiple documents with different active generation IDs concurrently", async () => {
    const chunkGen1 = `chunk-gen-multi-1-${Date.now()}`;
    const embGen1 = `emb-gen-multi-1-${Date.now()}`;

    const doc1 = await DocumentModel.create({
      userId: userAId,
      originalName: "doc1.pdf",
      displayName: "Document 1",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1024,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "k1",
      storagePath: "p1",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGen1,
      activeEmbeddingGenerations: { [profileKey]: embGen1 },
    });

    await ChunkGeneration.create({
      generationId: chunkGen1,
      documentId: doc1._id,
      userId: userAId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 3,
      stagedChunkCount: 3,
      isMigration: false,
    });

    await EmbeddingGeneration.create({
      embeddingGenerationId: embGen1,
      userId: userAId,
      documentId: doc1._id,
      chunkGenerationId: chunkGen1,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: 1536,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 3,
      jobId: new Types.ObjectId(),
    });

    const chunkGen2 = `chunk-gen-multi-2-${Date.now()}`;
    const embGen2 = `emb-gen-multi-2-${Date.now()}`;

    const doc2 = await DocumentModel.create({
      userId: userAId,
      originalName: "doc2.pdf",
      displayName: "Document 2",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1024,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "k2",
      storagePath: "p2",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGen2,
      activeEmbeddingGenerations: { [profileKey]: embGen2 },
    });

    await ChunkGeneration.create({
      generationId: chunkGen2,
      documentId: doc2._id,
      userId: userAId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 4,
      stagedChunkCount: 4,
      isMigration: false,
    });

    await EmbeddingGeneration.create({
      embeddingGenerationId: embGen2,
      userId: userAId,
      documentId: doc2._id,
      chunkGenerationId: chunkGen2,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: 1536,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 4,
      jobId: new Types.ObjectId(),
    });

    const resolution = await activeGenerationResolverService.resolveActiveGenerations({
      userId: userAId,
      profile,
      documentIds: [doc1._id.toString(), doc2._id.toString()],
    });

    assert.strictEqual(resolution.generations.length, 2);
    assert.strictEqual(resolution.activeEmbeddingGenerationIds.length, 2);
    assert.ok(resolution.activeEmbeddingGenerationIds.includes(embGen1));
    assert.ok(resolution.activeEmbeddingGenerationIds.includes(embGen2));
    assert.strictEqual(resolution.documentMap.get(doc1._id.toString())?.name, "Document 1");
    assert.strictEqual(resolution.documentMap.get(doc2._id.toString())?.name, "Document 2");
  });

  test("11. Unfiltered search across all user documents resolves all active documents cleanly", async () => {
    const resolution = await activeGenerationResolverService.resolveActiveGenerations({
      userId: userAId,
      profile,
    });

    assert.ok(resolution.generations.length >= 2);
    assert.ok(resolution.activeEmbeddingGenerationIds.length >= 2);
    // User B's documents must not be in resolution
    for (const gen of resolution.generations) {
      assert.notStrictEqual(gen.documentName, "Secret B");
    }
  });

  test("12. Rejects profile whose dimensions do not match Atlas index dimensions (1536)", async () => {
    const profile3072 = {
      provider: "openai",
      model: "text-embedding-3-large",
      dimensions: 3072,
      version: "v1",
      profileId: "openai:text-embedding-3-large:3072:v1",
    };

    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userAId,
          profile: profile3072,
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 400 &&
        err.message.includes("dimension is 3072, but Atlas Vector Search index")
    );
  });

  test("13. Rejects unfiltered search when user has more than 50 documents, requiring explicit documentIds", async () => {
    // Create 51 dummy documents for user B
    const docs = Array.from({ length: 51 }, (_, i) => ({
      userId: userBId,
      originalName: `bulk-doc-${i}.pdf`,
      displayName: `Bulk Doc ${i}`,
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `bulk-k-${i}`,
      storagePath: `bulk-p-${i}`,
      processingStatus: ProcessingStatus.COMPLETED,
    }));
    await DocumentModel.insertMany(docs);

    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userBId,
          profile,
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 400 &&
        err.message.includes("exceeds the maximum multi-document search limit of 50")
    );
  });

  test("14. Rejects active embedding generation when document manifest does not reference it", async () => {
    const chunkGenId = `chunk-gen-unreferenced-${Date.now()}`;
    const embGenId = `emb-gen-unreferenced-${Date.now()}`;

    // Document has valid activeChunkGenerationId, but activeEmbeddingGenerations is EMPTY/missing this profile
    const doc = await DocumentModel.create({
      userId: userAId,
      originalName: "unreferenced.pdf",
      displayName: "Unreferenced Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 2048,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "unref-key",
      storagePath: "unref-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGenId,
      activeEmbeddingGenerations: {}, // empty manifest!
    });

    await ChunkGeneration.create({
      generationId: chunkGenId,
      documentId: doc._id,
      userId: userAId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 3,
      stagedChunkCount: 3,
      isMigration: false,
    });

    // Embedding generation is marked ACTIVE directly (e.g. out-of-band write or partial failure)
    await EmbeddingGeneration.create({
      embeddingGenerationId: embGenId,
      userId: userAId,
      documentId: doc._id,
      chunkGenerationId: chunkGenId,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: 1536,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 3,
      jobId: new Types.ObjectId(),
    });

    // Explicit document request: must reject with 422 mismatch
    await assert.rejects(
      async () =>
        activeGenerationResolverService.resolveActiveGenerations({
          userId: userAId,
          profile,
          documentIds: [doc._id.toString()],
        }),
      (err: unknown) =>
        err instanceof ActiveGenerationResolutionError &&
        err.statusCode === 422 &&
        err.message.includes("Active embedding generation mismatch") &&
        err.message.includes("document map records 'none'")
    );

    // Unfiltered request: must omit the unreferenced generation from resolution
    const unfilteredResolution = await activeGenerationResolverService.resolveActiveGenerations({
      userId: userAId,
      profile,
    });
    const found = unfilteredResolution.generations.find((g) => g.embeddingGenerationId === embGenId);
    assert.strictEqual(found, undefined);
  });
});
