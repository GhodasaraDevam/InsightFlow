import crypto from "node:crypto";
import { type ClientSession, Types } from "mongoose";
import { EmbeddingOutbox } from "./embedding-outbox.model.js";
import {
  type IEmbeddingOutboxDocument,
  EmbeddingOutboxStatus,
} from "./embedding-outbox.types.js";
import { jobQueueService } from "../../queues/job-queue.service.js";
import { ProcessingJob } from "../processing-jobs/processing-job.model.js";
import { JobType } from "../processing-jobs/processing-job.constants.js";
import { getDefaultEmbeddingProfile } from "./embedding-profile.js";

export interface RecordOutboxEntryParams {
  userId: Types.ObjectId | string;
  documentId: Types.ObjectId | string;
  chunkGenerationId: string;
  extractionId?: Types.ObjectId | string;
  extractionVersion: number;
  embeddingProfileId?: string;
  session: ClientSession;
}

export interface DispatchOutboxOptions {
  leaseTtlMs?: number;
  waitForInFlightMs?: number;
}

export interface ReconcilePendingParams {
  limit?: number;
  olderThanMs?: number;
  maxAttempts?: number;
  userId?: Types.ObjectId | string;
}

export class EmbeddingOutboxService {
  /**
   * Records a pending embedding outbox entry inside an existing database transaction session.
   * Idempotent per (documentId, chunkGenerationId, embeddingProfileId).
   */
  public async recordOutboxEntry(
    params: RecordOutboxEntryParams
  ): Promise<IEmbeddingOutboxDocument> {
    const userObjectId =
      typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    const docId =
      typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const extId = params.extractionId
      ? typeof params.extractionId === "string"
        ? new Types.ObjectId(params.extractionId)
        : params.extractionId
      : undefined;

    const profileId = params.embeddingProfileId ?? getDefaultEmbeddingProfile().profileId;
    const idempotencyKey = `${docId.toString()}:${params.chunkGenerationId}:${profileId}`;

    const existing = await EmbeddingOutbox.findOne({ idempotencyKey }).session(params.session);
    if (existing) {
      return existing;
    }

    const [outboxDoc] = await EmbeddingOutbox.create(
      [
        {
          userId: userObjectId,
          documentId: docId,
          chunkGenerationId: params.chunkGenerationId,
          extractionId: extId,
          extractionVersion: params.extractionVersion,
          embeddingProfileId: profileId,
          status: EmbeddingOutboxStatus.PENDING,
          idempotencyKey,
          attempts: 0,
        },
      ],
      { session: params.session }
    );

    return outboxDoc;
  }

  /**
   * Dispatches an outbox entry through a lease-fenced state machine:
   * 1. Atomic claim (PENDING -> DISPATCHING or expired DISPATCHING -> DISPATCHING with lease token).
   * 2. Checks/enqueues the job with profile-specific activeKeySuffix.
   * 3. Durably confirms the job exists in the database.
   * 4. Fenced transition to DISPATCHED matching the claim's dispatchToken.
   *
   * Invariant: An outbox entry never becomes DISPATCHED without confirmed durable job existence.
   */
  public async dispatchOutboxEntry(
    outboxEntry: IEmbeddingOutboxDocument,
    options: DispatchOutboxOptions = {}
  ): Promise<{ success: boolean; jobId?: Types.ObjectId; error?: string }> {
    const now = new Date();
    const leaseTtlMs = options.leaseTtlMs ?? 30_000;
    const dispatchToken = crypto.randomUUID();
    const dispatchExpiresAt = new Date(now.getTime() + leaseTtlMs);

    // Fast-path: if already DISPATCHED and job is verified, return success
    if (outboxEntry.status === EmbeddingOutboxStatus.DISPATCHED && outboxEntry.dispatchedJobId) {
      const existingJob = await ProcessingJob.findOne({
        _id: outboxEntry.dispatchedJobId,
        userId: outboxEntry.userId,
        documentId: outboxEntry.documentId,
      });
      if (existingJob) {
        return { success: true, jobId: outboxEntry.dispatchedJobId };
      }
    }

    // Step 1: Atomic CAS claim
    const claimedEntry = await EmbeddingOutbox.findOneAndUpdate(
      {
        _id: outboxEntry._id,
        $or: [
          { status: EmbeddingOutboxStatus.PENDING },
          {
            status: EmbeddingOutboxStatus.DISPATCHING,
            dispatchExpiresAt: { $lt: now },
          },
        ],
      },
      {
        $set: {
          status: EmbeddingOutboxStatus.DISPATCHING,
          dispatchToken,
          dispatchExpiresAt,
          lastError: undefined,
        },
        $inc: { attempts: 1 },
      },
      { returnDocument: "after" }
    );

    if (!claimedEntry) {
      // Another process or reconciler is currently dispatching this entry.
      // Wait briefly for the in-flight dispatch to complete and confirm the job.
      const maxWaitMs = options.waitForInFlightMs ?? 5000;
      const pollIntervalMs = 50;
      const startTime = Date.now();

      while (Date.now() - startTime < maxWaitMs) {
        const current = await EmbeddingOutbox.findById(outboxEntry._id);
        if (current?.status === EmbeddingOutboxStatus.DISPATCHED && current.dispatchedJobId) {
          return { success: true, jobId: current.dispatchedJobId };
        }
        if (current?.status === EmbeddingOutboxStatus.FAILED) {
          return { success: false, error: current.lastError ?? "Outbox dispatch failed" };
        }
        // If the claim lease expired or was reverted to PENDING while waiting, break out and re-attempt claim
        if (
          current?.status === EmbeddingOutboxStatus.PENDING ||
          (current?.status === EmbeddingOutboxStatus.DISPATCHING &&
            current.dispatchExpiresAt &&
            current.dispatchExpiresAt < new Date())
        ) {
          return this.dispatchOutboxEntry(current, options);
        }

        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }

      const finalCheck = await EmbeddingOutbox.findById(outboxEntry._id);
      if (finalCheck?.status === EmbeddingOutboxStatus.DISPATCHED && finalCheck.dispatchedJobId) {
        return { success: true, jobId: finalCheck.dispatchedJobId };
      }

      return {
        success: false,
        error: "Outbox entry is currently claimed by another process with an active lease",
      };
    }

    try {
      // Step 2: Resolve or enqueue the ProcessingJob using permanent dispatch idempotency key
      const permanentIdempotencyKey = `${claimedEntry.documentId.toString()}:${JobType.EMBEDDING}:${claimedEntry.chunkGenerationId}:${claimedEntry.embeddingProfileId}`;
      const activeKeySuffix = `${claimedEntry.chunkGenerationId}:${claimedEntry.embeddingProfileId}`;

      let targetJobId: Types.ObjectId | null = null;

      // Check if job exists by permanent idempotency key across ALL lifecycle statuses (QUEUED, PROCESSING, COMPLETED, FAILED)
      const existingJob = await ProcessingJob.findOne({
        userId: claimedEntry.userId,
        idempotencyKey: permanentIdempotencyKey,
      });

      if (existingJob) {
        targetJobId = existingJob._id as Types.ObjectId;
      } else {
        const enqueueResult = await jobQueueService.enqueueJob({
          userId: claimedEntry.userId,
          documentId: claimedEntry.documentId,
          jobType: JobType.EMBEDDING,
          idempotencyKey: permanentIdempotencyKey,
          activeKeySuffix,
          metadata: {
            chunkGenerationId: claimedEntry.chunkGenerationId,
            embeddingProfileId: claimedEntry.embeddingProfileId,
            outboxId: claimedEntry._id.toString(),
          },
        });
        targetJobId = enqueueResult.job._id as Types.ObjectId;
      }

      if (!targetJobId) {
        throw new Error("Target embedding job could not be determined or enqueued");
      }

      // Step 3: Authoritative durable confirmation in database
      const confirmedJob = await ProcessingJob.findOne({
        _id: targetJobId,
        userId: claimedEntry.userId,
        documentId: claimedEntry.documentId,
      });

      if (!confirmedJob) {
        throw new Error(
          `Durable confirmation failed: job ${targetJobId.toString()} not found in database`
        );
      }

      // Step 4: Fenced transition to DISPATCHED
      const dispatchUpdate = await EmbeddingOutbox.findOneAndUpdate(
        {
          _id: claimedEntry._id,
          status: EmbeddingOutboxStatus.DISPATCHING,
          dispatchToken,
        },
        {
          $set: {
            status: EmbeddingOutboxStatus.DISPATCHED,
            dispatchedJobId: confirmedJob._id,
            dispatchedAt: new Date(),
            lastError: undefined,
          },
          $unset: {
            dispatchToken: 1,
            dispatchExpiresAt: 1,
          },
        },
        { returnDocument: "after" }
      );

      if (!dispatchUpdate) {
        const current = await EmbeddingOutbox.findById(claimedEntry._id);
        if (current?.status === EmbeddingOutboxStatus.DISPATCHED && current.dispatchedJobId) {
          return { success: true, jobId: current.dispatchedJobId };
        }
        return {
          success: false,
          error: "Dispatch lease expired before terminal update could be committed",
        };
      }

      return { success: true, jobId: confirmedJob._id };
    } catch (err) {
      const errorMessage = (err as Error)?.message ?? "Unknown outbox dispatch error";
      // Revert from DISPATCHING back to PENDING so next sweeper attempt can retry
      await EmbeddingOutbox.updateOne(
        { _id: claimedEntry._id, dispatchToken },
        {
          $set: {
            status: EmbeddingOutboxStatus.PENDING,
            lastError: errorMessage,
          },
          $unset: {
            dispatchToken: 1,
            dispatchExpiresAt: 1,
          },
        }
      );
      return { success: false, error: errorMessage };
    }
  }

  /**
   * Dispatches outbox entries for a specific document and chunk generation immediately after cutover.
   * Enforces tenant scoping when userId is provided.
   */
  public async dispatchForChunkGeneration(params: {
    documentId: Types.ObjectId | string;
    chunkGenerationId: string;
    userId?: Types.ObjectId | string;
  }): Promise<{ dispatchedCount: number }> {
    const docId =
      typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;

    const query: Record<string, unknown> = {
      documentId: docId,
      chunkGenerationId: params.chunkGenerationId,
      status: {
        $in: [EmbeddingOutboxStatus.PENDING, EmbeddingOutboxStatus.DISPATCHING],
      },
    };

    if (params.userId) {
      query.userId =
        typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    }

    const pending = await EmbeddingOutbox.find(query);

    let dispatchedCount = 0;
    for (const entry of pending) {
      const res = await this.dispatchOutboxEntry(entry);
      if (res.success) {
        dispatchedCount++;
      }
    }

    return { dispatchedCount };
  }

  /**
   * Durable reconciliation sweeper:
   * Discovers pending outbox records and expired dispatching leases (e.g. after worker crash),
   * and dispatches them idempotently.
   */
  public async reconcilePending(
    params: ReconcilePendingParams = {}
  ): Promise<{ inspected: number; dispatched: number; failed: number }> {
    const limit = Math.min(params.limit ?? 50, 100);
    const maxAttempts = params.maxAttempts ?? 5;
    const olderThanMs = params.olderThanMs ?? 0;
    const now = new Date();

    const query: Record<string, unknown> = {
      $or: [
        { status: EmbeddingOutboxStatus.PENDING },
        {
          status: EmbeddingOutboxStatus.DISPATCHING,
          dispatchExpiresAt: { $lt: now },
        },
      ],
    };

    if (olderThanMs > 0) {
      query.createdAt = { $lt: new Date(Date.now() - olderThanMs) };
    }

    if (params.userId) {
      query.userId =
        typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    }

    const eligibleEntries = await EmbeddingOutbox.find(query)
      .sort({ createdAt: 1 })
      .limit(limit);

    let dispatched = 0;
    let failed = 0;

    for (const entry of eligibleEntries) {
      if (entry.attempts >= maxAttempts) {
        await EmbeddingOutbox.updateOne(
          { _id: entry._id },
          {
            $set: { status: EmbeddingOutboxStatus.FAILED },
            $unset: { dispatchToken: 1, dispatchExpiresAt: 1 },
          }
        );
        failed++;
        continue;
      }

      const res = await this.dispatchOutboxEntry(entry);
      if (res.success) {
        dispatched++;
      } else {
        const fresh = await EmbeddingOutbox.findById(entry._id);
        if (fresh && fresh.attempts >= maxAttempts) {
          await EmbeddingOutbox.updateOne(
            { _id: entry._id },
            {
              $set: { status: EmbeddingOutboxStatus.FAILED },
              $unset: { dispatchToken: 1, dispatchExpiresAt: 1 },
            }
          );
          failed++;
        }
      }
    }

    return {
      inspected: eligibleEntries.length,
      dispatched,
      failed,
    };
  }
}

export const embeddingOutboxService = new EmbeddingOutboxService();
