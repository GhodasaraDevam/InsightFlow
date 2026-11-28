import crypto from "node:crypto";
import mongoose, { Types } from "mongoose";
import { ProcessingJob } from "../modules/processing-jobs/processing-job.model.js";
import {
  JobStatus,
  JobType,
  DEFAULT_MAX_ATTEMPTS,
} from "../modules/processing-jobs/processing-job.constants.js";
import type { IProcessingJobDocument } from "../modules/processing-jobs/processing-job.types.js";
import { DocumentModel } from "../modules/documents/document.model.js";
import { ProcessingStatus } from "../modules/documents/document.constants.js";
import { env } from "../config/env.js";

export class PermanentJobError extends Error {
  public readonly isPermanent = true;
  constructor(message: string) {
    super(message);
    this.name = "PermanentJobError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface EnqueueJobParams {
  userId: string | Types.ObjectId;
  documentId: string | Types.ObjectId;
  jobType?: JobType;
  maxAttempts?: number;
  metadata?: Record<string, unknown>;
  activeKeySuffix?: string;
  idempotencyKey?: string;
}

export interface EnqueueJobResult {
  job: IProcessingJobDocument;
  isDuplicate: boolean;
}

export interface ClaimJobOptions {
  workerId: string;
  leaseTtlMs?: number;
  userId?: string | Types.ObjectId;
}

export interface RenewLeaseParams {
  jobId: string | Types.ObjectId;
  leaseToken: string;
  leaseTtlMs?: number;
}

export interface CompleteJobParams {
  jobId: string | Types.ObjectId;
  leaseToken: string;
  progress?: number;
  documentStatus?: ProcessingStatus;
  safetyMarginMs?: number;
  leaseTtlMs?: number;
}

export interface FailJobParams {
  jobId: string | Types.ObjectId;
  leaseToken: string;
  error: Error | string;
  isPermanent?: boolean;
  baseDelayMs?: number;
  maxDelayMs?: number;
  safetyMarginMs?: number;
  leaseTtlMs?: number;
}

export interface ReleaseStaleJobsOptions {
  staleThresholdDate?: Date;
  userId?: string | Types.ObjectId;
}

export interface ReleaseStaleJobsResult {
  recoveredCount: number;
  requeuedCount: number;
  failedCount: number;
}

export class JobQueueService {
  /**
   * Enqueues a job for background processing with duplicate prevention.
   * If an active job (queued or processing) already exists for this document and job type,
   * it returns the existing job and sets isDuplicate: true.
   */
  public async enqueueJob(params: EnqueueJobParams): Promise<EnqueueJobResult> {
    const userId = typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    const documentId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const jobType = params.jobType ?? JobType.FULL_PROCESSING;
    const maxAttempts = params.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const idempotencyKey = params.idempotencyKey;

    const activeKey = params.activeKeySuffix
      ? `${documentId.toString()}:${jobType}:${params.activeKeySuffix}`
      : `${documentId.toString()}:${jobType}`;

    // 1. Permanent idempotency check: if an immutable idempotencyKey is provided,
    // resolve any existing job across ALL lifecycle statuses (QUEUED, PROCESSING, COMPLETED, FAILED)
    if (idempotencyKey) {
      const existingByIdempotency = await ProcessingJob.findOne({
        userId,
        idempotencyKey,
      });
      if (existingByIdempotency) {
        return { job: existingByIdempotency, isDuplicate: true };
      }
    }

    try {
      const job = await ProcessingJob.create({
        userId,
        documentId,
        jobType,
        status: JobStatus.QUEUED,
        attempts: 0,
        maxAttempts,
        progress: 0,
        activeKey,
        idempotencyKey,
        metadata: params.metadata,
      });

      return { job, isDuplicate: false };
    } catch (error) {
      // Check for MongoDB duplicate key error code 11000 on either idempotencyKey or activeKey
      const isDuplicateKeyError =
        (error as { code?: number })?.code === 11000 ||
        (error as Error)?.message?.includes("E11000");

      if (isDuplicateKeyError) {
        if (idempotencyKey) {
          const existingByIdempotency = await ProcessingJob.findOne({
            userId,
            idempotencyKey,
          });
          if (existingByIdempotency) {
            return { job: existingByIdempotency, isDuplicate: true };
          }
        }

        const existingJob = await ProcessingJob.findOne({ activeKey });
        if (existingJob) {
          return { job: existingJob, isDuplicate: true };
        }
      }

      throw error;
    }
  }

  /**
   * Atomically claims the next queued job in FIFO order.
   * - Only claims queued jobs where nextRetryAt <= now (or is null/missing).
   * - Respects attempts < maxAttempts.
   * - Atomically transitions status to PROCESSING, increments attempts by 1,
   *   sets worker identity (lockedBy), unique leaseToken, and lease expiration.
   */
  public async claimNextJob(options: ClaimJobOptions): Promise<IProcessingJobDocument | null> {
    const now = new Date();
    const leaseTtl = options.leaseTtlMs ?? env.WORKER_LEASE_TTL_MS;
    const leaseToken = crypto.randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + leaseTtl);

    const filter: Record<string, unknown> = {
      status: JobStatus.QUEUED,
      $or: [
        { nextRetryAt: { $exists: false } },
        { nextRetryAt: null },
        { nextRetryAt: { $lte: now } },
      ],
      $expr: { $lt: ["$attempts", "$maxAttempts"] },
    };

    if (options.userId) {
      filter.userId =
        typeof options.userId === "string"
          ? new Types.ObjectId(options.userId)
          : options.userId;
    }

    const job = await ProcessingJob.findOneAndUpdate(
      filter,
      {
        $set: {
          status: JobStatus.PROCESSING,
          lockedBy: options.workerId,
          leaseToken,
          lockedAt: now,
          startedAt: now,
          leaseExpiresAt,
        },
        $inc: { attempts: 1 },
      },
      {
        sort: { createdAt: 1 },
        returnDocument: "after",
      }
    );

    return job;
  }

  /**
   * Renews an active lease heartbeat.
   * - Validates jobId, leaseToken, and that status is PROCESSING.
   * - Crucially verifies that leaseExpiresAt > now (an expired lease cannot be revived).
   * - Safely retries on transient WriteConflict if an active transaction momentarily locks the job document.
   * - Returns true if renewed, false if ownership was lost.
   */
  public async renewLease(params: RenewLeaseParams): Promise<boolean> {
    const targetId = typeof params.jobId === "string" ? new Types.ObjectId(params.jobId) : params.jobId;
    const leaseTtl = params.leaseTtlMs ?? env.WORKER_LEASE_TTL_MS;
    const MAX_RETRIES = 3;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const now = new Date();
        const renewed = await ProcessingJob.findOneAndUpdate(
          {
            _id: targetId,
            leaseToken: params.leaseToken,
            status: JobStatus.PROCESSING,
            leaseExpiresAt: { $gt: now },
          },
          {
            $set: {
              leaseExpiresAt: new Date(now.getTime() + leaseTtl),
              lockedAt: now,
            },
          },
          { returnDocument: "after" }
        );

        return renewed !== null;
      } catch (err: unknown) {
        const errMsg = (err as Error)?.message || "";
        const isConflict =
          (err as { hasErrorLabel?: (l: string) => boolean })?.hasErrorLabel?.("TransientTransactionError") ||
          errMsg.includes("WriteConflict") ||
          errMsg.includes("lock");

        if (isConflict && attempt < MAX_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        throw err;
      }
    }

    return false;
  }

  /**
   * Completes a job successfully.
   * - Must match jobId, current leaseToken, status PROCESSING, and valid lease (leaseExpiresAt > now + safetyMarginMs).
   * - A stale worker attempting to complete an expired/reclaimed job will match 0 documents.
   * - Executes inside a multi-document transaction ensuring job completion and document update are atomically coupled.
   * - Clears lease fields and activeKey.
   */
  public async completeJob(params: CompleteJobParams): Promise<IProcessingJobDocument | null> {
    const now = new Date();
    const targetId = typeof params.jobId === "string" ? new Types.ObjectId(params.jobId) : params.jobId;
    const defaultSafetyMarginMs = Math.min(5000, Math.floor((params.leaseTtlMs ?? env.WORKER_LEASE_TTL_MS) * 0.2));
    const safetyMarginMs = params.safetyMarginMs ?? defaultSafetyMarginMs;

    let completed: IProcessingJobDocument | null = null;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        completed = await ProcessingJob.findOneAndUpdate(
          {
            _id: targetId,
            leaseToken: params.leaseToken,
            status: JobStatus.PROCESSING,
            leaseExpiresAt: { $gt: new Date(now.getTime() + safetyMarginMs) },
          },
          {
            $set: {
              status: JobStatus.COMPLETED,
              progress: params.progress ?? 100,
              completedAt: now,
            },
            $unset: {
              activeKey: 1,
              lockedBy: 1,
              leaseToken: 1,
              lockedAt: 1,
              leaseExpiresAt: 1,
            },
          },
          { session, returnDocument: "after" }
        );

        if (!completed) {
          return;
        }

        const docStatus = params.documentStatus ?? ProcessingStatus.COMPLETED;
        const updatePayload: Record<string, unknown> = {
          processingStatus: docStatus,
        };
        if (docStatus === ProcessingStatus.COMPLETED) {
          updatePayload.processingCompletedAt = now;
        }

        // Guarded update: do not overwrite an already COMPLETED document status or its completion timestamp
        await DocumentModel.updateOne(
          {
            _id: completed.documentId,
            processingStatus: { $ne: ProcessingStatus.COMPLETED },
          },
          { $set: updatePayload },
          { session }
        );
      });
    } finally {
      await session.endSession();
    }

    return completed;
  }

  /**
   * Handles job failure with exponential backoff or terminal failure.
   * - Conditioned on matching jobId, leaseToken, status PROCESSING, and valid lease (leaseExpiresAt > now + safetyMarginMs).
   * - Does NOT increment attempts (attempts was already incremented during claim).
   * - If failure is permanent OR attempts >= maxAttempts: marks FAILED and clears activeKey.
   * - If retryable: schedules nextRetryAt with exponential backoff and bounded additive jitter, returns status to QUEUED.
   * - Executes inside a multi-document transaction to ensure job state and document state transition atomically.
   */
  public async failJob(params: FailJobParams): Promise<IProcessingJobDocument | null> {
    const now = new Date();
    const targetId = typeof params.jobId === "string" ? new Types.ObjectId(params.jobId) : params.jobId;
    const defaultSafetyMarginMs = Math.min(5000, Math.floor((params.leaseTtlMs ?? env.WORKER_LEASE_TTL_MS) * 0.2));
    const safetyMarginMs = params.safetyMarginMs ?? defaultSafetyMarginMs;

    let resultJob: IProcessingJobDocument | null = null;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const job = await ProcessingJob.findOne({
          _id: targetId,
          leaseToken: params.leaseToken,
          status: JobStatus.PROCESSING,
          leaseExpiresAt: { $gt: new Date(now.getTime() + safetyMarginMs) },
        }).session(session);

        if (!job) {
          return; // Stale worker, expired lease, or reclaimed by another worker
        }

        const errorMessage =
          typeof params.error === "string"
            ? params.error
            : params.error?.message || "Unknown error";

        const isPermanent =
          params.isPermanent === true ||
          (params.error instanceof PermanentJobError) ||
          (params.error as { isPermanent?: boolean })?.isPermanent === true;

        const isExhausted = job.attempts >= job.maxAttempts;
        const isTerminal = isPermanent || isExhausted;

        if (isTerminal) {
          const failed = await ProcessingJob.findOneAndUpdate(
            {
              _id: targetId,
              leaseToken: params.leaseToken,
              status: JobStatus.PROCESSING,
              leaseExpiresAt: { $gt: new Date(now.getTime() + safetyMarginMs) },
            },
            {
              $set: {
                status: JobStatus.FAILED,
                errorMessage,
                completedAt: now,
              },
              $unset: {
                activeKey: 1,
                lockedBy: 1,
                leaseToken: 1,
                lockedAt: 1,
                leaseExpiresAt: 1,
              },
            },
            { session, returnDocument: "after" }
          );

          if (failed) {
            // Only mark document as FAILED if it is not already COMPLETED
            // (e.g. cutover already succeeded and activated generation)
            await DocumentModel.updateOne(
              {
                _id: failed.documentId,
                processingStatus: { $ne: ProcessingStatus.COMPLETED },
              },
              {
                $set: {
                  processingStatus: ProcessingStatus.FAILED,
                  processingError: errorMessage,
                },
              },
              { session }
            );
            resultJob = failed;
          }

          return;
        }

        // Retryable: compute exponential backoff with bounded additive jitter
        const base = params.baseDelayMs ?? 1000;
        const cap = params.maxDelayMs ?? 60000;
        const expDelay = Math.min(cap, base * Math.pow(2, Math.max(0, job.attempts - 1)));
        const jitter = Math.floor(Math.random() * (expDelay * 0.25));
        const delayMs = expDelay + jitter;
        const nextRetryAt = new Date(now.getTime() + delayMs);

        const requeued = await ProcessingJob.findOneAndUpdate(
          {
            _id: targetId,
            leaseToken: params.leaseToken,
            status: JobStatus.PROCESSING,
            leaseExpiresAt: { $gt: new Date(now.getTime() + safetyMarginMs) },
          },
          {
            $set: {
              status: JobStatus.QUEUED,
              errorMessage: `Attempt ${job.attempts} failed: ${errorMessage}. Next retry at ${nextRetryAt.toISOString()}`,
              nextRetryAt,
            },
            $unset: {
              lockedBy: 1,
              leaseToken: 1,
              lockedAt: 1,
              leaseExpiresAt: 1,
            },
          },
          { session, returnDocument: "after" }
        );

        resultJob = requeued;
      });
    } finally {
      await session.endSession();
    }

    return resultJob;
  }

  /**
   * Recovers stale jobs whose leases have expired (e.g. after a worker crash or freeze).
   * - Safe against concurrent recovery sweepers using atomic findOneAndUpdate.
   * - If attempts < maxAttempts: requeues with backoff.
   * - If attempts >= maxAttempts: marks as FAILED.
   * - Heartbeat renewals occurring in the meantime are safely preserved.
   */
  public async releaseStaleJobs(
    options?: ReleaseStaleJobsOptions | Date
  ): Promise<ReleaseStaleJobsResult> {
    const threshold =
      options instanceof Date
        ? options
        : options?.staleThresholdDate ?? new Date();

    const queryFilter: Record<string, unknown> = {
      status: JobStatus.PROCESSING,
      leaseExpiresAt: { $lte: threshold },
    };

    if (options && !(options instanceof Date) && options.userId) {
      queryFilter.userId =
        typeof options.userId === "string"
          ? new Types.ObjectId(options.userId)
          : options.userId;
    }

    const staleJobs = await ProcessingJob.find(queryFilter).limit(50);

    let recoveredCount = 0;
    let requeuedCount = 0;
    let failedCount = 0;

    for (const job of staleJobs) {
      const now = new Date();
      const isExhausted = job.attempts >= job.maxAttempts;

      if (isExhausted) {
        const errorMsg = `Lease expired while in processing (worker: ${job.lockedBy || "unknown"}); maximum attempts reached (${job.attempts}/${job.maxAttempts}).`;
        const updated = await ProcessingJob.findOneAndUpdate(
          {
            _id: job._id,
            status: JobStatus.PROCESSING,
            leaseExpiresAt: { $lte: threshold },
          },
          {
            $set: {
              status: JobStatus.FAILED,
              errorMessage: errorMsg,
              completedAt: now,
            },
            $unset: {
              activeKey: 1,
              lockedBy: 1,
              leaseToken: 1,
              lockedAt: 1,
              leaseExpiresAt: 1,
            },
          },
          { returnDocument: "after" }
        );

        if (updated) {
          recoveredCount++;
          failedCount++;
          await DocumentModel.updateOne(
            { _id: updated.documentId },
            {
              $set: {
                processingStatus: ProcessingStatus.FAILED,
                processingError: errorMsg,
              },
            }
          );
        }
      } else {
        const backoffMs = 1000 * Math.pow(2, Math.max(0, job.attempts - 1));
        const nextRetryAt = new Date(now.getTime() + backoffMs);
        const errorMsg = `Lease expired while in processing (worker: ${job.lockedBy || "unknown"}); requeued for retry (attempt ${job.attempts}/${job.maxAttempts}).`;

        const updated = await ProcessingJob.findOneAndUpdate(
          {
            _id: job._id,
            status: JobStatus.PROCESSING,
            leaseExpiresAt: { $lte: threshold },
          },
          {
            $set: {
              status: JobStatus.QUEUED,
              nextRetryAt,
              errorMessage: errorMsg,
            },
            $unset: {
              lockedBy: 1,
              leaseToken: 1,
              lockedAt: 1,
              leaseExpiresAt: 1,
            },
          },
          { returnDocument: "after" }
        );

        if (updated) {
          recoveredCount++;
          requeuedCount++;
        }
      }
    }

    return { recoveredCount, requeuedCount, failedCount };
  }
}

export const jobQueueService = new JobQueueService();
