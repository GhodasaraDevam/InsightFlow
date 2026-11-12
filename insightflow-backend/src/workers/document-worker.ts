import crypto from "node:crypto";
import { Types } from "mongoose";
import { connectDatabase, disconnectDatabase } from "../config/database.js";
import { env } from "../config/env.js";
import { jobQueueService, PermanentJobError } from "../queues/job-queue.service.js";
import type { IProcessingJobDocument } from "../modules/processing-jobs/processing-job.types.js";
import { JobType } from "../modules/processing-jobs/processing-job.constants.js";
import { ProcessingStatus } from "../modules/documents/document.constants.js";
import { documentExtractionService } from "../modules/document-processing/document-extraction.service.js";

export type JobHandler = (
  job: IProcessingJobDocument,
  signal: AbortSignal
) => Promise<void>;

export interface DocumentWorkerOptions {
  workerId?: string;
  userId?: string | Types.ObjectId;
  pollIntervalMs?: number;
  leaseTtlMs?: number;
  heartbeatIntervalMs?: number;
  staleRecoveryIntervalMs?: number;
  concurrency?: number;
  handler?: JobHandler;
}

/**
 * Default production document processing handler for Phase 4.2.
 * Executes text extraction (PDF / DOCX) and updates status to 'chunking'.
 */
export const documentExtractionJobHandler: JobHandler = async (
  job: IProcessingJobDocument,
  signal: AbortSignal
): Promise<void> => {
  if (
    job.jobType !== JobType.TEXT_EXTRACTION &&
    job.jobType !== JobType.FULL_PROCESSING
  ) {
    throw new PermanentJobError(
      `Job type ${job.jobType} is not supported by extraction pipeline`
    );
  }

  await documentExtractionService.extractDocument(
    job.documentId,
    job.userId,
    job._id,
    job.leaseToken,
    signal
  );

  // Set intermediate progress: extraction represents 35% of full pipeline
  job.progress = job.jobType === JobType.TEXT_EXTRACTION ? 100 : 35;
};

/**
 * Legacy scaffold handler for testing terminal failure behaviors.
 */
export const defaultTemporaryJobHandler: JobHandler = async (
  job: IProcessingJobDocument,
  _signal: AbortSignal
): Promise<void> => {
  throw new PermanentJobError(
    `Document processing pipeline is not implemented yet (Phase 4.1 scaffold). JobType: ${job.jobType}`
  );
};

export class DocumentWorker {
  public readonly workerId: string;
  public readonly userId?: string | Types.ObjectId;
  private readonly pollIntervalMs: number;
  private readonly leaseTtlMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly staleRecoveryIntervalMs: number;
  private readonly concurrency: number;
  private readonly handler: JobHandler;

  private isRunning = false;
  private isShuttingDown = false;
  private activeJobsCount = 0;
  private pollTimeout: NodeJS.Timeout | null = null;
  private staleRecoveryInterval: NodeJS.Timeout | null = null;
  private inFlightJobPromises: Set<Promise<void>> = new Set();

  constructor(options: DocumentWorkerOptions = {}) {
    this.workerId =
      options.workerId ||
      `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    this.userId = options.userId;
    this.pollIntervalMs = options.pollIntervalMs ?? env.WORKER_POLL_INTERVAL_MS;
    this.leaseTtlMs = options.leaseTtlMs ?? env.WORKER_LEASE_TTL_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? env.WORKER_HEARTBEAT_INTERVAL_MS;
    this.staleRecoveryIntervalMs =
      options.staleRecoveryIntervalMs ?? env.WORKER_STALE_RECOVERY_INTERVAL_MS;
    this.concurrency = options.concurrency ?? env.WORKER_CONCURRENCY;
    this.handler = options.handler ?? documentExtractionJobHandler;
  }

  public getStatus(): {
    workerId: string;
    isRunning: boolean;
    isShuttingDown: boolean;
    activeJobsCount: number;
  } {
    return {
      workerId: this.workerId,
      isRunning: this.isRunning,
      isShuttingDown: this.isShuttingDown,
      activeJobsCount: this.activeJobsCount,
    };
  }

  /**
   * Starts the background worker polling loop and stale recovery timer.
   */
  public async start(): Promise<void> {
    if (this.isRunning) {
      return;
    }

    this.isRunning = true;
    this.isShuttingDown = false;

    console.log(
      `[DocumentWorker] Worker ${this.workerId} started. Concurrency: ${this.concurrency}, PollInterval: ${this.pollIntervalMs}ms, LeaseTTL: ${this.leaseTtlMs}ms`
    );

    // Initial stale job recovery on startup
    await this.runStaleRecovery();

    // Periodic stale recovery sweep
    this.staleRecoveryInterval = setInterval(() => {
      void this.runStaleRecovery();
    }, this.staleRecoveryIntervalMs);

    // Start polling loop
    this.scheduleNextPoll(0);
  }

  /**
   * Gracefully stops the worker process.
   * - Stops claiming new work.
   * - Clears polling and recovery timers.
   * - Waits for active in-flight jobs to complete or timeout.
   */
  public async stop(gracePeriodMs: number = 10000): Promise<void> {
    if (!this.isRunning && !this.isShuttingDown) {
      return;
    }

    this.isShuttingDown = true;
    console.log(
      `[DocumentWorker] Worker ${this.workerId} shutting down... Waiting for ${this.activeJobsCount} active jobs.`
    );

    if (this.pollTimeout) {
      clearTimeout(this.pollTimeout);
      this.pollTimeout = null;
    }

    if (this.staleRecoveryInterval) {
      clearInterval(this.staleRecoveryInterval);
      this.staleRecoveryInterval = null;
    }

    // Wait for in-flight jobs to finish with a timeout
    if (this.inFlightJobPromises.size > 0) {
      const allJobsPromise = Promise.all(Array.from(this.inFlightJobPromises));
      const timeoutPromise = new Promise<void>((resolve) =>
        setTimeout(resolve, gracePeriodMs)
      );

      await Promise.race([allJobsPromise, timeoutPromise]);
    }

    this.isRunning = false;
    console.log(`[DocumentWorker] Worker ${this.workerId} stopped cleanly.`);
  }

  /**
   * Performs an atomic stale job recovery sweep.
   */
  public async runStaleRecovery(): Promise<void> {
    try {
      const result = await jobQueueService.releaseStaleJobs({
        userId: this.userId,
      });
      if (result.recoveredCount > 0) {
        console.log(
          `[DocumentWorker] Stale recovery sweep: recovered ${result.recoveredCount} jobs (requeued: ${result.requeuedCount}, failed: ${result.failedCount}).`
        );
      }
    } catch (error) {
      console.error("[DocumentWorker] Error during stale job recovery:", error);
    }
  }

  /**
   * Single polling turn: claims and asynchronously executes queued jobs up to allowed concurrency.
   */
  public async pollOnce(): Promise<IProcessingJobDocument | null> {
    if (this.isShuttingDown) {
      return null;
    }

    if (this.activeJobsCount >= this.concurrency) {
      return null;
    }

    const job = await jobQueueService.claimNextJob({
      workerId: this.workerId,
      leaseTtlMs: this.leaseTtlMs,
      userId: this.userId,
    });

    if (job) {
      const jobExecutionPromise = this.executeJobWithHeartbeat(job);
      this.inFlightJobPromises.add(jobExecutionPromise);

      // Decrement counter and remove promise when finished
      jobExecutionPromise.finally(() => {
        this.inFlightJobPromises.delete(jobExecutionPromise);
        this.activeJobsCount--;
        if (this.isRunning && !this.isShuttingDown) {
          this.scheduleNextPoll(0);
        }
      });

      this.activeJobsCount++;

      // If concurrency permits more jobs, immediately poll for another
      if (this.activeJobsCount < this.concurrency && this.isRunning && !this.isShuttingDown) {
        this.scheduleNextPoll(0);
      }
    }

    return job;
  }

  /**
   * Claims and synchronously awaits completion of a single job.
   * Ideal for deterministic step-by-step unit testing or sequential batch runners.
   */
  public async processNextJob(): Promise<IProcessingJobDocument | null> {
    if (this.isShuttingDown) {
      return null;
    }

    const job = await jobQueueService.claimNextJob({
      workerId: this.workerId,
      leaseTtlMs: this.leaseTtlMs,
      userId: this.userId,
    });

    if (job) {
      await this.executeJobWithHeartbeat(job);
    }

    return job;
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.pollTimeout) {
      clearTimeout(this.pollTimeout);
      this.pollTimeout = null;
    }

    if (this.isShuttingDown || !this.isRunning) {
      return;
    }

    this.pollTimeout = setTimeout(async () => {
      try {
        const job = await this.pollOnce();
        if (!job && this.isRunning && !this.isShuttingDown) {
          this.scheduleNextPoll(this.pollIntervalMs);
        }
      } catch (error) {
        console.error("[DocumentWorker] Uncaught error during polling turn:", error);
        if (this.isRunning && !this.isShuttingDown) {
          this.scheduleNextPoll(this.pollIntervalMs);
        }
      }
    }, delayMs);
  }

  /**
   * Executes a claimed job with lease heartbeat renewals and abort signaling.
   */
  private async executeJobWithHeartbeat(job: IProcessingJobDocument): Promise<void> {
    const leaseToken = job.leaseToken;
    if (!leaseToken) {
      console.error(
        `[DocumentWorker] Claimed job ${job._id.toString()} has no leaseToken. Aborting execution.`
      );
      return;
    }

    const abortController = new AbortController();

    // Start lease renewal heartbeat
    const heartbeatTimer = setInterval(async () => {
      try {
        const renewed = await jobQueueService.renewLease({
          jobId: job._id,
          leaseToken,
          leaseTtlMs: this.leaseTtlMs,
        });

        if (!renewed) {
          console.warn(
            `[DocumentWorker] Lost lease for job ${job._id.toString()}. Aborting execution.`
          );
          abortController.abort();
          clearInterval(heartbeatTimer);
        }
      } catch (heartbeatError) {
        console.error(
          `[DocumentWorker] Heartbeat renewal error for job ${job._id.toString()}:`,
          heartbeatError
        );
      }
    }, this.heartbeatIntervalMs);

    try {
      await this.handler(job, abortController.signal);

      // Handler completed successfully without throwing
      clearInterval(heartbeatTimer);

      const docStatus =
        job.jobType === JobType.FULL_PROCESSING
          ? ProcessingStatus.CHUNKING
          : ProcessingStatus.COMPLETED;

      const completed = await jobQueueService.completeJob({
        jobId: job._id,
        leaseToken,
        progress: job.progress ?? 100,
        documentStatus: docStatus,
      });

      if (!completed) {
        console.warn(
          `[DocumentWorker] Failed to complete job ${job._id.toString()}: lease was lost or already expired.`
        );
      }
    } catch (handlerError) {
      clearInterval(heartbeatTimer);

      try {
        await jobQueueService.failJob({
          jobId: job._id,
          leaseToken,
          error: handlerError as Error,
        });
      } catch (failError) {
        console.error(
          `[DocumentWorker] Error recording failure for job ${job._id.toString()}:`,
          failError
        );
      }
    }
  }
}

// Standalone executable process execution
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  (async () => {
    try {
      await connectDatabase();
      const worker = new DocumentWorker();
      await worker.start();

      const handleSignal = async (signal: string) => {
        console.log(`\n[DocumentWorker] Received ${signal}. Initiating graceful shutdown...`);
        await worker.stop();
        await disconnectDatabase();
        process.exit(0);
      };

      process.on("SIGTERM", () => void handleSignal("SIGTERM"));
      process.on("SIGINT", () => void handleSignal("SIGINT"));
    } catch (startupError) {
      console.error("[DocumentWorker] Fatal startup error:", startupError);
      process.exit(1);
    }
  })();
}
