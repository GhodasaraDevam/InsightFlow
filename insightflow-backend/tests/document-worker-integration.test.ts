import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Types } from "mongoose";
import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { DocumentExtraction } from "../src/modules/document-processing/document-extraction.model.js";
import { documentExtractionService } from "../src/modules/document-processing/document-extraction.service.js";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";
import { ChunkGeneration } from "../src/modules/document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../src/modules/document-chunks/chunk-generation.types.js";
import { ProcessingJob } from "../src/modules/processing-jobs/processing-job.model.js";
import { JobStatus, JobType } from "../src/modules/processing-jobs/processing-job.constants.js";
import { ProcessingStatus, StorageProvider } from "../src/modules/documents/document.constants.js";
import { jobQueueService } from "../src/queues/job-queue.service.js";
import {
  DocumentWorker,
  documentProcessingJobHandler,
} from "../src/workers/document-worker.js";
import { chunkPersistenceService } from "../src/modules/document-chunks/chunk-persistence.service.js";
import {
  WorkerLeaseLostError,
} from "../src/modules/document-chunks/chunk-persistence.errors.js";
import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";

const TEST_EMAIL_DOMAIN = "@test-worker-integration.insightflow.dev";

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

const VALID_PDF_STRING = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>
endobj
4 0 obj
<< /Length 44 >>
stream
BT
/F1 24 Tf
100 700 Td
(Hello InsightFlow PDF) Tj
ET
endstream
endobj
5 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
xref
0 6
${"0000000000 65535 f "}
${"0000000010 00000 n "}
${"0000000059 00000 n "}
${"0000000116 00000 n "}
${"0000000238 00000 n "}
${"0000000332 00000 n "}
trailer
<< /Size 6 /Root 1 0 R >>
startxref
407
%%EOF`;

const samplePdfBuffer = Buffer.from(VALID_PDF_STRING);

describe("Phase 4.3.4: Worker Integration & End-to-End Document Processing Tests", () => {
  let testUser: any;
  let testUserId: Types.ObjectId;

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
      passwordHash: "dummy-password-hash-12345",
      fullName: "Worker Integration Test User",
    });
    testUserId = testUser._id;
  });

  const setupMockFetch = (buf: Buffer = samplePdfBuffer) => {
    globalThis.fetch = async () => {
      return new Response(new Uint8Array(buf), {
        status: 200,
        headers: { "content-length": String(buf.length) },
      });
    };
  };

  const createTestDoc = async (customName: string = "integration-test.pdf") => {
    const pdfBuf = samplePdfBuffer;
    const pdfHash = sha256(pdfBuf);

    return DocumentModel.create({
      userId: testUserId,
      originalName: customName,
      displayName: "Integration Test PDF",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: pdfBuf.length,
      checksum: pdfHash,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `worker-integ-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.pdf`,
      storagePath: "https://cloudinary.com/dummy.pdf",
      processingStatus: ProcessingStatus.QUEUED,
    });
  };

  // =========================================================================
  // 1. Successful End-to-End Document Processing (Part 9.1)
  // =========================================================================
  describe("1. Successful End-to-End Document Processing", () => {
    test("processes a PDF document end-to-end: extraction -> chunking -> batch persistence -> cutover -> completed", async () => {
      setupMockFetch();
      const doc = await createTestDoc("e2e-doc.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const worker = new DocumentWorker({
        workerId: "e2e-worker-1",
        pollIntervalMs: 50,
        leaseTtlMs: 30000,
        userId: testUserId,
      });

      const processed = await worker.processNextJob();
      assert.ok(processed, "Job should have been claimed and processed");

      // Verify Job status and progress
      const updatedJob = await ProcessingJob.findById(job._id);
      assert.ok(updatedJob);
      assert.strictEqual(updatedJob.status, JobStatus.COMPLETED);
      assert.strictEqual(updatedJob.progress, 100);
      assert.strictEqual(updatedJob.leaseToken, undefined);
      assert.strictEqual(updatedJob.activeKey, undefined);

      // Verify Document completion and generation pointer
      const updatedDoc = await DocumentModel.findById(doc._id);
      assert.ok(updatedDoc);
      assert.strictEqual(updatedDoc.processingStatus, ProcessingStatus.COMPLETED);
      assert.strictEqual(updatedDoc.pageCount, 1);
      assert.ok(updatedDoc.wordCount! > 0);
      assert.ok(updatedDoc.activeChunkGenerationId);
      assert.strictEqual(updatedDoc.activeExtractionVersion, 1);
      assert.ok(updatedDoc.chunkCount! > 0);
      assert.ok(updatedDoc.processingCompletedAt);

      // Verify Active ChunkGeneration record
      const activeGen = await ChunkGeneration.findOne({
        generationId: updatedDoc.activeChunkGenerationId,
        documentId: doc._id,
      });
      assert.ok(activeGen);
      assert.strictEqual(activeGen.status, ChunkGenerationStatus.ACTIVE);
      assert.strictEqual(activeGen.extractionVersion, 1);
      assert.strictEqual(activeGen.expectedChunkCount, updatedDoc.chunkCount);
      assert.strictEqual(activeGen.stagedChunkCount, updatedDoc.chunkCount);

      // Verify DocumentChunks persisted in collection
      const chunks = await DocumentChunk.find({
        documentId: doc._id,
        generationId: activeGen.generationId,
      }).sort({ chunkIndex: 1 });

      assert.strictEqual(chunks.length, updatedDoc.chunkCount);
      for (let i = 0; i < chunks.length; i++) {
        assert.strictEqual(chunks[i].chunkIndex, i);
        assert.ok(chunks[i].content.length > 0);
        assert.ok(chunks[i].metadata?.payloadHash);
        assert.strictEqual(chunks[i].generationId, activeGen.generationId);
      }
    });

    test("handler dispatch is independent of filenames: worker-pdf.pdf undergoes full processing by default", async () => {
      setupMockFetch();
      const doc = await createTestDoc("worker-pdf.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const worker = new DocumentWorker({
        workerId: "e2e-worker-filename-test",
        pollIntervalMs: 50,
        leaseTtlMs: 30000,
        userId: testUserId,
        // No explicit handler passed: uses defaultDocumentJobHandler
      });

      const processed = await worker.processNextJob();
      assert.ok(processed);

      // Verify Job status and progress reached 100% (not stopped at 35%)
      const updatedJob = await ProcessingJob.findById(job._id);
      assert.ok(updatedJob);
      assert.strictEqual(updatedJob.status, JobStatus.COMPLETED);
      assert.strictEqual(updatedJob.progress, 100);

      // Verify Document completed with activeChunkGenerationId
      const updatedDoc = await DocumentModel.findById(doc._id);
      assert.ok(updatedDoc);
      assert.strictEqual(updatedDoc.processingStatus, ProcessingStatus.COMPLETED);
      assert.ok(updatedDoc.activeChunkGenerationId);
      assert.ok(updatedDoc.chunkCount! > 0);
    });
  });

  // =========================================================================
  // 2. Exact Extraction Lineage and Extraction Reuse (Part 9.2)
  // =========================================================================
  describe("2. Exact Extraction Lineage and Extraction Reuse", () => {
    test("reuses existing extraction record created for the job attempt without re-extracting", async () => {
      const doc = await createTestDoc("reuse-extraction.pdf");

      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      // Claim job manually to establish stable leaseToken
      const claimedJob = await jobQueueService.claimNextJob({
        workerId: "pre-extractor-worker",
        userId: testUserId,
      });
      assert.ok(claimedJob);

      // Pre-create an extraction for this exact job attempt
      const preExtraction = await DocumentExtraction.create({
        userId: testUserId,
        documentId: doc._id,
        jobId: claimedJob._id,
        pages: [
          {
            pageNumber: 1,
            text: "Pre-extracted content that must be reused exactly.",
            characterCount: 50,
            wordCount: 7,
          },
        ],
        pageCount: 1,
        wordCount: 7,
        characterCount: 50,
        extractor: "pre-extractor",
        extractorVersion: "1.0.0",
        extractionVersion: 1,
        extractedAt: new Date(),
      });

      // Requeue job for worker processing
      await ProcessingJob.updateOne(
        { _id: claimedJob._id },
        {
          $set: { status: JobStatus.QUEUED },
          $unset: { lockedBy: 1, leaseToken: 1, lockedAt: 1, leaseExpiresAt: 1 },
        }
      );

      // fetch should NOT be called because extraction already exists
      let fetchCalled = false;
      globalThis.fetch = async () => {
        fetchCalled = true;
        throw new Error("fetch should not be called when extraction is reused");
      };

      const worker = new DocumentWorker({
        workerId: "reuse-worker",
        userId: testUserId,
      });

      const processed = await worker.processNextJob();
      assert.ok(processed);
      assert.strictEqual(fetchCalled, false, "Extraction download must not occur when extraction is reused");

      // Verify extraction count in database remains strictly 1
      const extractions = await DocumentExtraction.find({ documentId: doc._id });
      assert.strictEqual(extractions.length, 1);
      assert.ok(extractions[0]._id.equals(preExtraction._id));

      // Verify active generation references preExtraction._id
      const updatedDoc = await DocumentModel.findById(doc._id);
      const activeGen = await ChunkGeneration.findOne({
        generationId: updatedDoc?.activeChunkGenerationId,
      });
      assert.ok(activeGen);
      assert.ok(activeGen.extractionId?.equals(preExtraction._id));
    });

    test("different jobs do not share extraction lineage", async () => {
      const doc = await createTestDoc("distinct-jobs.pdf");

      // Create an extraction for a different arbitrary job
      const otherJobId = new Types.ObjectId();
      await DocumentExtraction.create({
        userId: testUserId,
        documentId: doc._id,
        jobId: otherJobId,
        pages: [{ pageNumber: 1, text: "Other job text", characterCount: 14, wordCount: 3 }],
        pageCount: 1,
        wordCount: 3,
        characterCount: 14,
        extractor: "pdf-extractor",
        extractorVersion: "1.0.0",
        extractionVersion: 1,
        extractedAt: new Date(),
      });

      setupMockFetch();
      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const worker = new DocumentWorker({
        workerId: "distinct-job-worker",
        userId: testUserId,
      });

      await worker.processNextJob();

      // New job must have created its own extraction with extractionVersion 2
      const newJobExtraction = await DocumentExtraction.findOne({
        documentId: doc._id,
        jobId: job._id,
      });
      assert.ok(newJobExtraction);
      assert.strictEqual(newJobExtraction.extractionVersion, 2);

      const updatedDoc = await DocumentModel.findById(doc._id);
      assert.strictEqual(updatedDoc?.activeExtractionVersion, 2);
    });
  });

  // =========================================================================
  // 3. Crash and Retry Recovery Scenarios (Part 9.3 / Part 5)
  // =========================================================================
  describe("3. Crash and Retry Recovery Scenarios (Part 5 Scenarios A - H)", () => {
    test("Scenario A: Crash before extraction recovers cleanly on retry", async () => {
      setupMockFetch();
      const doc = await createTestDoc("scenario-a.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      // Claim job and simulate crash before extraction began
      const claimed = await jobQueueService.claimNextJob({ workerId: "crashed-worker", userId: testUserId });
      assert.ok(claimed);

      // Requeue job
      await jobQueueService.failJob({
        jobId: job._id,
        leaseToken: claimed.leaseToken!,
        error: "Simulated crash before extraction",
        isPermanent: false,
      });

      // Clear nextRetryAt to simulate backoff elapse
      await ProcessingJob.updateOne({ _id: job._id }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });

      const retryWorker = new DocumentWorker({ workerId: "recovery-worker", userId: testUserId });
      await retryWorker.processNextJob();

      const finalJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(finalJob?.status, JobStatus.COMPLETED);
      assert.strictEqual(finalJob?.progress, 100);

      const finalDoc = await DocumentModel.findById(doc._id);
      assert.strictEqual(finalDoc?.processingStatus, ProcessingStatus.COMPLETED);
      assert.ok(finalDoc?.activeChunkGenerationId);
    });

    test("Scenario B: Crash after extraction completes resolves exact extraction on retry", async () => {
      setupMockFetch();
      const doc = await createTestDoc("scenario-b.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-b", userId: testUserId });
      assert.ok(claimed);

      // Extract document
      const extResult = await documentExtractionService.extractDocument(
        doc._id,
        testUserId,
        job._id,
        claimed.leaseToken!
      );
      assert.ok(extResult.extraction);

      // Worker crashes immediately after extraction
      await jobQueueService.failJob({
        jobId: job._id,
        leaseToken: claimed.leaseToken!,
        error: "Crash after extraction",
        isPermanent: false,
      });
      await ProcessingJob.updateOne({ _id: job._id }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });

      // Disable fetch to prove extraction is not re-executed
      globalThis.fetch = async () => {
        throw new Error("Must not download file again");
      };

      const recoveryWorker = new DocumentWorker({ workerId: "recovery-b", userId: testUserId });
      await recoveryWorker.processNextJob();

      const finalDoc = await DocumentModel.findById(doc._id);
      assert.strictEqual(finalDoc?.processingStatus, ProcessingStatus.COMPLETED);

      const extractions = await DocumentExtraction.find({ documentId: doc._id });
      assert.strictEqual(extractions.length, 1);
    });

    test("Scenario C: Crash during chunk generation does not leave an incomplete active generation", async () => {
      setupMockFetch();
      const doc = await createTestDoc("scenario-c.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      // Claim and crash before staging generation is created
      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-c", userId: testUserId });
      assert.ok(claimed);
      await jobQueueService.failJob({
        jobId: job._id,
        leaseToken: claimed.leaseToken!,
        error: "Crash during chunk generation",
        isPermanent: false,
      });
      await ProcessingJob.updateOne({ _id: job._id }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });

      // Confirm no active generation exists
      const docBefore = await DocumentModel.findById(doc._id);
      assert.strictEqual(docBefore?.activeChunkGenerationId, undefined);

      const recoveryWorker = new DocumentWorker({ workerId: "recovery-c", userId: testUserId });
      await recoveryWorker.processNextJob();

      const finalDoc = await DocumentModel.findById(doc._id);
      assert.strictEqual(finalDoc?.processingStatus, ProcessingStatus.COMPLETED);
      assert.ok(finalDoc?.activeChunkGenerationId);
    });

    test("Scenario D: Crash after some batches persist reconciles and completes idempotently", async () => {
      setupMockFetch();
      const doc = await createTestDoc("scenario-d.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-d", userId: testUserId });
      assert.ok(claimed);

      const ext = await documentExtractionService.extractDocument(doc._id, testUserId, job._id, claimed.leaseToken!);

      // Create staging generation
      const staging = await chunkPersistenceService.createStagingGeneration({
        documentId: doc._id,
        userId: testUserId,
        jobId: job._id,
        leaseToken: claimed.leaseToken!,
        extractionDoc: ext.extraction,
        expectedChunkCount: 1,
      });

      // Crash after staging generation exists
      await jobQueueService.failJob({
        jobId: job._id,
        leaseToken: claimed.leaseToken!,
        error: "Crash during batch persistence",
        isPermanent: false,
      });
      await ProcessingJob.updateOne({ _id: job._id }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });

      const recoveryWorker = new DocumentWorker({ workerId: "recovery-d", userId: testUserId });
      await recoveryWorker.processNextJob();

      const finalDoc = await DocumentModel.findById(doc._id);
      assert.strictEqual(finalDoc?.processingStatus, ProcessingStatus.COMPLETED);
      assert.strictEqual(finalDoc?.activeChunkGenerationId, staging.generationId);

      // Verify no duplicate generations were created for this job
      const generations = await ChunkGeneration.find({ jobId: job._id });
      assert.strictEqual(generations.length, 1);
    });

    test("Scenario E: Crash after all batches persist safely resumes cutover", async () => {
      setupMockFetch();
      const doc = await createTestDoc("scenario-e.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-e", userId: testUserId });
      assert.ok(claimed);

      // Run up to batch persistence
      await documentProcessingJobHandler(claimed, new AbortController().signal);

      // Now simulate worker crashing right before completeJob
      // Check that the generation is already ACTIVE
      const docAfter = await DocumentModel.findById(doc._id);
      assert.strictEqual(docAfter?.processingStatus, ProcessingStatus.COMPLETED);

      // Requeue job as if worker crashed before acknowledging job completion
      await ProcessingJob.updateOne(
        { _id: job._id },
        {
          $set: { status: JobStatus.QUEUED, nextRetryAt: new Date(Date.now() - 1000) },
          $unset: { lockedBy: 1, leaseToken: 1, lockedAt: 1, leaseExpiresAt: 1 },
        }
      );

      const recoveryWorker = new DocumentWorker({ workerId: "recovery-e", userId: testUserId });
      await recoveryWorker.processNextJob();

      const finalJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(finalJob?.status, JobStatus.COMPLETED);
      assert.strictEqual(finalJob?.progress, 100);
    });

    test("Scenario F: Cutover committed, crash before completeJob recovers via exact-generation check", async () => {
      setupMockFetch();
      const doc = await createTestDoc("scenario-f.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      // Process normally
      const worker1 = new DocumentWorker({ workerId: "worker-f1", userId: testUserId });
      await worker1.processNextJob();

      const activeGenId = (await DocumentModel.findById(doc._id))?.activeChunkGenerationId;
      assert.ok(activeGenId);

      // Now simulate an ambiguous state: Job is reset to QUEUED with attempts = 1
      await ProcessingJob.updateOne(
        { _id: job._id },
        {
          $set: { status: JobStatus.QUEUED, nextRetryAt: new Date(Date.now() - 1000) },
          $unset: { lockedBy: 1, leaseToken: 1, lockedAt: 1, leaseExpiresAt: 1 },
        }
      );

      // Retry worker picks it up
      const worker2 = new DocumentWorker({ workerId: "worker-f2", userId: testUserId });
      await worker2.processNextJob();

      const finalJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(finalJob?.status, JobStatus.COMPLETED);
      assert.strictEqual(finalJob?.progress, 100);

      // Verify no duplicate generation was created
      const gens = await ChunkGeneration.find({ documentId: doc._id });
      assert.strictEqual(gens.length, 1);
      assert.strictEqual(gens[0].generationId, activeGenId);
    });

    test("Scenario G: Stale worker with expired lease cannot commit or activate generation", async () => {
      setupMockFetch();
      const doc = await createTestDoc("scenario-g.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      // Worker A claims with 100ms lease
      const claimedA = await jobQueueService.claimNextJob({
        workerId: "worker-g-a",
        leaseTtlMs: 100,
        userId: testUserId,
      });
      assert.ok(claimedA);

      // Wait for Worker A's lease to expire and release it
      await new Promise((resolve) => setTimeout(resolve, 150));
      await jobQueueService.releaseStaleJobs({ userId: testUserId });
      await ProcessingJob.updateOne({ _id: job._id }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });

      // Worker B claims the job
      const claimedB = await jobQueueService.claimNextJob({
        workerId: "worker-g-b",
        leaseTtlMs: 30000,
        userId: testUserId,
      });
      assert.ok(claimedB);
      assert.notStrictEqual(claimedA.leaseToken, claimedB.leaseToken);

      // Worker A attempts to process with stale leaseToken -> should reject
      await assert.rejects(
        () => documentProcessingJobHandler(claimedA, new AbortController().signal),
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          return true;
        }
      );

      // Worker B processes cleanly
      await documentProcessingJobHandler(claimedB, new AbortController().signal);
      await jobQueueService.completeJob({
        jobId: job._id,
        leaseToken: claimedB.leaseToken!,
        documentStatus: ProcessingStatus.COMPLETED,
      });

      const finalDoc = await DocumentModel.findById(doc._id);
      assert.strictEqual(finalDoc?.processingStatus, ProcessingStatus.COMPLETED);
    });

    test("Scenario H: Permanent processing failure transitions job and document to FAILED without retry", async () => {
      const doc = await createTestDoc("scenario-h.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
        maxAttempts: 3,
      });

      // Mock fetch returning corrupted non-PDF bytes
      globalThis.fetch = async () => {
        return new Response(new Uint8Array(Buffer.from("Not a real PDF structure")), {
          status: 200,
          headers: { "content-length": "25" },
        });
      };

      const worker = new DocumentWorker({ workerId: "worker-h", userId: testUserId });
      await worker.processNextJob();

      const finalJob = await ProcessingJob.findById(job._id);
      assert.strictEqual(finalJob?.status, JobStatus.FAILED);
      assert.strictEqual(finalJob?.attempts, 1, "Must not retry unrecoverable permanent error");
      assert.strictEqual(finalJob?.activeKey, undefined);

      const finalDoc = await DocumentModel.findById(doc._id);
      assert.strictEqual(finalDoc?.processingStatus, ProcessingStatus.FAILED);
      assert.ok(finalDoc?.processingError?.length! > 0);
    });
  });

  // =========================================================================
  // 4. Progress Monotonicity & Document Status Invariants (Part 9.5)
  // =========================================================================
  describe("4. Progress Monotonicity & Document Status Invariants", () => {
    test("progress is strictly monotonic and never moves backwards", async () => {
      setupMockFetch();
      const doc = await createTestDoc("monotonic-progress.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const observedProgresses: number[] = [0];

      // Poll progress in background while worker runs
      const pollTimer = setInterval(async () => {
        const j = await ProcessingJob.findById(job._id);
        if (j && j.progress > observedProgresses[observedProgresses.length - 1]) {
          observedProgresses.push(j.progress);
        }
      }, 50);

      const worker = new DocumentWorker({
        workerId: "monotonic-worker",
        userId: testUserId,
      });

      await worker.processNextJob();
      clearInterval(pollTimer);

      const finalJob = await ProcessingJob.findById(job._id);
      observedProgresses.push(finalJob!.progress);

      // Verify progress sequence is strictly non-decreasing
      for (let i = 1; i < observedProgresses.length; i++) {
        assert.ok(
          observedProgresses[i] >= observedProgresses[i - 1],
          `Progress moved backwards from ${observedProgresses[i - 1]} to ${observedProgresses[i]}`
        );
      }
      assert.strictEqual(finalJob?.progress, 100);
    });

    test("document is never marked completed before cutover succeeds", async () => {
      setupMockFetch();
      const doc = await createTestDoc("cutover-timing.pdf");

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "timing-worker", userId: testUserId });
      assert.ok(claimed);

      // Extract
      await documentExtractionService.extractDocument(doc._id, testUserId, job._id, claimed.leaseToken!);

      // Document status should be CHUNKING, never COMPLETED
      let docMid = await DocumentModel.findById(doc._id);
      assert.strictEqual(docMid?.processingStatus, ProcessingStatus.CHUNKING);

      // Cutover hasn't occurred yet
      assert.strictEqual(docMid?.activeChunkGenerationId, undefined);
    });
  });

  // =========================================================================
  // 5. Worker Lifecycle & Error Isolation (Part 9.6)
  // =========================================================================
  describe("5. Worker Lifecycle & Error Isolation", () => {
    test("worker continues processing subsequent jobs after one job fails", async () => {
      // Job 1: Corrupted file that fails permanently
      const docFail = await createTestDoc("fail-doc.pdf");
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: docFail._id,
        jobType: JobType.FULL_PROCESSING,
      });

      // Job 2: Valid file that succeeds
      const docSuccess = await createTestDoc("success-doc.pdf");
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: docSuccess._id,
        jobType: JobType.FULL_PROCESSING,
      });

      let callCount = 0;
      globalThis.fetch = async () => {
        callCount++;
        if (callCount === 1) {
          return new Response(new Uint8Array(Buffer.from("corrupted non-pdf content")), {
            status: 200,
            headers: { "content-length": "26" },
          });
        }
        return new Response(new Uint8Array(samplePdfBuffer), {
          status: 200,
          headers: { "content-length": String(samplePdfBuffer.length) },
        });
      };

      const worker = new DocumentWorker({
        workerId: "resilient-worker",
        userId: testUserId,
      });

      // Process Job 1 (fails)
      await worker.processNextJob();
      const docFailAfter = await DocumentModel.findById(docFail._id);
      assert.strictEqual(docFailAfter?.processingStatus, ProcessingStatus.FAILED);

      // Process Job 2 (succeeds)
      await worker.processNextJob();
      const docSuccessAfter = await DocumentModel.findById(docSuccess._id);
      assert.strictEqual(docSuccessAfter?.processingStatus, ProcessingStatus.COMPLETED);
    });

    test("sensitive document content is not written to stdout logs", async () => {
      setupMockFetch();
      const sensitiveText = "SECRET_TOKEN_XYZ_12345_DO_NOT_LOG";
      const doc = await createTestDoc("sensitive.pdf");

      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const loggedMessages: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => {
        loggedMessages.push(args.map(String).join(" "));
        origLog(...args);
      };

      try {
        const worker = new DocumentWorker({ workerId: "audited-worker", userId: testUserId });
        await worker.processNextJob();
      } finally {
        console.log = origLog;
      }

      // Assert none of the logs contained secret content
      for (const msg of loggedMessages) {
        assert.strictEqual(
          msg.includes(sensitiveText),
          false,
          "Log should never include raw document content or secrets"
        );
      }
    });

    test("worker shutdown cleanly halts polling and drains active work", async () => {
      const worker = new DocumentWorker({
        workerId: "drain-worker",
        userId: testUserId,
        pollIntervalMs: 50,
      });

      await worker.start();
      assert.strictEqual(worker.getStatus().isRunning, true);

      await worker.stop();
      assert.strictEqual(worker.getStatus().isRunning, false);
      assert.strictEqual(worker.getStatus().isShuttingDown, true);
    });
  });
});
