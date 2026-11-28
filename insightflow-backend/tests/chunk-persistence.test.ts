import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Types } from "mongoose";

import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { ProcessingJob } from "../src/modules/processing-jobs/processing-job.model.js";
import { DocumentExtraction } from "../src/modules/document-processing/document-extraction.model.js";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";
import { ChunkGeneration } from "../src/modules/document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../src/modules/document-chunks/chunk-generation.types.js";
import { JobType, JobStatus } from "../src/modules/processing-jobs/processing-job.constants.js";
import { StorageProvider, ProcessingStatus } from "../src/modules/documents/document.constants.js";
import { jobQueueService } from "../src/queues/job-queue.service.js";
import {
  chunkPersistenceService,
} from "../src/modules/document-chunks/chunk-persistence.service.js";
import {
  ChunkPersistenceError,
  WorkerLeaseLostError,
  CutoverVerificationError,
  ConcurrentGenerationConflictError,
  PayloadHashMismatchError,
  ChunkCompletenessError,
  ExtractionLineageMismatchError,
} from "../src/modules/document-chunks/chunk-persistence.errors.js";
import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";
import type { ChunkOutput } from "../src/modules/document-processing/chunking/document-chunker.types.js";

const TEST_EMAIL_DOMAIN = "@test-persistence.insightflow.dev";

// Helper to create synthetic test ChunkOutput objects
function createSyntheticChunks(
  count: number,
  userId: Types.ObjectId,
  documentId: Types.ObjectId,
  extractionId: Types.ObjectId,
  extractionVersion: number,
  generationId: string
): ChunkOutput[] {
  return Array.from({ length: count }, (_, i) => ({
    userId,
    documentId,
    extractionId,
    extractionVersion,
    generationId,
    chunkIndex: i,
    text: `Content for chunk ${i} with sufficient text.`,
    content: `Content for chunk ${i} with sufficient text.`,
    pageStart: 1,
    pageEnd: 1,
    startOffset: i * 50,
    endOffset: (i + 1) * 50,
    originalStartOffset: i * 50,
    originalEndOffset: (i + 1) * 50,
    chunkerVersion: "1.0.0",
    characterCount: 40,
    metadata: {
      pageNumber: 1,
      section: "Section 1",
      heading: "Heading 1",
      pageSpans: [
        {
          pageNumber: 1,
          startOffset: i * 50,
          endOffset: (i + 1) * 50,
          originalStartOffset: i * 50,
          originalEndOffset: (i + 1) * 50,
        },
      ],
    },
  }));
}

describe("Phase 4.3.3: Generation Staging & Batch Persistence Integration Tests", () => {
  let testUser: any;
  let testDoc: any;
  let testJob: any;
  let testExtraction: any;
  let leaseToken: string;

  before(async () => {
    await connectTestDb();
  });

  after(async () => {
    await cleanupTestData(new RegExp(TEST_EMAIL_DOMAIN));
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await cleanupTestData(new RegExp(TEST_EMAIL_DOMAIN));

    const uniqueTag = crypto.randomUUID().slice(0, 8);
    testUser = await User.create({
      email: `user_${uniqueTag}${TEST_EMAIL_DOMAIN}`,
      passwordHash: "dummy-hashed-password",
      fullName: "Persistence Test User",
    });

    testDoc = await DocumentModel.create({
      userId: testUser._id,
      originalName: "sample.pdf",
      displayName: "Sample PDF",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 10240,
      storageProvider: StorageProvider.LOCAL,
      storageKey: `key_${uniqueTag}`,
      storagePath: `/tmp/key_${uniqueTag}.pdf`,
      processingStatus: ProcessingStatus.CHUNKING,
    });

    leaseToken = crypto.randomUUID();
    testJob = await ProcessingJob.create({
      userId: testUser._id,
      documentId: testDoc._id,
      jobType: JobType.FULL_PROCESSING,
      status: JobStatus.PROCESSING,
      leaseToken,
      lockedBy: "worker-test-1",
      lockedAt: new Date(),
      leaseExpiresAt: new Date(Date.now() + 60000), // 60s lease
      activeKey: `${testDoc._id.toString()}:${JobType.FULL_PROCESSING}`,
    });

    testExtraction = await DocumentExtraction.create({
      userId: testUser._id,
      documentId: testDoc._id,
      jobId: testJob._id,
      pages: [
        {
          pageNumber: 1,
          text: "Sample extracted text for page 1.",
          characterCount: 33,
          wordCount: 6,
        },
      ],
      pageCount: 1,
      wordCount: 6,
      characterCount: 33,
      extractor: "pdf-extractor",
      extractorVersion: "1.0.0",
      extractionVersion: 1,
      extractedAt: new Date(),
    });
  });

  // =========================================================================
  // 1. Staging Generation Creation and Lineage Validation
  // =========================================================================
  describe("1. Staging Generation Creation & Lineage Validation", () => {
    test("creates staging generation with exact extractionDoc lineage", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 10,
      });

      assert.ok(gen);
      assert.ok(gen.generationId.startsWith("gen_"));
      assert.equal(gen.status, ChunkGenerationStatus.STAGING);
      assert.equal(gen.stagedChunkCount, 0);
      assert.equal(gen.expectedChunkCount, 10);
      assert.ok(gen.extractionId?.equals(testExtraction._id));
      assert.equal(gen.extractionVersion, 1);
      assert.ok(gen.jobId?.equals(testJob._id));
      assert.equal(gen.leaseToken, leaseToken);
    });

    test("resolves extraction lineage for retried job via jobId", async () => {
      // Omitting extractionDoc forces resolution via { documentId, jobId }
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        expectedChunkCount: 5,
      });

      assert.ok(gen);
      assert.ok(gen.extractionId?.equals(testExtraction._id));
      assert.equal(gen.extractionVersion, testExtraction.extractionVersion);
    });

    test("fails if extractionDoc belongs to a different document", async () => {
      const otherDocId = new Types.ObjectId();
      await assert.rejects(
        () =>
          chunkPersistenceService.createStagingGeneration({
            documentId: otherDocId,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            extractionDoc: testExtraction,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ChunkPersistenceError);
          return true;
        }
      );
    });
  });

  // =========================================================================
  // 2. Standalone Re-chunking Extraction Version Conflict
  // =========================================================================
  describe("2. Standalone Re-chunking Extraction Version Conflict", () => {
    test("resolves exact extraction version when expectedExtractionVersion matches", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        expectedExtractionVersion: 1,
      });

      assert.ok(gen);
      assert.equal(gen.extractionVersion, 1);
    });

    test("rejects standalone re-chunking when expectedExtractionVersion is missing", async () => {
      await assert.rejects(
        () =>
          chunkPersistenceService.createStagingGeneration({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            expectedExtractionVersion: 999, // Non-existent version
          }),
        (err: unknown) => {
          assert.ok(err instanceof ExtractionLineageMismatchError);
          assert.match((err as Error).message, /Extraction version 999 not found/);
          return true;
        }
      );
    });
  });

  // =========================================================================
  // 3. Batch Persistence and Retry Idempotency
  // =========================================================================
  describe("3. Batch Persistence & Retry Idempotency", () => {
    test("persists chunks in batches and retries identically without duplicate count inflation", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 5,
      });

      const chunks = createSyntheticChunks(
        5,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      // First persistence attempt
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
        batchSize: 2, // 3 batches: 2, 2, 1
      });

      // Verify chunks persisted
      const persistedCount = await DocumentChunk.countDocuments({
        documentId: testDoc._id,
        generationId: gen.generationId,
      });
      assert.equal(persistedCount, 5);

      const genAfterFirst = await ChunkGeneration.findOne({ generationId: gen.generationId });
      assert.equal(genAfterFirst?.stagedChunkCount, 5);

      // Retry the exact same batch persistence (idempotency check)
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
        batchSize: 2,
      });

      // Assert count did not inflate to 10
      const countAfterRetry = await DocumentChunk.countDocuments({
        documentId: testDoc._id,
        generationId: gen.generationId,
      });
      assert.equal(countAfterRetry, 5);

      const genAfterRetry = await ChunkGeneration.findOne({ generationId: gen.generationId });
      assert.equal(genAfterRetry?.stagedChunkCount, 5);
    });
  });

  // =========================================================================
  // 4. Lease Loss During Batch Persistence
  // =========================================================================
  describe("4. Lease Loss During Batch Persistence", () => {
    test("rejects batch persistence if worker leaseToken has changed", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
      });

      const chunks = createSyntheticChunks(
        3,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      // Stale token simulation
      const staleToken = crypto.randomUUID();

      await assert.rejects(
        () =>
          chunkPersistenceService.persistChunksInBatches({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken: staleToken, // Mismatched leaseToken
            generationId: gen.generationId,
            extractionId: testExtraction._id,
            extractionVersion: 1,
            chunks,
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          return true;
        }
      );

      // Zero chunks persisted
      const count = await DocumentChunk.countDocuments({ generationId: gen.generationId });
      assert.equal(count, 0);
    });

    test("rejects batch persistence if worker lease has expired", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
      });

      // Expire lease in DB
      await ProcessingJob.updateOne(
        { _id: testJob._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );

      const chunks = createSyntheticChunks(
        2,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await assert.rejects(
        () =>
          chunkPersistenceService.persistChunksInBatches({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionId: testExtraction._id,
            extractionVersion: 1,
            chunks,
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          return true;
        }
      );
    });

    test("reclaimed job claimed by Worker B cannot be committed or activated by Worker A", async () => {
      // Worker A creates staging generation with 1 chunk
      const genA = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunksA = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, genA.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: genA.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: chunksA,
      });

      // Stale sweeper reclaims the job (simulating expired lease)
      await ProcessingJob.updateOne(
        { _id: testJob._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 10000) } }
      );
      await jobQueueService.releaseStaleJobs({ staleThresholdDate: new Date(), userId: testUser._id });

      // Set nextRetryAt to past so Worker B can claim it immediately
      await ProcessingJob.updateOne(
        { _id: testJob._id },
        { $set: { nextRetryAt: new Date(Date.now() - 1000) } }
      );

      // Worker B claims the reclaimed job
      const claimedJobB = await jobQueueService.claimNextJob({ workerId: "worker-b", userId: testUser._id });
      assert.ok(claimedJobB);
      assert.strictEqual(claimedJobB._id.toString(), testJob._id.toString());
      assert.notEqual(claimedJobB.leaseToken, leaseToken);

      // Worker A attempts cutover using its stale lease token
      await assert.rejects(
        () =>
          chunkPersistenceService.executeCutover({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken, // Worker A's old lease token!
            generationId: genA.generationId,
            extractionVersion: 1,
            expectedChunkCount: 1,
            expectedPreviousGenerationId: null,
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          return true;
        }
      );

      // Assert Worker A's generation remains in STAGING and document pointer is NOT modified
      const genDb = await ChunkGeneration.findOne({ generationId: genA.generationId });
      assert.equal(genDb?.status, ChunkGenerationStatus.STAGING);

      const doc = await DocumentModel.findById(testDoc._id);
      assert.equal(doc?.activeChunkGenerationId, undefined);

      // Assert Worker B still owns the active job lease
      const jobDb = await ProcessingJob.findById(testJob._id);
      assert.equal(jobDb?.leaseToken, claimedJobB.leaseToken);
      assert.equal(jobDb?.lockedBy, "worker-b");
    });

    test("aborts cutover transaction before commit if transaction execution exceeds safe lease window", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      // Execute cutover with a tight lease window and safety margin, delaying before commit
      await assert.rejects(
        () =>
          chunkPersistenceService.executeCutover({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionVersion: 1,
            expectedChunkCount: 1,
            expectedPreviousGenerationId: null,
            leaseTtlMs: 250,
            safetyMarginMs: 200,
            _testHookBeforeCommit: async () => {
              await new Promise((r) => setTimeout(r, 80)); // 250 - 80 = 170ms <= 200ms safety margin!
            },
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          assert.match((err as Error).message, /Cutover transaction exceeded safe lease window/);
          return true;
        }
      );

      // Generation remains in STAGING and document pointer remains unset
      const genDb = await ChunkGeneration.findOne({ generationId: gen.generationId });
      assert.equal(genDb?.status, ChunkGenerationStatus.STAGING);

      const doc = await DocumentModel.findById(testDoc._id);
      assert.equal(doc?.activeChunkGenerationId, undefined);
    });

    test("stale worker cannot complete a reclaimed job via completeJob", async () => {
      const staleToken = leaseToken;

      // Simulate lease expiration & reclamation by Worker B
      await ProcessingJob.updateOne(
        { _id: testJob._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );
      await jobQueueService.releaseStaleJobs({ staleThresholdDate: new Date(), userId: testUser._id });
      await ProcessingJob.updateOne(
        { _id: testJob._id },
        { $set: { nextRetryAt: new Date(Date.now() - 1000) } }
      );

      const claimedB = await jobQueueService.claimNextJob({ workerId: "worker-b", userId: testUser._id });
      assert.ok(claimedB);
      assert.strictEqual(claimedB._id.toString(), testJob._id.toString());
      assert.notEqual(claimedB.leaseToken, staleToken);

      // Stale Worker A attempts to complete the job
      const completedResult = await jobQueueService.completeJob({
        jobId: testJob._id,
        leaseToken: staleToken,
        progress: 100,
        documentStatus: ProcessingStatus.COMPLETED,
      });

      assert.strictEqual(completedResult, null);

      // Document processing status is NOT set to COMPLETED by stale worker
      const doc = await DocumentModel.findById(testDoc._id);
      assert.notEqual(doc?.processingStatus, ProcessingStatus.COMPLETED);

      // Job is still owned by Worker B
      const jobDb = await ProcessingJob.findById(testJob._id);
      assert.strictEqual(jobDb?.status, JobStatus.PROCESSING);
      assert.strictEqual(jobDb?.lockedBy, "worker-b");
    });

    test("stale worker cannot fail a reclaimed job via failJob", async () => {
      const staleToken = leaseToken;

      // Reclaimed by Worker B
      await ProcessingJob.updateOne(
        { _id: testJob._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );
      await jobQueueService.releaseStaleJobs({ staleThresholdDate: new Date(), userId: testUser._id });
      await ProcessingJob.updateOne(
        { _id: testJob._id },
        { $set: { nextRetryAt: new Date(Date.now() - 1000) } }
      );

      const claimedB = await jobQueueService.claimNextJob({ workerId: "worker-b", userId: testUser._id });
      assert.ok(claimedB);
      assert.strictEqual(claimedB._id.toString(), testJob._id.toString());

      // Stale Worker A attempts to fail the job
      const failedResult = await jobQueueService.failJob({
        jobId: testJob._id,
        leaseToken: staleToken,
        error: new Error("Stale worker failure"),
        isPermanent: true,
      });

      assert.strictEqual(failedResult, null);

      // Document is NOT marked failed
      const doc = await DocumentModel.findById(testDoc._id);
      assert.notEqual(doc?.processingStatus, ProcessingStatus.FAILED);

      // Job is still processing under Worker B
      const jobDb = await ProcessingJob.findById(testJob._id);
      assert.strictEqual(jobDb?.status, JobStatus.PROCESSING);
      assert.strictEqual(jobDb?.lockedBy, "worker-b");
    });

    test("batch persistence is rejected when lease is within safety margin of expiring", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);

      // Set lease to expire in 100ms with a safety margin of 500ms
      await ProcessingJob.updateOne(
        { _id: testJob._id },
        { $set: { leaseExpiresAt: new Date(Date.now() + 100) } }
      );

      await assert.rejects(
        () =>
          chunkPersistenceService.persistChunksInBatches({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionId: testExtraction._id,
            extractionVersion: 1,
            chunks,
            safetyMarginMs: 500,
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          return true;
        }
      );
    });
  });

  // =========================================================================
  // 5. Different Payload Hash Collision Rejection
  // =========================================================================
  describe("5. Different Payload Hash Collision Rejection", () => {
    test("rejects overwrite when an incoming chunk has conflicting content at the same chunkIndex", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
      });

      const initialChunks = createSyntheticChunks(
        1,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      // Persist initial chunk
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: initialChunks,
      });

      // Create conflicting chunk with different text and offsets at same chunkIndex: 0
      const conflictingChunks: ChunkOutput[] = [
        {
          ...initialChunks[0],
          content: "Completely different conflicting content",
          text: "Completely different conflicting content",
          characterCount: 39,
          startOffset: 999,
          endOffset: 1038,
        },
      ];

      await assert.rejects(
        () =>
          chunkPersistenceService.persistChunksInBatches({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionId: testExtraction._id,
            extractionVersion: 1,
            chunks: conflictingChunks,
          }),
        (err: unknown) => {
          assert.ok(err instanceof PayloadHashMismatchError);
          assert.match((err as Error).message, /Conflicting chunk payload detected/);
          return true;
        }
      );

      // Verify original content was NOT corrupted
      const storedChunk = await DocumentChunk.findOne({
        documentId: testDoc._id,
        generationId: gen.generationId,
        chunkIndex: 0,
      });
      assert.equal(storedChunk?.content, initialChunks[0].content);
    });

    test("rejects overwrite when an incoming chunk has different originalStartOffset at the same chunkIndex", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
      });

      const initialChunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      initialChunks[0].originalStartOffset = 10;
      initialChunks[0].originalEndOffset = 50;

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: initialChunks,
      });

      const conflicting = [{ ...initialChunks[0], originalStartOffset: 99 }];
      await assert.rejects(
        () =>
          chunkPersistenceService.persistChunksInBatches({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionId: testExtraction._id,
            extractionVersion: 1,
            chunks: conflicting,
          }),
        (err: unknown) => {
          assert.ok(err instanceof PayloadHashMismatchError);
          return true;
        }
      );

      const chunk = await DocumentChunk.findOne({ documentId: testDoc._id, generationId: gen.generationId, chunkIndex: 0 });
      assert.equal(chunk?.metadata?.originalStartOffset, 10);
    });

    test("rejects overwrite when an incoming chunk has different originalEndOffset at the same chunkIndex", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
      });

      const initialChunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      initialChunks[0].originalStartOffset = 10;
      initialChunks[0].originalEndOffset = 50;

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: initialChunks,
      });

      const conflicting = [{ ...initialChunks[0], originalEndOffset: 999 }];
      await assert.rejects(
        () =>
          chunkPersistenceService.persistChunksInBatches({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionId: testExtraction._id,
            extractionVersion: 1,
            chunks: conflicting,
          }),
        (err: unknown) => {
          assert.ok(err instanceof PayloadHashMismatchError);
          return true;
        }
      );

      const chunk = await DocumentChunk.findOne({ documentId: testDoc._id, generationId: gen.generationId, chunkIndex: 0 });
      assert.equal(chunk?.metadata?.originalEndOffset, 50);
    });

    test("rejects overwrite when an incoming chunk has different metadata.section at the same chunkIndex", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
      });

      const initialChunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      initialChunks[0].metadata = { ...initialChunks[0].metadata, section: "Introduction" };

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: initialChunks,
      });

      const conflicting = [{
        ...initialChunks[0],
        metadata: { ...initialChunks[0].metadata, section: "Conclusion" },
      }];

      await assert.rejects(
        () =>
          chunkPersistenceService.persistChunksInBatches({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionId: testExtraction._id,
            extractionVersion: 1,
            chunks: conflicting,
          }),
        (err: unknown) => {
          assert.ok(err instanceof PayloadHashMismatchError);
          return true;
        }
      );

      const chunk = await DocumentChunk.findOne({ documentId: testDoc._id, generationId: gen.generationId, chunkIndex: 0 });
      assert.equal(chunk?.metadata?.section, "Introduction");
    });

    test("rejects overwrite when an incoming chunk has different metadata.heading at the same chunkIndex", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
      });

      const initialChunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      initialChunks[0].metadata = { ...initialChunks[0].metadata, heading: "Overview" };

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: initialChunks,
      });

      const conflicting = [{
        ...initialChunks[0],
        metadata: { ...initialChunks[0].metadata, heading: "Deep Dive" },
      }];

      await assert.rejects(
        () =>
          chunkPersistenceService.persistChunksInBatches({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionId: testExtraction._id,
            extractionVersion: 1,
            chunks: conflicting,
          }),
        (err: unknown) => {
          assert.ok(err instanceof PayloadHashMismatchError);
          return true;
        }
      );

      const chunk = await DocumentChunk.findOne({ documentId: testDoc._id, generationId: gen.generationId, chunkIndex: 0 });
      assert.equal(chunk?.metadata?.heading, "Overview");
    });

    test("rejects overwrite when an incoming chunk has different metadata.pageSpans at the same chunkIndex", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
      });

      const initialChunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      initialChunks[0].metadata = {
        ...initialChunks[0].metadata,
        pageSpans: [{ pageNumber: 1, startOffset: 0, endOffset: 50 }],
      };

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: initialChunks,
      });

      const conflicting = [{
        ...initialChunks[0],
        metadata: {
          ...initialChunks[0].metadata,
          pageSpans: [{ pageNumber: 1, startOffset: 0, endOffset: 45 }, { pageNumber: 2, startOffset: 0, endOffset: 5 }],
        },
      }];

      await assert.rejects(
        () =>
          chunkPersistenceService.persistChunksInBatches({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionId: testExtraction._id,
            extractionVersion: 1,
            chunks: conflicting,
          }),
        (err: unknown) => {
          assert.ok(err instanceof PayloadHashMismatchError);
          return true;
        }
      );

      const chunk = await DocumentChunk.findOne({ documentId: testDoc._id, generationId: gen.generationId, chunkIndex: 0 });
      assert.equal((chunk?.metadata?.pageSpans as any)?.length, 1);
      assert.equal((chunk?.metadata?.pageSpans as any)?.[0]?.endOffset, 50);
    });
  });

  // =========================================================================
  // 6. Existing Unhashed Record Rejection
  // =========================================================================
  describe("6. Existing Unhashed Record Rejection", () => {
    test("rejects silent overwrite of an existing chunk that lacks metadata.payloadHash", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
      });

      // Manually insert an unhashed chunk (simulating legacy or unhashed record)
      await DocumentChunk.create({
        userId: testUser._id,
        documentId: testDoc._id,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        generationId: gen.generationId,
        chunkIndex: 0,
        content: "Legacy unhashed chunk",
        characterCount: 21,
        pageNumber: 1,
        pageStart: 1,
        pageEnd: 1,
        startOffset: 0,
        endOffset: 21,
        metadata: {
          // No payloadHash!
          section: "Old Section",
        },
      });

      const incomingChunk = createSyntheticChunks(
        1,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await assert.rejects(
        () =>
          chunkPersistenceService.persistChunksInBatches({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionId: testExtraction._id,
            extractionVersion: 1,
            chunks: incomingChunk,
          }),
        (err: unknown) => {
          assert.ok(err instanceof PayloadHashMismatchError);
          return true;
        }
      );

      // Verify the legacy record remains intact
      const record = await DocumentChunk.findOne({
        generationId: gen.generationId,
        chunkIndex: 0,
      });
      assert.equal(record?.content, "Legacy unhashed chunk");
    });
  });

  // =========================================================================
  // 7. Accurate Staged-Count Reconciliation & Cutover Verification
  // =========================================================================
  describe("7. Staged-Count Reconciliation & Cutover Verification", () => {
    test("authoritatively verifies count inside transaction and cuts over successfully when all counts match", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 3,
      });

      const chunks = createSyntheticChunks(
        3,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      const updatedDoc = await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 3,
        expectedPreviousGenerationId: null,
      });

      assert.equal(updatedDoc.activeChunkGenerationId, gen.generationId);
      assert.equal(updatedDoc.chunkCount, 3);
      assert.equal(updatedDoc.processingStatus, ProcessingStatus.COMPLETED);

      const genAfterCutover = await ChunkGeneration.findOne({ generationId: gen.generationId });
      assert.equal(genAfterCutover?.status, ChunkGenerationStatus.ACTIVE);
      assert.equal(genAfterCutover?.stagedChunkCount, 3);
    });

    test("aborts cutover if staging generation recorded stagedChunkCount differs from expectedChunkCount", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 3,
      });

      const chunks = createSyntheticChunks(
        3,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      // Artificially corrupt stagedChunkCount on ChunkGeneration record
      await ChunkGeneration.updateOne(
        { generationId: gen.generationId },
        { $set: { stagedChunkCount: 999 } }
      );

      await assert.rejects(
        () =>
          chunkPersistenceService.executeCutover({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionVersion: 1,
            expectedChunkCount: 3,
            expectedPreviousGenerationId: null,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ChunkCompletenessError);
          assert.match((err as Error).message, /stagedChunkCount mismatch/);
          return true;
        }
      );

      // Verify generation was NOT activated
      const genDb = await ChunkGeneration.findOne({ generationId: gen.generationId });
      assert.equal(genDb?.status, ChunkGenerationStatus.STAGING);
    });

    test("aborts cutover if actual persisted chunks are fewer than expectedChunkCount (missing chunk)", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 10,
      });

      // Persist only 2 chunks (expected 10)
      const chunks = createSyntheticChunks(
        2,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      // Update stagedChunkCount so it passes check 1 and fails on check 2 (DB count)
      await ChunkGeneration.updateOne(
        { generationId: gen.generationId },
        { $set: { stagedChunkCount: 10 } }
      );

      await assert.rejects(
        () =>
          chunkPersistenceService.executeCutover({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionVersion: 1,
            expectedChunkCount: 10,
            expectedPreviousGenerationId: null,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ChunkCompletenessError);
          assert.match((err as Error).message, /persisted chunk count mismatch/);
          return true;
        }
      );

      // Document pointer remains untouched
      const doc = await DocumentModel.findById(testDoc._id);
      assert.equal(doc?.activeChunkGenerationId, undefined);
    });

    test("aborts cutover if actual persisted chunks are more than expectedChunkCount (extra chunk)", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      // Persist 3 chunks (expected 2)
      const chunks = createSyntheticChunks(
        3,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      // Update stagedChunkCount to 2 so it tests actual persisted DB check
      await ChunkGeneration.updateOne(
        { generationId: gen.generationId },
        { $set: { stagedChunkCount: 2 } }
      );

      await assert.rejects(
        () =>
          chunkPersistenceService.executeCutover({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionVersion: 1,
            expectedChunkCount: 2,
            expectedPreviousGenerationId: null,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ChunkCompletenessError);
          assert.match((err as Error).message, /persisted chunk count mismatch/);
          return true;
        }
      );
    });

    test("aborts cutover if generation state changed before cutover (status is not STAGING)", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      // Concurrently mark generation as SUPERSEDED before cutover executes
      await ChunkGeneration.updateOne(
        { generationId: gen.generationId },
        { $set: { status: ChunkGenerationStatus.SUPERSEDED } }
      );

      await assert.rejects(
        () =>
          chunkPersistenceService.executeCutover({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionVersion: 1,
            expectedChunkCount: 1,
            expectedPreviousGenerationId: null,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CutoverVerificationError);
          assert.match((err as Error).message, /not in staging state/);
          return true;
        }
      );
    });

    test("failed verification leaves the old active generation and document pointer unchanged", async () => {
      // 1. Establish an initial active generation
      const gen1 = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks1 = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen1.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen1.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: chunks1,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen1.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: null,
      });

      // Verify gen1 is active
      const docAfterGen1 = await DocumentModel.findById(testDoc._id);
      assert.equal(docAfterGen1?.activeChunkGenerationId, gen1.generationId);

      // 2. Create staging gen2 with incomplete persistence (fails count check)
      const gen2 = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 5,
      });

      // Persist only 1 chunk for gen2
      const chunks2 = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen2.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen2.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: chunks2,
      });

      // Cutover must fail because actual (1) != expected (5)
      await assert.rejects(
        () =>
          chunkPersistenceService.executeCutover({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen2.generationId,
            extractionVersion: 1,
            expectedChunkCount: 5,
            expectedPreviousGenerationId: gen1.generationId,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ChunkCompletenessError);
          return true;
        }
      );

      // Assert gen1 is STILL ACTIVE (not superseded) and document pointer is unchanged
      const gen1AfterFailedCutover = await ChunkGeneration.findOne({ generationId: gen1.generationId });
      assert.equal(gen1AfterFailedCutover?.status, ChunkGenerationStatus.ACTIVE);

      const docAfterFailedCutover = await DocumentModel.findById(testDoc._id);
      assert.equal(docAfterFailedCutover?.activeChunkGenerationId, gen1.generationId);
      assert.equal(docAfterFailedCutover?.chunkCount, 1);
    });
  });

  // =========================================================================
  // 8. Successful Cutover (Supersede-Before-Activate + Pointer CAS)
  // =========================================================================
  describe("8. Successful Cutover & Supersede-Before-Activate", () => {
    test("initial cutover transitions staging to active and sets document pointer", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(
        2,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      const updatedDoc = await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      assert.equal(updatedDoc.activeChunkGenerationId, gen.generationId);
      assert.equal(updatedDoc.activeExtractionVersion, 1);
      assert.equal(updatedDoc.chunkCount, 2);

      const activeGen = await ChunkGeneration.findOne({ generationId: gen.generationId });
      assert.equal(activeGen?.status, ChunkGenerationStatus.ACTIVE);
      assert.ok(activeGen?.activatedAt);
    });

    test("subsequent cutover supersedes previous active generation under partial unique index", async () => {
      // 1. Stage and activate Generation 1
      const gen1 = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks1 = createSyntheticChunks(
        1,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen1.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen1.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: chunks1,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen1.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: null,
      });

      // 2. Stage Generation 2 (Reprocessing / New Extraction Version)
      const gen2 = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks2 = createSyntheticChunks(
        1,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen2.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen2.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: chunks2,
      });

      // 3. Cutover Generation 2 superseding Generation 1
      const finalDoc = await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen2.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: gen1.generationId, // Supersede gen1
      });

      assert.equal(finalDoc.activeChunkGenerationId, gen2.generationId);

      const dbGen1 = await ChunkGeneration.findOne({ generationId: gen1.generationId });
      assert.equal(dbGen1?.status, ChunkGenerationStatus.SUPERSEDED);
      assert.ok(dbGen1?.supersededAt);

      const dbGen2 = await ChunkGeneration.findOne({ generationId: gen2.generationId });
      assert.equal(dbGen2?.status, ChunkGenerationStatus.ACTIVE);

      // Verify partial unique index invariant: AT MOST ONE active generation exists in DB
      const activeGens = await ChunkGeneration.find({
        documentId: testDoc._id,
        status: ChunkGenerationStatus.ACTIVE,
      });
      assert.equal(activeGens.length, 1);
      assert.equal(activeGens[0].generationId, gen2.generationId);
    });
  });

  // =========================================================================
  // 9. Concurrent Cutover CAS Conflict
  // =========================================================================
  describe("9. Concurrent Cutover CAS Conflict", () => {
    test("rejects cutover if Document activeChunkGenerationId changed concurrently", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(
        1,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      // Concurrently update Document pointer to simulate a competing winner
      await DocumentModel.updateOne(
        { _id: testDoc._id },
        { $set: { activeChunkGenerationId: "competing_generation_123" } }
      );

      // Cutover expecting null previous generation must fail CAS
      await assert.rejects(
        () =>
          chunkPersistenceService.executeCutover({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionVersion: 1,
            expectedChunkCount: 1,
            expectedPreviousGenerationId: null, // Mismatched CAS precondition!
          }),
        (err: unknown) => {
          assert.ok(err instanceof ConcurrentGenerationConflictError);
          return true;
        }
      );

      // Verify generation remains in staging and was not marked active
      const genDb = await ChunkGeneration.findOne({ generationId: gen.generationId });
      assert.equal(genDb?.status, ChunkGenerationStatus.STAGING);
    });

    test("rejects cutover if Document activeExtractionVersion changed concurrently during standalone re-chunking", async () => {
      // Document has extractionVersion: 1
      await DocumentModel.updateOne(
        { _id: testDoc._id },
        { $set: { activeExtractionVersion: 1 } }
      );

      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(
        1,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      // Simulate concurrent extraction job completing and updating document activeExtractionVersion to 2
      await DocumentModel.updateOne(
        { _id: testDoc._id },
        { $set: { activeExtractionVersion: 2 } }
      );

      // Re-chunking cutover expects activeExtractionVersion: 1
      await assert.rejects(
        () =>
          chunkPersistenceService.executeCutover({
            documentId: testDoc._id,
            userId: testUser._id,
            jobId: testJob._id,
            leaseToken,
            generationId: gen.generationId,
            extractionVersion: 1,
            expectedChunkCount: 1,
            expectedPreviousGenerationId: null,
            expectedActiveExtractionVersion: 1, // Mismatched CAS expectation because active is now 2!
          }),
        (err: unknown) => {
          assert.ok(err instanceof ConcurrentGenerationConflictError);
          return true;
        }
      );

      // Staging generation remains in STAGING and document activeExtractionVersion remains 2
      const genDb = await ChunkGeneration.findOne({ generationId: gen.generationId });
      assert.equal(genDb?.status, ChunkGenerationStatus.STAGING);

      const doc = await DocumentModel.findById(testDoc._id);
      assert.equal(doc?.activeExtractionVersion, 2);
    });
  });

  // =========================================================================
  // 10. Recovery After Uncertain Commit Result
  // =========================================================================
  describe("10. Recovery After Uncertain Commit Result", () => {
    test("checkAlreadyCompletedGeneration detects when generation was successfully committed", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(
        2,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      // Worker retries or checks completion after simulated disconnect
      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration(
        testJob,
        1,
        testExtraction._id
      );

      assert.equal(checkResult.isCompleted, true);
      assert.equal(checkResult.activeGenerationId, gen.generationId);
      assert.equal(checkResult.chunkCount, 2);
    });

    test("checkAlreadyCompletedGeneration returns false if chunk count is corrupt or incomplete", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(
        2,
        testUser._id,
        testDoc._id,
        testExtraction._id,
        1,
        gen.generationId
      );

      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      // Artificially delete one chunk from DB
      await DocumentChunk.deleteOne({ generationId: gen.generationId, chunkIndex: 0 });

      // Verification fails scalar parity check (1 !== 2)
      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 2,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.equal(checkResult.isCompleted, false);
      assert.ok(checkResult.reason?.includes("does not match expected"));
    });

    test("checkAlreadyCompletedGeneration rejects when expectedChunkCount does not match", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(2, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 5, // Wrong expected count!
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
      assert.ok(checkResult.reason?.includes("Expected chunk count mismatch"));
    });

    test("checkAlreadyCompletedGeneration rejects when jobId belongs to a different job", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(2, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      const otherJob = await ProcessingJob.create({
        userId: testUser._id,
        documentId: testDoc._id,
        jobType: JobType.FULL_PROCESSING,
        status: JobStatus.PROCESSING,
        leaseToken: crypto.randomUUID(),
        lockedBy: "worker-other",
        lockedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 60000),
      });

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: otherJob,
        expectedChunkCount: 2,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
      assert.ok(checkResult.reason?.includes("jobId"));
    });

    test("checkAlreadyCompletedGeneration rejects when extraction lineage does not match", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(2, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      // Version mismatch
      const versionMismatch = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 2,
        targetExtractionVersion: 99,
        targetExtractionId: testExtraction._id,
      });
      assert.strictEqual(versionMismatch.isCompleted, false);
      assert.ok(versionMismatch.reason?.includes("extractionVersion"));

      // ID mismatch
      const idMismatch = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 2,
        targetExtractionVersion: 1,
        targetExtractionId: new Types.ObjectId(),
      });
      assert.strictEqual(idMismatch.isCompleted, false);
      assert.ok(idMismatch.reason?.includes("extractionId"));
    });

    test("checkAlreadyCompletedGeneration rejects when extra chunks exist in database", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(2, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      // Insert extra chunk manually
      await DocumentChunk.create({
        documentId: testDoc._id,
        userId: testUser._id,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunkIndex: 2,
        content: "Extra chunk content",
        characterCount: 19,
        pageNumber: 1,
        pageStart: 1,
        pageEnd: 1,
        startOffset: 100,
        endOffset: 119,
        chunkerVersion: "1.0.0",
        metadata: { pageNumber: 1, payloadHash: "dummy" },
      });

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 2,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
      assert.ok(checkResult.reason?.includes("does not match expected"));
    });

    test("checkAlreadyCompletedGeneration rejects when one chunk's content has changed", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(2, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      // Tamper with chunk 0 content in DB
      await DocumentChunk.updateOne(
        { generationId: gen.generationId, chunkIndex: 0 },
        { $set: { content: "Tampered corrupt text" } }
      );

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 2,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
      assert.ok(checkResult.reason?.includes("hash mismatch") || checkResult.reason?.includes("payloadHash"));
    });

    test("checkAlreadyCompletedGeneration rejects when two chunk contents have been swapped", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(2, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      // Swap contents between chunk 0 and chunk 1 in DB
      const chunk0 = await DocumentChunk.findOne({ generationId: gen.generationId, chunkIndex: 0 });
      const chunk1 = await DocumentChunk.findOne({ generationId: gen.generationId, chunkIndex: 1 });
      assert.ok(chunk0 && chunk1);

      await DocumentChunk.updateOne({ _id: chunk0._id }, { $set: { content: chunk1.content } });
      await DocumentChunk.updateOne({ _id: chunk1._id }, { $set: { content: chunk0.content } });

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 2,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
    });

    test("checkAlreadyCompletedGeneration rejects when a chunk has incorrect offsets or page metadata", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(2, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      // Modify startOffset on chunk 1
      await DocumentChunk.updateOne(
        { generationId: gen.generationId, chunkIndex: 1 },
        { $set: { startOffset: 9999 } }
      );

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 2,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
    });

    test("checkAlreadyCompletedGeneration rejects when a chunk has a different extraction lineage", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(2, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      // Modify extractionVersion on chunk 0
      await DocumentChunk.updateOne(
        { generationId: gen.generationId, chunkIndex: 0 },
        { $set: { extractionVersion: 999 } }
      );

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 2,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
    });

    test("checkAlreadyCompletedGeneration rejects when stored payloadHash does not match canonical payload", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 2,
      });

      const chunks = createSyntheticChunks(2, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 2,
        expectedPreviousGenerationId: null,
      });

      // Modify payloadHash directly in metadata
      await DocumentChunk.updateOne(
        { generationId: gen.generationId, chunkIndex: 0 },
        { $set: { "metadata.payloadHash": "corrupted_hash_value" } }
      );

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 2,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
      assert.ok(checkResult.reason?.includes("payloadHash does not match recomputed canonical hash"));
    });

    test("checkAlreadyCompletedGeneration rejects when characterCount is modified with text unchanged", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: null,
      });

      // Modify characterCount in database (leaving text and count intact)
      await DocumentChunk.updateOne(
        { generationId: gen.generationId, chunkIndex: 0 },
        { $set: { characterCount: 999 } }
      );

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 1,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
    });

    test("checkAlreadyCompletedGeneration rejects when pageStart or pageEnd is modified with text unchanged", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: null,
      });

      // Modify pageStart in database
      await DocumentChunk.updateOne(
        { generationId: gen.generationId, chunkIndex: 0 },
        { $set: { pageStart: 5, pageEnd: 5 } }
      );

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 1,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
    });

    test("checkAlreadyCompletedGeneration rejects when startOffset or endOffset is modified with text unchanged", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: null,
      });

      // Modify startOffset in database
      await DocumentChunk.updateOne(
        { generationId: gen.generationId, chunkIndex: 0 },
        { $set: { startOffset: 25 } }
      );

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 1,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
    });

    test("checkAlreadyCompletedGeneration rejects when chunkerVersion is modified", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: null,
      });

      // Modify chunkerVersion in database
      await DocumentChunk.updateOne(
        { generationId: gen.generationId, chunkIndex: 0 },
        { $set: { chunkerVersion: "v99.0.0-modified" } }
      );

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 1,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
    });

    test("checkAlreadyCompletedGeneration rejects when metadata.section or metadata.heading is modified", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: null,
      });

      // Modify metadata.section in database
      await DocumentChunk.updateOne(
        { generationId: gen.generationId, chunkIndex: 0 },
        { $set: { "metadata.section": "TamperedSection" } }
      );

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 1,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
    });

    test("checkAlreadyCompletedGeneration rejects when metadata.pageSpans is modified", async () => {
      const gen = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: null,
      });

      // Modify metadata.pageSpans in database
      await DocumentChunk.updateOne(
        { generationId: gen.generationId, chunkIndex: 0 },
        {
          $set: {
            "metadata.pageSpans": [
              { pageNumber: 99, startOffset: 0, endOffset: 50 },
            ],
          },
        }
      );

      const checkResult = await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job: testJob,
        expectedChunkCount: 1,
        expectedChunks: chunks,
        targetExtractionVersion: 1,
        targetExtractionId: testExtraction._id,
      });

      assert.strictEqual(checkResult.isCompleted, false);
    });
  });

  // =========================================================================
  // 11. Preservation of Superseded Generations (No Destructive Cleanup)
  // =========================================================================
  describe("11. Preservation of Superseded Generations", () => {
    test("confirms chunks and generation records for superseded generations are preserved", async () => {
      // 1. Activate Generation 1
      const gen1 = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks1 = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen1.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen1.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: chunks1,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen1.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: null,
      });

      // 2. Activate Generation 2 (superseding Generation 1)
      const gen2 = await chunkPersistenceService.createStagingGeneration({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        extractionDoc: testExtraction,
        expectedChunkCount: 1,
      });

      const chunks2 = createSyntheticChunks(1, testUser._id, testDoc._id, testExtraction._id, 1, gen2.generationId);
      await chunkPersistenceService.persistChunksInBatches({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen2.generationId,
        extractionId: testExtraction._id,
        extractionVersion: 1,
        chunks: chunks2,
      });

      await chunkPersistenceService.executeCutover({
        documentId: testDoc._id,
        userId: testUser._id,
        jobId: testJob._id,
        leaseToken,
        generationId: gen2.generationId,
        extractionVersion: 1,
        expectedChunkCount: 1,
        expectedPreviousGenerationId: gen1.generationId,
      });

      // 3. Confirm Phase 4.3.3 preserved superseded data:
      const gen1Record = await ChunkGeneration.findOne({ generationId: gen1.generationId });
      assert.ok(gen1Record);
      assert.equal(gen1Record.status, ChunkGenerationStatus.SUPERSEDED);

      const gen1Chunks = await DocumentChunk.find({ generationId: gen1.generationId });
      assert.equal(gen1Chunks.length, 1);
      assert.equal(gen1Chunks[0].content, chunks1[0].content);
    });
  });
});
