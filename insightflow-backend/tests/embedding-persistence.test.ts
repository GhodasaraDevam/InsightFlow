import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose, { Types } from "mongoose";
import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";
import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { ProcessingJob } from "../src/modules/processing-jobs/processing-job.model.js";
import { JobType, JobStatus } from "../src/modules/processing-jobs/processing-job.constants.js";
import { ProcessingStatus, StorageProvider } from "../src/modules/documents/document.constants.js";
import { ChunkGeneration } from "../src/modules/document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../src/modules/document-chunks/chunk-generation.types.js";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";
import { EmbeddingGeneration } from "../src/modules/embeddings/embedding-generation.model.js";
import { EmbeddingGenerationStatus } from "../src/modules/embeddings/embedding-generation.types.js";
import { DocumentEmbedding } from "../src/modules/embeddings/document-embedding.model.js";
import { embeddingPersistenceService } from "../src/modules/embeddings/embedding-persistence.service.js";
import { getDefaultEmbeddingProfile } from "../src/modules/embeddings/embedding-profile.js";
import { generateDeterministicVector } from "../src/modules/embeddings/providers/mock-embedding.provider.js";
import { computeEmbeddingInputHash } from "../src/modules/embeddings/embedding-input-preparer.js";
import { WorkerLeaseLostError } from "../src/modules/document-chunks/chunk-persistence.errors.js";
import {
  EmbeddingStaleChunkGenerationError,
  EmbeddingLineageMismatchError,
  EmbeddingConflictError,
  EmbeddingCompletenessError,
  EmbeddingConfigurationError,
} from "../src/modules/embeddings/embedding.types.js";
import { chunkPersistenceService } from "../src/modules/document-chunks/chunk-persistence.service.js";
import { EmbeddingOutbox } from "../src/modules/embeddings/embedding-outbox.model.js";
import { EmbeddingOutboxStatus } from "../src/modules/embeddings/embedding-outbox.types.js";
import { embeddingOutboxService } from "../src/modules/embeddings/embedding-outbox.service.js";
import { jobQueueService } from "../src/queues/job-queue.service.js";
import { buildEmbeddingProfileId, sanitizeProfileKey } from "../src/modules/embeddings/embedding-profile.js";

describe("Phase 4.4: Embedding Persistence, Lease Fencing & Cutover Integration Tests", () => {
  const testEmail = "embedding-persistence-test@insightflow.io";
  let testUserId: Types.ObjectId;
  let testDocId: Types.ObjectId;
  let activeChunkGenId: string;
  let extractionId: Types.ObjectId;
  const extractionVersion = 1;
  const profile = getDefaultEmbeddingProfile();

  before(async () => {
    await connectTestDb();
    await cleanupTestData(testEmail);

    const user = await User.create({
      email: testEmail,
      passwordHash: "hashed_secret_1234",
      fullName: "Embedding Persistence User",
    });
    testUserId = user._id;
  });

  after(async () => {
    await cleanupTestData(testEmail);
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await EmbeddingOutbox.deleteMany({ userId: testUserId });
    await DocumentEmbedding.deleteMany({ userId: testUserId });
    await EmbeddingGeneration.deleteMany({ userId: testUserId });
    await DocumentChunk.deleteMany({ userId: testUserId });
    await ChunkGeneration.deleteMany({ userId: testUserId });
    await ProcessingJob.deleteMany({ userId: testUserId });
    await DocumentModel.deleteMany({ userId: testUserId });

    extractionId = new Types.ObjectId();
    activeChunkGenId = crypto.randomUUID();

    const doc = await DocumentModel.create({
      userId: testUserId,
      originalName: "vector-doc.pdf",
      displayName: "Vector Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1024,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "raw/vector-doc",
      storagePath: "https://res.cloudinary.com/test/raw/upload/v1/vector-doc.pdf",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: activeChunkGenId,
      activeExtractionVersion: extractionVersion,
      chunkCount: 3,
    });
    testDocId = doc._id;

    // Create active ChunkGeneration
    await ChunkGeneration.create({
      generationId: activeChunkGenId,
      userId: testUserId,
      documentId: testDocId,
      jobId: new Types.ObjectId(),
      extractionId,
      extractionVersion,
      chunkerVersion: "v1",
      expectedChunkCount: 3,
      stagedChunkCount: 3,
      status: ChunkGenerationStatus.ACTIVE,
      leaseToken: "chunk-lease-123",
      activatedAt: new Date(),
    });

    // Create 3 chunks
    for (let i = 0; i < 3; i++) {
      await DocumentChunk.create({
        userId: testUserId,
        documentId: testDocId,
        generationId: activeChunkGenId,
        chunkIndex: i,
        extractionId,
        extractionVersion,
        chunkerVersion: "v1",
        content: `Chunk content number ${i}`,
        characterCount: 22,
        pageStart: 1,
        pageEnd: 1,
        startOffset: i * 25,
        endOffset: i * 25 + 22,
        metadata: {
          payloadHash: `hash-${i}`,
        },
      });
    }
  });

  describe("1. Staging Generation Creation & Lineage Validation", () => {
    test("creates staging embedding generation pinned to active chunk generation", async () => {
      const jobId = new Types.ObjectId();
      const leaseToken = "lease-token-123";

      const gen = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId,
        leaseToken,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      assert.ok(gen.embeddingGenerationId);
      assert.strictEqual(gen.status, EmbeddingGenerationStatus.STAGING);
      assert.strictEqual(gen.stagedEmbeddingCount, 0);
      assert.strictEqual(gen.expectedChunkCount, 3);
      assert.strictEqual(gen.chunkGenerationId, activeChunkGenId);
      assert.strictEqual(gen.embeddingProfileId, profile.profileId);
    });

    test("rejects staging generation creation if target chunk generation is not ACTIVE", async () => {
      const jobId = new Types.ObjectId();
      await assert.rejects(
        async () => {
          await embeddingPersistenceService.createStagingGeneration({
            documentId: testDocId,
            userId: testUserId,
            jobId,
            leaseToken: "lease-123",
            chunkGenerationId: "non-existent-chunk-gen",
            extractionId,
            extractionVersion,
            expectedChunkCount: 3,
            profile,
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingStaleChunkGenerationError);
          return true;
        }
      );
    });

    test("rejects staging generation creation if tenant userId mismatches chunk generation", async () => {
      const differentUserId = new Types.ObjectId();
      await assert.rejects(
        async () => {
          await embeddingPersistenceService.createStagingGeneration({
            documentId: testDocId,
            userId: differentUserId,
            jobId: new Types.ObjectId(),
            leaseToken: "lease-123",
            chunkGenerationId: activeChunkGenId,
            extractionId,
            extractionVersion,
            expectedChunkCount: 3,
            profile,
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingLineageMismatchError);
          return true;
        }
      );
    });
  });

  describe("2. Transactional Batch Persistence & Lease Fencing", () => {
    test("persists embedding batch transactionally with lease fencing and updates staged count", async () => {
      const leaseToken = crypto.randomUUID();
      const job = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken,
        lockedBy: "test-worker",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingGen = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });

      const batchItems = [
        {
          chunkId: chunks[0]._id,
          chunkIndex: 0,
          inputHash: computeEmbeddingInputHash(chunks[0].content, profile.profileId),
          vector: generateDeterministicVector(chunks[0].content, profile.dimensions),
        },
        {
          chunkId: chunks[1]._id,
          chunkIndex: 1,
          inputHash: computeEmbeddingInputHash(chunks[1].content, profile.profileId),
          vector: generateDeterministicVector(chunks[1].content, profile.dimensions),
        },
      ];

      const res = await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items: batchItems,
      });

      assert.strictEqual(res.newlyPersisted, 2);
      assert.strictEqual(res.alreadyExisting, 0);
      assert.strictEqual(res.totalStaged, 2);

      const dbCount = await DocumentEmbedding.countDocuments({
        documentId: testDocId,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
      });
      assert.strictEqual(dbCount, 2);
    });

    test("idempotently retries identical batch write without inflating staged count", async () => {
      const leaseToken = crypto.randomUUID();
      const job = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken,
        lockedBy: "test-worker",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingGen = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });

      const batchItems = [
        {
          chunkId: chunks[0]._id,
          chunkIndex: 0,
          inputHash: computeEmbeddingInputHash(chunks[0].content, profile.profileId),
          vector: generateDeterministicVector(chunks[0].content, profile.dimensions),
        },
      ];

      // First write
      const r1 = await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items: batchItems,
      });
      assert.strictEqual(r1.newlyPersisted, 1);
      assert.strictEqual(r1.totalStaged, 1);

      // Retry identical write
      const r2 = await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items: batchItems,
      });
      assert.strictEqual(r2.newlyPersisted, 0);
      assert.strictEqual(r2.alreadyExisting, 1);
      assert.strictEqual(r2.totalStaged, 1); // Not inflated!

      const dbCount = await DocumentEmbedding.countDocuments({
        documentId: testDocId,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
      });
      assert.strictEqual(dbCount, 1);
    });

    test("rejects batch write if conflicting payload hash is detected for existing chunkIndex", async () => {
      const leaseToken = crypto.randomUUID();
      const job = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken,
        lockedBy: "test-worker",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingGen = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });

      // First write
      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items: [
          {
            chunkId: chunks[0]._id,
            chunkIndex: 0,
            inputHash: "hash-alpha",
            vector: generateDeterministicVector("content-a", profile.dimensions),
          },
        ],
      });

      // Conflicting write with different inputHash
      await assert.rejects(
        async () => {
          await embeddingPersistenceService.persistEmbeddingBatch({
            documentId: testDocId,
            userId: testUserId,
            jobId: job._id,
            leaseToken,
            embeddingGenerationId: stagingGen.embeddingGenerationId,
            chunkGenerationId: activeChunkGenId,
            profile,
            items: [
              {
                chunkId: chunks[0]._id,
                chunkIndex: 0,
                inputHash: "hash-beta-conflict",
                vector: generateDeterministicVector("content-b", profile.dimensions),
              },
            ],
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingConflictError);
          return true;
        }
      );
    });

    test("rejects batch persistence if worker leaseToken changed or expired", async () => {
      const leaseToken = crypto.randomUUID();
      const job = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken,
        lockedBy: "test-worker",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingGen = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });

      // 1. Wrong lease token
      await assert.rejects(
        async () => {
          await embeddingPersistenceService.persistEmbeddingBatch({
            documentId: testDocId,
            userId: testUserId,
            jobId: job._id,
            leaseToken: "stale-lease-token",
            embeddingGenerationId: stagingGen.embeddingGenerationId,
            chunkGenerationId: activeChunkGenId,
            profile,
            items: [
              {
                chunkId: chunks[0]._id,
                chunkIndex: 0,
                inputHash: "hash-0",
                vector: generateDeterministicVector("0", profile.dimensions),
              },
            ],
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          return true;
        }
      );

      // 2. Expired lease
      await ProcessingJob.updateOne(
        { _id: job._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );

      await assert.rejects(
        async () => {
          await embeddingPersistenceService.persistEmbeddingBatch({
            documentId: testDocId,
            userId: testUserId,
            jobId: job._id,
            leaseToken,
            embeddingGenerationId: stagingGen.embeddingGenerationId,
            chunkGenerationId: activeChunkGenId,
            profile,
            items: [
              {
                chunkId: chunks[0]._id,
                chunkIndex: 0,
                inputHash: "hash-0",
                vector: generateDeterministicVector("0", profile.dimensions),
              },
            ],
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          return true;
        }
      );
    });
  });

  describe("3. Completeness Verification & Cutover", () => {
    test("verifies completeness and executes cutover promoting staging to active", async () => {
      const leaseToken = crypto.randomUUID();
      const job = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken,
        lockedBy: "test-worker",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingGen = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });

      // Persist all 3 chunks
      const allItems = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profile.profileId),
        vector: generateDeterministicVector(c.content, profile.dimensions),
      }));

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items: allItems,
      });

      // Completeness check
      const completeness = await embeddingPersistenceService.verifyEmbeddingCompleteness({
        documentId: testDocId,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
        expectedChunkCount: 3,
        chunkGenerationId: activeChunkGenId,
        profile,
      });
      assert.strictEqual(completeness.isValid, true);
      assert.strictEqual(completeness.verifiedCount, 3);

      // Cutover
      const cutoverRes = await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile,
      });

      assert.strictEqual(cutoverRes.activeGenerationId, stagingGen.embeddingGenerationId);

      // Verify active generation in DB
      const activeGen = await EmbeddingGeneration.findOne({
        embeddingGenerationId: stagingGen.embeddingGenerationId,
      });
      assert.strictEqual(activeGen?.status, EmbeddingGenerationStatus.ACTIVE);
      assert.ok(activeGen?.activatedAt);

      // Verify Document pointer
      const updatedDoc = await DocumentModel.findById(testDocId);
      assert.strictEqual(updatedDoc?.embeddingStatus, "completed");
      assert.strictEqual(updatedDoc?.activeEmbeddingGenerationId, stagingGen.embeddingGenerationId);
    });

    test("supersedes prior active generation when new generation cuts over under partial unique index", async () => {
      const leaseToken1 = crypto.randomUUID();
      const job1 = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseToken1,
        lockedBy: "worker-1",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      // 1. First generation cutover
      const gen1 = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });
      const items = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profile.profileId),
        vector: generateDeterministicVector(c.content, profile.dimensions),
      }));

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        embeddingGenerationId: gen1.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        embeddingGenerationId: gen1.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile,
      });

      // 2. Second generation for same document and profile
      const leaseToken2 = crypto.randomUUID();
      const job2 = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseToken2,
        lockedBy: "worker-2",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const gen2 = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job2._id,
        leaseToken: leaseToken2,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job2._id,
        leaseToken: leaseToken2,
        embeddingGenerationId: gen2.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      // Cutover second generation
      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: job2._id,
        leaseToken: leaseToken2,
        embeddingGenerationId: gen2.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile,
      });

      // Verify gen1 is SUPERSEDED and gen2 is ACTIVE
      const reloadedGen1 = await EmbeddingGeneration.findOne({ embeddingGenerationId: gen1.embeddingGenerationId });
      const reloadedGen2 = await EmbeddingGeneration.findOne({ embeddingGenerationId: gen2.embeddingGenerationId });

      assert.strictEqual(reloadedGen1?.status, EmbeddingGenerationStatus.SUPERSEDED);
      assert.ok(reloadedGen1?.supersededAt);
      assert.strictEqual(reloadedGen2?.status, EmbeddingGenerationStatus.ACTIVE);
      assert.ok(reloadedGen2?.activatedAt);

      // Verify exactly ONE active generation exists in MongoDB
      const activeCount = await EmbeddingGeneration.countDocuments({
        documentId: testDocId,
        embeddingProfileId: profile.profileId,
        status: EmbeddingGenerationStatus.ACTIVE,
      });
      assert.strictEqual(activeCount, 1);
    });

    test("fast-path recovery checkAlreadyCompletedGeneration detects when cutover already committed", async () => {
      const leaseToken = crypto.randomUUID();
      const job = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken,
        lockedBy: "test-worker",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingGen = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });
      const items = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profile.profileId),
        vector: generateDeterministicVector(c.content, profile.dimensions),
      }));

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile,
      });

      // Crash recovery fast-path check
      const recoveryCheck = await embeddingPersistenceService.checkAlreadyCompletedGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        chunkGenerationId: activeChunkGenId,
        profile,
        expectedChunkCount: 3,
      });

      assert.strictEqual(recoveryCheck.isCompleted, true);
      assert.strictEqual(recoveryCheck.activeGenerationId, stagingGen.embeddingGenerationId);
      assert.strictEqual(recoveryCheck.embeddingCount, 3);
    });

    test("aborted cutover via transaction failure leaves previous active generation and document manifest completely intact", async () => {
      // 1. Establish Gen 1 as active
      const leaseToken1 = crypto.randomUUID();
      const job1 = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseToken1,
        lockedBy: "worker-abort-1",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const gen1 = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });
      const items = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profile.profileId),
        vector: generateDeterministicVector(c.content, profile.dimensions),
      }));

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        embeddingGenerationId: gen1.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        embeddingGenerationId: gen1.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile,
      });

      // Confirm Gen 1 is ACTIVE and doc manifest points to Gen 1
      const profileKey = sanitizeProfileKey(profile.profileId);
      let docBefore = await DocumentModel.findById(testDocId);
      const manifestBefore = docBefore?.activeEmbeddingGenerations as any;
      const keyValBefore = typeof manifestBefore?.get === "function" ? manifestBefore.get(profileKey) : manifestBefore?.[profileKey];
      assert.strictEqual(keyValBefore, gen1.embeddingGenerationId);

      // 2. Prepare Gen 2 in STAGING
      const leaseToken2 = crypto.randomUUID();
      const job2 = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseToken2,
        lockedBy: "worker-abort-2",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const gen2 = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job2._id,
        leaseToken: leaseToken2,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job2._id,
        leaseToken: leaseToken2,
        embeddingGenerationId: gen2.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      // 3. Attempt cutover with simulated pre-commit abort
      await assert.rejects(
        async () => {
          await embeddingPersistenceService.executeCutover({
            documentId: testDocId,
            userId: testUserId,
            jobId: job2._id,
            leaseToken: leaseToken2,
            embeddingGenerationId: gen2.embeddingGenerationId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
            _testHookBeforeCommit: async () => {
              throw new Error("Simulated network drop / fatal crash before transaction commit");
            },
          });
        },
        (err: any) => err.message.includes("Simulated network drop")
      );

      // 4. Assert atomicity: Gen 1 remains ACTIVE, Gen 2 remains STAGING
      const gen1After = await EmbeddingGeneration.findOne({ embeddingGenerationId: gen1.embeddingGenerationId });
      const gen2After = await EmbeddingGeneration.findOne({ embeddingGenerationId: gen2.embeddingGenerationId });

      assert.strictEqual(gen1After?.status, EmbeddingGenerationStatus.ACTIVE);
      assert.strictEqual(gen1After?.supersededAt, undefined);

      assert.strictEqual(gen2After?.status, EmbeddingGenerationStatus.STAGING);
      assert.strictEqual(gen2After?.activatedAt, undefined);

      // Document manifest must NOT be partially updated
      const docAfter = await DocumentModel.findById(testDocId);
      const manifestAfter = docAfter?.activeEmbeddingGenerations as any;
      const keyValAfter = typeof manifestAfter?.get === "function" ? manifestAfter.get(profileKey) : manifestAfter?.[profileKey];
      assert.strictEqual(keyValAfter, gen1.embeddingGenerationId);
      assert.strictEqual(docAfter?.activeEmbeddingGenerationId, gen1.embeddingGenerationId);

      // Exactly ONE active generation exists (partial unique index invariant intact)
      const activeCount = await EmbeddingGeneration.countDocuments({
        documentId: testDocId,
        embeddingProfileId: profile.profileId,
        status: EmbeddingGenerationStatus.ACTIVE,
      });
      assert.strictEqual(activeCount, 1);
    });

    test("Document update matching zero documents: cutover aborts, old generation remains ACTIVE, new generation remains STAGING, manifest remains unchanged", async () => {
      const leaseToken1 = crypto.randomUUID();
      const job1 = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseToken1,
        lockedBy: "worker-doczero-1",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const gen1 = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });
      const items = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profile.profileId),
        vector: generateDeterministicVector(c.content, profile.dimensions),
      }));

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        embeddingGenerationId: gen1.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        embeddingGenerationId: gen1.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile,
      });

      // Prepare Gen 2
      const leaseToken2 = crypto.randomUUID();
      const job2 = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseToken2,
        lockedBy: "worker-doczero-2",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const gen2 = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job2._id,
        leaseToken: leaseToken2,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job2._id,
        leaseToken: leaseToken2,
        embeddingGenerationId: gen2.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      const profileKey = sanitizeProfileKey(profile.profileId);

      // Execute Cutover with hook causing DocumentModel.updateOne to match 0 documents via CAS
      await assert.rejects(
        async () => {
          await embeddingPersistenceService.executeCutover({
            documentId: testDocId,
            userId: testUserId,
            jobId: job2._id,
            leaseToken: leaseToken2,
            embeddingGenerationId: gen2.embeddingGenerationId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
            _testHookBeforeDocumentUpdate: async (session) => {
              // Mutate the document manifest inside the session so CAS fails with matchedCount: 0
              await DocumentModel.updateOne(
                { _id: testDocId },
                { $set: { [`activeEmbeddingGenerations.${profileKey}`]: "interfering-gen-id" } }
              ).session(session!);
            },
          });
        },
        (err: any) => err.message.includes("Failed to update document manifest")
      );

      // Verify atomicity rollback:
      // Old Gen 1 remains ACTIVE
      const gen1After = await EmbeddingGeneration.findOne({ embeddingGenerationId: gen1.embeddingGenerationId });
      assert.strictEqual(gen1After?.status, EmbeddingGenerationStatus.ACTIVE);
      assert.strictEqual(gen1After?.supersededAt, undefined);

      // New Gen 2 remains STAGING
      const gen2After = await EmbeddingGeneration.findOne({ embeddingGenerationId: gen2.embeddingGenerationId });
      assert.strictEqual(gen2After?.status, EmbeddingGenerationStatus.STAGING);
      assert.strictEqual(gen2After?.activatedAt, undefined);

      // Document manifest STILL records Gen 1, NOT Gen 2
      const docAfter = await DocumentModel.findById(testDocId);
      const manifestAfter = docAfter?.activeEmbeddingGenerations as any;
      const keyValAfter = typeof manifestAfter?.get === "function" ? manifestAfter.get(profileKey) : manifestAfter?.[profileKey];
      assert.strictEqual(keyValAfter, gen1.embeddingGenerationId);
    });

    test("Generation activation matching zero documents: transaction aborts", async () => {
      const leaseToken = crypto.randomUUID();
      const job = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken,
        lockedBy: "worker-actzero",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingGen = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });
      const items = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profile.profileId),
        vector: generateDeterministicVector(c.content, profile.dimensions),
      }));

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        embeddingGenerationId: stagingGen.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      // Hook modifies the chunkGenerationId inside the session so activation scoped query matches 0 documents
      await assert.rejects(
        async () => {
          await embeddingPersistenceService.executeCutover({
            documentId: testDocId,
            userId: testUserId,
            jobId: job._id,
            leaseToken,
            embeddingGenerationId: stagingGen.embeddingGenerationId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
            _testHookBeforeActivation: async (session) => {
              await EmbeddingGeneration.updateOne(
                { embeddingGenerationId: stagingGen.embeddingGenerationId },
                { $set: { chunkGenerationId: "cg-different-scoped-chunk-id" } }
              ).session(session!);
            },
          });
        },
        (err: any) => err.message.includes("Failed to activate embedding generation")
      );

      // Verify transaction aborted and manifest was not updated to this generation
      const doc = await DocumentModel.findById(testDocId);
      const profileKey = sanitizeProfileKey(profile.profileId);
      const manifest = doc?.activeEmbeddingGenerations as any;
      const keyVal = typeof manifest?.get === "function" ? manifest.get(profileKey) : manifest?.[profileKey];
      assert.notStrictEqual(keyVal, stagingGen.embeddingGenerationId);
    });

    test("Concurrent cutovers for the same profile: at most one generation wins and the manifest agrees with the winner", async () => {
      // Establish baseline Gen 1
      const leaseToken1 = crypto.randomUUID();
      const job1 = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseToken1,
        lockedBy: "worker-same-1",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const gen1 = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });
      const items = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profile.profileId),
        vector: generateDeterministicVector(c.content, profile.dimensions),
      }));

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        embeddingGenerationId: gen1.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: job1._id,
        leaseToken: leaseToken1,
        embeddingGenerationId: gen1.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile,
      });

      // Stage Gen 2A (Worker A)
      const leaseTokenA = crypto.randomUUID();
      const jobA = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseTokenA,
        lockedBy: "worker-same-a",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const gen2A = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA._id,
        leaseToken: leaseTokenA,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA._id,
        leaseToken: leaseTokenA,
        embeddingGenerationId: gen2A.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      // Stage Gen 2B (Worker B)
      const leaseTokenB = crypto.randomUUID();
      const jobB = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseTokenB,
        lockedBy: "worker-same-b",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const gen2B = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobB._id,
        leaseToken: leaseTokenB,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobB._id,
        leaseToken: leaseTokenB,
        embeddingGenerationId: gen2B.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile,
        items,
      });

      // Worker A and Worker B both staged based on gen1 as expected previous active generation
      // Worker A completes cutover successfully
      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA._id,
        leaseToken: leaseTokenA,
        embeddingGenerationId: gen2A.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile,
        expectedPreviousGenerationId: gen1.embeddingGenerationId,
      });

      // Worker B attempts cutover with its stale baseline (expected gen1)
      await assert.rejects(
        async () => {
          await embeddingPersistenceService.executeCutover({
            documentId: testDocId,
            userId: testUserId,
            jobId: jobB._id,
            leaseToken: leaseTokenB,
            embeddingGenerationId: gen2B.embeddingGenerationId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
            expectedPreviousGenerationId: gen1.embeddingGenerationId, // Stale! Gen 2A already won!
          });
        },
        (err: any) =>
          err.message.includes("Failed to update document manifest") &&
          err.message.includes("compare-and-set conflict")
      );

      // Verify: Worker A won! Manifest agrees with Winner (Gen 2A)!
      const profileKey = sanitizeProfileKey(profile.profileId);
      const doc = await DocumentModel.findById(testDocId);
      const manifest = doc?.activeEmbeddingGenerations as any;
      const keyVal = typeof manifest?.get === "function" ? manifest.get(profileKey) : manifest?.[profileKey];

      assert.strictEqual(keyVal, gen2A.embeddingGenerationId);

      const gen2AReload = await EmbeddingGeneration.findOne({ embeddingGenerationId: gen2A.embeddingGenerationId });
      const gen2BReload = await EmbeddingGeneration.findOne({ embeddingGenerationId: gen2B.embeddingGenerationId });

      assert.strictEqual(gen2AReload?.status, EmbeddingGenerationStatus.ACTIVE);
      assert.strictEqual(gen2BReload?.status, EmbeddingGenerationStatus.STAGING);

      // Exactly ONE generation is ACTIVE for this profile
      const activeCount = await EmbeddingGeneration.countDocuments({
        documentId: testDocId,
        embeddingProfileId: profile.profileId,
        status: EmbeddingGenerationStatus.ACTIVE,
      });
      assert.strictEqual(activeCount, 1);
    });
  });

  describe("4. Multiple Active Profiles Coexistence & Independent Cutover", () => {
    test("supports two profiles active simultaneously, replacing one without affecting the other", async () => {
      const profileA = profile; // 1536-dim small
      const profileB = {
        provider: "mock",
        model: "text-embedding-3-large",
        dimensions: 3072,
        version: "v1",
        profileId: buildEmbeddingProfileId("mock", "text-embedding-3-large", 3072, "v1"),
      };

      const leaseTokenA = crypto.randomUUID();
      const jobA = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseTokenA,
        lockedBy: "worker-a",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingGenA = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA._id,
        leaseToken: leaseTokenA,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile: profileA,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });
      const itemsA = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profileA.profileId),
        vector: generateDeterministicVector(c.content, profileA.dimensions),
      }));

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA._id,
        leaseToken: leaseTokenA,
        embeddingGenerationId: stagingGenA.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile: profileA,
        items: itemsA,
      });

      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA._id,
        leaseToken: leaseTokenA,
        embeddingGenerationId: stagingGenA.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile: profileA,
      });

      // Now stage and cutover Profile B
      const leaseTokenB = crypto.randomUUID();
      const jobB = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseTokenB,
        lockedBy: "worker-b",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingGenB = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobB._id,
        leaseToken: leaseTokenB,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile: profileB,
      });

      const itemsB = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profileB.profileId),
        vector: generateDeterministicVector(c.content, profileB.dimensions),
      }));

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobB._id,
        leaseToken: leaseTokenB,
        embeddingGenerationId: stagingGenB.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile: profileB,
        items: itemsB,
      });

      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobB._id,
        leaseToken: leaseTokenB,
        embeddingGenerationId: stagingGenB.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile: profileB,
      });

      // 1. Verify BOTH generations are active simultaneously
      const activeA = await embeddingPersistenceService.getActiveGeneration({
        documentId: testDocId,
        userId: testUserId,
        embeddingProfileId: profileA.profileId,
      });
      const activeB = await embeddingPersistenceService.getActiveGeneration({
        documentId: testDocId,
        userId: testUserId,
        embeddingProfileId: profileB.profileId,
      });

      assert.ok(activeA);
      assert.ok(activeB);
      assert.strictEqual(activeA.embeddingGenerationId, stagingGenA.embeddingGenerationId);
      assert.strictEqual(activeB.embeddingGenerationId, stagingGenB.embeddingGenerationId);
      assert.strictEqual(activeA.status, EmbeddingGenerationStatus.ACTIVE);
      assert.strictEqual(activeB.status, EmbeddingGenerationStatus.ACTIVE);

      // Verify DocumentModel tracks both profiles
      const doc = await DocumentModel.findById(testDocId);
      assert.ok(doc?.activeEmbeddingGenerations);
      const keyA = sanitizeProfileKey(profileA.profileId);
      const keyB = sanitizeProfileKey(profileB.profileId);
      const genMap = doc.activeEmbeddingGenerations as any;
      const valA = typeof genMap.get === "function" ? genMap.get(keyA) : genMap[keyA];
      const valB = typeof genMap.get === "function" ? genMap.get(keyB) : genMap[keyB];
      assert.strictEqual(valA, stagingGenA.embeddingGenerationId);
      assert.strictEqual(valB, stagingGenB.embeddingGenerationId);

      // 2. Now replace Profile A with a new generation for Profile A
      const leaseTokenA2 = crypto.randomUUID();
      const jobA2 = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseTokenA2,
        lockedBy: "worker-a2",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingGenA2 = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA2._id,
        leaseToken: leaseTokenA2,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile: profileA,
      });

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA2._id,
        leaseToken: leaseTokenA2,
        embeddingGenerationId: stagingGenA2.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile: profileA,
        items: itemsA,
      });

      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA2._id,
        leaseToken: leaseTokenA2,
        embeddingGenerationId: stagingGenA2.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile: profileA,
      });

      // Verify Profile A generation 1 is SUPERSEDED and generation 2 is ACTIVE
      const oldGenA = await EmbeddingGeneration.findOne({ embeddingGenerationId: stagingGenA.embeddingGenerationId });
      const newGenA = await EmbeddingGeneration.findOne({ embeddingGenerationId: stagingGenA2.embeddingGenerationId });
      assert.strictEqual(oldGenA?.status, EmbeddingGenerationStatus.SUPERSEDED);
      assert.strictEqual(newGenA?.status, EmbeddingGenerationStatus.ACTIVE);

      // Verify Profile B generation was completely untouched and remains ACTIVE
      const currentGenB = await EmbeddingGeneration.findOne({ embeddingGenerationId: stagingGenB.embeddingGenerationId });
      assert.strictEqual(currentGenB?.status, EmbeddingGenerationStatus.ACTIVE);

      // 3. Independent listing & recovery
      const allActive = await embeddingPersistenceService.listActiveGenerations({
        documentId: testDocId,
        userId: testUserId,
      });
      assert.strictEqual(allActive.length, 2);
    });

    test("enforces immutable profile on resume: rejects staging with altered profile", async () => {
      const leaseToken = crypto.randomUUID();
      const job = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken,
        lockedBy: "worker-test",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      // Stage with Profile A
      await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile,
      });

      // Attempt to resume with an altered profile (3072 dims)
      const alteredProfile = {
        provider: "mock",
        model: "text-embedding-3-large",
        dimensions: 3072,
        version: "v1",
        profileId: buildEmbeddingProfileId("mock", "text-embedding-3-large", 3072, "v1"),
      };

      await assert.rejects(
        () =>
          embeddingPersistenceService.createStagingGeneration({
            documentId: testDocId,
            userId: testUserId,
            jobId: job._id,
            leaseToken,
            chunkGenerationId: activeChunkGenId,
            extractionId,
            extractionVersion,
            expectedChunkCount: 3,
            profile: alteredProfile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingConfigurationError);
          assert.match(err.message, /immutable profile/);
          return true;
        }
      );
    });

    test("interleaved profile activations do not overwrite another profile's manifest entry", async () => {
      const profileA = profile;
      const profileB = {
        provider: "mock",
        model: "text-embedding-3-large",
        dimensions: 3072,
        version: "v1",
        profileId: buildEmbeddingProfileId("mock", "text-embedding-3-large", 3072, "v1"),
      };

      const leaseA = crypto.randomUUID();
      const jobA = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseA,
        lockedBy: "worker-interleaved-a",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingA = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA._id,
        leaseToken: leaseA,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile: profileA,
      });

      const leaseB = crypto.randomUUID();
      const jobB = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.PROCESSING,
        leaseToken: leaseB,
        lockedBy: "worker-interleaved-b",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const stagingB = await embeddingPersistenceService.createStagingGeneration({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobB._id,
        leaseToken: leaseB,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        expectedChunkCount: 3,
        profile: profileB,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });
      const itemsA = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profileA.profileId),
        vector: generateDeterministicVector(c.content, profileA.dimensions),
      }));
      const itemsB = chunks.map((c) => ({
        chunkId: c._id,
        chunkIndex: c.chunkIndex,
        inputHash: computeEmbeddingInputHash(c.content, profileB.profileId),
        vector: generateDeterministicVector(c.content, profileB.dimensions),
      }));

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA._id,
        leaseToken: leaseA,
        embeddingGenerationId: stagingA.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile: profileA,
        items: itemsA,
      });

      await embeddingPersistenceService.persistEmbeddingBatch({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobB._id,
        leaseToken: leaseB,
        embeddingGenerationId: stagingB.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        profile: profileB,
        items: itemsB,
      });

      // Execute cutover for A first, then B
      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobA._id,
        leaseToken: leaseA,
        embeddingGenerationId: stagingA.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile: profileA,
      });

      await embeddingPersistenceService.executeCutover({
        documentId: testDocId,
        userId: testUserId,
        jobId: jobB._id,
        leaseToken: leaseB,
        embeddingGenerationId: stagingB.embeddingGenerationId,
        chunkGenerationId: activeChunkGenId,
        expectedChunkCount: 3,
        profile: profileB,
      });

      // Assert DocumentModel retains both in activeEmbeddingGenerations
      const updatedDoc = await DocumentModel.findById(testDocId);
      assert.ok(updatedDoc?.activeEmbeddingGenerations);
      const keyA = sanitizeProfileKey(profileA.profileId);
      const keyB = sanitizeProfileKey(profileB.profileId);
      const genMap = updatedDoc.activeEmbeddingGenerations as any;
      const valA = typeof genMap.get === "function" ? genMap.get(keyA) : genMap[keyA];
      const valB = typeof genMap.get === "function" ? genMap.get(keyB) : genMap[keyB];

      assert.strictEqual(valA, stagingA.embeddingGenerationId);
      assert.strictEqual(valB, stagingB.embeddingGenerationId);

      // Verify both are ACTIVE in authoritative collection
      const activeGenA = await embeddingPersistenceService.getActiveGeneration({
        documentId: testDocId,
        userId: testUserId,
        embeddingProfileId: profileA.profileId,
      });
      const activeGenB = await embeddingPersistenceService.getActiveGeneration({
        documentId: testDocId,
        userId: testUserId,
        embeddingProfileId: profileB.profileId,
      });

      assert.ok(activeGenA);
      assert.ok(activeGenB);
      assert.strictEqual(activeGenA.status, EmbeddingGenerationStatus.ACTIVE);
      assert.strictEqual(activeGenB.status, EmbeddingGenerationStatus.ACTIVE);
    });
  });

  describe("5. Strengthened Completeness & Integrity Verification (Scenarios 1 through 10)", () => {
    let testStagingGenId: string;
    let testChunks: any[];

    beforeEach(async () => {
      testStagingGenId = crypto.randomUUID();
      testChunks = await DocumentChunk.find({ documentId: testDocId, generationId: activeChunkGenId }).sort({ chunkIndex: 1 });

      await EmbeddingGeneration.create({
        embeddingGenerationId: testStagingGenId,
        userId: testUserId,
        documentId: testDocId,
        chunkGenerationId: activeChunkGenId,
        extractionId,
        extractionVersion,
        embeddingProfileId: profile.profileId,
        provider: profile.provider,
        model: profile.model,
        dimensions: profile.dimensions,
        profileVersion: profile.version,
        jobId: new Types.ObjectId(),
        expectedChunkCount: 3,
        stagedEmbeddingCount: 3,
        status: EmbeddingGenerationStatus.STAGING,
        leaseToken: "test-lease",
      });

      // Seed 3 valid embedding records
      for (const c of testChunks) {
        await DocumentEmbedding.create({
          userId: testUserId,
          documentId: testDocId,
          chunkGenerationId: activeChunkGenId,
          embeddingGenerationId: testStagingGenId,
          chunkId: c._id,
          chunkIndex: c.chunkIndex,
          embeddingProfileId: profile.profileId,
          provider: profile.provider,
          model: profile.model,
          dimensions: profile.dimensions,
          embedding: generateDeterministicVector(c.content, profile.dimensions),
          inputHash: computeEmbeddingInputHash(c.content, profile.profileId),
        });
      }
    });

    test("Scenario 1: Correct count but wrong source chunkId is rejected", async () => {
      await DocumentEmbedding.updateOne(
        { embeddingGenerationId: testStagingGenId, chunkIndex: 1 },
        { $set: { chunkId: new Types.ObjectId() } }
      );

      await assert.rejects(
        () =>
          embeddingPersistenceService.verifyEmbeddingCompleteness({
            documentId: testDocId,
            userId: testUserId,
            embeddingGenerationId: testStagingGenId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingCompletenessError);
          assert.match(err.message, /source chunkId mismatch/);
          return true;
        }
      );
    });

    test("Scenario 2: Correct count but wrong chunk generation ID is rejected", async () => {
      await DocumentEmbedding.updateOne(
        { embeddingGenerationId: testStagingGenId, chunkIndex: 0 },
        { $set: { chunkGenerationId: "corrupt_gen_id" } }
      );

      await assert.rejects(
        () =>
          embeddingPersistenceService.verifyEmbeddingCompleteness({
            documentId: testDocId,
            userId: testUserId,
            embeddingGenerationId: testStagingGenId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingCompletenessError);
          assert.match(err.message, /chunkGenerationId mismatch/);
          return true;
        }
      );
    });

    test("Scenario 3: Wrong embedding profile identity is rejected", async () => {
      await DocumentEmbedding.updateOne(
        { embeddingGenerationId: testStagingGenId, chunkIndex: 2 },
        { $set: { embeddingProfileId: "corrupt:profile:1536:v1" } }
      );

      await assert.rejects(
        () =>
          embeddingPersistenceService.verifyEmbeddingCompleteness({
            documentId: testDocId,
            userId: testUserId,
            embeddingGenerationId: testStagingGenId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingCompletenessError);
          assert.match(err.message, /profile mismatch/);
          return true;
        }
      );
    });

    test("Scenario 4: Wrong model/dimension metadata is rejected", async () => {
      await DocumentEmbedding.updateOne(
        { embeddingGenerationId: testStagingGenId, chunkIndex: 1 },
        { $set: { dimensions: 3072 } }
      );

      await assert.rejects(
        () =>
          embeddingPersistenceService.verifyEmbeddingCompleteness({
            documentId: testDocId,
            userId: testUserId,
            embeddingGenerationId: testStagingGenId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingCompletenessError);
          assert.match(err.message, /dimensions metadata mismatch/);
          return true;
        }
      );
    });

    test("Scenario 5: Modified input payload hash is rejected", async () => {
      await DocumentEmbedding.updateOne(
        { embeddingGenerationId: testStagingGenId, chunkIndex: 1 },
        { $set: { inputHash: "tampered_payload_hash_1234567890abcdef" } }
      );

      await assert.rejects(
        () =>
          embeddingPersistenceService.verifyEmbeddingCompleteness({
            documentId: testDocId,
            userId: testUserId,
            embeddingGenerationId: testStagingGenId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingCompletenessError);
          assert.match(err.message, /inputHash mismatch/);
          return true;
        }
      );
    });

    test("Scenario 6: Incorrect vector length is rejected", async () => {
      const corruptVector = new Array(1535).fill(0.1); // 1535 instead of 1536
      await DocumentEmbedding.updateOne(
        { embeddingGenerationId: testStagingGenId, chunkIndex: 0 },
        { $set: { embedding: corruptVector } }
      );

      await assert.rejects(
        () =>
          embeddingPersistenceService.verifyEmbeddingCompleteness({
            documentId: testDocId,
            userId: testUserId,
            embeddingGenerationId: testStagingGenId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingCompletenessError);
          assert.match(err.message, /dimensions mismatch/);
          return true;
        }
      );
    });

    test("Scenario 7: NaN or Infinity in persisted vector is rejected", async () => {
      // Direct raw update to bypass Mongoose schema cast
      await DocumentEmbedding.collection.updateOne(
        { embeddingGenerationId: testStagingGenId, chunkIndex: 1 },
        { $set: { "embedding.42": null as any } }
      );

      await assert.rejects(
        () =>
          embeddingPersistenceService.verifyEmbeddingCompleteness({
            documentId: testDocId,
            userId: testUserId,
            embeddingGenerationId: testStagingGenId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingCompletenessError);
          assert.match(err.message, /non-finite number/);
          return true;
        }
      );
    });

    test("Scenario 8: Duplicate or unexpected records are rejected", async () => {
      // Insert an extra unexpected embedding record (chunkIndex: 3 when expected is 3)
      await DocumentEmbedding.create({
        userId: testUserId,
        documentId: testDocId,
        chunkGenerationId: activeChunkGenId,
        embeddingGenerationId: testStagingGenId,
        chunkId: new Types.ObjectId(),
        chunkIndex: 3,
        embeddingProfileId: profile.profileId,
        provider: profile.provider,
        model: profile.model,
        dimensions: profile.dimensions,
        embedding: generateDeterministicVector("unexpected", profile.dimensions),
        inputHash: computeEmbeddingInputHash("unexpected", profile.profileId),
      });

      await assert.rejects(
        () =>
          embeddingPersistenceService.verifyEmbeddingCompleteness({
            documentId: testDocId,
            userId: testUserId,
            embeddingGenerationId: testStagingGenId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingCompletenessError);
          return true;
        }
      );
    });

    test("Scenario 9: Missing expected embedding is rejected", async () => {
      await DocumentEmbedding.deleteOne({ embeddingGenerationId: testStagingGenId, chunkIndex: 2 });

      await assert.rejects(
        () =>
          embeddingPersistenceService.verifyEmbeddingCompleteness({
            documentId: testDocId,
            userId: testUserId,
            embeddingGenerationId: testStagingGenId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingCompletenessError);
          assert.match(err.message, /count mismatch/);
          return true;
        }
      );
    });

    test("Scenario 10: Cursor is cleanly closed even after early rejection", async () => {
      // Tamper with record 0 so verification fails on the very first document
      await DocumentEmbedding.updateOne(
        { embeddingGenerationId: testStagingGenId, chunkIndex: 0 },
        { $set: { inputHash: "corrupt_hash_0" } }
      );

      await assert.rejects(
        () =>
          embeddingPersistenceService.verifyEmbeddingCompleteness({
            documentId: testDocId,
            userId: testUserId,
            embeddingGenerationId: testStagingGenId,
            chunkGenerationId: activeChunkGenId,
            expectedChunkCount: 3,
            profile,
          }),
        (err: Error) => {
          assert.ok(err instanceof EmbeddingCompletenessError);
          return true;
        }
      );

      // Verify that subsequent queries work without cursor exhaustion or memory leak
      const count = await DocumentEmbedding.countDocuments({ embeddingGenerationId: testStagingGenId });
      assert.strictEqual(count, 3);
    });
  });

  describe("6. Transactional Outbox & Chunk-Cutover-to-Embedding Failure Recovery", () => {
    test("atomically writes outbox record during chunk cutover and recovers missing job on crash", async () => {
      const leaseToken = crypto.randomUUID();
      const job = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.CHUNKING,
        status: JobStatus.PROCESSING,
        leaseToken,
        lockedBy: "chunk-worker",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 30000),
      });

      const newGenId = crypto.randomUUID();
      await ChunkGeneration.create({
        generationId: newGenId,
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        extractionId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        stagedChunkCount: 2,
        status: ChunkGenerationStatus.STAGING,
      });

      // Persist 2 chunks for newGenId
      for (let i = 0; i < 2; i++) {
        await DocumentChunk.create({
          documentId: testDocId,
          userId: testUserId,
          generationId: newGenId,
          chunkIndex: i,
          content: `Outbox recovery chunk ${i}`,
          characterCount: 24,
          pageStart: 1,
          pageEnd: 1,
          startOffset: i * 25,
          endOffset: (i + 1) * 25,
          metadata: {
            extractionId,
            extractionVersion: 1,
            payloadHash: `hash_${i}`,
          },
        });
      }

      // Execute chunk cutover (with simulated crash: worker dies immediately after cutover commits)
      await chunkPersistenceService.executeCutover({
        generationId: newGenId,
        documentId: testDocId,
        userId: testUserId,
        jobId: job._id,
        leaseToken,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: activeChunkGenId,
      });

      // 1. Verify atomic outbox entry was committed in MongoDB
      const outboxEntry = await EmbeddingOutbox.findOne({
        documentId: testDocId,
        chunkGenerationId: newGenId,
      });
      assert.ok(outboxEntry);
      assert.strictEqual(outboxEntry.status, EmbeddingOutboxStatus.PENDING);
      assert.strictEqual(outboxEntry.userId.toString(), testUserId.toString());

      // 2. Verify DocumentModel has embeddingStatus: "pending"
      const doc = await DocumentModel.findById(testDocId);
      assert.strictEqual(doc?.embeddingStatus, "pending");
      assert.strictEqual(doc?.activeChunkGenerationId, newGenId);

      // 3. Verify no EMBEDDING job exists yet (simulating worker crash before enqueue)
      const existingJob = await ProcessingJob.findOne({
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
      });
      assert.strictEqual(existingJob, null);

      // 4. Run durable outbox reconciliation
      const reconResult = await embeddingOutboxService.reconcilePending({
        userId: testUserId,
      });

      assert.strictEqual(reconResult.dispatched, 1);

      // 5. Verify the missing EMBEDDING job was enqueued targeting exact chunkGenerationId
      const dispatchedJob = await ProcessingJob.findOne({
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
      });
      assert.ok(dispatchedJob);
      assert.strictEqual(dispatchedJob.status, JobStatus.QUEUED);
      assert.strictEqual(dispatchedJob.metadata?.chunkGenerationId, newGenId);

      // 6. Verify outbox record transitioned to DISPATCHED
      const updatedOutbox = await EmbeddingOutbox.findById(outboxEntry._id);
      assert.strictEqual(updatedOutbox?.status, EmbeddingOutboxStatus.DISPATCHED);
      assert.strictEqual(updatedOutbox?.dispatchedJobId?.toString(), dispatchedJob._id.toString());

      // 7. Re-running reconciliation does not create duplicate jobs
      const rerunResult = await embeddingOutboxService.reconcilePending({
        userId: testUserId,
      });
      assert.strictEqual(rerunResult.dispatched, 0);
    });

    test("concurrent dispatch calls for same outbox entry resolve idempotently to the same job", async () => {
      const chunkGenId = crypto.randomUUID();
      const session = await mongoose.startSession();
      let outboxDoc: any;
      try {
        await session.withTransaction(async () => {
          outboxDoc = await embeddingOutboxService.recordOutboxEntry({
            userId: testUserId,
            documentId: testDocId,
            chunkGenerationId: chunkGenId,
            extractionId,
            extractionVersion: 1,
            session,
          });
        });
      } finally {
        await session.endSession();
      }

      assert.ok(outboxDoc);

      // Concurrent dispatch execution
      const [res1, res2] = await Promise.all([
        embeddingOutboxService.dispatchOutboxEntry(outboxDoc),
        embeddingOutboxService.dispatchOutboxEntry(outboxDoc),
      ]);

      assert.strictEqual(res1.success, true);
      assert.strictEqual(res2.success, true);
      assert.strictEqual(res1.jobId?.toString(), res2.jobId?.toString());

      // Verify exactly ONE active embedding job was enqueued in ProcessingJob
      const jobs = await ProcessingJob.find({
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        "metadata.chunkGenerationId": chunkGenId,
      });
      assert.strictEqual(jobs.length, 1);

      // Verify outbox entry is DISPATCHED
      const updated = await EmbeddingOutbox.findById(outboxDoc._id);
      assert.strictEqual(updated?.status, EmbeddingOutboxStatus.DISPATCHED);
    });

    test("outbox entries exceeding maxAttempts transition to FAILED status", async () => {
      const chunkGenId = crypto.randomUUID();
      const session = await mongoose.startSession();
      let outboxDoc: any;
      try {
        await session.withTransaction(async () => {
          outboxDoc = await embeddingOutboxService.recordOutboxEntry({
            userId: testUserId,
            documentId: testDocId,
            chunkGenerationId: chunkGenId,
            extractionId,
            extractionVersion: 1,
            session,
          });
        });
      } finally {
        await session.endSession();
      }

      // Artificially increment attempts to threshold
      await EmbeddingOutbox.updateOne(
        { _id: outboxDoc._id },
        { $set: { attempts: 5, lastError: "Simulated retry exhaustion" } }
      );

      const reconResult = await embeddingOutboxService.reconcilePending({
        userId: testUserId,
        maxAttempts: 5,
      });

      assert.strictEqual(reconResult.failed, 1);

      const finalDoc = await EmbeddingOutbox.findById(outboxDoc._id);
      assert.strictEqual(finalDoc?.status, EmbeddingOutboxStatus.FAILED);
    });
  });

  describe("7. Outbox Crash Boundaries & Multi-Profile Job Deduplication", () => {
    test("crash boundary: worker crashes after job created but before outbox update; sweeper confirms job without duplicate", async () => {
      const chunkGenId = crypto.randomUUID();
      const profileId = profile.profileId;
      const idempotencyKey = `${testDocId.toString()}:${chunkGenId}:${profileId}`;

      // Simulate a pre-existing job created before crash
      const activeKeySuffix = `${chunkGenId}:${profileId}`;
      const activeKey = `${testDocId.toString()}:${JobType.EMBEDDING}:${activeKeySuffix}`;
      const existingJob = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.QUEUED,
        activeKey,
        metadata: {
          chunkGenerationId: chunkGenId,
          embeddingProfileId: profileId,
        },
      });

      // Simulate outbox entry left in DISPATCHING with expired lease
      const outboxDoc = await EmbeddingOutbox.create({
        userId: testUserId,
        documentId: testDocId,
        chunkGenerationId: chunkGenId,
        extractionId,
        extractionVersion: 1,
        embeddingProfileId: profileId,
        status: EmbeddingOutboxStatus.DISPATCHING,
        idempotencyKey,
        dispatchToken: "stale-pre-crash-token",
        dispatchExpiresAt: new Date(Date.now() - 5000), // Expired lease
        attempts: 1,
      });

      // Run sweeper
      const reconResult = await embeddingOutboxService.reconcilePending({
        userId: testUserId,
      });

      assert.strictEqual(reconResult.dispatched, 1);

      // Verify outbox entry is DISPATCHED with existingJob._id
      const updatedOutbox = await EmbeddingOutbox.findById(outboxDoc._id);
      assert.strictEqual(updatedOutbox?.status, EmbeddingOutboxStatus.DISPATCHED);
      assert.strictEqual(updatedOutbox?.dispatchedJobId?.toString(), existingJob._id.toString());

      // Verify no duplicate jobs were created
      const matchingJobs = await ProcessingJob.find({
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        "metadata.chunkGenerationId": chunkGenId,
        "metadata.embeddingProfileId": profileId,
      });
      assert.strictEqual(matchingJobs.length, 1);
    });

    test("crash boundary: worker crashes before enqueueing; sweeper reclaims expired lease and enqueues job", async () => {
      const chunkGenId = crypto.randomUUID();
      const profileId = profile.profileId;
      const idempotencyKey = `${testDocId.toString()}:${chunkGenId}:${profileId}`;

      // Outbox left in DISPATCHING with expired lease, no job in database
      const outboxDoc = await EmbeddingOutbox.create({
        userId: testUserId,
        documentId: testDocId,
        chunkGenerationId: chunkGenId,
        extractionId,
        extractionVersion: 1,
        embeddingProfileId: profileId,
        status: EmbeddingOutboxStatus.DISPATCHING,
        idempotencyKey,
        dispatchToken: "stale-pre-crash-token",
        dispatchExpiresAt: new Date(Date.now() - 5000),
        attempts: 1,
      });

      const reconResult = await embeddingOutboxService.reconcilePending({
        userId: testUserId,
      });

      assert.strictEqual(reconResult.dispatched, 1);

      const updatedOutbox = await EmbeddingOutbox.findById(outboxDoc._id);
      assert.strictEqual(updatedOutbox?.status, EmbeddingOutboxStatus.DISPATCHED);
      assert.ok(updatedOutbox?.dispatchedJobId);

      const createdJob = await ProcessingJob.findById(updatedOutbox.dispatchedJobId);
      assert.ok(createdJob);
      assert.strictEqual(createdJob.status, JobStatus.QUEUED);
      assert.strictEqual(createdJob.metadata?.chunkGenerationId, chunkGenId);
    });

    test("crash boundary: active unexpired claim is not stolen when worker or reconciler restarts", async () => {
      const chunkGenId = crypto.randomUUID();
      const profileId = profile.profileId;
      const idempotencyKey = `${testDocId.toString()}:${chunkGenId}:${profileId}`;

      // Outbox in DISPATCHING with active unexpired lease
      const outboxDoc = await EmbeddingOutbox.create({
        userId: testUserId,
        documentId: testDocId,
        chunkGenerationId: chunkGenId,
        extractionId,
        extractionVersion: 1,
        embeddingProfileId: profileId,
        status: EmbeddingOutboxStatus.DISPATCHING,
        idempotencyKey,
        dispatchToken: "active-in-flight-token",
        dispatchExpiresAt: new Date(Date.now() + 60000),
        attempts: 1,
      });

      const reconResult = await embeddingOutboxService.reconcilePending({
        userId: testUserId,
      });

      // Active lease should not be inspected or stolen
      assert.strictEqual(reconResult.inspected, 0);

      const unchanged = await EmbeddingOutbox.findById(outboxDoc._id);
      assert.strictEqual(unchanged?.status, EmbeddingOutboxStatus.DISPATCHING);
      assert.strictEqual(unchanged?.dispatchToken, "active-in-flight-token");
    });

    test("durability invariant: outbox entry cannot become DISPATCHED if job is not durably confirmed in database", async () => {
      const chunkGenId = crypto.randomUUID();
      const profileId = profile.profileId;
      const idempotencyKey = `${testDocId.toString()}:${chunkGenId}:${profileId}`;

      const outboxDoc = await EmbeddingOutbox.create({
        userId: testUserId,
        documentId: testDocId,
        chunkGenerationId: chunkGenId,
        extractionId,
        extractionVersion: 1,
        embeddingProfileId: profileId,
        status: EmbeddingOutboxStatus.PENDING,
        idempotencyKey,
        attempts: 0,
      });

      // Simulate a transient error during durable confirmation findOne
      const origFindOne = ProcessingJob.findOne;
      (ProcessingJob as any).findOne = async (...args: any[]) => {
        if (args[0]?._id) {
          // Simulate database missing the job during confirmation step
          return null;
        }
        return (origFindOne as any).apply(ProcessingJob, args);
      };

      try {
        const res = await embeddingOutboxService.dispatchOutboxEntry(outboxDoc);
        assert.strictEqual(res.success, false);
        assert.match(res.error ?? "", /Durable confirmation failed/);

        // Core invariant: Outbox must NEVER become DISPATCHED without durable confirmation
        const docAfter = await EmbeddingOutbox.findById(outboxDoc._id);
        assert.strictEqual(docAfter?.status, EmbeddingOutboxStatus.PENDING);
        assert.strictEqual(docAfter?.dispatchedJobId, undefined);
      } finally {
        (ProcessingJob as any).findOne = origFindOne;
      }
    });

    test("multi-profile deduplication: same chunkGen + same profile deduplicates; different profiles create independent jobs", async () => {
      const chunkGenId = crypto.randomUUID();
      const profileA = profile;
      const profileB = {
        provider: "mock",
        model: "text-embedding-3-large",
        dimensions: 3072,
        version: "v1",
        profileId: buildEmbeddingProfileId("mock", "text-embedding-3-large", 3072, "v1"),
      };

      // 1. Create outbox entries for both profiles
      const session = await mongoose.startSession();
      let outboxA: any;
      let outboxB: any;
      try {
        await session.withTransaction(async () => {
          outboxA = await embeddingOutboxService.recordOutboxEntry({
            userId: testUserId,
            documentId: testDocId,
            chunkGenerationId: chunkGenId,
            extractionId,
            extractionVersion: 1,
            embeddingProfileId: profileA.profileId,
            session,
          });

          outboxB = await embeddingOutboxService.recordOutboxEntry({
            userId: testUserId,
            documentId: testDocId,
            chunkGenerationId: chunkGenId,
            extractionId,
            extractionVersion: 1,
            embeddingProfileId: profileB.profileId,
            session,
          });
        });
      } finally {
        await session.endSession();
      }

      assert.notStrictEqual(outboxA.idempotencyKey, outboxB.idempotencyKey);

      // 2. Dispatch profile A
      const resA1 = await embeddingOutboxService.dispatchOutboxEntry(outboxA);
      assert.strictEqual(resA1.success, true);

      // Re-dispatching profile A resolves to the exact same job (deduplicated)
      const resA2 = await embeddingOutboxService.dispatchOutboxEntry(outboxA);
      assert.strictEqual(resA2.success, true);
      assert.strictEqual(resA1.jobId?.toString(), resA2.jobId?.toString());

      // 3. Dispatch profile B - MUST create an independent job
      const resB = await embeddingOutboxService.dispatchOutboxEntry(outboxB);
      assert.strictEqual(resB.success, true);
      assert.notStrictEqual(resA1.jobId?.toString(), resB.jobId?.toString());

      // 4. Verify both jobs exist in ProcessingJob with distinct activeKeys
      const jobA = await ProcessingJob.findById(resA1.jobId);
      const jobB = await ProcessingJob.findById(resB.jobId);
      assert.ok(jobA);
      assert.ok(jobB);
      assert.notStrictEqual(jobA.activeKey, jobB.activeKey);
      assert.strictEqual(
        jobA.activeKey,
        `${testDocId.toString()}:${JobType.EMBEDDING}:${chunkGenId}:${profileA.profileId}`
      );
      assert.strictEqual(
        jobB.activeKey,
        `${testDocId.toString()}:${JobType.EMBEDDING}:${chunkGenId}:${profileB.profileId}`
      );
    });

    test("multi-profile reconciliation: reconciling profile A cannot suppress or corrupt dispatch of profile B", async () => {
      const chunkGenId = crypto.randomUUID();
      const profileA = profile;
      const profileB = {
        provider: "mock",
        model: "text-embedding-3-large",
        dimensions: 3072,
        version: "v1",
        profileId: buildEmbeddingProfileId("mock", "text-embedding-3-large", 3072, "v1"),
      };

      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          await embeddingOutboxService.recordOutboxEntry({
            userId: testUserId,
            documentId: testDocId,
            chunkGenerationId: chunkGenId,
            extractionId,
            extractionVersion: 1,
            embeddingProfileId: profileA.profileId,
            session,
          });

          await embeddingOutboxService.recordOutboxEntry({
            userId: testUserId,
            documentId: testDocId,
            chunkGenerationId: chunkGenId,
            extractionId,
            extractionVersion: 1,
            embeddingProfileId: profileB.profileId,
            session,
          });
        });
      } finally {
        await session.endSession();
      }

      // Reconcile all pending for test user
      const reconResult = await embeddingOutboxService.reconcilePending({
        userId: testUserId,
      });

      assert.strictEqual(reconResult.dispatched, 2);

      const outboxes = await EmbeddingOutbox.find({
        documentId: testDocId,
        chunkGenerationId: chunkGenId,
      });
      assert.strictEqual(outboxes.length, 2);
      assert.strictEqual(outboxes[0].status, EmbeddingOutboxStatus.DISPATCHED);
      assert.strictEqual(outboxes[1].status, EmbeddingOutboxStatus.DISPATCHED);
      assert.notStrictEqual(
        outboxes[0].dispatchedJobId?.toString(),
        outboxes[1].dispatchedJobId?.toString()
      );
    });

    test("crash boundary: worker crashes after enqueue, job completes (activeKey unset), before outbox confirmation; reconciler resolves to original job without creating duplicate", async () => {
      const chunkGenId = crypto.randomUUID();
      const profileId = profile.profileId;
      const idempotencyKey = `${testDocId.toString()}:${chunkGenId}:${profileId}`;
      const permanentIdempotencyKey = `${testDocId.toString()}:${JobType.EMBEDDING}:${chunkGenId}:${profileId}`;

      // 1. Create completed job with activeKey UNSET, but permanent idempotencyKey intact
      const completedJob = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.COMPLETED,
        progress: 100,
        completedAt: new Date(),
        idempotencyKey: permanentIdempotencyKey,
        metadata: {
          chunkGenerationId: chunkGenId,
          embeddingProfileId: profileId,
        },
      });

      // 2. Create outbox entry in DISPATCHING with expired lease (simulating dispatcher crash before updating outbox)
      const outboxDoc = await EmbeddingOutbox.create({
        userId: testUserId,
        documentId: testDocId,
        chunkGenerationId: chunkGenId,
        extractionId,
        extractionVersion: 1,
        embeddingProfileId: profileId,
        status: EmbeddingOutboxStatus.DISPATCHING,
        idempotencyKey,
        dispatchToken: "pre-crash-dispatcher-token",
        dispatchExpiresAt: new Date(Date.now() - 5000), // Expired lease
        attempts: 1,
      });

      // 3. Reconciler runs after lease expires
      const reconResult = await embeddingOutboxService.reconcilePending({
        userId: testUserId,
      });

      assert.strictEqual(reconResult.dispatched, 1);

      // 4. Verify outbox entry is DISPATCHED with completedJob._id
      const updatedOutbox = await EmbeddingOutbox.findById(outboxDoc._id);
      assert.strictEqual(updatedOutbox?.status, EmbeddingOutboxStatus.DISPATCHED);
      assert.strictEqual(updatedOutbox?.dispatchedJobId?.toString(), completedJob._id.toString());

      // 5. Invariant: Exactly ONE ProcessingJob exists for this permanent idempotency key across all statuses
      const allJobs = await ProcessingJob.find({
        userId: testUserId,
        idempotencyKey: permanentIdempotencyKey,
      });
      assert.strictEqual(allJobs.length, 1);
      assert.strictEqual(allJobs[0]._id.toString(), completedJob._id.toString());
    });

    test("crash boundary: worker crashes after enqueue, job fails terminally (activeKey unset), before outbox confirmation; reconciler resolves to original job without creating duplicate", async () => {
      const chunkGenId = crypto.randomUUID();
      const profileId = profile.profileId;
      const idempotencyKey = `${testDocId.toString()}:${chunkGenId}:${profileId}`;
      const permanentIdempotencyKey = `${testDocId.toString()}:${JobType.EMBEDDING}:${chunkGenId}:${profileId}`;

      // 1. Create failed job with activeKey UNSET, but permanent idempotencyKey intact
      const failedJob = await ProcessingJob.create({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        status: JobStatus.FAILED,
        attempts: 3,
        maxAttempts: 3,
        errorMessage: "Terminal provider auth failure",
        completedAt: new Date(),
        idempotencyKey: permanentIdempotencyKey,
        metadata: {
          chunkGenerationId: chunkGenId,
          embeddingProfileId: profileId,
        },
      });

      // 2. Outbox in DISPATCHING with expired lease
      const outboxDoc = await EmbeddingOutbox.create({
        userId: testUserId,
        documentId: testDocId,
        chunkGenerationId: chunkGenId,
        extractionId,
        extractionVersion: 1,
        embeddingProfileId: profileId,
        status: EmbeddingOutboxStatus.DISPATCHING,
        idempotencyKey,
        dispatchToken: "pre-crash-dispatcher-token",
        dispatchExpiresAt: new Date(Date.now() - 5000),
        attempts: 1,
      });

      // 3. Reconciler runs
      const reconResult = await embeddingOutboxService.reconcilePending({
        userId: testUserId,
      });

      assert.strictEqual(reconResult.dispatched, 1);

      // 4. Outbox dispatched pointing to original failed job
      const updatedOutbox = await EmbeddingOutbox.findById(outboxDoc._id);
      assert.strictEqual(updatedOutbox?.status, EmbeddingOutboxStatus.DISPATCHED);
      assert.strictEqual(updatedOutbox?.dispatchedJobId?.toString(), failedJob._id.toString());

      // 5. Invariant: Exactly ONE ProcessingJob exists
      const allJobs = await ProcessingJob.find({
        userId: testUserId,
        idempotencyKey: permanentIdempotencyKey,
      });
      assert.strictEqual(allJobs.length, 1);
      assert.strictEqual(allJobs[0]._id.toString(), failedJob._id.toString());
    });

    test("repeated enqueue attempts using same permanent dispatch idempotency key resolve to exactly 1 durable ProcessingJob record", async () => {
      const chunkGenId = crypto.randomUUID();
      const profileId = profile.profileId;
      const permanentIdempotencyKey = `${testDocId.toString()}:${JobType.EMBEDDING}:${chunkGenId}:${profileId}`;

      // 1. First enqueue
      const res1 = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        idempotencyKey: permanentIdempotencyKey,
        activeKeySuffix: `${chunkGenId}:${profileId}`,
      });
      assert.strictEqual(res1.isDuplicate, false);

      // 2. Second enqueue while QUEUED
      const res2 = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        idempotencyKey: permanentIdempotencyKey,
        activeKeySuffix: `${chunkGenId}:${profileId}`,
      });
      assert.strictEqual(res2.isDuplicate, true);
      assert.strictEqual(res1.job._id.toString(), res2.job._id.toString());

      // 3. Transition job to COMPLETED and unset activeKey
      await ProcessingJob.updateOne(
        { _id: res1.job._id },
        {
          $set: { status: JobStatus.COMPLETED, completedAt: new Date() },
          $unset: { activeKey: 1 },
        }
      );

      // 4. Third enqueue when job is terminal and activeKey is unset
      const res3 = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        idempotencyKey: permanentIdempotencyKey,
        activeKeySuffix: `${chunkGenId}:${profileId}`,
      });
      assert.strictEqual(res3.isDuplicate, true);
      assert.strictEqual(res1.job._id.toString(), res3.job._id.toString());

      // 5. Total count in MongoDB is strictly 1
      const count = await ProcessingJob.countDocuments({
        userId: testUserId,
        idempotencyKey: permanentIdempotencyKey,
      });
      assert.strictEqual(count, 1);
    });
  });
});
