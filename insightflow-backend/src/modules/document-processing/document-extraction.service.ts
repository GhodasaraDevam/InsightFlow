import mongoose, { Types } from "mongoose";
import { DocumentModel } from "../documents/document.model.js";
import { ProcessingStatus } from "../documents/document.constants.js";
import { DocumentExtraction } from "./document-extraction.model.js";
import { documentDownloaderService } from "./document-downloader.service.js";
import { extractorFactory } from "./extractors/extractor.factory.js";
import {
  PermanentExtractionError,
  DownloadTimeoutError,
  WorkerLeaseLostError,
} from "./document-extraction.errors.js";
import type { IDocumentExtractionDocument } from "./document-extraction.model.js";
import type { IDocumentDocument } from "../documents/document.types.js";
import { ProcessingJob } from "../processing-jobs/processing-job.model.js";
import { JobStatus } from "../processing-jobs/processing-job.constants.js";
import { env } from "../../config/env.js";

export interface ProcessDocumentExtractionResult {
  extraction: IDocumentExtractionDocument;
  document: IDocumentDocument;
}

export interface PersistenceLeaseOptions {
  /**
   * Duration in milliseconds to extend the worker lease during persistence.
   * Defaults to env.WORKER_LEASE_TTL_MS (30,000 ms).
   */
  persistenceLeaseTtlMs?: number;
  /**
   * Safety margin in milliseconds. The transaction must finish with at least this
   * much time remaining before lease expiry. Defaults to 5,000 ms.
   */
  persistenceSafetyMarginMs?: number;
  /**
   * Maximum allowed execution duration for the persistence transaction in milliseconds.
   * Defaults to Math.min(15000, persistenceLeaseTtlMs - persistenceSafetyMarginMs).
   */
  maxPersistenceTxMs?: number;
  /**
   * Internal hook for deterministic concurrency and bound-violation tests.
   */
  _testHookBeforeCommit?: () => Promise<void>;
}

export class DocumentExtractionService {
  /**
   * Orchestrates the complete document extraction pipeline:
   * 1. Confirms tenant ownership and active document state.
   * 2. Sets document processingStatus to 'extracting'.
   * 3. Securely fetches the document from Cloudinary and verifies SHA-256 checksum.
   * 4. Runs the format-specific extractor (PDF or DOCX).
   * 5. Validates extraction output.
   * 6. Atomically saves the extraction result into document_extractions with bounded lease extension.
   * 7. Updates document metrics (pageCount, wordCount, characterCount) and advances status to 'chunking'.
   */
  public async extractDocument(
    documentId: string | Types.ObjectId,
    userId: string | Types.ObjectId,
    jobId?: string | Types.ObjectId,
    leaseToken?: string,
    signal?: AbortSignal,
    options?: PersistenceLeaseOptions
  ): Promise<ProcessDocumentExtractionResult> {
    const docObjectId =
      typeof documentId === "string" ? new Types.ObjectId(documentId) : documentId;
    const userObjectId =
      typeof userId === "string" ? new Types.ObjectId(userId) : userId;
    const jobObjectId =
      jobId ? (typeof jobId === "string" ? new Types.ObjectId(jobId) : jobId) : undefined;

    if (signal?.aborted) {
      throw new Error("Document extraction aborted before execution");
    }

    // 1. Verify document ownership and non-deleted state
    const document = await DocumentModel.findOne({
      _id: docObjectId,
      userId: userObjectId,
      isDeleted: false,
    });

    if (!document) {
      throw new PermanentExtractionError(
        `Document not found or access denied for ID: ${docObjectId.toString()}`
      );
    }

    // Preflight lease ownership check if leaseToken is provided
    if (jobObjectId && leaseToken) {
      const activeJob = await ProcessingJob.findOne({
        _id: jobObjectId,
        leaseToken,
        status: JobStatus.PROCESSING,
        leaseExpiresAt: { $gt: new Date() },
      });
      if (!activeJob) {
        throw new WorkerLeaseLostError(jobObjectId.toString());
      }
    }

    // 2. Transition status to EXTRACTING
    document.processingStatus = ProcessingStatus.EXTRACTING;
    await document.save();

    // 3. Download original file from storage provider with checksum validation
    const fileBuffer = await documentDownloaderService.downloadDocument(
      {
        storageKey: document.storageKey,
        extension: document.extension,
        checksum: document.checksum,
        expectedSize: document.fileSize,
        storageProvider: document.storageProvider,
        userId: document.userId.toString(),
        documentId: document._id.toString(),
      },
      signal
    );

    if (signal?.aborted) {
      throw new Error("Document extraction aborted after file download");
    }

    // 4. Resolve extractor
    const extractor = extractorFactory.getExtractor(
      document.mimeType,
      document.extension
    );

    // 5. Run extraction with timeout guard
    const timeoutMs = env.EXTRACTION_TIMEOUT_MS;
    const extractionTimeoutController = new AbortController();
    let isExtractionTimedOut = false;

    const timeoutTimer = setTimeout(() => {
      isExtractionTimedOut = true;
      extractionTimeoutController.abort();
    }, timeoutMs);

    const abortListener = () => {
      extractionTimeoutController.abort();
    };

    if (signal) {
      signal.addEventListener("abort", abortListener, { once: true });
    }

    let extractionOutput;
    try {
      extractionOutput = await extractor.extract(
        fileBuffer,
        extractionTimeoutController.signal
      );
    } catch (extractError) {
      clearTimeout(timeoutTimer);
      if (signal) {
        signal.removeEventListener("abort", abortListener);
      }

      if (isExtractionTimedOut) {
        throw new DownloadTimeoutError(timeoutMs);
      }

      if (signal?.aborted) {
        throw new Error("Document extraction aborted by worker");
      }

      throw extractError;
    } finally {
      clearTimeout(timeoutTimer);
      if (signal) {
        signal.removeEventListener("abort", abortListener);
      }
    }

    if (signal?.aborted) {
      throw new Error("Document extraction aborted before persistence");
    }

    // 6. Persist extraction result and update document with atomic transaction and lease verification
    const MAX_RETRIES = 3;
    let attempt = 0;
    let extractionDoc: IDocumentExtractionDocument | null = null;
    let updatedDocument: IDocumentDocument | null = null;

    const persistenceLeaseTtl = options?.persistenceLeaseTtlMs ?? env.WORKER_LEASE_TTL_MS;
    const persistenceSafetyMargin = options?.persistenceSafetyMarginMs ?? 5000;
    const maxTxExecutionMs =
      options?.maxPersistenceTxMs ??
      Math.min(15000, Math.max(1000, persistenceLeaseTtl - persistenceSafetyMargin));
    const maxCommitTimeMS = Math.min(5000, persistenceSafetyMargin);

    while (attempt < MAX_RETRIES) {
      attempt++;
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          let persistenceExpiresAt: Date | null = null;
          let persistenceStartedAt: Date | null = null;

          // Atomic lease fencing: execute a conditional write to the same ProcessingJob document inside this transaction session.
          // In MongoDB snapshot isolation, read operations do not acquire write locks and do not conflict with concurrent reclaims.
          // By executing findOneAndUpdate on ProcessingJob within this session, we acquire an exclusive document write lock for the
          // transaction's duration and atomically extend leaseExpiresAt to provide a bounded persistence window.
          // Any concurrent lease reclaim or stale release will conflict (WriteConflict) or fail, closing the TOCTOU gap.
          if (jobObjectId && leaseToken) {
            const now = new Date();
            persistenceStartedAt = now;
            persistenceExpiresAt = new Date(now.getTime() + persistenceLeaseTtl);

            const activeJob = await ProcessingJob.findOneAndUpdate(
              {
                _id: jobObjectId,
                leaseToken,
                status: JobStatus.PROCESSING,
                leaseExpiresAt: { $gt: now },
              },
              {
                $set: {
                  lockedAt: now,
                  leaseExpiresAt: persistenceExpiresAt,
                },
              },
              { session, returnDocument: "after" }
            );

            if (!activeJob) {
              throw new WorkerLeaseLostError(jobObjectId.toString());
            }
          }

          // Calculate next extractionVersion inside transaction
          const previousExtraction = await DocumentExtraction.findOne({
            documentId: document._id,
          })
            .sort({ extractionVersion: -1 })
            .session(session);

          const extractionVersion = previousExtraction
            ? (previousExtraction.extractionVersion || 1) + 1
            : 1;

          // Create extraction document (text stored only once in pages to respect 16MB BSON ceiling)
          const [created] = await DocumentExtraction.create(
            [
              {
                userId: userObjectId,
                documentId: document._id,
                jobId: jobObjectId,
                pages: extractionOutput.pages,
                pageCount: extractionOutput.pageCount,
                wordCount: extractionOutput.wordCount,
                characterCount: extractionOutput.characterCount,
                extractor: extractionOutput.extractor,
                extractorVersion: extractionOutput.extractorVersion,
                extractionVersion,
                metadata: extractionOutput.metadata ?? {},
                extractedAt: new Date(),
              },
            ],
            { session }
          );

          extractionDoc = created;

          // Update Document atomically inside transaction
          const docUpdate: Record<string, unknown> = {
            wordCount: extractionOutput.wordCount,
            characterCount: extractionOutput.characterCount,
            processingStatus: ProcessingStatus.CHUNKING,
          };

          if (extractionOutput.metadata?.title && !document.metadata?.title) {
            docUpdate["metadata.title"] = extractionOutput.metadata.title;
          }
          if (extractionOutput.metadata?.author && !document.metadata?.author) {
            docUpdate["metadata.author"] = extractionOutput.metadata.author;
          }
          if (extractionOutput.metadata?.subject && !document.metadata?.subject) {
            docUpdate["metadata.subject"] = extractionOutput.metadata.subject;
          }

          const updatePayload: Record<string, unknown> = { $set: docUpdate };
          if (extractionOutput.pageCountAvailable !== false) {
            docUpdate.pageCount = extractionOutput.pageCount;
            docUpdate.pageCountVerified = true;
          } else {
            updatePayload.$unset = { pageCount: "", pageCountVerified: "" };
          }

          const modifiedDoc = await DocumentModel.findOneAndUpdate(
            {
              _id: docObjectId,
              userId: userObjectId,
              isDeleted: false,
            },
            updatePayload,
            { new: true, session }
          );

          if (!modifiedDoc) {
            throw new PermanentExtractionError("Document was deleted or modified during extraction");
          }

          updatedDocument = modifiedDoc;

          // Optional internal hook for testing transaction latency and bounds
          if (options?._testHookBeforeCommit) {
            await options._testHookBeforeCommit();
          }

          // Bound enforcement: ensure that transaction execution remained within configured bounds
          // and has not encroached on the lease safety margin
          if (persistenceExpiresAt && persistenceStartedAt) {
            const nowMs = Date.now();
            const elapsedMs = nowMs - persistenceStartedAt.getTime();
            const timeUntilExpiry = persistenceExpiresAt.getTime() - nowMs;

            if (timeUntilExpiry <= persistenceSafetyMargin || elapsedMs > maxTxExecutionMs) {
              throw new WorkerLeaseLostError(
                `Persistence transaction exceeded bounded lease duration (${elapsedMs}ms elapsed, ${timeUntilExpiry}ms remaining until lease expiry, safety margin: ${persistenceSafetyMargin}ms)`
              );
            }
          }
        }, { maxCommitTimeMS });

        // Transaction succeeded
        break;
      } catch (transError) {
        if (transError instanceof WorkerLeaseLostError) {
          throw transError;
        }

        const errMsg = (transError as Error)?.message || "";
        const isConflict =
          (transError as { code?: number })?.code === 11000 ||
          (transError as { hasErrorLabel?: (l: string) => boolean })?.hasErrorLabel?.("TransientTransactionError") ||
          errMsg.includes("E11000") ||
          errMsg.includes("WriteConflict");

        if (isConflict && attempt < MAX_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 40 + 10));
          continue;
        }

        throw transError;
      } finally {
        await session.endSession();
      }
    }

    if (!extractionDoc || !updatedDocument) {
      throw new Error("Failed to persist extraction document result");
    }

    return {
      extraction: extractionDoc,
      document: updatedDocument,
    };
  }

  /**
   * Retrieves the latest extraction result for a document, scoped by userId.
   * Deterministically orders by extractionVersion desc, _id desc.
   */
  public async getLatestExtraction(
    documentId: string | Types.ObjectId,
    userId: string | Types.ObjectId
  ): Promise<IDocumentExtractionDocument | null> {
    const docObjectId =
      typeof documentId === "string" ? new Types.ObjectId(documentId) : documentId;
    const userObjectId =
      typeof userId === "string" ? new Types.ObjectId(userId) : userId;

    return DocumentExtraction.findOne({
      documentId: docObjectId,
      userId: userObjectId,
    }).sort({ extractionVersion: -1, _id: -1 });
  }
}

export const documentExtractionService = new DocumentExtractionService();

