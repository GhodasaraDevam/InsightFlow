import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Types } from "mongoose";

import { DocumentModel } from "../src/modules/documents/document.model.js";
import { ProcessingJob } from "../src/modules/processing-jobs/processing-job.model.js";
import { documentService } from "../src/modules/documents/document.service.js";
import { jobQueueService } from "../src/queues/job-queue.service.js";
import { cloudinaryService } from "../src/services/cloudinary.service.js";
import { documentDownloaderService } from "../src/modules/document-processing/document-downloader.service.js";
import {
  ChecksumMismatchError,
  ExtractionSizeLimitExceededError,
  CorruptedDocumentError,
} from "../src/modules/document-processing/document-extraction.errors.js";
import { env } from "../src/config/env.js";
import { StorageProvider } from "../src/modules/documents/document.constants.js";
import { AppError } from "../src/utils/app-error.util.js";
import { localStorageProvider } from "../src/modules/storage/local-storage.provider.js";
import {
  getConfiguredStorageProvider,
  getStorageProvider,
} from "../src/modules/storage/storage.factory.js";

describe("Phase 5.0.6: Document Storage Lifecycle & Worker Integration Tests", () => {
  let tempStorageRoot: string;
  let originalStorageProvider: string;
  let originalLocalStoragePath: string;

  // Stored references for restoring mocks
  const origCreate = DocumentModel.create;
  const origFindOne = DocumentModel.findOne;
  const origJobUpdateMany = ProcessingJob.updateMany;
  const origEnqueue = jobQueueService.enqueueJob;
  const origCloudinaryUpload = cloudinaryService.uploadDocument;
  const origCloudinaryDelete = cloudinaryService.deleteAsset;
  const origCloudinaryDownload = cloudinaryService.generateDownloadUrl;

  beforeEach(() => {
    tempStorageRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflow-integ-test-")
    );

    originalStorageProvider = env.STORAGE_PROVIDER;
    originalLocalStoragePath = env.LOCAL_STORAGE_PATH;

    (env as { STORAGE_PROVIDER: string }).STORAGE_PROVIDER = "local";
    (env as { LOCAL_STORAGE_PATH: string }).LOCAL_STORAGE_PATH = tempStorageRoot;

    // Point provider to temp dir
    (localStorageProvider as unknown as { storageRoot: string }).storageRoot = tempStorageRoot;

    // Default stub for ProcessingJob.updateMany in unit tests without live DB
    (ProcessingJob as any).updateMany = async () => ({ modifiedCount: 0 });
  });

  afterEach(() => {
    (env as { STORAGE_PROVIDER: string }).STORAGE_PROVIDER = originalStorageProvider;
    (env as { LOCAL_STORAGE_PATH: string }).LOCAL_STORAGE_PATH = originalLocalStoragePath;
    (localStorageProvider as unknown as { storageRoot: string }).storageRoot = originalLocalStoragePath;

    DocumentModel.create = origCreate;
    DocumentModel.findOne = origFindOne;
    ProcessingJob.updateMany = origJobUpdateMany;
    jobQueueService.enqueueJob = origEnqueue;
    cloudinaryService.uploadDocument = origCloudinaryUpload;
    cloudinaryService.deleteAsset = origCloudinaryDelete;
    cloudinaryService.generateDownloadUrl = origCloudinaryDownload;

    try {
      if (fs.existsSync(tempStorageRoot)) {
        fs.rmSync(tempStorageRoot, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup
    }
  });

  // =========================================================================
  // 1. Upload Provider Selection & Local Execution
  // =========================================================================
  describe("1. Upload Provider Selection", () => {
    const VALID_SAMPLE_PDF = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
      "utf8"
    );

    test("local upload stores file in local filesystem and does not invoke Cloudinary", async () => {
      let cloudinaryCalled = false;
      cloudinaryService.uploadDocument = async () => {
        cloudinaryCalled = true;
        throw new Error("Cloudinary should not be invoked in local mode");
      };

      const userId = new Types.ObjectId().toString();
      const payload = VALID_SAMPLE_PDF;

      const mockFile: Express.Multer.File = {
        buffer: payload,
        originalname: "test.pdf",
        mimetype: "application/pdf",
        size: payload.length,
        fieldname: "file",
        encoding: "7bit",
        destination: "",
        filename: "",
        path: "",
        stream: null as any,
      };

      let createdDocData: any = null;
      DocumentModel.create = (async (doc: any) => {
        createdDocData = doc;
        return {
          ...doc,
          save: async () => {},
        };
      }) as any;

      jobQueueService.enqueueJob = async () => ({ job: {} as any, isDuplicate: false });

      const response = await documentService.uploadDocument(userId, mockFile);

      assert.equal(cloudinaryCalled, false, "Cloudinary must not be called in local mode");
      assert.equal(response.storageProvider, "local");
      assert.equal(response.originalName, "test.pdf");
      assert.equal(response.mimeType, "application/pdf");

      assert.ok(createdDocData);
      assert.equal(createdDocData.storageProvider, "local");
      assert.ok(createdDocData.storageKey.startsWith(`${userId}/`));

      // Verify the file genuinely exists on disk
      const filePath = path.join(tempStorageRoot, createdDocData.storageKey);
      assert.ok(fs.existsSync(filePath), "Stored file must exist in storage root");
      const savedBytes = fs.readFileSync(filePath);
      assert.deepEqual(savedBytes, payload);
    });

    test("Cloudinary upload is used when STORAGE_PROVIDER=cloudinary", async () => {
      (env as { STORAGE_PROVIDER: string }).STORAGE_PROVIDER = "cloudinary";

      let cloudinaryCalled = false;
      const fakeUrl = "https://res.cloudinary.com/test-cloud/mock.pdf";

      cloudinaryService.uploadDocument = async (_buf, opts) => {
        cloudinaryCalled = true;
        return {
          assetId: "asset-123",
          publicId: opts.publicId,
          resourceType: "raw",
          deliveryType: "authenticated",
          format: "pdf",
          bytes: _buf.length,
          version: 1,
          secureUrl: fakeUrl,
        };
      };

      const userId = new Types.ObjectId().toString();
      const payload = VALID_SAMPLE_PDF;

      const mockFile: Express.Multer.File = {
        buffer: payload,
        originalname: "cloud.pdf",
        mimetype: "application/pdf",
        size: payload.length,
        fieldname: "file",
        encoding: "7bit",
        destination: "",
        filename: "",
        path: "",
        stream: null as any,
      };

      let createdDocData: any = null;
      DocumentModel.create = (async (doc: any) => {
        createdDocData = doc;
        return {
          ...doc,
          save: async () => {},
        };
      }) as any;

      jobQueueService.enqueueJob = async () => ({ job: {} as any, isDuplicate: false });

      const response = await documentService.uploadDocument(userId, mockFile);

      assert.equal(cloudinaryCalled, true, "Cloudinary must be called when STORAGE_PROVIDER=cloudinary");
      assert.equal(response.storageProvider, "cloudinary");
      assert.equal(createdDocData.storageProvider, "cloudinary");
      assert.equal(createdDocData.storagePath, fakeUrl);
    });

    test("rolls back newly stored local file if MongoDB persistence fails", async () => {
      const userId = new Types.ObjectId().toString();
      const payload = VALID_SAMPLE_PDF;

      const mockFile: Express.Multer.File = {
        buffer: payload,
        originalname: "rollback.pdf",
        mimetype: "application/pdf",
        size: payload.length,
        fieldname: "file",
        encoding: "7bit",
        destination: "",
        filename: "",
        path: "",
        stream: null as any,
      };

      DocumentModel.create = async () => {
        throw new Error("Simulated MongoDB database crash");
      };

      await assert.rejects(
        async () => documentService.uploadDocument(userId, mockFile),
        (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal((err as AppError).statusCode, 500);
          return true;
        }
      );

      // Verify that no orphaned file remains under tenant's directory
      const tenantDir = path.join(tempStorageRoot, userId);
      if (fs.existsSync(tenantDir)) {
        const files = fs.readdirSync(tenantDir);
        assert.equal(files.length, 0, "No orphaned files should remain after rollback");
      }
    });
  });

  // =========================================================================
  // 2. Download Workflow & Tenant Isolation
  // =========================================================================
  describe("2. Download Workflow & Tenant Isolation", () => {
    test("local document download returns a readable stream directly", async () => {
      const userId = new Types.ObjectId().toString();
      const docId = new Types.ObjectId().toString();
      const payload = Buffer.from("Direct local streaming content", "utf8");

      const stored = await localStorageProvider.store(payload, {
        userId,
        documentId: docId,
        originalName: "stream-doc.pdf",
        extension: ".pdf",
        mimeType: "application/pdf",
      });

      DocumentModel.findOne = ((_query: any) => ({
        _id: new Types.ObjectId(docId),
        userId: new Types.ObjectId(userId),
        originalName: "stream-doc.pdf",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: payload.length,
        storageProvider: StorageProvider.LOCAL,
        storageKey: stored.storageKey,
        isDeleted: false,
      })) as any;

      const downloadResult = await documentService.getDownload(userId, docId);

      assert.equal(downloadResult.type, "stream");
      if (downloadResult.type === "stream") {
        assert.equal(downloadResult.mimeType, "application/pdf");
        assert.equal(downloadResult.originalName, "stream-doc.pdf");
        assert.equal(downloadResult.fileSize, payload.length);
        assert.ok(downloadResult.stream);

        const chunks: Buffer[] = [];
        for await (const chunk of downloadResult.stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        assert.deepEqual(Buffer.concat(chunks), payload);
      }
    });

    test("historical Cloudinary document download returns signed URL JSON", async () => {
      const userId = new Types.ObjectId().toString();
      const docId = new Types.ObjectId().toString();

      DocumentModel.findOne = ((_query: any) => ({
        _id: new Types.ObjectId(docId),
        userId: new Types.ObjectId(userId),
        originalName: "historical.pdf",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: 1234,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: "historical-cloud-key.pdf",
        isDeleted: false,
      })) as any;

      const mockSignedUrl = "https://res.cloudinary.com/test-cloud/historical.pdf?signature=123";
      cloudinaryService.generateDownloadUrl = () => ({
        downloadUrl: mockSignedUrl,
        expiresAt: new Date(Date.now() + 300000),
        expiresInSeconds: 300,
      });

      const downloadResult = await documentService.getDownload(userId, docId);

      assert.equal(downloadResult.type, "url");
      if (downloadResult.type === "url") {
        assert.equal(downloadResult.downloadUrl, mockSignedUrl);
        assert.equal(downloadResult.expiresInSeconds, 300);
      }
    });

    test("enforces tenant ownership and rejects unauthorized document download", async () => {
      const userA = new Types.ObjectId().toString();
      const userB = new Types.ObjectId().toString();
      const docId = new Types.ObjectId().toString();

      // Database returns null when query filters by userId !== owner
      DocumentModel.findOne = ((query: any) => {
        if (query.userId.toString() === userA) {
          return { _id: docId, userId: userA, isDeleted: false };
        }
        return null; // Not found for userB
      }) as any;

      await assert.rejects(
        async () => documentService.getDownload(userB, docId),
        (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal((err as AppError).statusCode, 404);
          assert.match((err as AppError).message, /Document not found/i);
          return true;
        }
      );
    });

    test("rejects download of soft-deleted documents", async () => {
      const userId = new Types.ObjectId().toString();
      const docId = new Types.ObjectId().toString();

      // Document is soft-deleted
      DocumentModel.findOne = ((_query: any) => null) as any;

      await assert.rejects(
        async () => documentService.getDownload(userId, docId),
        (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal((err as AppError).statusCode, 404);
          return true;
        }
      );
    });
  });

  // =========================================================================
  // 3. Deletion & Historical Compatibility
  // =========================================================================
  describe("3. Deletion & Historical Compatibility", () => {
    test("deletes local file on disk and soft-deletes in database", async () => {
      const userId = new Types.ObjectId().toString();
      const docId = new Types.ObjectId().toString();
      const payload = Buffer.from("Delete target", "utf8");

      const stored = await localStorageProvider.store(payload, {
        userId,
        documentId: docId,
        originalName: "del.pdf",
        extension: ".pdf",
        mimeType: "application/pdf",
      });

      let savedDoc = false;
      DocumentModel.findOne = ((_query: any) => ({
        _id: new Types.ObjectId(docId),
        userId: new Types.ObjectId(userId),
        storageProvider: StorageProvider.LOCAL,
        storageKey: stored.storageKey,
        isDeleted: false,
        save: async () => {
          savedDoc = true;
        },
      })) as any;

      const delResult = await documentService.deleteDocument(userId, docId);

      assert.equal(delResult.id, docId);
      assert.equal(delResult.isDeleted, true);
      assert.equal(savedDoc, true);

      // Verify file is genuinely deleted on disk
      const filePath = path.join(tempStorageRoot, stored.storageKey);
      assert.equal(fs.existsSync(filePath), false);
    });

    test("deletes historical Cloudinary document using Cloudinary provider", async () => {
      const userId = new Types.ObjectId().toString();
      const docId = new Types.ObjectId().toString();
      let cloudinaryDeleteCalled = false;

      cloudinaryService.deleteAsset = async (publicId) => {
        cloudinaryDeleteCalled = true;
        assert.equal(publicId, "historical-cloud-asset-123");
        return { success: true, result: "ok" };
      };

      let savedDoc = false;
      DocumentModel.findOne = ((_query: any) => ({
        _id: new Types.ObjectId(docId),
        userId: new Types.ObjectId(userId),
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: "historical-cloud-asset-123",
        isDeleted: false,
        save: async () => {
          savedDoc = true;
        },
      })) as any;

      const delResult = await documentService.deleteDocument(userId, docId);

      assert.equal(delResult.isDeleted, true);
      assert.equal(cloudinaryDeleteCalled, true);
      assert.equal(savedDoc, true);
    });
  });

  // =========================================================================
  // 4. Background Worker File Retrieval Integration
  // =========================================================================
  describe("4. Worker File Retrieval Path Integration", () => {
    test("worker downloads local document directly from local filesystem", async () => {
      const userId = new Types.ObjectId().toString();
      const docId = new Types.ObjectId().toString();
      const payload = Buffer.from("%PDF-1.4 Worker document payload test", "utf8");
      const checksum = crypto.createHash("sha256").update(payload).digest("hex");

      const stored = await localStorageProvider.store(payload, {
        userId,
        documentId: docId,
        originalName: "worker.pdf",
        extension: ".pdf",
        mimeType: "application/pdf",
      });

      let cloudinaryInvoked = false;
      cloudinaryService.generateDownloadUrl = () => {
        cloudinaryInvoked = true;
        throw new Error("Cloudinary should not be invoked for local document download");
      };

      const buffer = await documentDownloaderService.downloadDocument({
        storageKey: stored.storageKey,
        extension: ".pdf",
        checksum,
        expectedSize: payload.length,
        storageProvider: "local",
        userId,
        documentId: docId,
      });

      assert.equal(cloudinaryInvoked, false);
      assert.deepEqual(buffer, payload);
    });

    test("worker raises ChecksumMismatchError when local document checksum is altered", async () => {
      const userId = new Types.ObjectId().toString();
      const docId = new Types.ObjectId().toString();
      const payload = Buffer.from("%PDF-1.4 Valid content", "utf8");
      const badChecksum = "c".repeat(64);

      const stored = await localStorageProvider.store(payload, {
        userId,
        documentId: docId,
        originalName: "tamper.pdf",
        extension: ".pdf",
        mimeType: "application/pdf",
      });

      await assert.rejects(
        async () =>
          documentDownloaderService.downloadDocument({
            storageKey: stored.storageKey,
            extension: ".pdf",
            checksum: badChecksum,
            expectedSize: payload.length,
            storageProvider: "local",
          }),
        ChecksumMismatchError
      );
    });

    test("worker raises CorruptedDocumentError when local document file is missing", async () => {
      const missingKey = "507f1f77bcf86cd799439011/507f1f77bcf86cd799439022/missing.pdf";

      await assert.rejects(
        async () =>
          documentDownloaderService.downloadDocument({
            storageKey: missingKey,
            extension: ".pdf",
            storageProvider: "local",
          }),
        (err: unknown) => {
          assert.ok(err instanceof CorruptedDocumentError);
          assert.match((err as CorruptedDocumentError).message, /not found in storage provider/i);
          return true;
        }
      );
    });

    test("worker raises ExtractionSizeLimitExceededError when local document exceeds max allowed size", async () => {
      const userId = new Types.ObjectId().toString();
      const docId = new Types.ObjectId().toString();
      const payload = Buffer.from("Small payload that will exceed artificial limit", "utf8");

      const stored = await localStorageProvider.store(payload, {
        userId,
        documentId: docId,
        originalName: "big.pdf",
        extension: ".pdf",
        mimeType: "application/pdf",
      });

      const origLimit = env.EXTRACTION_MAX_FILE_SIZE_BYTES;
      (env as { EXTRACTION_MAX_FILE_SIZE_BYTES: number }).EXTRACTION_MAX_FILE_SIZE_BYTES = 5; // set low limit

      try {
        await assert.rejects(
          async () =>
            documentDownloaderService.downloadDocument({
              storageKey: stored.storageKey,
              extension: ".pdf",
              storageProvider: "local",
            }),
          ExtractionSizeLimitExceededError
        );
      } finally {
        (env as { EXTRACTION_MAX_FILE_SIZE_BYTES: number }).EXTRACTION_MAX_FILE_SIZE_BYTES = origLimit;
      }
    });

    test("worker still supports Cloudinary documents when storageProvider is cloudinary", async () => {
      let cloudinaryGeneratedUrl = false;
      const fakeUrl = "https://res.cloudinary.com/test-cloud/worker-test.pdf";
      const payload = Buffer.from("%PDF-1.4 Cloudinary worker test content", "utf8");
      const checksum = crypto.createHash("sha256").update(payload).digest("hex");

      cloudinaryService.generateDownloadUrl = () => {
        cloudinaryGeneratedUrl = true;
        return {
          downloadUrl: fakeUrl,
          expiresAt: new Date(Date.now() + 300000),
          expiresInSeconds: 300,
        };
      };

      const origFetch = globalThis.fetch;
      globalThis.fetch = async () => {
        return new Response(new Uint8Array(payload), {
          status: 200,
          headers: { "content-length": String(payload.length) },
        });
      };

      try {
        const buffer = await documentDownloaderService.downloadDocument({
          storageKey: "cloud-worker-doc.pdf",
          extension: ".pdf",
          checksum,
          expectedSize: payload.length,
          storageProvider: "cloudinary",
        });

        assert.equal(cloudinaryGeneratedUrl, true);
        assert.deepEqual(buffer, payload);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  // =========================================================================
  // 5. Root Cause Regression Tests: Local Storage Provider Configuration
  // =========================================================================
  describe("5. Root Cause Regression Tests", () => {
    test("getConfiguredStorageProvider resolves localStorageProvider when STORAGE_PROVIDER is local", () => {
      (env as { STORAGE_PROVIDER: string }).STORAGE_PROVIDER = "local";
      const provider = getConfiguredStorageProvider();
      assert.equal(provider.name, "local");
      assert.equal(provider, localStorageProvider);
    });

    test("getStorageProvider rejects unsupported provider names with HTTP 500 AppError", () => {
      assert.throws(
        () => getStorageProvider("s3"),
        (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal((err as AppError).statusCode, 500);
          assert.match((err as AppError).message, /Unsupported or unconfigured storage provider/i);
          return true;
        }
      );
    });

    test("root cause verification: Cloudinary upload failure throws HTTP 502 with exact message", async () => {
      (env as { STORAGE_PROVIDER: string }).STORAGE_PROVIDER = "cloudinary";

      cloudinaryService.uploadDocument = async () => {
        throw new AppError("Failed to upload document to storage provider", 502);
      };

      const userId = new Types.ObjectId().toString();
      const mockFile: Express.Multer.File = {
        buffer: Buffer.from(
          "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
          "utf8"
        ),
        originalname: "rootcause-fail.pdf",
        mimetype: "application/pdf",
        size: 78,
        fieldname: "file",
        encoding: "7bit",
        destination: "",
        filename: "",
        path: "",
        stream: null as any,
      };

      await assert.rejects(
        async () => documentService.uploadDocument(userId, mockFile),
        (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal((err as AppError).statusCode, 502);
          assert.equal((err as AppError).message, "Failed to upload document to storage provider");
          return true;
        }
      );
    });
  });
});
