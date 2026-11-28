import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { ZodError } from "zod";
import app from "../src/app.js";
import { env } from "../src/config/env.js";
import { AppError } from "../src/utils/app-error.util.js";
import {
  registerSchema,
  loginSchema,
} from "../src/modules/auth/auth.validator.js";
import {
  updateProfileSchema,
  changePasswordSchema,
} from "../src/modules/users/user.validator.js";
import {
  validateDocumentFile,
  listDocumentsQuerySchema,
  sanitizeFilename,
} from "../src/modules/documents/document.validator.js";
import { semanticSearchSchema } from "../src/modules/search/search.validator.js";
import { generateAnswerSchema } from "../src/modules/rag/rag.validator.js";
import {
  createConversationSchema,
  updateConversationSchema,
  listConversationsQuerySchema,
} from "../src/modules/conversations/conversation.validator.js";
import {
  postMessageSchema,
  listMessagesQuerySchema,
} from "../src/modules/messages/message.validator.js";
import { toSafeConversation } from "../src/modules/conversations/conversation.model.js";
import { toSafeMessage } from "../src/modules/messages/message.model.js";
import { SSEWriter } from "../src/modules/rag/sse/sse-writer.js";
import { validateCsrfProtection } from "../src/middlewares/csrf.middleware.js";
import { errorHandler } from "../src/middlewares/error-handler.middleware.js";

/**
 * In-memory HTTP simulator that executes Express handlers without opening TCP sockets.
 * Essential for sandboxed execution without network port binding.
 */
function invokeApp(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: any;
    rawBody?: string;
  } = {}
): Promise<{ status: number; headers: Record<string, any>; body: any }> {
  return new Promise((resolve) => {
    const method = options.method || "GET";
    const socket = new EventEmitter() as any;
    socket.writable = true;
    socket.cork = () => {};
    socket.uncork = () => {};
    socket.destroy = () => {};
    socket.write = () => true;

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;

    const lowerHeaders: Record<string, string> = {
      host: "localhost",
    };
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        lowerHeaders[k.toLowerCase()] = v;
      }
    }
    req.headers = lowerHeaders;

    let payloadString = "";
    if (options.rawBody !== undefined) {
      payloadString = options.rawBody;
      if (!lowerHeaders["content-type"]) {
        lowerHeaders["content-type"] = "application/json";
      }
      lowerHeaders["content-length"] = Buffer.byteLength(payloadString).toString();
    } else if (options.body !== undefined) {
      payloadString = JSON.stringify(options.body);
      if (!lowerHeaders["content-type"]) {
        lowerHeaders["content-type"] = "application/json";
      }
      lowerHeaders["content-length"] = Buffer.byteLength(payloadString).toString();
    }

    const res = new http.ServerResponse(req);
    res.assignSocket(socket);

    let responseRaw = "";

    res.write = function (chunk: any, ..._args: any[]) {
      if (chunk) responseRaw += chunk.toString();
      return true;
    };

    res.end = function (chunk?: any, ..._args: any[]) {
      if (chunk && typeof chunk !== "function") {
        responseRaw += chunk.toString();
      }
      let body: any = {};
      try {
        body = JSON.parse(responseRaw);
      } catch {
        body = responseRaw;
      }
      resolve({ status: res.statusCode, headers: res.getHeaders(), body });
      return res;
    };

    let pushed = false;
    (req as any)._read = function () {
      if (!pushed) {
        pushed = true;
        if (payloadString) {
          this.push(Buffer.from(payloadString, "utf8"));
        }
        this.push(null);
      }
    };

    app(req as any, res as any, () => {
      resolve({ status: res.statusCode, headers: res.getHeaders(), body: responseRaw });
    });
  });
}

describe("Phase 5.0.9: Frontend API Readiness & Consistency Tests", () => {
  // --------------------------------------------------------------------------
  // 1. CORS & Preflight Verification
  // --------------------------------------------------------------------------
  describe("1. CORS & Preflight Configuration", () => {
    it("handles preflight OPTIONS requests from frontend origin with credentials and allowed headers", async () => {
      const frontendOrigin = new URL(env.FRONTEND_URL).origin;

      const res = await invokeApp("/api/v1/auth/login", {
        method: "OPTIONS",
        headers: {
          origin: frontendOrigin,
          "access-control-request-method": "POST",
          "access-control-request-headers":
            "content-type, authorization, x-requested-with, x-insightflow-client, x-request-id, accept, cache-control",
        },
      });

      assert.strictEqual(res.status, 204);
      assert.strictEqual(res.headers["access-control-allow-origin"], frontendOrigin);
      assert.strictEqual(res.headers["access-control-allow-credentials"], "true");
      assert.ok(res.headers["access-control-allow-methods"]);
      assert.ok(
        String(res.headers["access-control-allow-methods"]).includes("POST"),
        "Should allow POST"
      );
      assert.ok(
        res.headers["access-control-allow-headers"],
        "Should return allow-headers"
      );
    });

    it("rejects unauthorized cross-origin requests by not returning allow-origin header", async () => {
      const res = await invokeApp("/api/v1/auth/login", {
        method: "OPTIONS",
        headers: {
          origin: "https://malicious-attacker-domain.com",
          "access-control-request-method": "POST",
        },
      });

      assert.strictEqual(
        res.headers["access-control-allow-origin"],
        undefined,
        "Untrusted origin must not be reflected in Access-Control-Allow-Origin"
      );
    });
  });

  // --------------------------------------------------------------------------
  // 2. CSRF Protection Middleware
  // --------------------------------------------------------------------------
  describe("2. Anti-CSRF Middleware", () => {
    it("permits safe HTTP methods without checking origin or custom headers", (t, done) => {
      const req: any = { method: "GET", headers: {} };
      const res: any = {};
      validateCsrfProtection(req, res, (err?: any) => {
        assert.strictEqual(err, undefined);
        done();
      });
    });

    it("rejects state-changing request from untrusted origin", (t, done) => {
      const req: any = {
        method: "POST",
        headers: { origin: "https://evil-site.com" },
      };
      const res: any = {};
      validateCsrfProtection(req, res, (err?: any) => {
        assert.ok(err instanceof AppError);
        assert.strictEqual(err.statusCode, 403);
        assert.ok(err.message.includes("CSRF"));
        done();
      });
    });

    it("permits request from verified frontend origin", (t, done) => {
      const allowedOrigin = new URL(env.FRONTEND_URL).origin;
      const req: any = {
        method: "POST",
        headers: {
          origin: allowedOrigin,
          "content-type": "application/json",
        },
      };
      const res: any = {};
      validateCsrfProtection(req, res, (err?: any) => {
        assert.strictEqual(err, undefined);
        done();
      });
    });

    it("permits request with custom anti-CSRF header X-Requested-With", (t, done) => {
      const req: any = {
        method: "POST",
        headers: {
          "x-requested-with": "XMLHttpRequest",
          "content-type": "application/json",
        },
      };
      const res: any = {};
      validateCsrfProtection(req, res, (err?: any) => {
        assert.strictEqual(err, undefined);
        done();
      });
    });

    it("permits request with custom anti-CSRF header X-InsightFlow-Client", (t, done) => {
      const req: any = {
        method: "POST",
        headers: {
          "x-insightflow-client": "web-frontend/1.0",
          "content-type": "application/json",
        },
      };
      const res: any = {};
      validateCsrfProtection(req, res, (err?: any) => {
        assert.strictEqual(err, undefined);
        done();
      });
    });
  });

  // --------------------------------------------------------------------------
  // 3. Centralized Error Handling & Response Consistency
  // --------------------------------------------------------------------------
  describe("3. Error Handling & Response Envelope", () => {
    it("returns consistent 404 envelope for unknown endpoints", async () => {
      const res = await invokeApp("/api/v1/non-existent-endpoint");

      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.body.success, false);
      assert.strictEqual(typeof res.body.message, "string");
      assert.deepStrictEqual(res.body.errors, []);
    });

    it("returns consistent 400 envelope with field-level errors on malformed JSON body", () => {
      let statusCode = 0;
      let jsonBody: any = null;
      const mockRes: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
          return this;
        },
      };

      const syntaxErr = new SyntaxError("Unexpected token in JSON at position 1");
      (syntaxErr as any).body = "{ broken json ";

      errorHandler(syntaxErr, {} as any, mockRes, () => {});

      assert.strictEqual(statusCode, 400);
      assert.strictEqual(jsonBody.success, false);
      assert.strictEqual(jsonBody.message, "Malformed JSON payload in request body");
      assert.ok(Array.isArray(jsonBody.errors));
      assert.ok(jsonBody.errors.length > 0);
    });

    it("returns 400 with structured validation errors when request schema fails", () => {
      let statusCode = 0;
      let jsonBody: any = null;
      const mockRes: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
          return this;
        },
      };

      const parseResult = registerSchema.safeParse({
        fullName: "",
        email: "not-an-email",
        password: "short",
      });

      assert.strictEqual(parseResult.success, false);
      if (!parseResult.success) {
        errorHandler(parseResult.error, {} as any, mockRes, () => {});

        assert.strictEqual(statusCode, 400);
        assert.strictEqual(jsonBody.success, false);
        assert.strictEqual(jsonBody.message, "Validation failed");
        assert.ok(Array.isArray(jsonBody.errors));
        assert.ok(jsonBody.errors.length >= 3);

        const fields = jsonBody.errors.map((e: any) => e.field);
        assert.ok(fields.includes("fullName"));
        assert.ok(fields.includes("email"));
        assert.ok(fields.includes("password"));
      }
    });

    it("returns 409 with duplicate key error when email conflict occurs", () => {
      let statusCode = 0;
      let jsonBody: any = null;
      const mockRes: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
          return this;
        },
      };

      const duplicateKeyErr = {
        code: 11000,
        keyPattern: { email: 1 },
      };

      errorHandler(duplicateKeyErr, {} as any, mockRes, () => {});

      assert.strictEqual(statusCode, 409);
      assert.strictEqual(jsonBody.success, false);
      assert.strictEqual(jsonBody.message, "Email is already in use");
      assert.strictEqual(jsonBody.errors[0].field, "email");
    });
  });

  // --------------------------------------------------------------------------
  // 4. Authentication & Authorization Contract
  // --------------------------------------------------------------------------
  describe("4. Authentication & Protected Routes", () => {
    it("returns 401 when Authorization header is absent on protected route", async () => {
      const res = await invokeApp("/api/v1/users/me");

      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.body.success, false);
      assert.ok(res.body.message.includes("missing or malformed"));
    });

    it("returns 401 when Authorization header is not Bearer format", async () => {
      const res = await invokeApp("/api/v1/users/me", {
        headers: {
          authorization: "Basic invalidcredentials",
        },
      });

      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.body.success, false);
      assert.ok(res.body.message.includes("missing or malformed"));
    });

    it("supports /api/v1/auth/me alias as an authenticated profile endpoint", async () => {
      const res = await invokeApp("/api/v1/auth/me");

      // Fails with 401 (not 404!), verifying the route exists and is properly protected
      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.body.success, false);
      assert.ok(res.body.message.includes("missing or malformed"));
    });

    it("protects document endpoints with 401", async () => {
      const res = await invokeApp("/api/v1/documents");
      assert.strictEqual(res.status, 401);
    });

    it("protects search endpoint with 401", async () => {
      const res = await invokeApp("/api/v1/search", {
        method: "POST",
        body: { query: "test" },
      });
      assert.strictEqual(res.status, 401);
    });

    it("protects answers endpoint with 401", async () => {
      const res = await invokeApp("/api/v1/answers", {
        method: "POST",
        body: { query: "test" },
      });
      assert.strictEqual(res.status, 401);
    });

    it("protects conversations endpoints with 401", async () => {
      const res = await invokeApp("/api/v1/conversations");
      assert.strictEqual(res.status, 401);
    });
  });

  // --------------------------------------------------------------------------
  // 5. Document Workflow Validation & Contracts
  // --------------------------------------------------------------------------
  describe("5. Document Workflow Contracts", () => {
    it("validates file size limit and throws AppError if exceeded", () => {
      const oversizedBuffer = Buffer.alloc(env.MAX_UPLOAD_SIZE_BYTES + 1024);
      assert.throws(
        () =>
          validateDocumentFile({
            buffer: oversizedBuffer,
            size: oversizedBuffer.length,
            originalname: "big.pdf",
            mimetype: "application/pdf",
          } as any),
        (err: any) => err instanceof AppError && err.statusCode === 400 && err.message.includes("maximum permitted size")
      );
    });

    it("validates file extension and rejects unsupported types", () => {
      const buffer = Buffer.from("dummy content");
      assert.throws(
        () =>
          validateDocumentFile({
            buffer,
            size: buffer.length,
            originalname: "malicious.exe",
            mimetype: "application/octet-stream",
          } as any),
        (err: any) => err instanceof AppError && err.statusCode === 400 && err.message.includes("Unsupported file type")
      );
    });

    it("validates PDF magic header and trailer", () => {
      const corruptPdf = Buffer.from("Not a real PDF file");
      assert.throws(
        () =>
          validateDocumentFile({
            buffer: corruptPdf,
            size: corruptPdf.length,
            originalname: "test.pdf",
            mimetype: "application/pdf",
          } as any),
        (err: any) => err instanceof AppError && err.statusCode === 400 && err.message.includes("PDF specifications")
      );

      const validPdfBuffer = Buffer.concat([
        Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n"),
        Buffer.from("trailer\n<<>>\nstartxref\n100\n%%EOF"),
      ]);
      const validated = validateDocumentFile({
        buffer: validPdfBuffer,
        size: validPdfBuffer.length,
        originalname: "report.pdf",
        mimetype: "application/pdf",
      } as any);

      assert.strictEqual(validated.extension, ".pdf");
      assert.strictEqual(validated.mimeType, "application/pdf");
      assert.strictEqual(validated.originalName, "report.pdf");
    });

    it("sanitizes filenames to prevent directory traversal and strips control characters", () => {
      const traversalName = "../../../etc/passwd.pdf";
      const sanitized = sanitizeFilename(traversalName);
      assert.strictEqual(sanitized, "passwd.pdf");

      const nullByteName = "clean\x00file.docx";
      const sanitized2 = sanitizeFilename(nullByteName);
      assert.strictEqual(sanitized2, "cleanfile.docx");
    });

    it("validates list documents query schema with default parameters", () => {
      const parsed = listDocumentsQuerySchema.parse({});
      assert.strictEqual(parsed.page, 1);
      assert.strictEqual(parsed.limit, 10);
      assert.strictEqual(parsed.sortBy, "createdAt");
      assert.strictEqual(parsed.sortOrder, "desc");
    });
  });

  // --------------------------------------------------------------------------
  // 6. Search & Grounded Answer Validation & Response Contracts
  // --------------------------------------------------------------------------
  describe("6. Search & Grounded Answer Contracts", () => {
    it("validates vector search parameters", () => {
      const valid = semanticSearchSchema.parse({
        query: "What is our Q3 cloud revenue?",
        topK: 10,
        minScore: 0.75,
        mode: "vector",
        rerank: true,
      });

      assert.strictEqual(valid.query, "What is our Q3 cloud revenue?");
      assert.strictEqual(valid.topK, 10);
      assert.strictEqual(valid.minScore, 0.75);
      assert.strictEqual(valid.mode, "vector");
      assert.strictEqual(valid.rerank, true);
    });

    it("strictly rejects minScore when mode is hybrid because RRF operates on ranks", () => {
      assert.throws(
        () =>
          semanticSearchSchema.parse({
            query: "What is our cloud strategy?",
            mode: "hybrid",
            minScore: 0.75,
          }),
        (err: any) =>
          err instanceof ZodError &&
          err.issues.some((i) => i.path.includes("minScore") && i.message.includes("hybrid"))
      );
    });

    it("validates 24-character hex ObjectIds for document filtering", () => {
      assert.throws(
        () =>
          semanticSearchSchema.parse({
            query: "test query",
            documentIds: ["invalid-id-format"],
          }),
        (err: any) => err instanceof ZodError
      );

      const validId = "507f1f77bcf86cd799439011";
      const parsed = semanticSearchSchema.parse({
        query: "test query",
        documentIds: [validId],
      });
      assert.deepStrictEqual(parsed.documentIds, [validId]);
    });

    it("validates grounded answer request schema", () => {
      const parsed = generateAnswerSchema.parse({
        query: "Explain our compliance policy",
        topK: 5,
        mode: "hybrid",
        rerank: true,
      });

      assert.strictEqual(parsed.query, "Explain our compliance policy");
      assert.strictEqual(parsed.topK, 5);
      assert.strictEqual(parsed.mode, "hybrid");
      assert.strictEqual(parsed.rerank, true);
    });
  });

  // --------------------------------------------------------------------------
  // 7. Conversation & Messages Lifecycle Contracts
  // --------------------------------------------------------------------------
  describe("7. Conversation & Message Lifecycle Contracts", () => {
    it("validates conversation creation schema", () => {
      const validId = "507f1f77bcf86cd799439011";
      const parsed = createConversationSchema.parse({
        title: "Product Roadmap Discussion",
        description: "Discussion of Q4 roadmap items",
        documentIds: [validId],
      });

      assert.strictEqual(parsed.title, "Product Roadmap Discussion");
      assert.strictEqual(parsed.description, "Discussion of Q4 roadmap items");
      assert.deepStrictEqual(parsed.documentIds, [validId]);
    });

    it("rejects conversation update when no fields are supplied", () => {
      assert.throws(
        () => updateConversationSchema.parse({}),
        (err: any) =>
          err instanceof ZodError &&
          err.issues.some((i) => i.message.includes("At least one field"))
      );
    });

    it("validates post message schema with requestId for idempotency", () => {
      const parsed = postMessageSchema.parse({
        content: "What were the key takeaways from the meeting?",
        requestId: "req-abc-12345",
        topK: 5,
      });

      assert.strictEqual(parsed.content, "What were the key takeaways from the meeting?");
      assert.strictEqual(parsed.requestId, "req-abc-12345");
      assert.strictEqual(parsed.topK, 5);
    });

    it("serializes conversation safely without leaking internal lock fields", () => {
      const mockDoc: any = {
        _id: { toString: () => "650000000000000000000001" },
        title: "Test Conversation",
        description: "Test Desc",
        documentIds: [{ toString: () => "650000000000000000000002" }],
        status: "active",
        messageCount: 5,
        lastMessageAt: new Date("2026-11-28T10:00:00Z"),
        createdAt: new Date("2026-11-28T09:00:00Z"),
        updatedAt: new Date("2026-11-28T10:00:00Z"),
        activeTurn: {
          lockedAt: new Date(),
          lockedBy: "internal-secret-token",
          expiresAt: new Date(),
        },
      };

      const safe = toSafeConversation(mockDoc);
      assert.strictEqual(safe.id, "650000000000000000000001");
      assert.strictEqual(safe.title, "Test Conversation");
      assert.deepStrictEqual(safe.documentIds, ["650000000000000000000002"]);
      assert.strictEqual((safe as any).activeTurn, undefined, "Must NOT leak activeTurn or lock tokens");
      assert.strictEqual((safe as any).userId, undefined, "Must NOT leak userId");
    });

    it("serializes messages safely with citations and attachments", () => {
      const mockMessage: any = {
        _id: { toString: () => "650000000000000000000010" },
        conversationId: { toString: () => "650000000000000000000001" },
        role: "assistant",
        sequence: 2,
        requestId: "req-1",
        content: "Based on our records, revenue was $10M [S1].",
        citations: [
          {
            sourceId: "S1",
            documentId: { toString: () => "650000000000000000000002" },
            chunkId: { toString: () => "650000000000000000000003" },
            documentName: "financials.pdf",
            snippet: "Revenue was $10M for the third quarter.",
            pageStart: 4,
            pageEnd: 4,
            content: "Revenue was $10M for the third quarter.",
          },
        ],
        attachments: [],
        status: "completed",
        createdAt: new Date("2026-11-28T10:01:00Z"),
        updatedAt: new Date("2026-11-28T10:01:00Z"),
      };

      const safe = toSafeMessage(mockMessage);
      assert.strictEqual(safe.id, "650000000000000000000010");
      assert.strictEqual(safe.conversationId, "650000000000000000000001");
      assert.strictEqual(safe.citations.length, 1);
      assert.strictEqual(safe.citations[0].sourceId, "S1");
      assert.strictEqual(safe.citations[0].documentId, "650000000000000000000002");
      assert.strictEqual(safe.citations[0].chunkId, "650000000000000000000003");
      assert.strictEqual(safe.citations[0].pageStart, 4);
    });
  });

  // --------------------------------------------------------------------------
  // 8. Server-Sent Events (SSE) Streaming Protocol
  // --------------------------------------------------------------------------
  describe("8. SSE Streaming Protocol & Header Verification", () => {
    it("sets correct W3C EventSource streaming headers on initialization", () => {
      const headers: Record<string, string> = {};
      let statusCode = 0;

      const mockRes: any = {
        headersSent: false,
        status(code: number) {
          statusCode = code;
          return this;
        },
        setHeader(name: string, value: string) {
          headers[name.toLowerCase()] = value;
          return this;
        },
        on() {},
        removeListener() {},
      };

      const sseWriter = new SSEWriter(mockRes);
      sseWriter.init();

      assert.strictEqual(statusCode, 200);
      assert.strictEqual(headers["content-type"], "text/event-stream; charset=utf-8");
      assert.strictEqual(headers["cache-control"], "no-cache, no-transform");
      assert.strictEqual(headers["connection"], "keep-alive");
      assert.strictEqual(headers["x-accel-buffering"], "no");
    });

    it("formats SSE events conforming to the EventSource specification", () => {
      let writtenData = "";
      const mockRes: any = {
        headersSent: true,
        writableEnded: false,
        destroyed: false,
        write(chunk: string) {
          writtenData += chunk;
          return true;
        },
        on() {},
        removeListener() {},
      };

      const sseWriter = new SSEWriter(mockRes);

      // 1. start event
      sseWriter.writeStart({
        conversationId: "conv-1",
        userMessageId: "msg-1",
        assistantMessageId: "msg-2",
      });

      assert.ok(writtenData.includes("event: start\n"));
      assert.ok(writtenData.includes('"conversationId":"conv-1"'));

      writtenData = "";

      // 2. delta event
      sseWriter.writeDelta("Hello world");
      assert.ok(writtenData.includes("event: delta\n"));
      assert.ok(writtenData.includes('"delta":"Hello world"'));

      writtenData = "";

      // 3. citation event
      sseWriter.writeCitation({
        sourceId: "S1",
        documentId: "doc-1",
        documentName: "doc.pdf",
        chunkId: "chunk-1",
        snippet: "Evidence snippet",
      });
      assert.ok(writtenData.includes("event: citation\n"));
      assert.ok(writtenData.includes('"sourceId":"S1"'));

      writtenData = "";

      // 4. completed event
      sseWriter.writeCompleted({
        assistantMessageId: "msg-2",
        content: "Final answer content",
        citations: [],
        insufficientEvidence: false,
      });
      assert.ok(writtenData.includes("event: completed\n"));
      assert.ok(writtenData.includes('"content":"Final answer content"'));

      writtenData = "";

      // 5. error event
      sseWriter.writeError({
        code: "RATE_LIMIT_EXCEEDED",
        message: "Too many requests",
        retryable: true,
      });
      assert.ok(writtenData.includes("event: error\n"));
      assert.ok(writtenData.includes('"code":"RATE_LIMIT_EXCEEDED"'));
    });
  });
});
