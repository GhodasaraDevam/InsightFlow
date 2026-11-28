import crypto from "node:crypto";
import mongoose, { Types, type ClientSession } from "mongoose";
import { env } from "../../config/env.js";
import { DocumentModel } from "../documents/document.model.js";
import type { IDocumentDocument } from "../documents/document.types.js";
import { ProcessingStatus } from "../documents/document.constants.js";
import { ProcessingJob } from "../processing-jobs/processing-job.model.js";
import type { IProcessingJobDocument } from "../processing-jobs/processing-job.types.js";
import { JobStatus } from "../processing-jobs/processing-job.constants.js";
import { DocumentExtraction } from "../document-processing/document-extraction.model.js";
import type { IDocumentExtractionDocument } from "../document-processing/document-extraction.model.js";
import { ChunkGeneration } from "./chunk-generation.model.js";
import type { IChunkGenerationDocument } from "./chunk-generation.types.js";
import { ChunkGenerationStatus } from "./chunk-generation.types.js";
import { DocumentChunk } from "./document-chunk.model.js";
import type { ChunkOutput, PageSpan } from "../document-processing/chunking/document-chunker.types.js";
import { DEFAULT_CHUNKER_VERSION } from "../document-processing/chunking/document-chunker.types.js";
import {
  ChunkPersistenceError,
  WorkerLeaseLostError,
  CutoverVerificationError,
  ConcurrentGenerationConflictError,
  PayloadHashMismatchError,
  ChunkCompletenessError,
  ExtractionLineageMismatchError,
} from "./chunk-persistence.errors.js";
import { embeddingOutboxService } from "../embeddings/embedding-outbox.service.js";

/**
 * Input parameters for canonical payload hash computation.
 */
export interface ChunkPayloadInput {
  documentId: Types.ObjectId | string;
  userId: Types.ObjectId | string;
  generationId: string;
  chunkIndex: number;
  extractionId: Types.ObjectId | string;
  extractionVersion: number;
  chunkerVersion: string;
  content: string;
  characterCount: number;
  pageNumber?: number;
  pageStart: number;
  pageEnd: number;
  startOffset: number;
  endOffset: number;
  originalStartOffset?: number | null;
  originalEndOffset?: number | null;
  metadata?: {
    section?: string;
    heading?: string;
    pageSpans?: PageSpan[];
    [key: string]: unknown;
  };
}

/**
 * Computes a deterministic SHA-256 hash over every immutable chunk attribute.
 * Guarantees stable serialization order across object keys and arrays.
 */
export function computeChunkPayloadHash(chunk: ChunkPayloadInput): string {
  const sortedSpans = [...(chunk.metadata?.pageSpans ?? [])].sort(
    (a, b) => a.pageNumber - b.pageNumber || a.startOffset - b.startOffset
  );

  const canonicalPayload = {
    doc: chunk.documentId.toString(),
    usr: chunk.userId.toString(),
    gen: chunk.generationId,
    idx: chunk.chunkIndex,
    ext: chunk.extractionId.toString(),
    exv: chunk.extractionVersion,
    ver: chunk.chunkerVersion,
    txt: chunk.content,
    len: chunk.characterCount,
    pno: chunk.pageNumber ?? chunk.pageStart,
    ps: chunk.pageStart,
    pe: chunk.pageEnd,
    so: chunk.startOffset,
    eo: chunk.endOffset,
    oso: chunk.originalStartOffset ?? (chunk.metadata?.originalStartOffset as number | undefined) ?? null,
    oeo: chunk.originalEndOffset ?? (chunk.metadata?.originalEndOffset as number | undefined) ?? null,
    sec: chunk.metadata?.section ?? null,
    hdg: chunk.metadata?.heading ?? null,
    spans: sortedSpans.map((s) => ({
      p: s.pageNumber,
      s: s.startOffset,
      e: s.endOffset,
      os: s.originalStartOffset ?? null,
      oe: s.originalEndOffset ?? null,
    })),
  };

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalPayload))
    .digest("hex");
}

export interface CreateStagingGenerationParams {
  documentId: Types.ObjectId | string;
  userId: Types.ObjectId | string;
  jobId: Types.ObjectId | string;
  leaseToken: string;
  extractionDoc?: IDocumentExtractionDocument;
  expectedExtractionVersion?: number;
  expectedChunkCount?: number;
  chunkerVersion?: string;
  session?: ClientSession;
}

export interface PersistBatchesParams {
  documentId: Types.ObjectId | string;
  userId: Types.ObjectId | string;
  jobId: Types.ObjectId | string;
  leaseToken: string;
  generationId: string;
  extractionId: Types.ObjectId | string;
  extractionVersion: number;
  chunks: ChunkOutput[];
  batchSize?: number;
  safetyMarginMs?: number;
  leaseTtlMs?: number;
}

export interface CutoverParams {
  documentId: Types.ObjectId | string;
  userId: Types.ObjectId | string;
  jobId: Types.ObjectId | string;
  leaseToken: string;
  generationId: string;
  extractionVersion: number;
  expectedChunkCount: number;
  expectedPreviousGenerationId?: string | null;
  expectedActiveExtractionVersion?: number;
  safetyMarginMs?: number;
  leaseTtlMs?: number;
  _testHookBeforeCommit?: () => Promise<void>;
}

export interface CheckAlreadyCompletedParams {
  job: IProcessingJobDocument;
  expectedChunkCount: number;
  expectedChunks?: ChunkOutput[];
  targetExtractionVersion?: number;
  targetExtractionId?: Types.ObjectId;
  targetGenerationId?: string;
}

export interface AlreadyCompletedCheckResult {
  isCompleted: boolean;
  activeGenerationId?: string;
  chunkCount?: number;
  reason?: string;
}

export class ChunkPersistenceService {
  /**
   * Creates a new unique staging generation with verified extraction lineage.
   */
  public async createStagingGeneration(
    params: CreateStagingGenerationParams
  ): Promise<IChunkGenerationDocument> {
    const docId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const userObjectId = typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    const jobObjectId = typeof params.jobId === "string" ? new Types.ObjectId(params.jobId) : params.jobId;

    // 1. Verify Document ownership and existence
    const document = await DocumentModel.findOne({
      _id: docId,
      userId: userObjectId,
      isDeleted: false,
    });

    if (!document) {
      throw new ChunkPersistenceError(`Document not found or access denied for ID: ${docId.toString()}`);
    }

    // 2. Resolve extraction lineage unambiguously
    let extraction: IDocumentExtractionDocument | null = null;

    if (params.extractionDoc) {
      // Normal processing: exact in-memory reference passed directly from extraction
      if (!params.extractionDoc.documentId.equals(docId) || !params.extractionDoc.userId.equals(userObjectId)) {
        throw new ExtractionLineageMismatchError(
          `Supplied extraction document does not belong to document ${docId.toString()}`
        );
      }
      extraction = params.extractionDoc;
    } else if (params.expectedExtractionVersion !== undefined) {
      // Standalone re-chunking: resolve exact active extraction version
      extraction = await DocumentExtraction.findOne({
        documentId: docId,
        userId: userObjectId,
        extractionVersion: params.expectedExtractionVersion,
      });
      if (!extraction) {
        throw new ExtractionLineageMismatchError(
          `Extraction version ${params.expectedExtractionVersion} not found for document ${docId.toString()}`
        );
      }
    } else {
      // Retry recovery: resolve extraction created by this exact job attempt
      extraction = await DocumentExtraction.findOne({
        documentId: docId,
        jobId: jobObjectId,
      });
      if (!extraction) {
        throw new ExtractionLineageMismatchError(
          `No extraction record found for job ${jobObjectId.toString()} and document ${docId.toString()}`
        );
      }
    }

    // 3. Generate a globally unique generation identifier
    const generationId = `gen_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;

    // 4. Create ChunkGeneration record in staging status
    const [created] = await ChunkGeneration.create(
      [
        {
          generationId,
          documentId: docId,
          userId: userObjectId,
          extractionId: extraction._id,
          extractionVersion: extraction.extractionVersion,
          chunkerVersion: params.chunkerVersion ?? DEFAULT_CHUNKER_VERSION,
          status: ChunkGenerationStatus.STAGING,
          expectedChunkCount: params.expectedChunkCount ?? 0,
          stagedChunkCount: 0,
          jobId: jobObjectId,
          leaseToken: params.leaseToken,
          isMigration: false,
        },
      ],
      params.session ? { session: params.session } : {}
    );

    return created;
  }

  /**
   * Persists chunk output in bounded batches with in-transaction lease renewal,
   * generation fencing, canonical payload hashing, and idempotent accounting.
   */
  public async persistChunksInBatches(params: PersistBatchesParams): Promise<void> {
    const docId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const userObjectId = typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    const jobObjectId = typeof params.jobId === "string" ? new Types.ObjectId(params.jobId) : params.jobId;
    const extId = typeof params.extractionId === "string" ? new Types.ObjectId(params.extractionId) : params.extractionId;

    const batchSize = params.batchSize ?? env.CHUNKING_BATCH_SIZE; // 250
    const leaseTtlMs = params.leaseTtlMs ?? env.WORKER_LEASE_TTL_MS;
    const safetyMarginMs = params.safetyMarginMs ?? Math.min(5000, Math.floor(leaseTtlMs * 0.2));
    const totalChunks = params.chunks.length;

    for (let offset = 0; offset < totalChunks; offset += batchSize) {
      const batch = params.chunks.slice(offset, offset + batchSize);

      // 1. Fast preflight check before opening transaction
      const preflightNow = new Date();
      const activeJob = await ProcessingJob.findOne({
        _id: jobObjectId,
        leaseToken: params.leaseToken,
        status: JobStatus.PROCESSING,
        leaseExpiresAt: { $gt: new Date(preflightNow.getTime() + safetyMarginMs) },
      });
      if (!activeJob) {
        throw new WorkerLeaseLostError(`Preflight check: worker lost lease for job ${jobObjectId.toString()}`);
      }

      // 2. Prepare bulk operations with canonical payload hashing and collision protection
      const bulkOps = batch.map((chunk) => {
        const payloadHash = computeChunkPayloadHash({
          documentId: docId,
          userId: userObjectId,
          generationId: params.generationId,
          chunkIndex: chunk.chunkIndex,
          extractionId: extId,
          extractionVersion: params.extractionVersion,
          chunkerVersion: chunk.chunkerVersion,
          content: chunk.content,
          characterCount: chunk.characterCount,
          pageNumber: chunk.pageStart,
          pageStart: chunk.pageStart,
          pageEnd: chunk.pageEnd,
          startOffset: chunk.startOffset,
          endOffset: chunk.endOffset,
          originalStartOffset: chunk.originalStartOffset ?? (chunk.metadata?.originalStartOffset as number | undefined) ?? null,
          originalEndOffset: chunk.originalEndOffset ?? (chunk.metadata?.originalEndOffset as number | undefined) ?? null,
          metadata: {
            ...chunk.metadata,
          },
        });

        return {
          updateOne: {
            filter: {
              documentId: docId,
              generationId: params.generationId,
              chunkIndex: chunk.chunkIndex,
              "metadata.payloadHash": payloadHash,
            },
            update: {
              $set: {
                userId: userObjectId,
                extractionId: extId,
                extractionVersion: params.extractionVersion,
                content: chunk.content,
                characterCount: chunk.characterCount,
                pageNumber: chunk.pageStart,
                pageStart: chunk.pageStart,
                pageEnd: chunk.pageEnd,
                startOffset: chunk.startOffset,
                endOffset: chunk.endOffset,
                chunkerVersion: chunk.chunkerVersion,
                metadata: {
                  pageNumber: chunk.pageStart,
                  section: chunk.metadata?.section ?? null,
                  heading: chunk.metadata?.heading ?? null,
                  pageSpans: (chunk.metadata?.pageSpans ?? []).map((s) => ({
                    pageNumber: s.pageNumber,
                    startOffset: s.startOffset,
                    endOffset: s.endOffset,
                    originalStartOffset: s.originalStartOffset ?? null,
                    originalEndOffset: s.originalEndOffset ?? null,
                  })),
                  originalStartOffset: chunk.originalStartOffset ?? chunk.metadata?.originalStartOffset ?? null,
                  originalEndOffset: chunk.originalEndOffset ?? chunk.metadata?.originalEndOffset ?? null,
                  payloadHash,
                },
              },
            },
            upsert: true,
          },
        };
      });

      // 3. Execute authoritative batch transaction
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const txNow = new Date();
          const newLeaseExpiresAt = new Date(txNow.getTime() + leaseTtlMs);

          // A. Authoritative in-transaction ProcessingJob lease renewal & fencing
          const jobFence = await ProcessingJob.findOneAndUpdate(
            {
              _id: jobObjectId,
              leaseToken: params.leaseToken,
              status: JobStatus.PROCESSING,
              leaseExpiresAt: { $gt: new Date(txNow.getTime() + safetyMarginMs) },
            },
            {
              $set: {
                lockedAt: txNow,
                leaseExpiresAt: newLeaseExpiresAt,
              },
            },
            { session, returnDocument: "after" }
          );

          if (!jobFence) {
            throw new WorkerLeaseLostError(
              `Batch write rejected: worker lost lease for job ${jobObjectId.toString()}`
            );
          }

          // B. Authoritative in-transaction ChunkGeneration state fence
          const genFence = await ChunkGeneration.findOneAndUpdate(
            {
              generationId: params.generationId,
              documentId: docId,
              jobId: jobObjectId,
              leaseToken: params.leaseToken,
              status: ChunkGenerationStatus.STAGING,
            },
            {
              $set: { lastBatchPersistedAt: txNow },
            },
            { session, returnDocument: "after" }
          );

          if (!genFence) {
            throw new WorkerLeaseLostError(
              `Batch write rejected: generation ${params.generationId} is not in staging or lease token mismatched`
            );
          }

          // C. Execute bulkWrite with unique compound index collision protection
          let bulkResult;
          try {
            bulkResult = await DocumentChunk.bulkWrite(bulkOps, {
              session,
              ordered: false,
              strict: false,
            });
          } catch (bulkErr: unknown) {
            const errCode = (bulkErr as { code?: number })?.code;
            const errMsg = (bulkErr as Error)?.message || "";
            if (errCode === 11000 || errMsg.includes("E11000")) {
              throw new PayloadHashMismatchError(
                `Conflicting chunk payload detected for generation ${params.generationId}: chunkIndex collision with different payloadHash`
              );
            }
            throw bulkErr;
          }

          // D. Exact completeness accounting verification
          const accountedCount = bulkResult.upsertedCount + bulkResult.matchedCount;
          if (accountedCount !== batch.length) {
            throw new ChunkPersistenceError(
              `Bulk write mismatch: expected ${batch.length} operations, accounted for ${accountedCount}`
            );
          }

          // E. Idempotent stagedChunkCount increment strictly based on newly upserted chunks
          if (bulkResult.upsertedCount > 0) {
            await ChunkGeneration.updateOne(
              { generationId: params.generationId, status: ChunkGenerationStatus.STAGING },
              { $inc: { stagedChunkCount: bulkResult.upsertedCount } },
              { session }
            );
          }

          // F. Verify transaction did not encroach on lease safety margin before committing
          const remainingLeaseMs = newLeaseExpiresAt.getTime() - Date.now();
          if (remainingLeaseMs <= safetyMarginMs) {
            throw new WorkerLeaseLostError(
              `Batch transaction execution exceeded bounded lease window (${remainingLeaseMs}ms remaining <= ${safetyMarginMs}ms safety margin)`
            );
          }
        }, { maxCommitTimeMS: 5000 });
      } finally {
        await session.endSession();
      }

      // 4. Update intermediate progress on ProcessingJob (35% -> 65%)
      const stagedRatio = (offset + batch.length) / totalChunks;
      const progress = Math.min(65, 35 + Math.round(stagedRatio * 30));
      await ProcessingJob.updateOne(
        { _id: jobObjectId, leaseToken: params.leaseToken },
        { $set: { progress } }
      );
    }
  }

  /**
   * Executes atomic cutover transactionally:
   * 1. Renews and verifies worker lease.
   * 2. Authoritatively reconciles and verifies actual persisted chunk count.
   * 3. Supersedes previous active generation (if any).
   * 4. Activates new generation.
   * 5. Atomically swaps Document activeChunkGenerationId pointer via CAS.
   */
  public async executeCutover(params: CutoverParams): Promise<IDocumentDocument> {
    const docId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const userObjectId = typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    const jobObjectId = typeof params.jobId === "string" ? new Types.ObjectId(params.jobId) : params.jobId;

    const leaseTtlMs = params.leaseTtlMs ?? env.WORKER_LEASE_TTL_MS;
    const safetyMarginMs = params.safetyMarginMs ?? Math.min(5000, Math.floor(leaseTtlMs * 0.2));
    let committedDoc: IDocumentDocument | null = null;

    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const txNow = new Date();
        const newLeaseExpiresAt = new Date(txNow.getTime() + leaseTtlMs);

        // 1. Authoritative in-transaction ProcessingJob lease renewal & fencing
        const activeJob = await ProcessingJob.findOneAndUpdate(
          {
            _id: jobObjectId,
            leaseToken: params.leaseToken,
            status: JobStatus.PROCESSING,
            leaseExpiresAt: { $gt: new Date(txNow.getTime() + safetyMarginMs) },
          },
          {
            $set: {
              lockedAt: txNow,
              leaseExpiresAt: newLeaseExpiresAt,
            },
          },
          { session, returnDocument: "after" }
        );

        if (!activeJob) {
          throw new WorkerLeaseLostError(`Cutover aborted: worker lost lease for job ${jobObjectId.toString()}`);
        }

        // 2. Verify staging generation status, identity, and lease
        const stagingGen = await ChunkGeneration.findOne({
          generationId: params.generationId,
          documentId: docId,
          userId: userObjectId,
          jobId: jobObjectId,
          leaseToken: params.leaseToken,
          status: ChunkGenerationStatus.STAGING,
        }).session(session);

        if (!stagingGen) {
          throw new CutoverVerificationError(
            `Cutover aborted: generation ${params.generationId} is not in staging state or worker leaseToken mismatched`
          );
        }

        if (stagingGen.extractionVersion !== params.extractionVersion) {
          throw new CutoverVerificationError(
            `Cutover aborted: generation extractionVersion mismatch (expected ${params.extractionVersion}, found ${stagingGen.extractionVersion})`
          );
        }

        if (stagingGen.stagedChunkCount !== params.expectedChunkCount) {
          throw new ChunkCompletenessError(
            `Cutover aborted: staging generation recorded stagedChunkCount mismatch for generation ${params.generationId} (expected ${params.expectedChunkCount}, recorded ${stagingGen.stagedChunkCount})`
          );
        }

        // 3. Authoritative independent scalar check on actual in-database persisted chunks
        const actualPersistedCount = await DocumentChunk.countDocuments({
          documentId: docId,
          generationId: params.generationId,
        }).session(session);

        if (actualPersistedCount !== params.expectedChunkCount) {
          throw new ChunkCompletenessError(
            `Cutover aborted: persisted chunk count mismatch for generation ${params.generationId} (expected ${params.expectedChunkCount}, found ${actualPersistedCount})`
          );
        }

        // 4. Construct exact Document CAS filter
        const casFilter: Record<string, unknown> = {
          _id: docId,
          userId: userObjectId,
          isDeleted: false,
        };

        if (params.expectedPreviousGenerationId === null || params.expectedPreviousGenerationId === undefined) {
          casFilter.$or = [
            { activeChunkGenerationId: { $exists: false } },
            { activeChunkGenerationId: null },
          ];
        } else {
          casFilter.activeChunkGenerationId = params.expectedPreviousGenerationId;
        }

        if (params.expectedActiveExtractionVersion !== undefined) {
          casFilter.activeExtractionVersion = params.expectedActiveExtractionVersion;
        }

        // Pre-check CAS precondition inside session snapshot
        const existingDoc = await DocumentModel.findOne(casFilter).session(session);
        if (!existingDoc) {
          throw new ConcurrentGenerationConflictError(
            `CAS Pre-check failed: Document activeChunkGenerationId or activeExtractionVersion changed concurrently (expected prevGen: ${params.expectedPreviousGenerationId ?? "null"}, expectedExtVersion: ${params.expectedActiveExtractionVersion ?? "any"})`
          );
        }

        // 5. Supersede previous active generation first (Frees partial unique index slot { documentId: 1, status: "active" })
        if (params.expectedPreviousGenerationId) {
          const supersedeResult = await ChunkGeneration.updateOne(
            {
              generationId: params.expectedPreviousGenerationId,
              documentId: docId,
              status: ChunkGenerationStatus.ACTIVE,
            },
            {
              $set: {
                status: ChunkGenerationStatus.SUPERSEDED,
                supersededAt: txNow,
              },
            },
            { session }
          );

          if (supersedeResult.matchedCount !== 1) {
            throw new CutoverVerificationError(
              `Cutover aborted: failed to supersede previous active generation ${params.expectedPreviousGenerationId} (matchedCount: ${supersedeResult.matchedCount})`
            );
          }
        }

        // 6. Activate new generation (Directly fenced by staging status and worker lease)
        const activationResult = await ChunkGeneration.updateOne(
          {
            generationId: params.generationId,
            documentId: docId,
            userId: userObjectId,
            jobId: jobObjectId,
            leaseToken: params.leaseToken,
            status: ChunkGenerationStatus.STAGING,
          },
          {
            $set: {
              status: ChunkGenerationStatus.ACTIVE,
              activatedAt: txNow,
              stagedChunkCount: params.expectedChunkCount,
            },
          },
          { session }
        );

        if (activationResult.matchedCount !== 1) {
          throw new CutoverVerificationError(
            `Cutover aborted: failed to activate generation ${params.generationId} (matchedCount: ${activationResult.matchedCount})`
          );
        }

        // 7. Atomic Compare-And-Swap (CAS) on DocumentModel
        const updatedDoc = await DocumentModel.findOneAndUpdate(
          casFilter,
          {
            $set: {
              activeChunkGenerationId: params.generationId,
              activeExtractionVersion: params.extractionVersion,
              chunkCount: params.expectedChunkCount,
              processingStatus: ProcessingStatus.COMPLETED,
              processingCompletedAt: txNow,
              embeddingStatus: "pending",
            },
          },
          { session, returnDocument: "after" }
        );

        if (!updatedDoc) {
          throw new ConcurrentGenerationConflictError(
            `CAS Cutover failed: Document activeChunkGenerationId changed concurrently during cutover commit (expected prevGen: ${params.expectedPreviousGenerationId ?? "null"})`
          );
        }

        committedDoc = updatedDoc;

        // 8. Record transactional outbox entry for durable follow-up embedding generation
        await embeddingOutboxService.recordOutboxEntry({
          userId: userObjectId,
          documentId: docId,
          chunkGenerationId: params.generationId,
          extractionId: stagingGen.extractionId,
          extractionVersion: params.extractionVersion,
          session,
        });

        // Optional test hook for latency / concurrency failure simulation
        if (params._testHookBeforeCommit) {
          await params._testHookBeforeCommit();
        }

        // 8. Verify transaction remaining duration against lease safety margin
        const remainingLeaseMs = newLeaseExpiresAt.getTime() - Date.now();
        if (remainingLeaseMs <= safetyMarginMs) {
          throw new WorkerLeaseLostError(
            `Cutover transaction exceeded safe lease window (${remainingLeaseMs}ms remaining <= ${safetyMarginMs}ms safety margin)`
          );
        }
      }, { maxCommitTimeMS: 5000 });
    } finally {
      await session.endSession();
    }

    if (!committedDoc) {
      throw new CutoverVerificationError("Cutover transaction exited without committing updated document");
    }

    return committedDoc;
  }

  /**
   * Evaluates exact-generation completion to safely recover from worker crashes
   * or uncertain transaction commit outcomes (UnknownTransactionCommitResult).
   */
  public async checkAlreadyCompletedGeneration(
    paramsOrJob: CheckAlreadyCompletedParams | IProcessingJobDocument,
    legacyTargetExtractionVersion?: number,
    legacyTargetExtractionId?: Types.ObjectId,
    legacyTargetGenerationId?: string
  ): Promise<AlreadyCompletedCheckResult> {
    let job: IProcessingJobDocument;
    let expectedChunkCount: number | undefined;
    let targetExtractionVersion: number | undefined;
    let targetExtractionId: Types.ObjectId | undefined;
    let targetGenerationId: string | undefined;
    let expectedChunks: ChunkOutput[] | undefined;

    if ("job" in paramsOrJob) {
      job = paramsOrJob.job;
      expectedChunkCount = paramsOrJob.expectedChunkCount;
      expectedChunks = paramsOrJob.expectedChunks;
      targetExtractionVersion = paramsOrJob.targetExtractionVersion;
      targetExtractionId = paramsOrJob.targetExtractionId;
      targetGenerationId = paramsOrJob.targetGenerationId;
    } else {
      job = paramsOrJob;
      targetExtractionVersion = legacyTargetExtractionVersion;
      targetExtractionId = legacyTargetExtractionId;
      targetGenerationId = legacyTargetGenerationId;
    }

    // 1. Inspect Document active pointer
    const doc = await DocumentModel.findOne({
      _id: job.documentId,
      userId: job.userId,
      isDeleted: false,
    });

    if (!doc || !doc.activeChunkGenerationId) {
      return { isCompleted: false, reason: "Document has no active generation pointer" };
    }

    if (targetGenerationId && doc.activeChunkGenerationId !== targetGenerationId) {
      return { isCompleted: false, reason: "Document active generation does not match target generation ID" };
    }

    // 2. Fetch Active Generation
    const activeGen = await ChunkGeneration.findOne({
      generationId: doc.activeChunkGenerationId,
      documentId: job.documentId,
      userId: job.userId,
      status: ChunkGenerationStatus.ACTIVE,
    });

    if (!activeGen) {
      return { isCompleted: false, reason: "Active generation record not found" };
    }

    // 3. Exact Lineage, Job Identity, and Status Verification
    if (!activeGen.jobId || !activeGen.jobId.equals(job._id)) {
      return { isCompleted: false, reason: "Generation jobId does not match current job attempt" };
    }

    if (!activeGen.documentId.equals(job.documentId) || !activeGen.userId.equals(job.userId)) {
      return { isCompleted: false, reason: "Tenant or document ID mismatch on generation" };
    }

    if (activeGen.status !== ChunkGenerationStatus.ACTIVE) {
      return { isCompleted: false, reason: "Generation status is not active" };
    }

    const expectedExtVersion = targetExtractionVersion ?? doc.activeExtractionVersion ?? 1;
    if (activeGen.extractionVersion !== expectedExtVersion) {
      return { isCompleted: false, reason: "Generation extractionVersion mismatch" };
    }

    if (targetExtractionId && activeGen.extractionId && !activeGen.extractionId.equals(targetExtractionId)) {
      return { isCompleted: false, reason: "Generation extractionId mismatch" };
    }

    if (activeGen.chunkerVersion !== DEFAULT_CHUNKER_VERSION) {
      return { isCompleted: false, reason: "Generation chunkerVersion mismatch" };
    }

    // 4. Expected Chunk Count Verification against authoritative derivation
    const countToVerify = expectedChunkCount ?? activeGen.expectedChunkCount;
    if (activeGen.expectedChunkCount !== countToVerify || doc.chunkCount !== countToVerify) {
      return { isCompleted: false, reason: "Expected chunk count mismatch between generation, document, and input" };
    }

    if (activeGen.stagedChunkCount !== countToVerify) {
      return { isCompleted: false, reason: "Staged chunk count on generation does not match expected count" };
    }

    // 5. Independent Database Scalar Parity Verification
    const actualCount = await DocumentChunk.countDocuments({
      documentId: job.documentId,
      generationId: activeGen.generationId,
    });

    if (actualCount !== countToVerify) {
      return {
        isCompleted: false,
        reason: `Actual persisted chunk count (${actualCount}) does not match expected (${countToVerify})`,
      };
    }

    // 6. Deep Content, Ordering, and Canonical Hash Parity Verification via Cursor
    if (expectedChunks && expectedChunks.length > 0) {
      const cursor = DocumentChunk.find({
        documentId: job.documentId,
        generationId: activeGen.generationId,
      })
        .sort({ chunkIndex: 1 })
        .cursor();

      let currentIndex = 0;
      try {
        for await (const persistedChunk of cursor) {
          if (currentIndex >= expectedChunks.length) {
            return {
              isCompleted: false,
              reason: `Persisted chunk count exceeds expected chunks length (${currentIndex + 1} > ${expectedChunks.length})`,
            };
          }

          const expected = expectedChunks[currentIndex];

          // A. Verify sequential chunkIndex ordering
          if (persistedChunk.chunkIndex !== currentIndex) {
            return {
              isCompleted: false,
              reason: `Persisted chunk at position ${currentIndex} has mismatched chunkIndex ${persistedChunk.chunkIndex}`,
            };
          }

          // B. Verify mandatory immutable fields presence
          if (
            !persistedChunk.documentId ||
            !persistedChunk.userId ||
            !persistedChunk.generationId ||
            persistedChunk.chunkIndex === undefined ||
            !persistedChunk.extractionId ||
            persistedChunk.extractionVersion === undefined ||
            !persistedChunk.chunkerVersion ||
            persistedChunk.content === undefined ||
            persistedChunk.characterCount === undefined ||
            persistedChunk.pageStart === undefined ||
            persistedChunk.pageEnd === undefined ||
            persistedChunk.startOffset === undefined ||
            persistedChunk.endOffset === undefined
          ) {
            return {
              isCompleted: false,
              reason: `Persisted chunk at position ${currentIndex} is missing mandatory immutable attributes`,
            };
          }

          // C. Recompute canonical payload hash on persisted chunk using exact parity with persistence
          const persistedRecomputedHash = computeChunkPayloadHash({
            documentId: persistedChunk.documentId,
            userId: persistedChunk.userId,
            generationId: persistedChunk.generationId,
            chunkIndex: persistedChunk.chunkIndex,
            extractionId: persistedChunk.extractionId,
            extractionVersion: persistedChunk.extractionVersion,
            chunkerVersion: persistedChunk.chunkerVersion,
            content: persistedChunk.content,
            characterCount: persistedChunk.characterCount,
            pageNumber: persistedChunk.pageNumber ?? persistedChunk.pageStart,
            pageStart: persistedChunk.pageStart,
            pageEnd: persistedChunk.pageEnd,
            startOffset: persistedChunk.startOffset,
            endOffset: persistedChunk.endOffset,
            originalStartOffset: (persistedChunk.metadata?.originalStartOffset as number | undefined) ?? null,
            originalEndOffset: (persistedChunk.metadata?.originalEndOffset as number | undefined) ?? null,
            metadata: persistedChunk.metadata,
          });

          if (persistedChunk.metadata?.payloadHash !== persistedRecomputedHash) {
            return {
              isCompleted: false,
              reason: `Persisted chunk ${currentIndex} stored payloadHash does not match recomputed canonical hash`,
            };
          }

          // D. Compute expected canonical hash from regenerated in-memory chunk
          const expectedHash = computeChunkPayloadHash({
            documentId: job.documentId,
            userId: job.userId,
            generationId: activeGen.generationId,
            chunkIndex: currentIndex,
            extractionId: targetExtractionId ?? activeGen.extractionId!,
            extractionVersion: expectedExtVersion,
            chunkerVersion: expected.chunkerVersion ?? DEFAULT_CHUNKER_VERSION,
            content: expected.content,
            characterCount: expected.characterCount,
            pageNumber: expected.pageStart,
            pageStart: expected.pageStart,
            pageEnd: expected.pageEnd,
            startOffset: expected.startOffset,
            endOffset: expected.endOffset,
            originalStartOffset: expected.originalStartOffset ?? (expected.metadata?.originalStartOffset as number | undefined) ?? null,
            originalEndOffset: expected.originalEndOffset ?? (expected.metadata?.originalEndOffset as number | undefined) ?? null,
            metadata: {
              ...expected.metadata,
            },
          });

          if (persistedRecomputedHash !== expectedHash) {
            return {
              isCompleted: false,
              reason: `Chunk ${currentIndex} content or metadata hash mismatch against regenerated chunk`,
            };
          }

          currentIndex++;
        }
      } finally {
        await cursor.close();
      }

      if (currentIndex !== expectedChunks.length) {
        return {
          isCompleted: false,
          reason: `Cursor finished early: verified ${currentIndex} chunks out of expected ${expectedChunks.length}`,
        };
      }
    }

    return {
      isCompleted: true,
      activeGenerationId: activeGen.generationId,
      chunkCount: actualCount,
    };
  }
}

export const chunkPersistenceService = new ChunkPersistenceService();
