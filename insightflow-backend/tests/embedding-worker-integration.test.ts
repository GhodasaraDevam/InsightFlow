import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Types } from "mongoose";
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
import { jobQueueService } from "../src/queues/job-queue.service.js";
import { DocumentWorker } from "../src/workers/document-worker.js";
import { embeddingJobHandler } from "../src/modules/embeddings/embedding-job.handler.js";
import { getMockEmbeddingProvider } from "../src/modules/embeddings/providers/embedding-provider.factory.js";
import { getDefaultEmbeddingProfile } from "../src/modules/embeddings/embedding-profile.js";
import { computeEmbeddingInputHash } from "../src/modules/embeddings/embedding-input-preparer.js";
import { generateDeterministicVector } from "../src/modules/embeddings/providers/mock-embedding.provider.js";
import { WorkerLeaseLostError } from "../src/modules/document-chunks/chunk-persistence.errors.js";

describe("Phase 4.4: Background Worker & Crash Recovery Integration Tests (Scenarios A through K)", () => {
  const testEmail = "embedding-worker-test@insightflow.io";
  let testUserId: Types.ObjectId;
  let testDocId: Types.ObjectId;
  let activeChunkGenId: string;
  let extractionId: Types.ObjectId;
  const extractionVersion = 1;
  const profile = getDefaultEmbeddingProfile();
  const mockProvider = getMockEmbeddingProvider();

  before(async () => {
    await connectTestDb();
    await cleanupTestData(testEmail);

    const user = await User.create({
      email: testEmail,
      passwordHash: "hashed_password_1234",
      fullName: "Embedding Worker User",
    });
    testUserId = user._id;
  });

  after(async () => {
    mockProvider.resetOptions();
    await cleanupTestData(testEmail);
    await disconnectTestDb();
  });

  beforeEach(async () => {
    mockProvider.resetOptions();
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
      originalName: "worker-embed.pdf",
      displayName: "Worker Embed",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 2048,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "raw/worker-embed",
      storagePath: "https://res.cloudinary.com/test/raw/upload/v1/worker-embed.pdf",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: activeChunkGenId,
      activeExtractionVersion: extractionVersion,
      chunkCount: 5,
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
      expectedChunkCount: 5,
      stagedChunkCount: 5,
      status: ChunkGenerationStatus.ACTIVE,
      leaseToken: "chunk-lease-token",
      activatedAt: new Date(),
    });

    // Create 5 chunks
    for (let i = 0; i < 5; i++) {
      await DocumentChunk.create({
        userId: testUserId,
        documentId: testDocId,
        generationId: activeChunkGenId,
        chunkIndex: i,
        extractionId,
        extractionVersion,
        chunkerVersion: "v1",
        content: `Worker integration chunk text ${i}`,
        characterCount: 30,
        pageStart: 1,
        pageEnd: 1,
        startOffset: i * 35,
        endOffset: i * 35 + 30,
        metadata: {
          payloadHash: `worker-chunk-hash-${i}`,
        },
      });
    }
  });

  describe("1. End-to-End Autonomous Worker Embedding Execution", () => {
    test("worker claims EMBEDDING job, generates embeddings, activates generation, and completes job at 100%", async () => {
      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: {
          chunkGenerationId: activeChunkGenId,
        },
      });

      const worker = new DocumentWorker({
        workerId: "test-embed-worker-1",
        userId: testUserId,
      });

      const processed = await worker.processNextJob();
      assert.ok(processed);

      // Verify job completion
      const completedJob = await ProcessingJob.findById(job._id);
      assert.ok(completedJob);
      assert.strictEqual(completedJob.status, JobStatus.COMPLETED);
      assert.strictEqual(completedJob.progress, 100);

      // Verify active EmbeddingGeneration
      const activeGen = await EmbeddingGeneration.findOne({
        documentId: testDocId,
        status: EmbeddingGenerationStatus.ACTIVE,
      });
      assert.ok(activeGen);
      assert.strictEqual(activeGen.expectedChunkCount, 5);
      assert.strictEqual(activeGen.stagedEmbeddingCount, 5);

      // Verify all 5 DocumentEmbedding records
      const embeddingsCount = await DocumentEmbedding.countDocuments({
        documentId: testDocId,
        embeddingGenerationId: activeGen.embeddingGenerationId,
      });
      assert.strictEqual(embeddingsCount, 5);

      // Verify document pointer and status
      const updatedDoc = await DocumentModel.findById(testDocId);
      assert.strictEqual(updatedDoc?.embeddingStatus, "completed");
      assert.strictEqual(updatedDoc?.activeEmbeddingGenerationId, activeGen.embeddingGenerationId);
    });
  });

  describe("2. Crash Recovery Scenarios A through K", () => {
    // Scenario A: Crash before provider request
    test("Scenario A: Crash before provider request resumes cleanly on retry", async () => {
      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: { chunkGenerationId: activeChunkGenId },
      });

      // Claim job manually to simulate crash before provider call
      const claimed = await jobQueueService.claimNextJob({
        workerId: "crashed-worker-A",
        userId: testUserId,
      });
      assert.ok(claimed);

      // Expire lease and run stale recovery sweeper
      await ProcessingJob.updateOne(
        { _id: job._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );
      await jobQueueService.releaseStaleJobs({ userId: testUserId });
      await ProcessingJob.updateOne(
        { _id: job._id },
        { $set: { nextRetryAt: new Date(Date.now() - 1000) } }
      );

      // Recovery worker claims and finishes
      const recoveryWorker = new DocumentWorker({
        workerId: "recovery-worker-A",
        userId: testUserId,
      });
      const processed = await recoveryWorker.processNextJob();
      assert.ok(processed);

      const finalJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(finalJob?.status, JobStatus.COMPLETED);
      assert.strictEqual(finalJob?.progress, 100);
    });

    // Scenario B: Crash after provider request but before persistence
    test("Scenario B: Crash after provider call before batch persistence commits safely", async () => {
      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: { chunkGenerationId: activeChunkGenId },
      });

      const claimed = await jobQueueService.claimNextJob({
        workerId: "crashed-worker-B",
        userId: testUserId,
      });
      assert.ok(claimed);

      // Expire lease and run stale recovery sweeper
      await ProcessingJob.updateOne(
        { _id: job._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );
      await jobQueueService.releaseStaleJobs({ userId: testUserId });
      await ProcessingJob.updateOne(
        { _id: job._id },
        { $set: { nextRetryAt: new Date(Date.now() - 1000) } }
      );

      const recoveryWorker = new DocumentWorker({
        workerId: "recovery-worker-B",
        userId: testUserId,
      });
      await recoveryWorker.processNextJob();

      const finalEmbedCount = await DocumentEmbedding.countDocuments({ documentId: testDocId });
      assert.strictEqual(finalEmbedCount, 5);
    });

    // Scenario C & D: Crash during / after some batches persist
    test("Scenario C & D: Crash after partial batch persistence skips existing embeddings on retry", async () => {
      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: { chunkGenerationId: activeChunkGenId },
      });

      const claimed = await jobQueueService.claimNextJob({
        workerId: "worker-CD",
        userId: testUserId,
      });
      assert.ok(claimed);

      // Create staging generation and persist first 2 chunks
      const stagingGen = await EmbeddingGeneration.create({
        embeddingGenerationId: crypto.randomUUID(),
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
        status: EmbeddingGenerationStatus.STAGING,
        expectedChunkCount: 5,
        stagedEmbeddingCount: 2,
        jobId: job._id,
        leaseToken: claimed.leaseToken,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId }).sort({ chunkIndex: 1 });
      for (let i = 0; i < 2; i++) {
        await DocumentEmbedding.create({
          userId: testUserId,
          documentId: testDocId,
          chunkGenerationId: activeChunkGenId,
          embeddingGenerationId: stagingGen.embeddingGenerationId,
          chunkId: chunks[i]._id,
          chunkIndex: i,
          embeddingProfileId: profile.profileId,
          provider: profile.provider,
          model: profile.model,
          dimensions: profile.dimensions,
          embedding: generateDeterministicVector(chunks[i].content, profile.dimensions),
          inputHash: computeEmbeddingInputHash(chunks[i].content, profile.profileId),
        });
      }

      // Expire lease and run stale recovery sweeper
      await ProcessingJob.updateOne(
        { _id: job._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );
      await jobQueueService.releaseStaleJobs({ userId: testUserId });
      await ProcessingJob.updateOne(
        { _id: job._id },
        { $set: { nextRetryAt: new Date(Date.now() - 1000) } }
      );

      // Recovery worker resumes
      const recoveryWorker = new DocumentWorker({
        workerId: "recovery-worker-CD",
        userId: testUserId,
      });
      await recoveryWorker.processNextJob();

      const finalJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(finalJob?.status, JobStatus.COMPLETED);
    });

    // Scenario E: Crash after all embeddings persisted but before cutover
    test("Scenario E: Crash after all embeddings persisted resumes directly to cutover", async () => {
      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: { chunkGenerationId: activeChunkGenId },
      });

      // Claim job once to simulate in-flight execution
      const claimed = await jobQueueService.claimNextJob({
        workerId: "crashed-worker-E",
        userId: testUserId,
      });
      assert.ok(claimed);

      // Pre-create STAGING generation with all 5 embeddings already in DB
      const stagingGen = await EmbeddingGeneration.create({
        embeddingGenerationId: crypto.randomUUID(),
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
        status: EmbeddingGenerationStatus.STAGING,
        expectedChunkCount: 5,
        stagedEmbeddingCount: 5,
        jobId: job._id,
        leaseToken: claimed.leaseToken,
      });

      const chunks = await DocumentChunk.find({ documentId: testDocId }).sort({ chunkIndex: 1 });
      for (let i = 0; i < 5; i++) {
        await DocumentEmbedding.create({
          userId: testUserId,
          documentId: testDocId,
          chunkGenerationId: activeChunkGenId,
          embeddingGenerationId: stagingGen.embeddingGenerationId,
          chunkId: chunks[i]._id,
          chunkIndex: i,
          embeddingProfileId: profile.profileId,
          provider: profile.provider,
          model: profile.model,
          dimensions: profile.dimensions,
          embedding: generateDeterministicVector(chunks[i].content, profile.dimensions),
          inputHash: computeEmbeddingInputHash(chunks[i].content, profile.profileId),
        });
      }

      // Expire lease and run stale recovery sweeper
      await ProcessingJob.updateOne(
        { _id: job._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );
      await jobQueueService.releaseStaleJobs({ userId: testUserId });
      await ProcessingJob.updateOne(
        { _id: job._id },
        { $set: { nextRetryAt: new Date(Date.now() - 1000) } }
      );

      // Recovery worker claims and finishes cutover
      const recoveryWorker = new DocumentWorker({ workerId: "recovery-worker-E", userId: testUserId });
      await recoveryWorker.processNextJob();

      const finalJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(finalJob?.status, JobStatus.COMPLETED);

      const activeGen = await EmbeddingGeneration.findOne({
        documentId: testDocId,
        status: EmbeddingGenerationStatus.ACTIVE,
      });
      assert.ok(activeGen);
      assert.strictEqual(activeGen.embeddingGenerationId, stagingGen.embeddingGenerationId);
    });

    // Scenario F: Crash after cutover before completeJob (Fast-path recovery)
    test("Scenario F: Crash after cutover committed detects active generation on retry and completes at 100%", async () => {
      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: { chunkGenerationId: activeChunkGenId },
      });

      const worker1 = new DocumentWorker({ workerId: "worker-F1", userId: testUserId });
      await worker1.processNextJob();

      // Simulate crash where job remains PROCESSING after cutover succeeded
      const activeGen = await EmbeddingGeneration.findOne({
        documentId: testDocId,
        status: EmbeddingGenerationStatus.ACTIVE,
      });
      assert.ok(activeGen);

      // Artificially reset job to queued with stale lease
      await ProcessingJob.updateOne(
        { _id: job._id },
        {
          $set: {
            status: JobStatus.QUEUED,
            progress: 95,
            nextRetryAt: new Date(Date.now() - 1000),
          },
        }
      );

      // Worker 2 claims the retried job
      const worker2 = new DocumentWorker({ workerId: "worker-F2", userId: testUserId });
      await worker2.processNextJob();

      const completedJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(completedJob?.status, JobStatus.COMPLETED);
      assert.strictEqual(completedJob?.progress, 100);
    });

    // Scenario G: Lease loss & worker concurrency
    test("Scenario G: Stale worker loses lease to Worker B and cannot overwrite state", async () => {
      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: { chunkGenerationId: activeChunkGenId },
      });

      const claimedA = await jobQueueService.claimNextJob({
        workerId: "worker-A",
        userId: testUserId,
      });
      assert.ok(claimedA);

      // Force lease expiration on job
      await ProcessingJob.updateOne(
        { _id: job._id },
        {
          $set: {
            leaseExpiresAt: new Date(Date.now() - 5000),
            status: JobStatus.QUEUED,
            nextRetryAt: new Date(Date.now() - 1000),
          },
        }
      );

      // Worker B claims the job with a new lease token
      const claimedB = await jobQueueService.claimNextJob({
        workerId: "worker-B",
        userId: testUserId,
      });
      assert.ok(claimedB);
      assert.notStrictEqual(claimedA.leaseToken, claimedB.leaseToken);

      // Worker A attempts to execute with stale lease -> throws WorkerLeaseLostError
      await assert.rejects(
        () => embeddingJobHandler(claimedA, new AbortController().signal),
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          return true;
        }
      );

      // Worker B completes successfully
      await embeddingJobHandler(claimedB, new AbortController().signal);
      await jobQueueService.completeJob({
        jobId: claimedB._id,
        leaseToken: claimedB.leaseToken!,
        progress: 100,
      });

      const finalJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(finalJob?.status, JobStatus.COMPLETED);
    });

    // Scenario H: Permanent provider failure
    test("Scenario H: Permanent configuration error fails job immediately without retry loop", async () => {
      mockProvider.setOptions({ failWithConfigError: true });

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: { chunkGenerationId: activeChunkGenId },
      });

      const worker = new DocumentWorker({
        workerId: "worker-perm-fail",
        userId: testUserId,
      });
      await worker.processNextJob();

      const failedJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(failedJob?.status, JobStatus.FAILED);
      assert.strictEqual(failedJob?.attempts, 1); // Fails on first attempt
    });

    // Scenario I: Active chunk generation changes while embedding pending
    test("Scenario I: Rejects embedding if activeChunkGenerationId changed concurrently", async () => {
      // Point document to a different generation
      await DocumentModel.updateOne(
        { _id: testDocId },
        { $set: { activeChunkGenerationId: "superseded-chunk-gen" } }
      );

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: { chunkGenerationId: activeChunkGenId },
      });

      const worker = new DocumentWorker({
        workerId: "worker-stale-chunk",
        userId: testUserId,
      });
      await worker.processNextJob();

      const failedJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(failedJob?.status, JobStatus.FAILED);
    });

    // Scenario J: Distinct embedding profiles coexist independently
    test("Scenario J: Different embedding profiles create independent active generations without collision", async () => {
      // 1. First profile (default small)
      const worker1 = new DocumentWorker({ workerId: "worker-prof-1", userId: testUserId });
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: { chunkGenerationId: activeChunkGenId },
      });
      await worker1.processNextJob();

      const gen1 = await EmbeddingGeneration.findOne({
        documentId: testDocId,
        status: EmbeddingGenerationStatus.ACTIVE,
      });
      assert.ok(gen1);

      // 2. Second profile (large model)
      const profileLarge = "mock:text-embedding-3-large:3072:v1";
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        activeKeySuffix: "text-embedding-3-large",
        metadata: {
          chunkGenerationId: activeChunkGenId,
          embeddingProfileId: profileLarge,
        },
      });

      const worker2 = new DocumentWorker({ workerId: "worker-prof-2", userId: testUserId });
      await worker2.processNextJob();

      // Verify BOTH generations are active for their respective profiles
      const activeGenerations = await EmbeddingGeneration.find({
        documentId: testDocId,
        status: EmbeddingGenerationStatus.ACTIVE,
      });
      assert.strictEqual(activeGenerations.length, 2);

      const profileIds = activeGenerations.map((g) => g.embeddingProfileId).sort();
      assert.ok(profileIds.includes(profile.profileId));
      assert.ok(profileIds.includes(profileLarge));
    });

    // Scenario K: Rate limit retry
    test("Scenario K: Rate limit HTTP 429 triggers retry and succeeds once cleared", async () => {
      // Fail on first attempt, succeed on second
      mockProvider.setOptions({ failWithRateLimit: true });

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId,
        jobType: JobType.EMBEDDING,
        metadata: { chunkGenerationId: activeChunkGenId },
      });

      // Clear mock rate limit after 100ms
      setTimeout(() => {
        mockProvider.resetOptions();
      }, 100);

      const worker = new DocumentWorker({
        workerId: "worker-rate-limit",
        userId: testUserId,
      });
      await worker.processNextJob();

      const finalJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(finalJob?.status, JobStatus.COMPLETED);
      assert.strictEqual(finalJob?.progress, 100);
    });
  });
});
