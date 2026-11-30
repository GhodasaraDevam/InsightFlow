import crypto from "node:crypto";
import type { Readable } from "node:stream";
import { Types } from "mongoose";
import { DocumentModel } from "./document.model.js";
import { ProcessingStatus, StorageProvider } from "./document.constants.js";
import type { IDocumentDocument } from "./document.types.js";
import { JobType, JobStatus, DEFAULT_MAX_ATTEMPTS } from "../processing-jobs/processing-job.constants.js";
import { ProcessingJob } from "../processing-jobs/processing-job.model.js";
import { jobQueueService } from "../../queues/job-queue.service.js";
import {
  getConfiguredStorageProvider,
  getStorageProvider,
} from "../storage/storage.factory.js";
import {
  validateDocumentFile,
  type ListDocumentsQuery,
} from "./document.validator.js";
import { AppError } from "../../utils/app-error.util.js";
import { isValidObjectId } from "../../utils/objectid.util.js";

export interface SafeDocumentResponse {
  id: string;
  originalName: string;
  displayName: string;
  mimeType: string;
  extension: string;
  fileSize: number;
  storageProvider: string;
  checksum?: string;
  processingStatus: string;
  processingError?: string;
  pageCount?: number;
  wordCount?: number;
  characterCount?: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface PaginatedDocumentsResponse {
  documents: SafeDocumentResponse[];
  pagination: {
    page: number;
    limit: number;
    totalDocuments: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPrevPage: boolean;
  };
}

const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const toSafeDocument = (doc: IDocumentDocument | (Record<string, unknown> & { _id: Types.ObjectId })): SafeDocumentResponse => {
  const mimeType = doc.mimeType as string;
  const extension = doc.extension as string;
  const rawPageCount = doc.pageCount as number | undefined;
  const pageCountVerified = doc.pageCountVerified as boolean | undefined;
  const isDocx = mimeType === DOCX_MIME_TYPE || extension?.toLowerCase() === ".docx";
  // Legacy DOCX records stored a hardcoded placeholder pageCount of 1 before
  // pageCountAvailable=false / pageCountVerified was introduced; do not present
  // unverified pageCount=1 as real pagination.
  const pageCount =
    isDocx && rawPageCount === 1 && pageCountVerified !== true
      ? undefined
      : rawPageCount;

  return {
    id: doc._id.toString(),
    originalName: doc.originalName as string,
    displayName: doc.displayName as string,
    mimeType,
    extension,
    fileSize: doc.fileSize as number,
    storageProvider: doc.storageProvider as string,
    checksum: doc.checksum as string | undefined,
    processingStatus: doc.processingStatus as string,
    processingError: doc.processingError as string | undefined,
    pageCount,
    wordCount: doc.wordCount as number | undefined,
    characterCount: doc.characterCount as number | undefined,
    createdAt: doc.createdAt as Date,
    updatedAt: doc.updatedAt as Date,
  };
};

export class DocumentService {
  /**
   * Uploads a document:
   * 1. Validates content and mime structure.
   * 2. Stores file atomically with selected storage provider (Local or Cloudinary).
   * 3. Persists document metadata to MongoDB.
   * 4. Enqueues a full_processing job.
   * 5. Performs storage rollback if MongoDB persistence fails.
   */
  public async uploadDocument(
    userId: string,
    file?: Express.Multer.File
  ): Promise<SafeDocumentResponse> {
    const validated = validateDocumentFile(file);

    // Generate SHA-256 checksum
    const checksum = crypto
      .createHash("sha256")
      .update(validated.buffer)
      .digest("hex");

    // Server-controlled unique document identifier
    const docObjectId = new Types.ObjectId();

    // 1. Store with configured storage provider
    const storageProvider = getConfiguredStorageProvider();
    const stored = await storageProvider.store(validated.buffer, {
      userId,
      documentId: docObjectId.toString(),
      originalName: validated.originalName,
      extension: validated.extension,
      mimeType: validated.mimeType,
      checksum,
      expectedSize: validated.fileSize,
    });

    let documentDoc: IDocumentDocument;

    // 2. Persist in MongoDB with safe rollback on failure
    try {
      documentDoc = await DocumentModel.create({
        _id: docObjectId,
        userId: new Types.ObjectId(userId),
        originalName: validated.originalName,
        displayName: validated.displayName,
        mimeType: validated.mimeType,
        extension: validated.extension,
        fileSize: validated.fileSize,
        storageProvider: stored.storageProvider,
        storageKey: stored.storageKey,
        storagePath: stored.storagePath,
        checksum,
        processingStatus: ProcessingStatus.UPLOADED,
        metadata: stored.metadata || {},
      });
    } catch (persistenceError) {
      console.error(
        "[DocumentService.uploadDocument] MongoDB persistence failed. Rolling back stored asset:",
        {
          storageKey: stored.storageKey,
          storageProvider: stored.storageProvider,
          error: (persistenceError as Error)?.message,
        }
      );

      // Attempt cleanup
      try {
        await storageProvider.delete(stored.storageKey, {
          userId,
          documentId: docObjectId.toString(),
        });
      } catch (cleanupError) {
        console.error(
          "[CRITICAL RECONCILIATION ERROR] Failed to delete orphaned asset during rollback:",
          {
            storageKey: stored.storageKey,
            storageProvider: stored.storageProvider,
            error: (cleanupError as Error)?.message,
          }
        );
      }

      throw new AppError("Failed to persist document metadata", 500);
    }

    // 3. Queue full processing job
    try {
      await jobQueueService.enqueueJob({
        userId,
        documentId: documentDoc._id,
        jobType: JobType.FULL_PROCESSING,
        maxAttempts: DEFAULT_MAX_ATTEMPTS,
        metadata: { autoEnqueueEmbedding: true },
      });

      // Update processing status to QUEUED
      documentDoc.processingStatus = ProcessingStatus.QUEUED;
      await documentDoc.save();
    } catch (jobError) {
      console.error(
        "[DocumentService.uploadDocument] Processing job enqueue warning (document remains uploaded):",
        {
          documentId: documentDoc._id.toString(),
          error: (jobError as Error)?.message,
        }
      );
    }

    return toSafeDocument(documentDoc);
  }

  /**
   * Retrieves paginated, sorted list of documents for the authenticated user.
   */
  public async listDocuments(
    userId: string,
    query: ListDocumentsQuery
  ): Promise<PaginatedDocumentsResponse> {
    const filter: Record<string, unknown> = {
      userId: new Types.ObjectId(userId),
      isDeleted: false,
    };

    if (query.status) {
      filter.processingStatus = query.status;
    }

    const page = query.page;
    const limit = query.limit;
    const skip = (page - 1) * limit;
    const sortField = query.sortBy || "createdAt";
    const sortDirection = query.sortOrder === "asc" ? 1 : -1;

    const sortQuery = DocumentModel.find(filter);

    if (sortField === "originalName") {
      sortQuery.collation({ locale: "en", strength: 2, numericOrdering: true });
    }

    const [totalDocuments, documents] = await Promise.all([
      DocumentModel.countDocuments(filter),
      sortQuery
        .sort({ [sortField]: sortDirection, _id: sortDirection })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const totalPages = Math.ceil(totalDocuments / limit) || 1;

    return {
      documents: documents.map((doc) => toSafeDocument(doc)),
      pagination: {
        page,
        limit,
        totalDocuments,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    };
  }

  /**
   * Retrieves safe document metadata for a document owned by the user.
   */
  public async getDocumentById(
    userId: string,
    documentId: string
  ): Promise<SafeDocumentResponse> {
    if (!isValidObjectId(documentId)) {
      throw new AppError("Invalid document ID format", 400);
    }

    const document = await DocumentModel.findOne({
      _id: new Types.ObjectId(documentId),
      userId: new Types.ObjectId(userId),
      isDeleted: false,
    }).lean();

    if (!document) {
      throw new AppError("Document not found", 404);
    }

    return toSafeDocument(document);
  }

  /**
   * Resolves a download reference or stream for an owned document:
   * - Cloudinary: returns signed temporary URL.
   * - Local: returns readable stream for direct streaming download.
   */
  public async getDownload(
    userId: string,
    documentId: string
  ): Promise<
    | {
        type: "url";
        downloadUrl: string;
        expiresAt: Date;
        expiresInSeconds: number;
      }
    | {
        type: "stream";
        stream: Readable;
        mimeType: string;
        originalName: string;
        fileSize: number;
      }
  > {
    if (!isValidObjectId(documentId)) {
      throw new AppError("Invalid document ID format", 400);
    }

    const document = await DocumentModel.findOne({
      _id: new Types.ObjectId(documentId),
      userId: new Types.ObjectId(userId),
      isDeleted: false,
    });

    if (!document) {
      throw new AppError("Document not found", 404);
    }

    if (!document.storageKey) {
      throw new AppError("Document storage reference is missing", 404);
    }

    const provider = getStorageProvider(document.storageProvider);

    if (document.storageProvider === StorageProvider.CLOUDINARY) {
      const format = document.extension.replace(/^\./, "");
      const ref = await provider.getDownloadReference(document.storageKey, {
        userId,
        documentId,
        format,
      });

      return {
        type: "url",
        downloadUrl: ref.downloadUrl!,
        expiresAt: ref.expiresAt!,
        expiresInSeconds: ref.expiresInSeconds!,
      };
    }

    // Local storage direct stream
    const { stream, size } = await provider.getDownloadStream(document.storageKey, {
      userId,
      documentId,
    });

    return {
      type: "stream",
      stream,
      mimeType: document.mimeType,
      originalName: document.originalName,
      fileSize: size || document.fileSize,
    };
  }

  /**
   * Generates a short-lived authorized signed download URL for an owned document.
   * Kept for backwards compatibility with Cloudinary contracts.
   */
  public async generateDownloadUrl(
    userId: string,
    documentId: string
  ): Promise<{ downloadUrl: string; expiresAt: Date; expiresInSeconds: number }> {
    const download = await this.getDownload(userId, documentId);
    if (download.type === "url") {
      return {
        downloadUrl: download.downloadUrl,
        expiresAt: download.expiresAt,
        expiresInSeconds: download.expiresInSeconds,
      };
    }

    throw new AppError(
      "Direct download URLs are not supported for local storage provider. Use direct stream download.",
      400
    );
  }

  /**
   * Deletes a document:
   * 1. Confirms ownership and active state.
   * 2. Destroys the asset with the document's selected storage provider.
   * 3. Soft-deletes document in MongoDB.
   */
  public async deleteDocument(
    userId: string,
    documentId: string
  ): Promise<{ id: string; isDeleted: boolean }> {
    if (!isValidObjectId(documentId)) {
      throw new AppError("Invalid document ID format", 400);
    }

    const document = await DocumentModel.findOne({
      _id: new Types.ObjectId(documentId),
      userId: new Types.ObjectId(userId),
    });

    if (!document || document.isDeleted) {
      throw new AppError("Document not found", 404);
    }

    // 1. Delete asset from the document's selected storage provider
    const provider = getStorageProvider(document.storageProvider);
    await provider.delete(document.storageKey, {
      userId: document.userId.toString(),
      documentId: document._id.toString(),
    });

    // 2. Soft delete in MongoDB
    document.isDeleted = true;
    document.deletedAt = new Date();
    await document.save();

    // 3. Cancel any queued processing jobs for this deleted document so workers do not retry them
    await ProcessingJob.updateMany(
      {
        documentId: document._id,
        userId: document.userId,
        status: JobStatus.QUEUED,
      },
      {
        $set: {
          status: JobStatus.FAILED,
          errorMessage: "Document deleted before processing",
          completedAt: new Date(),
        },
        $unset: {
          activeKey: 1,
        },
      }
    );

    return {
      id: document._id.toString(),
      isDeleted: true,
    };
  }
}

export const documentService = new DocumentService();

