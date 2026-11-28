import { Types } from "mongoose";
import { env } from "../../config/env.js";
import { ProcessingJob } from "../processing-jobs/processing-job.model.js";
import type { IProcessingJobDocument } from "../processing-jobs/processing-job.types.js";
import { JobType, JobStatus } from "../processing-jobs/processing-job.constants.js";
import { DocumentModel } from "../documents/document.model.js";
import { ChunkGeneration } from "../document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../document-chunks/chunk-generation.types.js";
import { DocumentChunk } from "../document-chunks/document-chunk.model.js";
import { WorkerLeaseLostError } from "../document-chunks/chunk-persistence.errors.js";
import { PermanentJobError } from "../../queues/job-queue.service.js";
import {
  type EmbeddingProfile,
  type IEmbeddingProvider,
  EmbeddingRateLimitError,
  EmbeddingTransientError,
  EmbeddingOutputValidationError,
  EmbeddingConflictError,
  EmbeddingLineageMismatchError,
  EmbeddingStaleChunkGenerationError,
} from "./embedding.types.js";
import {
  getDefaultEmbeddingProfile,
  parseEmbeddingProfileId,
} from "./embedding-profile.js";
import {
  prepareChunkForEmbedding,
} from "./embedding-input-preparer.js";
import { getEmbeddingProvider } from "./providers/embedding-provider.factory.js";
import { embeddingPersistenceService } from "./embedding-persistence.service.js";
import { DocumentEmbedding } from "./document-embedding.model.js";

/**
 * Calculates exponential backoff with bounded additive jitter.
 */
function calculateBackoffDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number
): number {
  const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
  const jitter = Math.random() * (0.25 * expDelay);
  return Math.floor(expDelay + jitter);
}

/**
 * Executes a provider embed call with bounded retry logic and jitter.
 */
async function executeWithRetry<T>(
  operation: () => Promise<T>,
  options: {
    maxRetries: number;
    baseDelayMs: number;
    maxDelayMs: number;
    signal?: AbortSignal;
  }
): Promise<T> {
  let attempt = 0;
  while (true) {
    if (options.signal?.aborted) {
      throw new Error("Embedding execution aborted");
    }

    try {
      attempt++;
      return await operation();
    } catch (err: unknown) {
      const isRateLimit = err instanceof EmbeddingRateLimitError;
      const isTransient = err instanceof EmbeddingTransientError;
      const isRetryable = isRateLimit || isTransient || (err as { isRetryable?: boolean })?.isRetryable;

      if (!isRetryable || attempt > options.maxRetries) {
        throw err;
      }

      let delayMs = calculateBackoffDelay(attempt, options.baseDelayMs, options.maxDelayMs);
      if (isRateLimit && (err as EmbeddingRateLimitError).retryAfterMs) {
        delayMs = Math.max(delayMs, (err as EmbeddingRateLimitError).retryAfterMs!);
      }

      console.warn(
        `[EmbeddingJob] Retryable error on attempt ${attempt}/${options.maxRetries} (${(err as Error).name}): ${delayMs}ms backoff delay`
      );

      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        options.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("Embedding execution aborted during backoff delay"));
        });
      });
    }
  }
}

/**
 * Production job handler for JobType.EMBEDDING.
 * Autonomous, retry-safe, lease-fenced pipeline:
 * 1. Preflight lease and document verification.
 * 2. Active chunk generation resolution.
 * 3. Exact-generation recovery fast-path.
 * 4. Staging generation creation or resumption.
 * 5. Bounded batch preparation, provider execution, and transactional persistence.
 * 6. Authoritative completeness verification.
 * 7. Transactional cutover and activation.
 */
export async function embeddingJobHandler(
  job: IProcessingJobDocument,
  signal: AbortSignal
): Promise<void> {
  if (job.jobType !== JobType.EMBEDDING) {
    throw new PermanentJobError(
      `Job type ${job.jobType} is not supported by embedding job handler`
    );
  }

  if (signal.aborted) {
    throw new Error("Embedding job processing aborted before start");
  }

  const leaseToken = job.leaseToken;
  if (!leaseToken) {
    throw new WorkerLeaseLostError(`Job ${job._id.toString()} has no leaseToken`);
  }

  console.log(
    `[EmbeddingJob] Claimed: jobId=${job._id.toString()}, docId=${job.documentId.toString()}`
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

  // Mark document embeddingStatus as 'processing'
  await DocumentModel.updateOne(
    { _id: job.documentId },
    { $set: { embeddingStatus: "processing" } }
  );

  // 2. Resolve target chunk generation
  const targetChunkGenId =
    (job.metadata?.chunkGenerationId as string | undefined) ??
    document.activeChunkGenerationId;

  if (!targetChunkGenId) {
    throw new EmbeddingStaleChunkGenerationError(
      `Document ${job.documentId.toString()} has no activeChunkGenerationId to embed`
    );
  }

  // Authoritatively verify ChunkGeneration is ACTIVE
  const chunkGen = await ChunkGeneration.findOne({
    documentId: job.documentId,
    generationId: targetChunkGenId,
    status: ChunkGenerationStatus.ACTIVE,
  });

  if (!chunkGen) {
    throw new EmbeddingStaleChunkGenerationError(
      `Target chunk generation '${targetChunkGenId}' for document ${job.documentId.toString()} is not active`
    );
  }

  const expectedChunkCount = chunkGen.expectedChunkCount;
  if (expectedChunkCount <= 0) {
    console.log(
      `[EmbeddingJob] Document ${job.documentId.toString()} has 0 chunks, completing cleanly`
    );
    job.progress = 100;
    await DocumentModel.updateOne(
      { _id: job.documentId },
      { $set: { embeddingStatus: "completed" } }
    );
    return;
  }

  // 3. Resolve Embedding Profile
  const rawProfileId = job.metadata?.embeddingProfileId as string | undefined;
  const profile: EmbeddingProfile = rawProfileId
    ? parseEmbeddingProfileId(rawProfileId)
    : getDefaultEmbeddingProfile();

  const provider: IEmbeddingProvider = getEmbeddingProvider(profile.provider);

  console.log(
    `[EmbeddingJob] Resolved profile '${profile.profileId}', expected chunks: ${expectedChunkCount}`
  );

  // 4. Exact-Generation Recovery Check (Scenario F)
  const alreadyCompleted =
    await embeddingPersistenceService.checkAlreadyCompletedGeneration({
      documentId: job.documentId,
      userId: job.userId,
      jobId: job._id,
      chunkGenerationId: targetChunkGenId,
      profile,
      expectedChunkCount,
    });

  if (alreadyCompleted.isCompleted) {
    console.log(
      `[EmbeddingJob] Exact generation already active for job ${job._id.toString()}, genId=${alreadyCompleted.activeGenerationId}`
    );
    job.progress = 100;
    return;
  }

  job.progress = 10;
  await ProcessingJob.updateOne(
    { _id: job._id, leaseToken },
    { $set: { progress: 10 } }
  );

  if (signal.aborted) {
    throw new Error("Embedding job processing aborted after recovery check");
  }

  if (!chunkGen.extractionId || !chunkGen.extractionVersion) {
    throw new EmbeddingLineageMismatchError(
      `Chunk generation '${targetChunkGenId}' is missing extractionId or extractionVersion`
    );
  }

  // 5. Create or Resume Staging Generation
  const stagingGen = await embeddingPersistenceService.createStagingGeneration({
    documentId: job.documentId,
    userId: job.userId,
    jobId: job._id,
    leaseToken,
    chunkGenerationId: targetChunkGenId,
    extractionId: chunkGen.extractionId,
    extractionVersion: chunkGen.extractionVersion,
    expectedChunkCount,
    profile,
  });

  const embeddingGenId = stagingGen.embeddingGenerationId;
  console.log(
    `[EmbeddingJob] Staging generation active: ${embeddingGenId}, stagedCount: ${stagingGen.stagedEmbeddingCount}`
  );

  // 6. Bounded Batch Processing
  const batchSize = env.EMBEDDING_BATCH_SIZE;
  const totalChunks = expectedChunkCount;

  for (let batchStart = 0; batchStart < totalChunks; batchStart += batchSize) {
    if (signal.aborted) {
      throw new Error("Embedding job processing aborted during batch loop");
    }

    const batchEnd = Math.min(batchStart + batchSize, totalChunks);

    // Bounded fetch of chunks for this slice sorted by chunkIndex
    const chunkDocs = await DocumentChunk.find({
      documentId: job.documentId,
      generationId: targetChunkGenId,
      chunkIndex: { $gte: batchStart, $lt: batchEnd },
    }).sort({ chunkIndex: 1 });

    if (chunkDocs.length !== batchEnd - batchStart) {
      throw new EmbeddingLineageMismatchError(
        `Chunk slice [${batchStart}, ${batchEnd}) retrieved ${chunkDocs.length} chunks, expected ${batchEnd - batchStart}`
      );
    }

    // Check which chunks already have embeddings in this generation (skip already persisted)
    const existingEmbeddings = await DocumentEmbedding.find({
      documentId: job.documentId,
      embeddingGenerationId: embeddingGenId,
      chunkIndex: { $gte: batchStart, $lt: batchEnd },
    });

    const existingByIndex = new Map(existingEmbeddings.map((e) => [e.chunkIndex, e]));

    // Prepare inputs
    const preparedInputs = chunkDocs.map((chunk) =>
      prepareChunkForEmbedding({
        chunkIndex: chunk.chunkIndex,
        chunkId: chunk._id.toString(),
        content: chunk.content,
        profileId: profile.profileId,
        maxInputTokens: env.EMBEDDING_MAX_INPUT_TOKENS,
      })
    );

    // Identify which chunks actually need a provider call
    const toEmbed: { input: (typeof preparedInputs)[0]; text: string }[] = [];
    for (const prep of preparedInputs) {
      const existing = existingByIndex.get(prep.chunkIndex);
      if (existing) {
        if (existing.inputHash !== prep.inputHash) {
          throw new EmbeddingConflictError(
            `Existing embedding inputHash mismatch at index ${prep.chunkIndex}`
          );
        }
      } else {
        toEmbed.push({ input: prep, text: prep.text });
      }
    }

    // Call provider if any chunk needs embedding
    let newVectorsByIndex = new Map<number, number[]>();
    if (toEmbed.length > 0) {
      const textsToEmbed = toEmbed.map((item) => item.text);

      const result = await executeWithRetry(
        async () =>
          provider.embed(
            {
              texts: textsToEmbed,
              model: profile.model,
              dimensions: profile.dimensions,
              inputType: "document",
            },
            signal
          ),
        {
          maxRetries: env.EMBEDDING_MAX_RETRIES,
          baseDelayMs: env.EMBEDDING_RETRY_BASE_DELAY_MS,
          maxDelayMs: env.EMBEDDING_RETRY_MAX_DELAY_MS,
          signal,
        }
      );

      // Verify and map output
      for (let i = 0; i < toEmbed.length; i++) {
        const item = toEmbed[i];
        const vecResult = result.vectors[i];
        if (!vecResult || vecResult.index !== i) {
          throw new EmbeddingOutputValidationError(
            `Provider vector mapping mismatch at position ${i}`
          );
        }
        newVectorsByIndex.set(item.input.chunkIndex, vecResult.embedding);
      }
    }

    // Build batch items to persist
    const batchItemsToPersist: Array<{
      chunkId: Types.ObjectId | string;
      chunkIndex: number;
      inputHash: string;
      vector: number[];
    }> = [];

    for (let i = 0; i < chunkDocs.length; i++) {
      const chunk = chunkDocs[i];
      const prep = preparedInputs[i];
      const existing = existingByIndex.get(chunk.chunkIndex);

      if (existing) {
        batchItemsToPersist.push({
          chunkId: chunk._id,
          chunkIndex: chunk.chunkIndex,
          inputHash: prep.inputHash,
          vector: existing.embedding,
        });
      } else {
        const vec = newVectorsByIndex.get(chunk.chunkIndex);
        if (!vec) {
          throw new EmbeddingOutputValidationError(
            `Missing vector for chunkIndex ${chunk.chunkIndex}`
          );
        }
        batchItemsToPersist.push({
          chunkId: chunk._id,
          chunkIndex: chunk.chunkIndex,
          inputHash: prep.inputHash,
          vector: vec,
        });
      }
    }

    // Transactionally persist batch with lease fencing
    const persistResult = await embeddingPersistenceService.persistEmbeddingBatch({
      documentId: job.documentId,
      userId: job.userId,
      jobId: job._id,
      leaseToken,
      embeddingGenerationId: embeddingGenId,
      chunkGenerationId: targetChunkGenId,
      profile,
      items: batchItemsToPersist,
    });

    // Monotonic progress calculation: scales from 20% to 80% across batches
    const progressPercent = Math.min(
      80,
      Math.floor(20 + ((batchEnd / totalChunks) * 60))
    );
    job.progress = Math.max(job.progress, progressPercent);

    await ProcessingJob.updateOne(
      { _id: job._id, leaseToken },
      { $set: { progress: job.progress } }
    );

    console.log(
      `[EmbeddingJob] Batch [${batchStart}, ${batchEnd}) persisted: new=${persistResult.newlyPersisted}, existing=${persistResult.alreadyExisting}, total=${persistResult.totalStaged}/${totalChunks}`
    );
  }

  if (signal.aborted) {
    throw new Error("Embedding job processing aborted before verification");
  }

  // 7. Completeness Verification
  job.progress = 85;
  await ProcessingJob.updateOne(
    { _id: job._id, leaseToken },
    { $set: { progress: 85 } }
  );

  console.log(
    `[EmbeddingJob] Running completeness verification for generation ${embeddingGenId}`
  );

  await embeddingPersistenceService.verifyEmbeddingCompleteness({
    documentId: job.documentId,
    userId: job.userId,
    embeddingGenerationId: embeddingGenId,
    expectedChunkCount,
    chunkGenerationId: targetChunkGenId,
    profile,
  });

  // 8. Cutover
  job.progress = 95;
  await ProcessingJob.updateOne(
    { _id: job._id, leaseToken },
    { $set: { progress: 95 } }
  );

  console.log(
    `[EmbeddingJob] Executing cutover for generation ${embeddingGenId}`
  );

  await embeddingPersistenceService.executeCutover({
    documentId: job.documentId,
    userId: job.userId,
    jobId: job._id,
    leaseToken,
    embeddingGenerationId: embeddingGenId,
    chunkGenerationId: targetChunkGenId,
    expectedChunkCount,
    profile,
  });

  job.progress = 100;
  console.log(
    `[EmbeddingJob] Successfully completed embedding generation for job ${job._id.toString()}`
  );
}
