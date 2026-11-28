import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { ProcessingJob } from "../src/modules/processing-jobs/processing-job.model.js";
import { JobType, JobStatus } from "../src/modules/processing-jobs/processing-job.constants.js";
import { StorageProvider, ProcessingStatus } from "../src/modules/documents/document.constants.js";
import {
  jobQueueService,
  PermanentJobError,
} from "../src/queues/job-queue.service.js";
import { DocumentWorker, defaultTemporaryJobHandler } from "../src/workers/document-worker.js";
import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";

const TEST_EMAIL_DOMAIN = "@test-job-queue.insightflow.dev";

describe("Milestone 4: Background Job Infrastructure & Queue Engine Tests", () => {
  let testUserId: Types.ObjectId;
  let testDocId1: Types.ObjectId;
  let testDocId2: Types.ObjectId;

  before(async () => {
    await connectTestDb();
    await cleanupTestData(new RegExp(TEST_EMAIL_DOMAIN + "$"));
  });

  after(async () => {
    await cleanupTestData(new RegExp(TEST_EMAIL_DOMAIN + "$"));
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await cleanupTestData(new RegExp(TEST_EMAIL_DOMAIN + "$"));

    // Create test user
    const user = await User.create({
      email: `queue-user-${Date.now()}${TEST_EMAIL_DOMAIN}`,
      passwordHash: "dummy-password-hash-12345678",
      fullName: "Queue Test User",
    });
    testUserId = user._id;

    // Create test documents
    const doc1 = await DocumentModel.create({
      userId: testUserId,
      originalName: "doc1.pdf",
      displayName: "Document 1",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 1024,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `test-${Date.now()}-1.pdf`,
      storagePath: "https://cloudinary.com/dummy1.pdf",
      processingStatus: ProcessingStatus.QUEUED,
    });
    testDocId1 = doc1._id;

    const doc2 = await DocumentModel.create({
      userId: testUserId,
      originalName: "doc2.pdf",
      displayName: "Document 2",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 2048,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: `test-${Date.now()}-2.pdf`,
      storagePath: "https://cloudinary.com/dummy2.pdf",
      processingStatus: ProcessingStatus.QUEUED,
    });
    testDocId2 = doc2._id;
  });

  describe("Job Enqueue & Duplicate Protection", () => {
    test("1. Successfully enqueues a new queued processing job with activeKey", async () => {
      const result = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
        jobType: JobType.FULL_PROCESSING,
      });

      assert.equal(result.isDuplicate, false);
      assert.ok(result.job._id);
      assert.equal(result.job.status, JobStatus.QUEUED);
      assert.equal(result.job.attempts, 0);
      assert.equal(result.job.activeKey, `${testDocId1.toString()}:${JobType.FULL_PROCESSING}`);
    });

    test("2. Prevents duplicate active jobs for the same document and job type", async () => {
      const first = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
        jobType: JobType.FULL_PROCESSING,
      });
      assert.equal(first.isDuplicate, false);

      // Attempt second active enqueue for the same document and job type
      const second = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
        jobType: JobType.FULL_PROCESSING,
      });

      assert.equal(second.isDuplicate, true);
      assert.equal(second.job._id.toString(), first.job._id.toString());

      // Confirm only one job exists in the database
      const count = await ProcessingJob.countDocuments({
        documentId: testDocId1,
        jobType: JobType.FULL_PROCESSING,
      });
      assert.equal(count, 1);
    });
  });

  describe("FIFO Atomic Job Claiming", () => {
    test("3. Claims jobs strictly in FIFO order by createdAt", async () => {
      // Enqueue Job 1
      const q1 = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      // Small delay to ensure distinct createdAt timestamps
      await new Promise((r) => setTimeout(r, 20));

      // Enqueue Job 2
      const q2 = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId2,
      });

      // Claim first job
      const claimed1 = await jobQueueService.claimNextJob({ workerId: "worker-A", userId: testUserId });
      assert.ok(claimed1);
      assert.equal(claimed1._id.toString(), q1.job._id.toString());
      assert.equal(claimed1.lockedBy, "worker-A");
      assert.ok(claimed1.leaseToken);
      assert.equal(claimed1.status, JobStatus.PROCESSING);
      assert.equal(claimed1.attempts, 1);

      // Claim second job
      const claimed2 = await jobQueueService.claimNextJob({ workerId: "worker-A", userId: testUserId });
      assert.ok(claimed2);
      assert.equal(claimed2._id.toString(), q2.job._id.toString());
      assert.equal(claimed2.lockedBy, "worker-A");
      assert.ok(claimed2.leaseToken);
      assert.notEqual(claimed1.leaseToken, claimed2.leaseToken);

      // Third claim returns null (no more queued jobs for this test)
      const claimed3 = await jobQueueService.claimNextJob({ workerId: "worker-A", userId: testUserId });
      assert.equal(claimed3, null);
    });

    test("4. Two concurrent workers claiming at the exact same moment never claim the same job", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      // Concurrently race two workers on a single queued job
      const [claimA, claimB] = await Promise.all([
        jobQueueService.claimNextJob({ workerId: "worker-1", userId: testUserId }),
        jobQueueService.claimNextJob({ workerId: "worker-2", userId: testUserId }),
      ]);

      const winner = claimA || claimB;
      const loser = claimA ? claimB : claimA;

      assert.ok(winner, "One worker must claim the job");
      assert.equal(loser, null, "The other worker must receive null");
      assert.equal(winner.attempts, 1);
      assert.equal(winner.status, JobStatus.PROCESSING);
    });

    test("5. Respects nextRetryAt scheduling (does not claim future retry jobs)", async () => {
      const enqueued = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      // Set nextRetryAt 1 minute into the future
      enqueued.job.nextRetryAt = new Date(Date.now() + 60000);
      await enqueued.job.save();

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-test", userId: testUserId });
      assert.equal(claimed, null, "Must not claim job scheduled for the future");

      // Set nextRetryAt in the past
      enqueued.job.nextRetryAt = new Date(Date.now() - 1000);
      await enqueued.job.save();

      const claimedPast = await jobQueueService.claimNextJob({ workerId: "worker-test", userId: testUserId });
      assert.ok(claimedPast, "Must claim job whose nextRetryAt has arrived");
      assert.equal(claimedPast._id.toString(), enqueued.job._id.toString());
    });
  });

  describe("Lease Heartbeats & Renewal", () => {
    test("6. Current lease owner successfully renews an active lease", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimed = await jobQueueService.claimNextJob({
        workerId: "worker-hb",
        leaseTtlMs: 20000,
        userId: testUserId,
      });
      assert.ok(claimed);
      const originalExpiration = claimed.leaseExpiresAt!.getTime();

      // Renew with a larger TTL
      const renewed = await jobQueueService.renewLease({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
        leaseTtlMs: 50000,
      });

      assert.equal(renewed, true);

      const refreshed = await ProcessingJob.findById(claimed._id);
      assert.ok(refreshed);
      assert.ok(refreshed.leaseExpiresAt!.getTime() > originalExpiration);
    });

    test("7. Cannot renew with invalid leaseToken or after lease has already expired", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-hb", userId: testUserId });
      assert.ok(claimed);

      // Wrong lease token fails
      const renewedWrongToken = await jobQueueService.renewLease({
        jobId: claimed._id,
        leaseToken: "bogus-lease-token",
        leaseTtlMs: 30000,
      });
      assert.equal(renewedWrongToken, false);

      // Expired lease cannot be revived
      claimed.leaseExpiresAt = new Date(Date.now() - 5000); // 5s in the past
      await claimed.save();

      const renewedExpired = await jobQueueService.renewLease({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
        leaseTtlMs: 30000,
      });
      assert.equal(renewedExpired, false);
    });
  });

  describe("Job Completion & Safe Transitions", () => {
    test("8. Successfully completes job with matching leaseToken, updating Document status", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-comp", userId: testUserId });
      assert.ok(claimed);

      const completed = await jobQueueService.completeJob({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
      });

      assert.ok(completed);
      assert.equal(completed.status, JobStatus.COMPLETED);
      assert.equal(completed.progress, 100);
      assert.ok(completed.completedAt);
      assert.equal(completed.activeKey, undefined);
      assert.equal(completed.leaseToken, undefined);
      assert.equal(completed.lockedBy, undefined);

      // Verify DocumentModel was updated
      const updatedDoc = await DocumentModel.findById(testDocId1);
      assert.ok(updatedDoc);
      assert.equal(updatedDoc.processingStatus, ProcessingStatus.COMPLETED);
      assert.ok(updatedDoc.processingCompletedAt);
    });

    test("9. Stale worker attempting completion with mismatched leaseToken is rejected", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-real", userId: testUserId });
      assert.ok(claimed);

      // Stale/imposter worker attempts to complete
      const completed = await jobQueueService.completeJob({
        jobId: claimed._id,
        leaseToken: "stale-expired-token",
      });

      assert.equal(completed, null);

      // Verify job remains in PROCESSING
      const jobAfter = await ProcessingJob.findById(claimed._id);
      assert.ok(jobAfter);
      assert.equal(jobAfter.status, JobStatus.PROCESSING);
    });

    test("9.1 completeJob rejects completion if worker lease has expired even with matching leaseToken", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-expired", userId: testUserId });
      assert.ok(claimed);

      // Artificially expire the lease in the database
      await ProcessingJob.updateOne(
        { _id: claimed._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );

      // Attempt completion with valid token but expired lease
      const completed = await jobQueueService.completeJob({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
      });

      assert.equal(completed, null, "Must reject completion on expired lease");

      // Verify job was NOT marked COMPLETED
      const jobAfter = await ProcessingJob.findById(claimed._id);
      assert.ok(jobAfter);
      assert.equal(jobAfter.status, JobStatus.PROCESSING);

      // Verify document was NOT marked COMPLETED
      const doc = await DocumentModel.findById(testDocId1);
      assert.notEqual(doc?.processingStatus, ProcessingStatus.COMPLETED);
    });

    test("9.2 completeJob rejects completion on a reclaimed job and preserves Worker B's ownership", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimedA = await jobQueueService.claimNextJob({ workerId: "worker-A", userId: testUserId });
      assert.ok(claimedA);

      // Worker A's lease expires and sweeper reclaims it
      await ProcessingJob.updateOne(
        { _id: claimedA._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );
      await jobQueueService.releaseStaleJobs({ userId: testUserId });
      await ProcessingJob.updateOne(
        { _id: claimedA._id },
        { $set: { nextRetryAt: new Date(Date.now() - 1000) } }
      );

      // Worker B claims the reclaimed job
      const claimedB = await jobQueueService.claimNextJob({ workerId: "worker-B", userId: testUserId });
      assert.ok(claimedB);
      assert.notEqual(claimedB.leaseToken, claimedA.leaseToken);

      // Worker A attempts to complete the job
      const completedA = await jobQueueService.completeJob({
        jobId: claimedA._id,
        leaseToken: claimedA.leaseToken!,
      });
      assert.equal(completedA, null);

      // Job remains in PROCESSING under Worker B
      const jobDb = await ProcessingJob.findById(claimedA._id);
      assert.ok(jobDb);
      assert.equal(jobDb.status, JobStatus.PROCESSING);
      assert.equal(jobDb.lockedBy, "worker-B");
      assert.equal(jobDb.leaseToken, claimedB.leaseToken);
    });

    test("9.3 repeated completeJob call is rejected idempotently (cannot complete already COMPLETED job)", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-idempotent", userId: testUserId });
      assert.ok(claimed);

      const firstComplete = await jobQueueService.completeJob({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
      });
      assert.ok(firstComplete);

      // Second completion attempt with the same token
      const secondComplete = await jobQueueService.completeJob({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
      });
      assert.equal(secondComplete, null, "Second completion call must return null");
    });

    test("9.4 completeJob rejects completion if worker lease is within safety margin of expiring", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-margin", userId: testUserId });
      assert.ok(claimed);

      // Set lease to expire in 2000ms (default safety margin is 5000ms)
      await ProcessingJob.updateOne(
        { _id: claimed._id },
        { $set: { leaseExpiresAt: new Date(Date.now() + 2000) } }
      );

      const completed = await jobQueueService.completeJob({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
      });

      assert.equal(completed, null, "Must reject completion when lease is within safety margin");

      const jobAfter = await ProcessingJob.findById(claimed._id);
      assert.ok(jobAfter);
      assert.equal(jobAfter.status, JobStatus.PROCESSING);
    });
  });

  describe("Job Failure, Retries & Max Attempts", () => {
    test("10. Transient failure requeues job with exponential backoff and preserves attempts", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
        maxAttempts: 3,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-fail", userId: testUserId });
      assert.ok(claimed);
      assert.equal(claimed.attempts, 1);

      const failed = await jobQueueService.failJob({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
        error: new Error("Network timeout during fetch"),
        baseDelayMs: 2000,
      });

      assert.ok(failed);
      assert.equal(failed.status, JobStatus.QUEUED);
      assert.equal(failed.attempts, 1, "Attempts must remain 1 (not double incremented)");
      assert.ok(failed.nextRetryAt);
      assert.ok(failed.nextRetryAt.getTime() > Date.now());
      assert.equal(failed.leaseToken, undefined);
      assert.equal(failed.lockedBy, undefined);
      assert.ok(failed.activeKey, "ActiveKey must remain so duplicate active jobs are still prevented");
    });

    test("11. Permanent error terminally fails job immediately even on attempt 1", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
        maxAttempts: 3,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-perm", userId: testUserId });
      assert.ok(claimed);

      const failed = await jobQueueService.failJob({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
        error: new PermanentJobError("Corrupted file format cannot be parsed"),
      });

      assert.ok(failed);
      assert.equal(failed.status, JobStatus.FAILED);
      assert.ok(failed.completedAt);
      assert.equal(failed.activeKey, undefined, "ActiveKey must be cleared on terminal failure");

      const doc = await DocumentModel.findById(testDocId1);
      assert.equal(doc?.processingStatus, ProcessingStatus.FAILED);
      assert.ok(doc?.processingError?.includes("Corrupted file format"));
    });

    test("12. Maximum attempts exhausted transitions job to terminal FAILED state", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
        maxAttempts: 2,
      });

      // Claim 1
      const claim1 = await jobQueueService.claimNextJob({ workerId: "worker-A", userId: testUserId });
      assert.ok(claim1);
      assert.equal(claim1.attempts, 1);

      // Fail 1 -> Requeued
      await jobQueueService.failJob({
        jobId: claim1._id,
        leaseToken: claim1.leaseToken!,
        error: "Temporary error 1",
        baseDelayMs: 0,
      });

      // Reset nextRetryAt so it can be claimed immediately
      await ProcessingJob.updateOne({ _id: claim1._id }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });

      // Claim 2
      const claim2 = await jobQueueService.claimNextJob({ workerId: "worker-A", userId: testUserId });
      assert.ok(claim2);
      assert.equal(claim2.attempts, 2);

      // Fail 2 -> Max attempts reached (2/2)
      const finalFail = await jobQueueService.failJob({
        jobId: claim2._id,
        leaseToken: claim2.leaseToken!,
        error: "Temporary error 2",
      });

      assert.ok(finalFail);
      assert.equal(finalFail.status, JobStatus.FAILED);
      assert.equal(finalFail.attempts, 2);
      assert.ok(finalFail.completedAt);
      assert.equal(finalFail.activeKey, undefined);

      const doc = await DocumentModel.findById(testDocId1);
      assert.equal(doc?.processingStatus, ProcessingStatus.FAILED);
    });

    test("12.1 failJob rejects failure if worker lease has expired without mutating job or document", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
        maxAttempts: 3,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-exp-fail", userId: testUserId });
      assert.ok(claimed);

      // Expire lease
      await ProcessingJob.updateOne(
        { _id: claimed._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );

      const failed = await jobQueueService.failJob({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
        error: new Error("Late failure attempt"),
        isPermanent: true,
      });

      assert.equal(failed, null, "Must reject failure on expired lease");

      // Verify job remained PROCESSING (not FAILED or QUEUED)
      const jobAfter = await ProcessingJob.findById(claimed._id);
      assert.ok(jobAfter);
      assert.equal(jobAfter.status, JobStatus.PROCESSING);

      // Verify document was NOT marked FAILED
      const doc = await DocumentModel.findById(testDocId1);
      assert.notEqual(doc?.processingStatus, ProcessingStatus.FAILED);
    });

    test("12.2 failJob cannot fail a reclaimed job or mutate document status when Worker B has claimed it", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
        maxAttempts: 3,
      });

      const claimedA = await jobQueueService.claimNextJob({ workerId: "worker-A", userId: testUserId });
      assert.ok(claimedA);

      // Worker A stalls, lease expires, sweeper reclaims
      await ProcessingJob.updateOne(
        { _id: claimedA._id },
        { $set: { leaseExpiresAt: new Date(Date.now() - 5000) } }
      );
      await jobQueueService.releaseStaleJobs({ userId: testUserId });
      await ProcessingJob.updateOne(
        { _id: claimedA._id },
        { $set: { nextRetryAt: new Date(Date.now() - 1000) } }
      );

      // Worker B claims the job
      const claimedB = await jobQueueService.claimNextJob({ workerId: "worker-B", userId: testUserId });
      assert.ok(claimedB);
      assert.notEqual(claimedB.leaseToken, claimedA.leaseToken);

      // Worker A attempts terminal failure with stale leaseToken
      const failedA = await jobQueueService.failJob({
        jobId: claimedA._id,
        leaseToken: claimedA.leaseToken!,
        error: "Worker A permanent error",
        isPermanent: true,
      });

      assert.equal(failedA, null, "Stale worker A must fail to mutate job");

      // Verify Worker B's active job is preserved in PROCESSING
      const jobDb = await ProcessingJob.findById(claimedA._id);
      assert.ok(jobDb);
      assert.equal(jobDb.status, JobStatus.PROCESSING);
      assert.equal(jobDb.lockedBy, "worker-B");

      // Verify document was NOT set to FAILED by Worker A
      const doc = await DocumentModel.findById(testDocId1);
      assert.notEqual(doc?.processingStatus, ProcessingStatus.FAILED);
    });

    test("12.3 failJob does not overwrite document status if document is already COMPLETED", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-post-cutover", userId: testUserId });
      assert.ok(claimed);

      // Simulate cutover previously completed on DocumentModel
      await DocumentModel.updateOne(
        { _id: testDocId1 },
        {
          $set: {
            processingStatus: ProcessingStatus.COMPLETED,
            processingCompletedAt: new Date(),
            activeChunkGenerationId: "gen_active_123",
          },
        }
      );

      // Worker fails post-cutover
      const failed = await jobQueueService.failJob({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
        error: "Post-cutover error",
        isPermanent: true,
      });

      assert.ok(failed);
      assert.equal(failed.status, JobStatus.FAILED);

      // Verify document status remains COMPLETED (was NOT overwritten to FAILED)
      const doc = await DocumentModel.findById(testDocId1);
      assert.ok(doc);
      assert.equal(doc.processingStatus, ProcessingStatus.COMPLETED);
      assert.equal(doc.activeChunkGenerationId, "gen_active_123");
    });

    test("12.4 failJob rejects failure if worker lease is within safety margin of expiring", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "worker-fail-margin", userId: testUserId });
      assert.ok(claimed);

      // Set lease to expire in 2000ms (default safety margin is 5000ms)
      await ProcessingJob.updateOne(
        { _id: claimed._id },
        { $set: { leaseExpiresAt: new Date(Date.now() + 2000) } }
      );

      const failed = await jobQueueService.failJob({
        jobId: claimed._id,
        leaseToken: claimed.leaseToken!,
        error: new Error("Margin test failure"),
      });

      assert.equal(failed, null, "Must reject failure when lease is within safety margin");

      const jobAfter = await ProcessingJob.findById(claimed._id);
      assert.ok(jobAfter);
      assert.equal(jobAfter.status, JobStatus.PROCESSING);
    });
  });

  describe("Crash Recovery & Stale Lease Release", () => {
    test("13. Recovers expired job when attempts remain by requeuing it", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
        maxAttempts: 3,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "crashed-worker", userId: testUserId });
      assert.ok(claimed);

      // Simulate worker crash: lease expires in past
      claimed.leaseExpiresAt = new Date(Date.now() - 10000);
      await claimed.save();

      const recovery = await jobQueueService.releaseStaleJobs({ userId: testUserId });
      assert.equal(recovery.recoveredCount, 1);
      assert.equal(recovery.requeuedCount, 1);
      assert.equal(recovery.failedCount, 0);

      const refreshed = await ProcessingJob.findById(claimed._id);
      assert.ok(refreshed);
      assert.equal(refreshed.status, JobStatus.QUEUED);
      assert.equal(refreshed.lockedBy, undefined);
      assert.equal(refreshed.leaseToken, undefined);
      assert.ok(refreshed.errorMessage?.includes("crashed-worker"));
    });

    test("14. Recovers expired job when attempts are exhausted by marking it FAILED", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
        maxAttempts: 1, // Only 1 attempt allowed
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "crashed-worker-exhausted", userId: testUserId });
      assert.ok(claimed);
      assert.equal(claimed.attempts, 1);

      // Simulate lease expiration
      claimed.leaseExpiresAt = new Date(Date.now() - 10000);
      await claimed.save();

      const recovery = await jobQueueService.releaseStaleJobs({ userId: testUserId });
      assert.equal(recovery.recoveredCount, 1);
      assert.equal(recovery.failedCount, 1);

      const refreshed = await ProcessingJob.findById(claimed._id);
      assert.ok(refreshed);
      assert.equal(refreshed.status, JobStatus.FAILED);
      assert.equal(refreshed.activeKey, undefined);

      const doc = await DocumentModel.findById(testDocId1);
      assert.equal(doc?.processingStatus, ProcessingStatus.FAILED);
    });

    test("15. Concurrent stale recovery sweepers safely recover each job exactly once", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const claimed = await jobQueueService.claimNextJob({ workerId: "crashed-worker", userId: testUserId });
      assert.ok(claimed);
      claimed.leaseExpiresAt = new Date(Date.now() - 10000);
      await claimed.save();

      // Run two recovery sweeps concurrently
      const [rec1, rec2] = await Promise.all([
        jobQueueService.releaseStaleJobs({ userId: testUserId }),
        jobQueueService.releaseStaleJobs({ userId: testUserId }),
      ]);

      const totalRecovered = rec1.recoveredCount + rec2.recoveredCount;
      assert.equal(totalRecovered, 1, "Exactly one sweeper must recover the stale job");
    });
  });

  describe("DocumentWorker Process & Lifecycle", () => {
    test("16. Worker polls, executes temporary handler, and records permanent scaffold failure", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      const worker = new DocumentWorker({
        workerId: "test-unit-worker",
        userId: testUserId,
        pollIntervalMs: 50,
        handler: defaultTemporaryJobHandler,
      });

      // Claim and await execution
      const processedJob = await worker.processNextJob();
      assert.ok(processedJob);
      assert.equal(processedJob.lockedBy, "test-unit-worker");

      const jobRecord = await ProcessingJob.findById(processedJob._id);
      assert.ok(jobRecord);
      assert.equal(jobRecord.status, JobStatus.FAILED);
      assert.ok(jobRecord.errorMessage?.includes("Phase 4.1 scaffold"));
    });

    test("17. Worker custom successful handler completes job and updates status", async () => {
      await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: testDocId1,
      });

      let handlerRan = false;
      const worker = new DocumentWorker({
        workerId: "test-success-worker",
        userId: testUserId,
        handler: async (job, signal) => {
          assert.ok(!signal.aborted);
          assert.equal(job.status, JobStatus.PROCESSING);
          handlerRan = true;
        },
      });

      const processed = await worker.processNextJob();
      assert.ok(processed);
      assert.equal(handlerRan, true);

      const jobRecord = await ProcessingJob.findOne({ documentId: testDocId1 });
      assert.ok(jobRecord);
      assert.equal(jobRecord.status, JobStatus.COMPLETED);
    });

    test("18. Graceful shutdown halts polling and clears timers", async () => {
      const worker = new DocumentWorker({
        workerId: "test-shutdown-worker",
        userId: testUserId,
        pollIntervalMs: 50,
      });

      await worker.start();
      assert.equal(worker.getStatus().isRunning, true);

      await worker.stop();
      assert.equal(worker.getStatus().isRunning, false);
      assert.equal(worker.getStatus().isShuttingDown, true);
    });
  });
});
