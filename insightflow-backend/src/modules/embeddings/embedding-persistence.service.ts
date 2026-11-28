import crypto from "node:crypto";
import mongoose, { Types, type ClientSession } from "mongoose";
import { env } from "../../config/env.js";
import { DocumentModel } from "../documents/document.model.js";
import { ProcessingJob } from "../processing-jobs/processing-job.model.js";
import { JobStatus } from "../processing-jobs/processing-job.constants.js";
import { ChunkGeneration } from "../document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../document-chunks/chunk-generation.types.js";
import { DocumentChunk } from "../document-chunks/document-chunk.model.js";
import { EmbeddingGeneration } from "./embedding-generation.model.js";
import type { IEmbeddingGenerationDocument } from "./embedding-generation.types.js";
import { EmbeddingGenerationStatus } from "./embedding-generation.types.js";
import { DocumentEmbedding } from "./document-embedding.model.js";
import {
  type EmbeddingProfile,
  EmbeddingConflictError,
  EmbeddingCompletenessError,
  EmbeddingLineageMismatchError,
  EmbeddingStaleChunkGenerationError,
  EmbeddingConfigurationError,
} from "./embedding.types.js";
import { WorkerLeaseLostError } from "../document-chunks/chunk-persistence.errors.js";
import { computeEmbeddingInputHash } from "./embedding-input-preparer.js";
import { sanitizeProfileKey } from "./embedding-profile.js";

export interface CreateStagingGenerationParams {
  documentId: Types.ObjectId | string;
  userId: Types.ObjectId | string;
  jobId: Types.ObjectId | string;
  leaseToken: string;
  chunkGenerationId: string;
  extractionId: Types.ObjectId | string;
  extractionVersion: number;
  expectedChunkCount: number;
  profile: EmbeddingProfile;
}

export interface EmbeddingBatchItem {
  chunkId: Types.ObjectId | string;
  chunkIndex: number;
  inputHash: string;
  vector: number[];
}

export interface PersistEmbeddingBatchParams {
  documentId: Types.ObjectId | string;
  userId: Types.ObjectId | string;
  jobId: Types.ObjectId | string;
  leaseToken: string;
  embeddingGenerationId: string;
  chunkGenerationId: string;
  profile: EmbeddingProfile;
  items: EmbeddingBatchItem[];
  safetyMarginMs?: number;
}

export interface ExpectedChunkRef {
  chunkId?: Types.ObjectId | string;
  chunkIndex: number;
  inputHash?: string;
}

export interface VerifyEmbeddingCompletenessParams {
  documentId: Types.ObjectId | string;
  userId?: Types.ObjectId | string;
  embeddingGenerationId: string;
  expectedChunkCount: number;
  chunkGenerationId: string;
  profile: EmbeddingProfile;
  expectedChunks?: ExpectedChunkRef[];
  session?: ClientSession;
}

export interface ExecuteCutoverParams {
  documentId: Types.ObjectId | string;
  userId: Types.ObjectId | string;
  jobId: Types.ObjectId | string;
  leaseToken: string;
  embeddingGenerationId: string;
  chunkGenerationId: string;
  expectedChunkCount: number;
  profile: EmbeddingProfile;
  expectedPreviousGenerationId?: string | null;
  safetyMarginMs?: number;
  _testHookBeforeCommit?: (session?: ClientSession) => Promise<void>;
  _testHookBeforeActivation?: (session?: ClientSession) => Promise<void>;
  _testHookBeforeDocumentUpdate?: (session?: ClientSession) => Promise<void>;
}

export interface CheckAlreadyCompletedParams {
  documentId: Types.ObjectId | string;
  userId: Types.ObjectId | string;
  jobId: Types.ObjectId | string;
  chunkGenerationId: string;
  profile: EmbeddingProfile;
  expectedChunkCount: number;
}

export class EmbeddingPersistenceService {
  /**
   * Creates or resumes a STAGING embedding generation pinned to an exact active chunk generation.
   */
  public async createStagingGeneration(
    params: CreateStagingGenerationParams
  ): Promise<IEmbeddingGenerationDocument> {
    const docId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const userObjectId = typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    const jobObjectId = typeof params.jobId === "string" ? new Types.ObjectId(params.jobId) : params.jobId;
    const extractionObjectId = typeof params.extractionId === "string" ? new Types.ObjectId(params.extractionId) : params.extractionId;

    // 1. Authoritative check on ChunkGeneration: MUST exist and be ACTIVE
    const chunkGen = await ChunkGeneration.findOne({
      documentId: docId,
      generationId: params.chunkGenerationId,
      status: ChunkGenerationStatus.ACTIVE,
    });

    if (!chunkGen) {
      throw new EmbeddingStaleChunkGenerationError(
        `Target chunk generation '${params.chunkGenerationId}' for document ${docId.toString()} is not active`
      );
    }

    if (chunkGen.userId.toString() !== userObjectId.toString()) {
      throw new EmbeddingLineageMismatchError(
        `Chunk generation tenant mismatch: expected user ${userObjectId.toString()}, found ${chunkGen.userId.toString()}`
      );
    }

    if (chunkGen.extractionVersion !== params.extractionVersion) {
      throw new EmbeddingLineageMismatchError(
        `Extraction version mismatch: expected ${params.extractionVersion}, found ${chunkGen.extractionVersion}`
      );
    }

    // 2. Validate profile immutability if this job already created a staging generation
    const anyStagingForJob = await EmbeddingGeneration.findOne({
      documentId: docId,
      jobId: jobObjectId,
      status: EmbeddingGenerationStatus.STAGING,
    });

    if (
      anyStagingForJob &&
      anyStagingForJob.embeddingProfileId !== params.profile.profileId
    ) {
      throw new EmbeddingConfigurationError(
        `Job ${jobObjectId.toString()} was staged with immutable profile '${anyStagingForJob.embeddingProfileId}', but worker configured with '${params.profile.profileId}'`
      );
    }

    // Check for existing STAGING generation for this exact job and profile
    const existingStaging = anyStagingForJob && anyStagingForJob.chunkGenerationId === params.chunkGenerationId
      ? anyStagingForJob
      : await EmbeddingGeneration.findOne({
          documentId: docId,
          jobId: jobObjectId,
          chunkGenerationId: params.chunkGenerationId,
          embeddingProfileId: params.profile.profileId,
          status: EmbeddingGenerationStatus.STAGING,
        });

    if (existingStaging) {
      if (existingStaging.leaseToken !== params.leaseToken) {
        await EmbeddingGeneration.updateOne(
          { _id: existingStaging._id },
          { $set: { leaseToken: params.leaseToken } }
        );
        existingStaging.leaseToken = params.leaseToken;
      }
      return existingStaging;
    }

    // 3. Create new STAGING generation with UUID
    const embeddingGenerationId = crypto.randomUUID();

    const newGen = await EmbeddingGeneration.create({
      embeddingGenerationId,
      userId: userObjectId,
      documentId: docId,
      chunkGenerationId: params.chunkGenerationId,
      extractionId: extractionObjectId,
      extractionVersion: params.extractionVersion,
      embeddingProfileId: params.profile.profileId,
      provider: params.profile.provider,
      model: params.profile.model,
      dimensions: params.profile.dimensions,
      profileVersion: params.profile.version,
      status: EmbeddingGenerationStatus.STAGING,
      expectedChunkCount: params.expectedChunkCount,
      stagedEmbeddingCount: 0,
      jobId: jobObjectId,
      leaseToken: params.leaseToken,
    });

    return newGen;
  }

  /**
   * Persists a batch of embeddings transactionally with lease fencing and retry idempotency.
   */
  public async persistEmbeddingBatch(
    params: PersistEmbeddingBatchParams
  ): Promise<{ newlyPersisted: number; alreadyExisting: number; totalStaged: number }> {
    const docId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const userObjectId = typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    const jobObjectId = typeof params.jobId === "string" ? new Types.ObjectId(params.jobId) : params.jobId;

    const safetyMarginMs = params.safetyMarginMs ?? Math.min(5000, Math.floor(env.WORKER_LEASE_TTL_MS * 0.2));

    const session = await mongoose.startSession();
    let newlyPersisted = 0;
    let alreadyExisting = 0;
    let totalStaged = 0;

    try {
      await session.withTransaction(
        async () => {
          const txNow = new Date();

          // 1. Transactional Lease Fence on ProcessingJob
          const fencedJob = await ProcessingJob.findOneAndUpdate(
            {
              _id: jobObjectId,
              leaseToken: params.leaseToken,
              status: JobStatus.PROCESSING,
              leaseExpiresAt: { $gt: new Date(txNow.getTime() + safetyMarginMs) },
            },
            {
              $set: { lockedAt: txNow },
            },
            { session, returnDocument: "after" }
          );

          if (!fencedJob) {
            throw new WorkerLeaseLostError(
              `Worker lost lease for job ${jobObjectId.toString()} during embedding batch persistence`
            );
          }

          // 2. Verify STAGING generation belongs to this job & lease
          const stagingGen = await EmbeddingGeneration.findOne({
            embeddingGenerationId: params.embeddingGenerationId,
            documentId: docId,
            jobId: jobObjectId,
            leaseToken: params.leaseToken,
            status: EmbeddingGenerationStatus.STAGING,
          }).session(session);

          if (!stagingGen) {
            throw new WorkerLeaseLostError(
              `Embedding generation ${params.embeddingGenerationId} is not in staging state or lease mismatched`
            );
          }

          // 3. Process items in batch
          newlyPersisted = 0;
          alreadyExisting = 0;

          for (const item of params.items) {
            const chunkObjectId = typeof item.chunkId === "string" ? new Types.ObjectId(item.chunkId) : item.chunkId;

            // Check if embedding already exists
            const existingEmbedding = await DocumentEmbedding.findOne({
              documentId: docId,
              embeddingGenerationId: params.embeddingGenerationId,
              chunkIndex: item.chunkIndex,
            }).session(session);

            if (existingEmbedding) {
              // Verify identity
              if (existingEmbedding.inputHash !== item.inputHash) {
                throw new EmbeddingConflictError(
                  `Conflict at chunkIndex ${item.chunkIndex}: existing inputHash '${existingEmbedding.inputHash}' != incoming '${item.inputHash}'`
                );
              }
              if (existingEmbedding.embedding.length !== params.profile.dimensions) {
                throw new EmbeddingConflictError(
                  `Conflict at chunkIndex ${item.chunkIndex}: existing dimensions ${existingEmbedding.embedding.length} != expected ${params.profile.dimensions}`
                );
              }
              alreadyExisting++;
            } else {
              // Insert new DocumentEmbedding
              await DocumentEmbedding.create(
                [
                  {
                    userId: userObjectId,
                    documentId: docId,
                    chunkGenerationId: params.chunkGenerationId,
                    embeddingGenerationId: params.embeddingGenerationId,
                    chunkId: chunkObjectId,
                    chunkIndex: item.chunkIndex,
                    embeddingProfileId: params.profile.profileId,
                    provider: params.profile.provider,
                    model: params.profile.model,
                    dimensions: params.profile.dimensions,
                    embedding: item.vector,
                    inputHash: item.inputHash,
                  },
                ],
                { session }
              );
              newlyPersisted++;
            }
          }

          // 4. Update stagedEmbeddingCount on EmbeddingGeneration
          if (newlyPersisted > 0) {
            const updatedGen = await EmbeddingGeneration.findOneAndUpdate(
              {
                embeddingGenerationId: params.embeddingGenerationId,
                status: EmbeddingGenerationStatus.STAGING,
              },
              {
                $inc: { stagedEmbeddingCount: newlyPersisted },
              },
              { session, returnDocument: "after" }
            );
            totalStaged = updatedGen?.stagedEmbeddingCount ?? (stagingGen.stagedEmbeddingCount + newlyPersisted);
          } else {
            totalStaged = stagingGen.stagedEmbeddingCount;
          }

          // 5. Post-execution lease safety margin check
          const remainingLeaseMs = (fencedJob.leaseExpiresAt?.getTime() ?? 0) - Date.now();
          if (remainingLeaseMs <= safetyMarginMs) {
            throw new WorkerLeaseLostError(
              `Embedding batch transaction exceeded safe lease window (${remainingLeaseMs}ms <= ${safetyMarginMs}ms margin)`
            );
          }
        },
        { maxCommitTimeMS: 5000 }
      );
    } finally {
      await session.endSession();
    }

    return { newlyPersisted, alreadyExisting, totalStaged };
  }

  /**
   * Authoritatively verifies the completeness and integrity of a staging embedding generation
   * prior to activation.
   */
  public async verifyEmbeddingCompleteness(
    params: VerifyEmbeddingCompletenessParams
  ): Promise<{ isValid: boolean; verifiedCount: number }> {
    const docId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const userObjectId =
      params.userId ? (typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId) : undefined;

    // 1. Scalar count check
    const countFilter: Record<string, unknown> = {
      documentId: docId,
      embeddingGenerationId: params.embeddingGenerationId,
    };
    if (userObjectId) countFilter.userId = userObjectId;
    const countQuery = DocumentEmbedding.countDocuments(countFilter);
    if (params.session) countQuery.session(params.session);

    const actualCount = await countQuery;
    if (actualCount !== params.expectedChunkCount) {
      throw new EmbeddingCompletenessError(
        `Embedding completeness count mismatch: expected ${params.expectedChunkCount}, found ${actualCount} records`
      );
    }

    // 2. Resolve expected chunks map (for source chunkId and inputHash correlation)
    let expectedChunksMap: Map<number, ExpectedChunkRef> | undefined;

    if (params.expectedChunks && params.expectedChunks.length > 0) {
      expectedChunksMap = new Map();
      for (const ch of params.expectedChunks) {
        expectedChunksMap.set(ch.chunkIndex, ch);
      }
    } else {
      const chunkFilter: Record<string, unknown> = {
        documentId: docId,
        generationId: params.chunkGenerationId,
      };
      if (userObjectId) chunkFilter.userId = userObjectId;
      const chunkQuery = DocumentChunk.find(chunkFilter)
        .sort({ chunkIndex: 1 })
        .select({ _id: 1, chunkIndex: 1, content: 1, userId: 1 });
      if (params.session) chunkQuery.session(params.session);

      const sourceChunks = await chunkQuery;
      if (sourceChunks.length > 0) {
        if (sourceChunks.length !== params.expectedChunkCount) {
          throw new EmbeddingCompletenessError(
            `Embedding completeness verification failed: found ${sourceChunks.length} source chunks in generation ${params.chunkGenerationId}, expected ${params.expectedChunkCount}`
          );
        }

        expectedChunksMap = new Map();
        for (const sc of sourceChunks) {
          expectedChunksMap.set(sc.chunkIndex, {
            chunkId: sc._id,
            chunkIndex: sc.chunkIndex,
            inputHash: computeEmbeddingInputHash(sc.content, params.profile.profileId),
          });
        }
      }
    }

    // 3. Cursor-based stream verification with guaranteed cleanup
    const cursorFilter: Record<string, unknown> = {
      documentId: docId,
      embeddingGenerationId: params.embeddingGenerationId,
    };
    if (userObjectId) cursorFilter.userId = userObjectId;
    const cursor = DocumentEmbedding.find(cursorFilter)
      .sort({ chunkIndex: 1 })
      .cursor({ batchSize: 500 });

    const seenChunkIndices = new Set<number>();
    let expectedIndex = 0;

    try {
      for await (const doc of cursor) {
        if (seenChunkIndices.has(doc.chunkIndex)) {
          throw new EmbeddingCompletenessError(
            `Duplicate embedding record detected for chunkIndex ${doc.chunkIndex}`
          );
        }
        seenChunkIndices.add(doc.chunkIndex);

        if (doc.chunkIndex !== expectedIndex) {
          throw new EmbeddingCompletenessError(
            `Embedding sequence gap at index ${expectedIndex}: found chunkIndex ${doc.chunkIndex}`
          );
        }

        // Exact document check
        if (doc.documentId.toString() !== docId.toString()) {
          throw new EmbeddingCompletenessError(
            `Embedding documentId mismatch at index ${expectedIndex}: expected ${docId.toString()}, found ${doc.documentId.toString()}`
          );
        }

        // Exact tenant check
        if (userObjectId && doc.userId.toString() !== userObjectId.toString()) {
          throw new EmbeddingCompletenessError(
            `Embedding tenant userId mismatch at index ${expectedIndex}: expected ${userObjectId.toString()}, found ${doc.userId.toString()}`
          );
        }

        // Exact chunkGenerationId
        if (doc.chunkGenerationId !== params.chunkGenerationId) {
          throw new EmbeddingCompletenessError(
            `Embedding chunkGenerationId mismatch at index ${expectedIndex}: expected ${params.chunkGenerationId}, found ${doc.chunkGenerationId}`
          );
        }

        // Exact embeddingGenerationId
        if (doc.embeddingGenerationId !== params.embeddingGenerationId) {
          throw new EmbeddingCompletenessError(
            `Embedding embeddingGenerationId mismatch at index ${expectedIndex}: expected ${params.embeddingGenerationId}, found ${doc.embeddingGenerationId}`
          );
        }

        // Exact embeddingProfileId
        if (doc.embeddingProfileId !== params.profile.profileId) {
          throw new EmbeddingCompletenessError(
            `Embedding profile mismatch at index ${expectedIndex}: expected ${params.profile.profileId}, found ${doc.embeddingProfileId}`
          );
        }

        // Provider/model/dimension metadata compatibility
        if (doc.provider !== params.profile.provider) {
          throw new EmbeddingCompletenessError(
            `Embedding provider mismatch at index ${expectedIndex}: expected ${params.profile.provider}, found ${doc.provider}`
          );
        }
        if (doc.model !== params.profile.model) {
          throw new EmbeddingCompletenessError(
            `Embedding model mismatch at index ${expectedIndex}: expected ${params.profile.model}, found ${doc.model}`
          );
        }
        if (doc.dimensions !== params.profile.dimensions) {
          throw new EmbeddingCompletenessError(
            `Embedding dimensions metadata mismatch at index ${expectedIndex}: expected ${params.profile.dimensions}, found ${doc.dimensions}`
          );
        }

        // Exact source chunk correlation
        if (expectedChunksMap) {
          const expectedChunk = expectedChunksMap.get(doc.chunkIndex);
          if (!expectedChunk) {
            throw new EmbeddingCompletenessError(
              `Unexpected embedding record at chunkIndex ${doc.chunkIndex} (no expected chunk configured)`
            );
          }

          if (expectedChunk.chunkId && doc.chunkId.toString() !== expectedChunk.chunkId.toString()) {
            throw new EmbeddingCompletenessError(
              `Embedding source chunkId mismatch at index ${expectedIndex}: expected ${expectedChunk.chunkId.toString()}, found ${doc.chunkId.toString()}`
            );
          }

          if (expectedChunk.inputHash && doc.inputHash !== expectedChunk.inputHash) {
            throw new EmbeddingCompletenessError(
              `Embedding inputHash mismatch at index ${expectedIndex}: expected ${expectedChunk.inputHash}, found ${doc.inputHash}`
            );
          }
        }

        // Vector length and finite numbers check
        const vec = doc.embedding;
        if (!Array.isArray(vec) || vec.length !== params.profile.dimensions) {
          throw new EmbeddingCompletenessError(
            `Embedding dimensions mismatch at index ${expectedIndex}: expected ${params.profile.dimensions}, found ${vec?.length}`
          );
        }

        for (let d = 0; d < vec.length; d++) {
          const val = vec[d];
          if (typeof val !== "number" || !Number.isFinite(val)) {
            throw new EmbeddingCompletenessError(
              `Embedding at index ${expectedIndex} contains non-finite number at dimension ${d}`
            );
          }
        }

        expectedIndex++;
      }
    } finally {
      await cursor.close();
    }

    if (expectedIndex !== params.expectedChunkCount) {
      throw new EmbeddingCompletenessError(
        `Embedding stream completed with ${expectedIndex} records, expected ${params.expectedChunkCount}`
      );
    }

    return { isValid: true, verifiedCount: expectedIndex };
  }

  /**
   * Executes atomic cutover: promotes STAGING generation to ACTIVE and supersedes prior active generation.
   */
  public async executeCutover(
    params: ExecuteCutoverParams
  ): Promise<{ activeGenerationId: string }> {
    const docId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const userObjectId = typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    const jobObjectId = typeof params.jobId === "string" ? new Types.ObjectId(params.jobId) : params.jobId;

    const safetyMarginMs = params.safetyMarginMs ?? Math.min(5000, Math.floor(env.WORKER_LEASE_TTL_MS * 0.2));

    const session = await mongoose.startSession();

    try {
      await session.withTransaction(
        async () => {
          const txNow = new Date();

          // 1. Lease fence on ProcessingJob
          const fencedJob = await ProcessingJob.findOneAndUpdate(
            {
              _id: jobObjectId,
              leaseToken: params.leaseToken,
              status: JobStatus.PROCESSING,
              leaseExpiresAt: { $gt: new Date(txNow.getTime() + safetyMarginMs) },
            },
            {
              $set: { lockedAt: txNow },
            },
            { session, returnDocument: "after" }
          );

          if (!fencedJob) {
            throw new WorkerLeaseLostError(
              `Worker lost lease for job ${jobObjectId.toString()} during embedding cutover`
            );
          }

          // 2. Verify STAGING generation state
          const stagingGen = await EmbeddingGeneration.findOne({
            embeddingGenerationId: params.embeddingGenerationId,
            documentId: docId,
            jobId: jobObjectId,
            leaseToken: params.leaseToken,
            status: EmbeddingGenerationStatus.STAGING,
          }).session(session);

          if (!stagingGen) {
            throw new WorkerLeaseLostError(
              `Staging generation ${params.embeddingGenerationId} is not in staging state or lease mismatched`
            );
          }

          if (stagingGen.stagedEmbeddingCount !== params.expectedChunkCount) {
            throw new EmbeddingCompletenessError(
              `Staging generation recorded count ${stagingGen.stagedEmbeddingCount} != expected ${params.expectedChunkCount}`
            );
          }

          // 3. Verify in-database scalar count inside session
          const actualDbCount = await DocumentEmbedding.countDocuments({
            documentId: docId,
            embeddingGenerationId: params.embeddingGenerationId,
          }).session(session);

          if (actualDbCount !== params.expectedChunkCount) {
            throw new EmbeddingCompletenessError(
              `In-database embedding count ${actualDbCount} != expected ${params.expectedChunkCount}`
            );
          }

          // 4. Verify target chunk generation is still active on Document
          const doc = await DocumentModel.findOne({
            _id: docId,
            userId: userObjectId,
            isDeleted: false,
          }).session(session);

          if (!doc) {
            throw new EmbeddingLineageMismatchError(
              `Document ${docId.toString()} not found or soft-deleted`
            );
          }

          if (doc.activeChunkGenerationId !== params.chunkGenerationId) {
            throw new EmbeddingStaleChunkGenerationError(
              `Active chunk generation on document changed concurrently from '${params.chunkGenerationId}' to '${doc.activeChunkGenerationId}'`
            );
          }

          // 5. Supersede existing active generation for this document and profile
          await EmbeddingGeneration.updateMany(
            {
              documentId: docId,
              userId: userObjectId,
              embeddingProfileId: params.profile.profileId,
              status: EmbeddingGenerationStatus.ACTIVE,
            },
            {
              $set: {
                status: EmbeddingGenerationStatus.SUPERSEDED,
                supersededAt: txNow,
              },
            },
            { session }
          );

          if (params._testHookBeforeActivation) {
            await params._testHookBeforeActivation(session);
          }

          // 6. Promote staging generation to ACTIVE, strictly scoped to document, tenant, profile, and chunk generation
          const activateResult = await EmbeddingGeneration.updateOne(
            {
              embeddingGenerationId: params.embeddingGenerationId,
              documentId: docId,
              userId: userObjectId,
              chunkGenerationId: params.chunkGenerationId,
              embeddingProfileId: params.profile.profileId,
              status: EmbeddingGenerationStatus.STAGING,
            },
            {
              $set: {
                status: EmbeddingGenerationStatus.ACTIVE,
                activatedAt: txNow,
              },
            },
            { session }
          );

          if (activateResult.matchedCount !== 1) {
            throw new EmbeddingCompletenessError(
              `Failed to activate embedding generation ${params.embeddingGenerationId}: generation not found in STAGING state for document ${docId.toString()} and profile ${params.profile.profileId}`
            );
          }

          if (params._testHookBeforeDocumentUpdate) {
            await params._testHookBeforeDocumentUpdate(session);
          }

          // 7. Update Document embeddingStatus and profile-specific active generation map with CAS
          const profileKey = sanitizeProfileKey(params.profile.profileId);
          const rawManifest = doc.activeEmbeddingGenerations;
          const currentDocManifestGenId =
            rawManifest instanceof Map
              ? rawManifest.get(profileKey)
              : (rawManifest as Record<string, string> | undefined)?.[profileKey];

          const expectedPreviousGenId =
            params.expectedPreviousGenerationId !== undefined
              ? params.expectedPreviousGenerationId
              : currentDocManifestGenId;

          const docFilter: Record<string, unknown> = {
            _id: docId,
            userId: userObjectId,
            isDeleted: false,
            activeChunkGenerationId: params.chunkGenerationId,
          };

          if (expectedPreviousGenId) {
            docFilter[`activeEmbeddingGenerations.${profileKey}`] = expectedPreviousGenId;
          } else {
            // First time activation for this profile: ensure it has not been set concurrently
            docFilter.$or = [
              { [`activeEmbeddingGenerations.${profileKey}`]: { $exists: false } },
              { [`activeEmbeddingGenerations.${profileKey}`]: null },
            ];
          }

          const docUpdateResult = await DocumentModel.updateOne(
            docFilter,
            {
              $set: {
                embeddingStatus: "completed",
                [`activeEmbeddingGenerations.${profileKey}`]: params.embeddingGenerationId,
                activeEmbeddingGenerationId: params.embeddingGenerationId,
              },
            },
            { session }
          );

          if (docUpdateResult.matchedCount !== 1) {
            throw new EmbeddingConflictError(
              `Failed to update document manifest for document ${docId.toString()}: compare-and-set conflict or document state changed concurrently (matchedCount: ${docUpdateResult.matchedCount})`
            );
          }

          if (params._testHookBeforeCommit) {
            await params._testHookBeforeCommit(session);
          }

          // 8. Verify remaining lease safety window before commit
          const remainingLeaseMs = (fencedJob.leaseExpiresAt?.getTime() ?? 0) - Date.now();
          if (remainingLeaseMs <= safetyMarginMs) {
            throw new WorkerLeaseLostError(
              `Embedding cutover exceeded safe lease window (${remainingLeaseMs}ms <= ${safetyMarginMs}ms margin)`
            );
          }
        },
        { maxCommitTimeMS: 5000 }
      );
    } finally {
      await session.endSession();
    }

    return { activeGenerationId: params.embeddingGenerationId };
  }

  /**
   * Fast-path crash recovery check (Scenario F):
   * Verifies if cutover committed before worker crash or ambiguous network result.
   */
  public async checkAlreadyCompletedGeneration(
    params: CheckAlreadyCompletedParams
  ): Promise<{ isCompleted: boolean; activeGenerationId?: string; embeddingCount?: number }> {
    const docId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const userObjectId = typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;
    const jobObjectId = typeof params.jobId === "string" ? new Types.ObjectId(params.jobId) : params.jobId;

    // Check if an ACTIVE generation exists for this job, document, and profile
    const activeGen = await EmbeddingGeneration.findOne({
      documentId: docId,
      userId: userObjectId,
      jobId: jobObjectId,
      chunkGenerationId: params.chunkGenerationId,
      embeddingProfileId: params.profile.profileId,
      status: EmbeddingGenerationStatus.ACTIVE,
    });

    if (!activeGen) {
      return { isCompleted: false };
    }

    // Verify completeness
    try {
      const report = await this.verifyEmbeddingCompleteness({
        documentId: docId,
        userId: userObjectId,
        embeddingGenerationId: activeGen.embeddingGenerationId,
        expectedChunkCount: params.expectedChunkCount,
        chunkGenerationId: params.chunkGenerationId,
        profile: params.profile,
      });

      return {
        isCompleted: true,
        activeGenerationId: activeGen.embeddingGenerationId,
        embeddingCount: report.verifiedCount,
      };
    } catch (err) {
      console.warn(
        `[EmbeddingPersistence] Active generation found for job ${jobObjectId.toString()} but completeness verification failed:`,
        err
      );
      return { isCompleted: false };
    }
  }

  /**
   * Resolves the authoritative active embedding generation for a specific document and profile.
   */
  public async getActiveGeneration(params: {
    documentId: Types.ObjectId | string;
    userId: Types.ObjectId | string;
    embeddingProfileId: string;
  }): Promise<IEmbeddingGenerationDocument | null> {
    const docId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const userObjectId = typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;

    return EmbeddingGeneration.findOne({
      documentId: docId,
      userId: userObjectId,
      embeddingProfileId: params.embeddingProfileId,
      status: EmbeddingGenerationStatus.ACTIVE,
    });
  }

  /**
   * Lists all currently active embedding generations for a document across all distinct profiles.
   */
  public async listActiveGenerations(params: {
    documentId: Types.ObjectId | string;
    userId: Types.ObjectId | string;
  }): Promise<IEmbeddingGenerationDocument[]> {
    const docId = typeof params.documentId === "string" ? new Types.ObjectId(params.documentId) : params.documentId;
    const userObjectId = typeof params.userId === "string" ? new Types.ObjectId(params.userId) : params.userId;

    return EmbeddingGeneration.find({
      documentId: docId,
      userId: userObjectId,
      status: EmbeddingGenerationStatus.ACTIVE,
    }).sort({ activatedAt: -1 });
  }
}

export const embeddingPersistenceService = new EmbeddingPersistenceService();
