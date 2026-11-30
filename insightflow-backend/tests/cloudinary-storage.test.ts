import { describe, it, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import express from "express";
import multer from "multer";
import { cloudinary, CLOUDINARY_CONFIG } from "../src/config/cloudinary.js";
import { env, envSchema } from "../src/config/env.js";
import { CloudinaryService } from "../src/services/cloudinary.service.js";
import { CloudinaryStorageProvider } from "../src/modules/storage/cloudinary-storage.provider.js";
import {
  ALLOWED_MIME_TYPES,
  ALLOWED_EXTENSIONS,
  MODEL_ALLOWED_MIME_TYPES,
  MODEL_ALLOWED_EXTENSIONS,
} from "../src/modules/documents/document.constants.js";
import { validateDocumentFile } from "../src/modules/documents/document.validator.js";
import { errorHandler } from "../src/middlewares/error-handler.middleware.js";
import { AppError } from "../src/utils/app-error.util.js";

const FIVE_MB = 5 * 1024 * 1024;

function createValidPdfBuffer(totalBytes?: number): Buffer {
  const header = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
  const trailer = Buffer.from("\ntrailer\n<<>>\nstartxref\n100\n%%EOF");
  if (!totalBytes || totalBytes <= header.length + trailer.length) {
    return Buffer.concat([header, trailer]);
  }
  const padding = Buffer.alloc(totalBytes - header.length - trailer.length, 0x20);
  return Buffer.concat([header, padding, trailer]);
}

describe("Milestone 8.3C: Cloudinary Guardrails & Upload Reliability", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  describe("1. CloudinaryService.uploadDocument", () => {
    it("succeeds on upload stream completion and uses authenticated raw delivery options", async () => {
      const service = new CloudinaryService();
      let capturedOptions: Record<string, unknown> | undefined;

      mock.method(
        cloudinary.uploader,
        "upload_stream",
        (options: Record<string, unknown>, callback: (err: unknown, res: unknown) => void) => {
          capturedOptions = options;
          const stream = new PassThrough();
          stream.on("finish", () => {
            callback(null, {
              asset_id: "asset_123",
              public_id: "insightflow/documents/server-uuid.pdf",
              resource_type: "raw",
              type: "authenticated",
              format: "pdf",
              bytes: 128,
              version: 1,
              secure_url: "https://res.cloudinary.com/demo/raw/authenticated/v1/insightflow/documents/server-uuid.pdf",
            });
          });
          return stream as any;
        }
      );

      const result = await service.uploadDocument(Buffer.from("%PDF-1.7\n%%EOF"), {
        publicId: "server-uuid.pdf",
        filename: "client-report.pdf",
      });

      assert.strictEqual(result.assetId, "asset_123");
      assert.strictEqual(result.publicId, "insightflow/documents/server-uuid.pdf");
      assert.strictEqual(result.resourceType, "raw");
      assert.strictEqual(result.deliveryType, "authenticated");
      assert.strictEqual(result.bytes, 128);
      assert.strictEqual(capturedOptions?.folder, "insightflow/documents");
      assert.strictEqual(capturedOptions?.resource_type, "raw");
      assert.strictEqual(capturedOptions?.type, "authenticated");
      assert.strictEqual(capturedOptions?.public_id, "server-uuid.pdf");
      assert.strictEqual(capturedOptions?.use_filename, false);
      assert.strictEqual(capturedOptions?.unique_filename, false);
      assert.strictEqual(capturedOptions?.overwrite, true);
    });

    it("rejects with safe AppError 502 on upload callback failure without exposing internal details", async () => {
      const service = new CloudinaryService();

      mock.method(
        cloudinary.uploader,
        "upload_stream",
        (_options: Record<string, unknown>, callback: (err: unknown, res: unknown) => void) => {
          const stream = new PassThrough();
          stream.on("finish", () => {
            callback(new Error("Internal Cloudinary secret=leak_xyz 500 error"), undefined);
          });
          return stream as any;
        }
      );

      await assert.rejects(
        () => service.uploadDocument(Buffer.from("data"), { publicId: "test.pdf" }),
        (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.strictEqual(err.statusCode, 502);
          assert.strictEqual(err.message, "Failed to upload document to storage provider");
          assert.ok(!err.message.includes("leak_xyz"));
          return true;
        }
      );
    });

    it("rejects with safe AppError 502 on upload stream error event", async () => {
      const service = new CloudinaryService();

      mock.method(cloudinary.uploader, "upload_stream", () => {
        const stream = new PassThrough();
        queueMicrotask(() => {
          stream.destroy(new Error("Socket hang up during upload"));
        });
        return stream as any;
      });

      await assert.rejects(
        () => service.uploadDocument(Buffer.from("data"), { publicId: "test.pdf" }),
        (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.strictEqual(err.statusCode, 502);
          assert.strictEqual(err.message, "Failed to upload document to storage provider");
          return true;
        }
      );
    });

    it("rejects and destroys streams when upload times out", async () => {
      const service = new CloudinaryService();
      let createdStream: PassThrough | undefined;

      mock.method(cloudinary.uploader, "upload_stream", () => {
        createdStream = new PassThrough();
        // Never invoke callback or emit finish/error to simulate a hung upload
        return createdStream as any;
      });

      await assert.rejects(
        () =>
          service.uploadDocument(Buffer.from("data"), {
            publicId: "hung-upload.pdf",
            timeoutMs: 25,
          }),
        (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.strictEqual(err.statusCode, 502);
          assert.strictEqual(err.message, "Failed to upload document to storage provider");
          return true;
        }
      );

      assert.ok(createdStream, "Expected upload stream to be created");
      assert.strictEqual(createdStream.destroyed, true);
    });

    it("settles the upload promise only once when multiple stream and callback events occur", async () => {
      const service = new CloudinaryService();
      let capturedCallback: ((err: unknown, res: unknown) => void) | undefined;
      let createdStream: PassThrough | undefined;

      mock.method(
        cloudinary.uploader,
        "upload_stream",
        (_options: Record<string, unknown>, callback: (err: unknown, res: unknown) => void) => {
          capturedCallback = callback;
          createdStream = new PassThrough();
          return createdStream as any;
        }
      );

      let settleCount = 0;
      const uploadPromise = service
        .uploadDocument(Buffer.from("data"), { publicId: "multi-event.pdf", timeoutMs: 200 })
        .then(
          (res) => {
            settleCount += 1;
            return { ok: true as const, res };
          },
          (err) => {
            settleCount += 1;
            return { ok: false as const, err };
          }
        );

      // Trigger an error event first, then a late success callback, then another error callback
      await new Promise((r) => setTimeout(r, 10));
      createdStream!.emit("error", new Error("First stream error"));
      capturedCallback?.(null, {
        asset_id: "late_asset",
        public_id: "multi-event.pdf",
        resource_type: "raw",
        type: "authenticated",
        format: "pdf",
        bytes: 4,
        version: 1,
        secure_url: "https://example.com/late.pdf",
      });
      capturedCallback?.(new Error("Second error"), undefined);

      const outcome = await uploadPromise;
      assert.strictEqual(settleCount, 1);
      assert.strictEqual(outcome.ok, false);
      if (outcome.ok) {
        assert.fail("Expected uploadPromise to reject");
      }
      assert.ok(outcome.err instanceof AppError);
      assert.strictEqual(outcome.err.statusCode, 502);
    });
  });

  describe("2. CloudinaryService.deleteAsset", () => {
    it("returns success when Cloudinary destroy responds with 'ok'", async () => {
      const service = new CloudinaryService();
      mock.method(cloudinary.uploader, "destroy", async () => ({ result: "ok" }));

      const res = await service.deleteAsset("insightflow/documents/abc.pdf");
      assert.deepStrictEqual(res, { success: true, result: "ok" });
    });

    it("returns idempotent success when Cloudinary destroy responds with 'not found'", async () => {
      const service = new CloudinaryService();
      mock.method(cloudinary.uploader, "destroy", async () => ({ result: "not found" }));

      const res = await service.deleteAsset("insightflow/documents/missing.pdf");
      assert.deepStrictEqual(res, { success: true, result: "not found" });
    });

    it("throws AppError 502 on unsuccessful destroy results or SDK errors", async () => {
      const service = new CloudinaryService();
      mock.method(cloudinary.uploader, "destroy", async () => ({ result: "denied" }));

      await assert.rejects(
        () => service.deleteAsset("insightflow/documents/locked.pdf"),
        (err: unknown) => err instanceof AppError && err.statusCode === 502
      );

      mock.restoreAll();
      mock.method(cloudinary.uploader, "destroy", async () => {
        throw new Error("Network failure");
      });

      await assert.rejects(
        () => service.deleteAsset("insightflow/documents/err.pdf"),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 502 &&
          err.message === "Failed to remove document from storage provider"
      );
    });
  });

  describe("3. Signed Download URL & Authenticated Delivery Config", () => {
    it("generates signed URLs with 300-second expiry and avoids duplicate .pdf.pdf / .docx.docx extensions", () => {
      const service = new CloudinaryService();
      const calls: Array<{ publicId: string; format: string; options: Record<string, unknown> }> = [];

      mock.method(
        cloudinary.utils,
        "private_download_url",
        (publicId: string, format: string, options: Record<string, unknown>) => {
          calls.push({ publicId, format, options });
          const ext = format ? `.${format}` : "";
          return `https://api.cloudinary.com/v1_1/demo/raw/download/${publicId}${ext}?expires_at=${options.expires_at}`;
        }
      );

      const beforeSec = Math.floor(Date.now() / 1000);
      const pdfRes = service.generateDownloadUrl("insightflow/documents/uuid-1.pdf", "pdf");
      const docxRes = service.generateDownloadUrl("insightflow/documents/uuid-2.docx", "docx");
      const noExtRes = service.generateDownloadUrl("insightflow/documents/uuid-3", "pdf");
      const afterSec = Math.floor(Date.now() / 1000);

      assert.strictEqual(pdfRes.expiresInSeconds, 300);
      assert.strictEqual(docxRes.expiresInSeconds, 300);
      assert.ok(!pdfRes.downloadUrl.includes(".pdf.pdf"));
      assert.ok(!docxRes.downloadUrl.includes(".docx.docx"));

      assert.strictEqual(calls[0].format, "");
      assert.strictEqual(calls[1].format, "");
      assert.strictEqual(calls[2].format, "pdf");

      for (const call of calls) {
        assert.strictEqual(call.options.resource_type, "raw");
        assert.strictEqual(call.options.type, "authenticated");
        const expiresAt = Number(call.options.expires_at);
        assert.ok(expiresAt >= beforeSec + 300 && expiresAt <= afterSec + 300);
      }
    });

    it("enforces authenticated raw delivery configuration and server-generated UUID publicIds", async () => {
      assert.strictEqual(CLOUDINARY_CONFIG.FOLDER, "insightflow/documents");
      assert.strictEqual(CLOUDINARY_CONFIG.RESOURCE_TYPE, "raw");
      assert.strictEqual(CLOUDINARY_CONFIG.DELIVERY_TYPE, "authenticated");
      assert.strictEqual(CLOUDINARY_CONFIG.DEFAULT_DOWNLOAD_EXPIRATION_SECONDS, 300);
      assert.strictEqual(CLOUDINARY_CONFIG.DEFAULT_UPLOAD_TIMEOUT_MS, 30_000);

      const provider = new CloudinaryStorageProvider();
      let capturedPublicId: string | undefined;

      mock.method(
        cloudinary.uploader,
        "upload_stream",
        (options: Record<string, unknown>, callback: (err: unknown, res: unknown) => void) => {
          capturedPublicId = String(options.public_id);
          const stream = new PassThrough();
          stream.on("finish", () => {
            callback(null, {
              asset_id: "asset_uuid",
              public_id: `insightflow/documents/${capturedPublicId}`,
              resource_type: "raw",
              type: "authenticated",
              format: "pdf",
              bytes: 10,
              version: 1,
              secure_url: "https://res.cloudinary.com/demo/raw/authenticated/v1/test.pdf",
            });
          });
          return stream as any;
        }
      );

      await provider.store(Buffer.from("%PDF-1.7\n%%EOF"), {
        userId: "user1",
        documentId: "doc1",
        originalName: "../../secret-client-name.pdf",
        extension: ".pdf",
        mimeType: "application/pdf",
      });

      assert.ok(capturedPublicId, "Expected server-generated publicId");
      assert.ok(!capturedPublicId.includes("secret-client-name"));
      assert.match(
        capturedPublicId,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/i
      );
    });
  });

  describe("4. Upload Size Limits (5 MB Default) & Format Guardrails", () => {
    const baseEnv = {
      NODE_ENV: "production",
      PORT: "5000",
      FRONTEND_URL: "http://localhost:5173",
      MONGODB_URI: "mongodb+srv://user:pass@cluster.mongodb.net/insightflow_prod",
      JWT_ACCESS_SECRET: "a_very_long_jwt_access_secret_for_testing_purposes_only_32_chars",
      JWT_REFRESH_SECRET: "a_very_long_jwt_refresh_secret_for_testing_purposes_only_32_chars",
      JWT_ACCESS_EXPIRES_IN: "15m",
      JWT_REFRESH_EXPIRES_IN: "7d",
      COOKIE_SECURE: "true",
      CLOUDINARY_CLOUD_NAME: "cloud_name",
      CLOUDINARY_API_KEY: "cloud_key",
      CLOUDINARY_API_SECRET: "cloud_secret",
      EMBEDDING_PROVIDER: "openai",
      OPENAI_API_KEY: "sk-proj-valid-production-key-for-testing-at-least-32-chars",
    };

    it("defaults MAX_UPLOAD_SIZE_BYTES and EXTRACTION_MAX_FILE_SIZE_BYTES to 5 MB and validates overrides", () => {
      const parsed = envSchema.safeParse(baseEnv);
      assert.strictEqual(parsed.success, true);
      if (parsed.success) {
        assert.strictEqual(parsed.data.MAX_UPLOAD_SIZE_BYTES, FIVE_MB);
        assert.strictEqual(parsed.data.EXTRACTION_MAX_FILE_SIZE_BYTES, FIVE_MB);
      }

      const overrideParsed = envSchema.safeParse({
        ...baseEnv,
        MAX_UPLOAD_SIZE_BYTES: "10485760",
        EXTRACTION_MAX_FILE_SIZE_BYTES: "10485760",
      });
      assert.strictEqual(overrideParsed.success, true);
      if (overrideParsed.success) {
        assert.strictEqual(overrideParsed.data.MAX_UPLOAD_SIZE_BYTES, 10 * 1024 * 1024);
        assert.strictEqual(overrideParsed.data.EXTRACTION_MAX_FILE_SIZE_BYTES, 10 * 1024 * 1024);
      }

      for (const badValue of ["0", "-100", "abc", "", "1.5"]) {
        const badUpload = envSchema.safeParse({ ...baseEnv, MAX_UPLOAD_SIZE_BYTES: badValue });
        assert.strictEqual(badUpload.success, false, `Expected MAX_UPLOAD_SIZE_BYTES=${badValue} to fail`);
        const badExtract = envSchema.safeParse({ ...baseEnv, EXTRACTION_MAX_FILE_SIZE_BYTES: badValue });
        assert.strictEqual(badExtract.success, false, `Expected EXTRACTION_MAX_FILE_SIZE_BYTES=${badValue} to fail`);
      }
    });

    it("rejects files exceeding 5 MB in validator and Multer middleware with HTTP 400", async () => {
      const originalLimit = env.MAX_UPLOAD_SIZE_BYTES;
      (env as { MAX_UPLOAD_SIZE_BYTES: number }).MAX_UPLOAD_SIZE_BYTES = FIVE_MB;

      try {
        const exactBuffer = createValidPdfBuffer(FIVE_MB);
        const accepted = validateDocumentFile({
          buffer: exactBuffer,
          size: exactBuffer.length,
          originalname: "exact-5mb.pdf",
          mimetype: "application/pdf",
        } as any);
        assert.strictEqual(accepted.fileSize, FIVE_MB);

        const oversizedBuffer = createValidPdfBuffer(FIVE_MB + 1);
        assert.throws(
          () =>
            validateDocumentFile({
              buffer: oversizedBuffer,
              size: oversizedBuffer.length,
              originalname: "too-big.pdf",
              mimetype: "application/pdf",
            } as any),
          (err: unknown) =>
            err instanceof AppError &&
            err.statusCode === 400 &&
            err.message.includes("5MB")
        );

        // Verify Multer rejects before reaching route handler / Cloudinary (in-memory HTTP stream, no TCP socket)
        let handlerCalled = false;
        const testApp = express();
        const upload = multer({
          storage: multer.memoryStorage(),
          limits: { fileSize: FIVE_MB, files: 1 },
        });
        testApp.post("/upload", upload.single("file"), (_req, res) => {
          handlerCalled = true;
          res.status(201).json({ success: true });
        });
        testApp.use(errorHandler);

        const boundary = "----InsightFlowBoundary";
        const multipartBody = Buffer.concat([
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="too-big.pdf"\r\nContent-Type: application/pdf\r\n\r\n`
          ),
          oversizedBuffer,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);

        const res = await new Promise<{ status: number; body: any }>((resolve) => {
          const socket = new EventEmitter() as any;
          socket.writable = true;
          socket.remoteAddress = "127.0.0.1";
          socket.cork = () => {};
          socket.uncork = () => {};
          socket.destroy = () => {};
          socket.write = () => true;

          const req = new http.IncomingMessage(socket);
          req.method = "POST";
          req.url = "/upload";
          req.headers = {
            host: "localhost",
            "content-type": `multipart/form-data; boundary=${boundary}`,
            "content-length": String(multipartBody.length),
          };

          const serverRes = new http.ServerResponse(req);
          serverRes.assignSocket(socket);
          let rawBody = "";
          serverRes.write = (chunk: any) => {
            if (chunk) rawBody += chunk.toString();
            return true;
          };
          serverRes.end = (chunk?: any) => {
            if (chunk && typeof chunk !== "function") rawBody += chunk.toString();
            resolve({ status: serverRes.statusCode, body: JSON.parse(rawBody) });
            return serverRes;
          };

          testApp(req as any, serverRes as any, () => {
            resolve({ status: serverRes.statusCode, body: rawBody });
          });

          req.push(multipartBody);
          req.push(null);
        });

        assert.strictEqual(handlerCalled, false);
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.body.success, false);
        assert.match(res.body.message, /5MB/);
      } finally {
        (env as { MAX_UPLOAD_SIZE_BYTES: number }).MAX_UPLOAD_SIZE_BYTES = originalLimit;
      }
    });

    it("rejects TXT uploads consistently while retaining historical model enum values", () => {
      assert.deepStrictEqual([...ALLOWED_MIME_TYPES], [
        "application/pdf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ]);
      assert.deepStrictEqual([...ALLOWED_EXTENSIONS], [".pdf", ".docx"]);
      assert.ok(MODEL_ALLOWED_MIME_TYPES.includes("text/plain"));
      assert.ok(MODEL_ALLOWED_EXTENSIONS.includes(".txt"));

      const txtBuffer = Buffer.from("plain text document");
      assert.throws(
        () =>
          validateDocumentFile({
            buffer: txtBuffer,
            size: txtBuffer.length,
            originalname: "notes.txt",
            mimetype: "text/plain",
          } as any),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 400 &&
          err.message.includes("Unsupported file type")
      );

      const validPdf = createValidPdfBuffer();
      assert.throws(
        () =>
          validateDocumentFile({
            buffer: validPdf,
            size: validPdf.length,
            originalname: "disguised.pdf",
            mimetype: "text/plain",
          } as any),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 400 &&
          err.message.includes("Unsupported file type")
      );
    });

    it("accepts valid PDF and DOCX files within configured limits", () => {
      const validPdf = createValidPdfBuffer();
      const validatedPdf = validateDocumentFile({
        buffer: validPdf,
        size: validPdf.length,
        originalname: "valid.pdf",
        mimetype: "application/pdf",
      } as any);
      assert.strictEqual(validatedPdf.extension, ".pdf");
      assert.strictEqual(validatedPdf.mimeType, "application/pdf");

      const docxPath = path.resolve(process.cwd(), "tests/fixtures/sample.docx");
      const docxBuffer = fs.readFileSync(docxPath);
      const validatedDocx = validateDocumentFile({
        buffer: docxBuffer,
        size: docxBuffer.length,
        originalname: "sample.docx",
        mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      } as any);
      assert.strictEqual(validatedDocx.extension, ".docx");
      assert.strictEqual(
        validatedDocx.mimeType,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      );
    });
  });
});
