import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { SSEWriter } from "../src/modules/rag/sse/sse-writer.js";
import type { Response } from "express";

// Test mock for Express Response
class MockExpressResponse extends EventEmitter {
  public statusCode = 200;
  public headers: Record<string, string> = {};
  public headersSent = false;
  public writableEnded = false;
  public destroyed = false;
  public writtenChunks: string[] = [];

  public status(code: number): this {
    this.statusCode = code;
    return this;
  }

  public setHeader(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value;
    return this;
  }

  public getHeader(name: string): string | undefined {
    return this.headers[name.toLowerCase()];
  }

  public flushHeaders(): void {
    this.headersSent = true;
  }

  public write(chunk: string): boolean {
    if (this.writableEnded || this.destroyed) {
      throw new Error("Cannot write to closed response");
    }
    this.writtenChunks.push(chunk);
    return true;
  }

  public flush(): void {
    // No-op flush simulation
  }

  public end(): void {
    this.writableEnded = true;
    this.emit("finish");
    this.emit("close");
  }

  public destroy(): void {
    this.destroyed = true;
    this.emit("close");
  }
}

describe("Phase 4.8: SSE Protocol & Writer Unit Tests", () => {
  describe("1. Response Headers & Initialization", () => {
    test("sets mandatory SSE, caching, keep-alive, and buffering headers", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      writer.init();

      assert.strictEqual(mockRes.statusCode, 200);
      assert.strictEqual(mockRes.headersSent, true);
      assert.strictEqual(
        mockRes.getHeader("Content-Type"),
        "text/event-stream; charset=utf-8"
      );
      assert.strictEqual(
        mockRes.getHeader("Cache-Control"),
        "no-cache, no-transform"
      );
      assert.strictEqual(mockRes.getHeader("Connection"), "keep-alive");
      assert.strictEqual(mockRes.getHeader("X-Accel-Buffering"), "no");
    });

    test("does not overwrite headers if already sent", () => {
      const mockRes = new MockExpressResponse();
      mockRes.headersSent = true;
      const writer = new SSEWriter(mockRes as unknown as Response);

      writer.init();
      assert.strictEqual(mockRes.getHeader("Content-Type"), undefined);
    });
  });

  describe("2. Event Framing & JSON Serialization", () => {
    test("correctly frames SSE event with sequential ID, event name, JSON data, and double newline", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      const written = writer.writeEvent("start", {
        conversationId: "conv-123",
        requestId: "req-456",
      });

      assert.strictEqual(written, true);
      assert.strictEqual(mockRes.writtenChunks.length, 1);

      const eventText = mockRes.writtenChunks[0];
      assert.ok(
        eventText.startsWith("id: 1\nevent: start\ndata: "),
        "Event must start with id, event, and data"
      );
      assert.ok(
        eventText.endsWith("\n\n"),
        "Event must end with double newline terminator"
      );

      const dataLine = eventText.split("\n")[2];
      const jsonStr = dataLine.replace(/^data:\s*/, "");
      const parsed = JSON.parse(jsonStr);
      assert.strictEqual(parsed.conversationId, "conv-123");
      assert.strictEqual(parsed.requestId, "req-456");
    });

    test("increments event ID monotonically across multiple events", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      writer.writeStart({
        conversationId: "c1",
        userMessageId: "u1",
      });
      writer.writeDelta("Hello ");
      writer.writeDelta("world!");

      assert.strictEqual(mockRes.writtenChunks.length, 3);
      assert.ok(mockRes.writtenChunks[0].includes("id: 1\nevent: start"));
      assert.ok(mockRes.writtenChunks[1].includes("id: 2\nevent: delta"));
      assert.ok(mockRes.writtenChunks[2].includes("id: 3\nevent: delta"));
    });
  });

  describe("3. Event Protocol Types & Payload Formatting", () => {
    test("writes start event payload", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      writer.writeStart({
        requestId: "req-1",
        conversationId: "conv-1",
        userMessageId: "msg-user-1",
        assistantMessageId: "msg-asst-1",
      });

      const chunk = mockRes.writtenChunks[0];
      assert.ok(chunk.includes("event: start"));
      const data = JSON.parse(chunk.split("\n")[2].replace("data: ", ""));
      assert.strictEqual(data.requestId, "req-1");
      assert.strictEqual(data.conversationId, "conv-1");
      assert.strictEqual(data.userMessageId, "msg-user-1");
      assert.strictEqual(data.assistantMessageId, "msg-asst-1");
    });

    test("writes metadata event payload", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      writer.writeMetadata({
        rewrittenQuery: "What is term length?",
        rewriteApplied: true,
        insufficientEvidence: false,
        retrieval: {
          retrievedChunks: 5,
          usedChunks: 3,
        },
      });

      const chunk = mockRes.writtenChunks[0];
      assert.ok(chunk.includes("event: metadata"));
      const data = JSON.parse(chunk.split("\n")[2].replace("data: ", ""));
      assert.strictEqual(data.rewrittenQuery, "What is term length?");
      assert.strictEqual(data.rewriteApplied, true);
      assert.strictEqual(data.insufficientEvidence, false);
      assert.strictEqual(data.retrieval.retrievedChunks, 5);
      assert.strictEqual(data.retrieval.usedChunks, 3);
    });

    test("writes verified citation event payload", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      writer.writeCitation({
        sourceId: "S1",
        documentId: "doc-1",
        documentName: "Contract.pdf",
        chunkId: "chk-1",
        snippet: "Term is 30 days.",
        pageStart: 2,
        pageEnd: 2,
      });

      const chunk = mockRes.writtenChunks[0];
      assert.ok(chunk.includes("event: citation"));
      const data = JSON.parse(chunk.split("\n")[2].replace("data: ", ""));
      assert.strictEqual(data.citation.sourceId, "S1");
      assert.strictEqual(data.citation.documentName, "Contract.pdf");
      assert.strictEqual(data.citation.snippet, "Term is 30 days.");
    });

    test("writes completed event payload with final metadata", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      writer.writeCompleted({
        assistantMessageId: "asst-msg-1",
        content: "Complete grounded answer.",
        citations: [
          {
            sourceId: "S1",
            documentId: "d1",
            documentName: "Doc",
            chunkId: "c1",
            snippet: "Snip",
          },
        ],
        insufficientEvidence: false,
        model: "gpt-4o-mini",
        tokenUsage: { totalTokens: 120 },
        processingTime: 450,
      });

      const chunk = mockRes.writtenChunks[0];
      assert.ok(chunk.includes("event: completed"));
      const data = JSON.parse(chunk.split("\n")[2].replace("data: ", ""));
      assert.strictEqual(data.assistantMessageId, "asst-msg-1");
      assert.strictEqual(data.content, "Complete grounded answer.");
      assert.strictEqual(data.citations.length, 1);
      assert.strictEqual(data.model, "gpt-4o-mini");
      assert.strictEqual(data.processingTime, 450);
    });

    test("writes error event payload with application error code and safe message", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      writer.writeError({
        code: "RATE_LIMIT_EXCEEDED",
        message: "LLM rate limit reached. Please wait a moment.",
        retryable: true,
      });

      const chunk = mockRes.writtenChunks[0];
      assert.ok(chunk.includes("event: error"));
      const data = JSON.parse(chunk.split("\n")[2].replace("data: ", ""));
      assert.strictEqual(data.code, "RATE_LIMIT_EXCEEDED");
      assert.strictEqual(data.retryable, true);
    });

    test("writes periodic keep-alive heartbeat events", async () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response, {
        heartbeatIntervalMs: 25,
      });

      const hb = writer.startHeartbeat();
      await new Promise((resolve) => setTimeout(resolve, 80));
      await hb.stop();

      const heartbeatChunks = mockRes.writtenChunks.filter((c) =>
        c.includes("event: heartbeat")
      );
      assert.ok(
        heartbeatChunks.length >= 2,
        `Expected at least 2 heartbeats, received ${heartbeatChunks.length}`
      );
    });
  });

  describe("4. Lifecycle & Disconnect Isolation", () => {
    test("stops writing events after response is closed", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      const write1 = writer.writeDelta("First delta");
      assert.strictEqual(write1, true);

      writer.close();
      assert.strictEqual(mockRes.writableEnded, true);
      assert.strictEqual(writer.closed, true);

      const write2 = writer.writeDelta("Second delta after close");
      assert.strictEqual(write2, false);
      assert.strictEqual(mockRes.writtenChunks.length, 1);
    });

    test("stops writing events when client destroys socket", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      mockRes.destroy();
      assert.strictEqual(writer.closed, true);

      const writeResult = writer.writeDelta("Attempted write after client disconnect");
      assert.strictEqual(writeResult, false);
      assert.strictEqual(mockRes.writtenChunks.length, 0);
    });

    test("distinguishes normal completion (res.end) from premature close: onPrematureClose is NOT triggered", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      let prematureFired = false;
      writer.onPrematureClose(() => {
        prematureFired = true;
      });

      writer.writeStart({
        conversationId: "c1",
        userMessageId: "u1",
      });
      writer.writeDelta("Normal answer chunk");
      writer.writeCompleted({
        assistantMessageId: "a1",
        content: "Normal answer chunk",
        citations: [],
        insufficientEvidence: false,
      });

      // Normal closure calls res.end() setting writableEnded = true
      writer.close();

      assert.strictEqual(writer.closed, true);
      assert.strictEqual(writer.prematurelyClosed, false);
      assert.strictEqual(
        prematureFired,
        false,
        "Normal completion must not trigger premature close"
      );
    });

    test("triggers onPrematureClose when socket closes prematurely while res.writableEnded is false", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      let prematureFired = false;
      writer.onPrematureClose(() => {
        prematureFired = true;
      });

      writer.writeStart({
        conversationId: "c1",
        userMessageId: "u1",
      });

      // Client socket prematurely destroyed before res.end()
      mockRes.destroy();

      assert.strictEqual(writer.closed, true);
      assert.strictEqual(writer.prematurelyClosed, true);
      assert.strictEqual(
        prematureFired,
        true,
        "Premature client disconnect must trigger premature close handler"
      );
    });

    test("onPrematureClose unsubscribe cleanly removes the handler", () => {
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      let prematureFired = false;
      const unsubscribe = writer.onPrematureClose(() => {
        prematureFired = true;
      });

      // Unsubscribe before disconnect
      unsubscribe();

      mockRes.destroy();

      assert.strictEqual(writer.closed, true);
      assert.strictEqual(writer.prematurelyClosed, true);
      assert.strictEqual(
        prematureFired,
        false,
        "Unsubscribed handler must not be invoked on disconnect"
      );
    });

    test("request body finish/close has zero impact on SSEWriter streaming lifecycle", () => {
      const mockReq = new EventEmitter();
      const mockRes = new MockExpressResponse();
      const writer = new SSEWriter(mockRes as unknown as Response);

      let prematureFired = false;
      writer.onPrematureClose(() => {
        prematureFired = true;
      });

      // Simulating Express/Node.js incoming request body completion:
      // req emits 'close' after reading body
      mockReq.emit("close");

      // Verify writer is unaffected and can continue streaming
      const writeSuccess = writer.writeDelta("Delta after POST body completion");
      assert.strictEqual(writeSuccess, true);
      assert.strictEqual(writer.closed, false);
      assert.strictEqual(prematureFired, false);

      // Normal close finishes cleanly
      writer.close();
      assert.strictEqual(writer.closed, true);
      assert.strictEqual(prematureFired, false);
    });
  });
});
