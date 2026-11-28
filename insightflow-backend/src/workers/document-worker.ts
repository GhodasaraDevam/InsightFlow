import crypto from "node:crypto";
import { Types } from "mongoose";
import { connectDatabase, disconnectDatabase } from "../config/database.js";
import { env } from "../config/env.js";
import { jobQueueService, PermanentJobError } from "../queues/job-queue.service.js";
import { ProcessingJob } from "../modules/processing-jobs/processing-job.model.js";
import type { IProcessingJobDocument } from "../modules/processing-jobs/processing-job.types.js";
import { JobType, JobStatus } from "../modules/processing-jobs/processing-job.constants.js";
import { DocumentModel } from "../modules/documents/document.model.js";
import { ProcessingStatus } from "../modules/documents/document.constants.js";
import { DocumentExtraction } from "../modules/document-processing/document-extraction.model.js";
import type { IDocumentExtractionDocument } from "../modules/document-processing/document-extraction.model.js";
import { documentExtractionService } from "../modules/document-processing/document-extraction.service.js";
import { ChunkGeneration } from "../modules/document-chunks/chunk-generation.model.js";
import type { IChunkGenerationDocument } from "../modules/document-chunks/chunk-generation.types.js";
import { ChunkGenerationStatus } from "../modules/document-chunks/chunk-generation.types.js";
import { chunkPersistenceService } from "../modules/document-chunks/chunk-persistence.service.js";
import {
  WorkerLeaseLostError,
  ExtractionLineageMismatchError,
} from "../modules/document-chunks/chunk-persistence.errors.js";
import { chunkDocument } from "../modules/document-processing/chunking/index.js";
import { embeddingJobHandler } from "../modules/embeddings/embedding-job.handler.js";
import { embeddingOutboxService } from "../modules/embeddings/embedding-outbox.service.js";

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
 * Default extraction-only document processing handler for Phase 4.2.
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
 * Production document processing handler for Phase 4.3.
 * Executes the full end-to-end pipeline:
 * 1. Preflight lease and document verification.
 * 2. Deterministic extraction resolution or execution with lineage tracking.
 * 3. Exact-generation recovery check.
 * 4. Bounded document chunking.
 * 5. Staging generation creation / recovery.
 * 6. Chunk persistence in batches with canonical payload hashing and lease renewal.
 * 7. Authoritative count reconciliation and atomic transactional cutover.
 */
export const documentProcessingJobHandler: JobHandler = async (
  job: IProcessingJobDocument,
  signal: AbortSignal
): Promise<void> => {
  if (
    job.jobType !== JobType.FULL_PROCESSING &&
    job.jobType !== JobType.CHUNKING
  ) {
    throw new PermanentJobError(
      `Job type ${job.jobType} is not supported by full document processing pipeline`
    );
  }

  if (signal.aborted) {
    throw new Error("Document processing aborted before start");
  }

  const leaseToken = job.leaseToken;
  if (!leaseToken) {
    throw new WorkerLeaseLostError(
      `Job ${job._id.toString()} has no leaseToken`
    );
  }

  console.log(
    `[DocumentProcessing] Job claimed: jobId=${job._id.toString()}, docId=${job.documentId.toString()}, jobType=${job.jobType}`
  );

  // 1. Verify document exists and belongs to the user
  const document = await DocumentModel.findOne({
    _id: job.documentId,
    userId: job.userId,
    isDeleted: false,
  });

  if (!document) {
    throw new PermanentJobError(
      `Document not found or access denied for ID: ${job.documentId.toString()}`
    );
  }

  // Preflight lease ownership check
  const activeJob = await ProcessingJob.findOne({
    _id: job._id,
    leaseToken,
    status: JobStatus.PROCESSING,
    leaseExpiresAt: { $gt: new Date() },
  });
  if (!activeJob) {
    throw new WorkerLeaseLostError(
      `Preflight check failed: worker lost lease for job ${job._id.toString()}`
    );
  }

  // 2. Resolve extraction lineage or perform extraction
  let extractionDoc: IDocumentExtractionDocument | null = await DocumentExtraction.findOne({
    documentId: job.documentId,
    jobId: job._id,
  });

  if (extractionDoc) {
    console.log(
      `[DocumentProcessing] Existing extraction reused for job ${job._id.toString()}: extId=${extractionDoc._id.toString()}, version=${extractionDoc.extractionVersion}`
    );
    job.progress = 35;
    await ProcessingJob.updateOne(
      { _id: job._id, leaseToken },
      { $set: { progress: 35 } }
    );
  } else {
    // If jobType is CHUNKING, resolve active extraction version
    if (job.jobType === JobType.CHUNKING) {
      if (!document.activeExtractionVersion) {
        throw new ExtractionLineageMismatchError(
          `Document ${job.documentId.toString()} has no activeExtractionVersion for standalone re-chunking`
        );
      }
      extractionDoc = await DocumentExtraction.findOne({
        documentId: job.documentId,
        userId: job.userId,
        extractionVersion: document.activeExtractionVersion,
      });
      if (!extractionDoc) {
        throw new ExtractionLineageMismatchError(
          `No extraction found for document ${job.documentId.toString()} with activeExtractionVersion ${document.activeExtractionVersion}`
        );
      }
      console.log(
        `[DocumentProcessing] Standalone re-chunking resolved active extraction: extId=${extractionDoc._id.toString()}, version=${extractionDoc.extractionVersion}`
      );
    } else {
      console.log(
        `[DocumentProcessing] Starting extraction for job ${job._id.toString()}, docId=${job.documentId.toString()}`
      );
      job.progress = 10;
      await ProcessingJob.updateOne(
        { _id: job._id, leaseToken },
        { $set: { progress: 10 } }
      );

      const extractionResult = await documentExtractionService.extractDocument(
        job.documentId,
        job.userId,
        job._id,
        leaseToken,
        signal
      );
      extractionDoc = extractionResult.extraction;

      job.progress = 35;
      await ProcessingJob.updateOne(
        { _id: job._id, leaseToken },
        { $set: { progress: 35 } }
      );
      console.log(
        `[DocumentProcessing] Extraction completed: extId=${extractionDoc._id.toString()}, version=${extractionDoc.extractionVersion}, pages=${extractionDoc.pageCount}`
      );
    }
  }

  if (signal.aborted) {
    throw new Error("Document processing aborted after extraction");
  }

  if (!extractionDoc) {
    throw new Error(`Failed to resolve or extract document for job ${job._id.toString()}`);
  }
  const resolvedExtraction: IDocumentExtractionDocument = extractionDoc;

  // 3. Deterministic chunk generation
  // Generates pure chunker output in memory to derive trustworthy expectedChunkCount
  job.progress = 40;
  await ProcessingJob.updateOne(
    { _id: job._id, leaseToken },
    { $set: { progress: 40 } }
  );

  console.log(
    `[DocumentProcessing] Chunk generation started for job ${job._id.toString()}: ${resolvedExtraction.pages.length} pages`
  );

  const rawChunks = chunkDocument({
    userId: job.userId,
    documentId: job.documentId,
    extractionId: resolvedExtraction._id,
    extractionVersion: resolvedExtraction.extractionVersion,
    generationId: "pending_staging",
    pages: resolvedExtraction.pages,
    config: {
      targetSizeChars: env.CHUNKING_TARGET_SIZE_CHARS,
      overlapChars: env.CHUNKING_OVERLAP_CHARS,
      maxSizeChars: env.CHUNKING_MAX_SIZE_CHARS,
      minSizeChars: env.CHUNKING_MIN_SIZE_CHARS,
    },
  });

  const expectedChunkCount = rawChunks.length;

  console.log(
    `[DocumentProcessing] Chunk generation completed: ${expectedChunkCount} chunks generated`
  );

  // 4. Exact-Generation Recovery Check (Scenario F)
  // Authoritatively verifies if this exact job already committed cutover before crash
  const alreadyCompleted =
    await chunkPersistenceService.checkAlreadyCompletedGeneration({
      job,
      expectedChunkCount,
      expectedChunks: rawChunks,
      targetExtractionVersion: resolvedExtraction.extractionVersion,
      targetExtractionId: resolvedExtraction._id,
    });

  if (alreadyCompleted.isCompleted) {
    console.log(
      `[DocumentProcessing] Exact generation already active for job ${job._id.toString()}, activeGenId=${alreadyCompleted.activeGenerationId}, chunkCount=${alreadyCompleted.chunkCount}`
    );
    if (
      job.jobType === JobType.FULL_PROCESSING &&
      job.metadata?.autoEnqueueEmbedding === true &&
      alreadyCompleted.activeGenerationId
    ) {
      try {
        await embeddingOutboxService.dispatchForChunkGeneration({
          documentId: job.documentId,
          chunkGenerationId: alreadyCompleted.activeGenerationId,
          userId: job.userId,
        });
      } catch (enqueueErr) {
        console.warn(
          `[DocumentProcessing] Could not dispatch outbox EMBEDDING job on recovery fast-path:`,
          enqueueErr
        );
      }
    }
    job.progress = 100;
    return;
  }

  job.progress = 50;
  await ProcessingJob.updateOne(
    { _id: job._id, leaseToken },
    { $set: { progress: 50 } }
  );

  if (signal.aborted) {
    throw new Error("Document processing aborted after chunk generation");
  }

  // 5. Staging generation creation or recovery
  let stagingGen: IChunkGenerationDocument | null = await ChunkGeneration.findOne({
    documentId: job.documentId,
    jobId: job._id,
    status: ChunkGenerationStatus.STAGING,
  });

  if (stagingGen) {
    console.log(
      `[DocumentProcessing] Recovered existing staging generation: genId=${stagingGen.generationId}`
    );
    if (stagingGen.leaseToken !== leaseToken) {
      await ChunkGeneration.updateOne(
        { _id: stagingGen._id, jobId: job._id },
        { $set: { leaseToken } }
      );
      stagingGen.leaseToken = leaseToken;
    }
  } else {
    stagingGen = await chunkPersistenceService.createStagingGeneration({
      documentId: job.documentId,
      userId: job.userId,
      jobId: job._id,
      leaseToken,
      extractionDoc: job.jobType === JobType.CHUNKING ? undefined : resolvedExtraction,
      expectedExtractionVersion: job.jobType === JobType.CHUNKING ? resolvedExtraction.extractionVersion : undefined,
      expectedChunkCount: rawChunks.length,
    });
    console.log(
      `[DocumentProcessing] Staging generation created: genId=${stagingGen.generationId}, expectedChunkCount=${rawChunks.length}`
    );
  }

  if (!stagingGen) {
    throw new Error(`Failed to create staging generation for job ${job._id.toString()}`);
  }
  const activeStagingGen: IChunkGenerationDocument = stagingGen;

  // Set generationId on all generated chunks
  for (const chunk of rawChunks) {
    chunk.generationId = activeStagingGen.generationId;
  }

  // 6. Persist chunks in batches
  console.log(
    `[DocumentProcessing] Starting batch persistence for generation ${activeStagingGen.generationId}: totalChunks=${rawChunks.length}`
  );

  await chunkPersistenceService.persistChunksInBatches({
    documentId: job.documentId,
    userId: job.userId,
    jobId: job._id,
    leaseToken,
    generationId: activeStagingGen.generationId,
    extractionId: resolvedExtraction._id,
    extractionVersion: resolvedExtraction.extractionVersion,
    chunks: rawChunks,
    batchSize: env.CHUNKING_BATCH_SIZE,
  });

  console.log(
    `[DocumentProcessing] Batch persistence completed for generation ${activeStagingGen.generationId}`
  );

  if (signal.aborted) {
    throw new Error("Document processing aborted after batch persistence");
  }

  job.progress = 70;
  await ProcessingJob.updateOne(
    { _id: job._id, leaseToken },
    { $set: { progress: 70 } }
  );

  // 7. Atomic cutover
  job.progress = 80;
  await ProcessingJob.updateOne(
    { _id: job._id, leaseToken },
    { $set: { progress: 80 } }
  );

  const currentDoc = await DocumentModel.findOne({
    _id: job.documentId,
    userId: job.userId,
    isDeleted: false,
  });
  const expectedPreviousGenerationId = currentDoc?.activeChunkGenerationId ?? null;

  console.log(
    `[DocumentProcessing] Cutover started for generation ${activeStagingGen.generationId}`
  );

  try {
    await chunkPersistenceService.executeCutover({
      documentId: job.documentId,
      userId: job.userId,
      jobId: job._id,
      leaseToken,
      generationId: activeStagingGen.generationId,
      extractionVersion: resolvedExtraction.extractionVersion,
      expectedChunkCount: rawChunks.length,
      expectedPreviousGenerationId,
      expectedActiveExtractionVersion: job.jobType === JobType.CHUNKING ? resolvedExtraction.extractionVersion : undefined,
    });
    console.log(
      `[DocumentProcessing] Cutover completed successfully for generation ${activeStagingGen.generationId}`
    );
  } catch (cutoverError) {
    console.warn(
      `[DocumentProcessing] Cutover encountered error, checking if generation already activated:`,
      cutoverError
    );
    const recheck =
      await chunkPersistenceService.checkAlreadyCompletedGeneration({
        job,
        expectedChunkCount: rawChunks.length,
        expectedChunks: rawChunks,
        targetExtractionVersion: resolvedExtraction.extractionVersion,
        targetExtractionId: resolvedExtraction._id,
        targetGenerationId: activeStagingGen.generationId,
      });
    if (!recheck.isCompleted) {
      throw cutoverError;
    }
    console.log(
      `[DocumentProcessing] Cutover verified active after error recovery: genId=${recheck.activeGenerationId}`
    );
  }

  job.progress = 100;
  console.log(
    `[DocumentProcessing] Processing completed successfully for job ${job._id.toString()}`
  );

  // Automatically trigger follow-up EMBEDDING job for FULL_PROCESSING jobs if explicitly requested in job metadata
  if (
    job.jobType === JobType.FULL_PROCESSING &&
    job.metadata?.autoEnqueueEmbedding === true
  ) {
    try {
      await embeddingOutboxService.dispatchForChunkGeneration({
        documentId: job.documentId,
        chunkGenerationId: activeStagingGen.generationId,
        userId: job.userId,
      });
      console.log(
        `[DocumentProcessing] Dispatched outbox follow-up EMBEDDING job for docId=${job.documentId.toString()}`
      );
    } catch (enqueueErr) {
      console.warn(
        `[DocumentProcessing] Could not dispatch follow-up EMBEDDING job:`,
        enqueueErr
      );
    }
  }
};

/**
 * Master dispatcher job handler for DocumentWorker.
 * - Routes TEXT_EXTRACTION jobs to documentExtractionJobHandler.
 * - Routes FULL_PROCESSING and CHUNKING jobs to documentProcessingJobHandler.
 */
export const defaultDocumentJobHandler: JobHandler = async (
  job: IProcessingJobDocument,
  signal: AbortSignal
): Promise<void> => {
  if (job.jobType === JobType.TEXT_EXTRACTION) {
    return documentExtractionJobHandler(job, signal);
  }

  if (job.jobType === JobType.FULL_PROCESSING || job.jobType === JobType.CHUNKING) {
    return documentProcessingJobHandler(job, signal);
  }

  if (job.jobType === JobType.EMBEDDING) {
    return embeddingJobHandler(job, signal);
  }

  throw new PermanentJobError(
    `Job type ${job.jobType} is not supported by document worker pipeline`
  );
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
    this.handler = options.handler ?? defaultDocumentJobHandler;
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
      try {
        await embeddingOutboxService.reconcilePending({
          userId: this.userId,
        });
      } catch (outboxErr) {
        console.error("[DocumentWorker] Error during outbox reconciliation sweep:", outboxErr);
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

      let docStatus: ProcessingStatus = ProcessingStatus.COMPLETED;
      if (
        this.handler === documentExtractionJobHandler ||
        job.jobType === JobType.TEXT_EXTRACTION
      ) {
        docStatus = ProcessingStatus.CHUNKING;
      }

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
