import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { Types } from "mongoose";
import app from "../src/app.js";
import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";
import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { Conversation } from "../src/modules/conversations/conversation.model.js";
import { Message } from "../src/modules/messages/message.model.js";
import { ChunkGeneration } from "../src/modules/document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../src/modules/document-chunks/chunk-generation.types.js";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";
import { EmbeddingGeneration } from "../src/modules/embeddings/embedding-generation.model.js";
import { EmbeddingGenerationStatus } from "../src/modules/embeddings/embedding-generation.types.js";
import {
  getDefaultEmbeddingProfile,
  sanitizeProfileKey,
} from "../src/modules/embeddings/embedding-profile.js";
import {
  ProcessingStatus,
  StorageProvider,
} from "../src/modules/documents/document.constants.js";
import { ConversationStatus } from "../src/modules/conversations/conversation.constants.js";
import { MessageRole, MessageStatus } from "../src/modules/messages/message.constants.js";
import { UserRole } from "../src/modules/users/user.constants.js";
import { generateAccessToken } from "../src/utils/jwt.util.js";
import { atlasVectorSearchService } from "../src/modules/search/vector-search.service.js";
import {
  registerLLMProvider,
  resetLLMProviders,
} from "../src/modules/rag/llm/llm-provider.factory.js";
import { MockLLMProvider } from "../src/modules/rag/llm/mock-llm.provider.js";
import { conversationRAGService } from "../src/modules/rag/conversation-rag.service.js";

interface ParsedSSEEvent {
  id?: string;
  event: string;
  data: any;
}

function parseSSEEvents(rawText: string): ParsedSSEEvent[] {
  const events: ParsedSSEEvent[] = [];
  const blocks = rawText.split("\n\n");
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const lines = trimmed.split("\n");
    let id: string | undefined;
    let event = "message";
    let dataStr = "";
    for (const line of lines) {
      if (line.startsWith("id:")) {
        id = line.replace(/^id:\s*/, "").trim();
      } else if (line.startsWith("event:")) {
        event = line.replace(/^event:\s*/, "").trim();
      } else if (line.startsWith("data:")) {
        dataStr = line.replace(/^data:\s*/, "").trim();
      }
    }
    let data: any = dataStr;
    try {
      data = JSON.parse(dataStr);
    } catch {
      // Keep as string
    }
    events.push({ id, event, data });
  }
  return events;
}

describe("Phase 4.8: Real-Time Streaming RAG Responses Using Server-Sent Events", () => {
  const testEmailA = "streaming-rag-user-a@insightflow.io";
  const testEmailB = "streaming-rag-user-b@insightflow.io";

  let userA: any;
  let userB: any;
  let tokenA: string;
  let tokenB: string;

  let docA: any;
  let docB: any;
  let chunkGenIdA: string;
  let embGenIdA: string;
  let chunkAId: Types.ObjectId;
  let chunkA2Id: Types.ObjectId;

  let mockLLM: MockLLMProvider;
  let mockVectorSearchResults: any[];
  const profile = getDefaultEmbeddingProfile();
  const profileKey = sanitizeProfileKey(profile.profileId);

  before(async () => {
    await connectTestDb();
    await cleanupTestData(testEmailA);
    await cleanupTestData(testEmailB);

    userA = await User.create({
      email: testEmailA,
      passwordHash: "pass_a",
      fullName: "Streaming User A",
      role: UserRole.USER,
      tokenVersion: 0,
    });

    userB = await User.create({
      email: testEmailB,
      passwordHash: "pass_b",
      fullName: "Streaming User B",
      role: UserRole.USER,
      tokenVersion: 0,
    });

    tokenA = generateAccessToken({
      sub: userA._id.toString(),
      email: userA.email,
      role: userA.role,
      sessionId: new Types.ObjectId().toString(),
      tokenVersion: userA.tokenVersion,
    });

    tokenB = generateAccessToken({
      sub: userB._id.toString(),
      email: userB.email,
      role: userB.role,
      sessionId: new Types.ObjectId().toString(),
      tokenVersion: userB.tokenVersion,
    });

    chunkGenIdA = `chunk-gen-stream-${Date.now()}`;
    embGenIdA = `emb-gen-stream-${Date.now()}`;

    docA = await DocumentModel.create({
      userId: userA._id,
      originalName: "vendor-contract.pdf",
      displayName: "Vendor Service Contract",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 4500,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "contract-key",
      storagePath: "contract-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGenIdA,
      activeEmbeddingGenerations: {
        [profileKey]: embGenIdA,
      },
    });

    docB = await DocumentModel.create({
      userId: userB._id,
      originalName: "user-b-doc.pdf",
      displayName: "User B Doc",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 4000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "b-key",
      storagePath: "b-path",
      processingStatus: ProcessingStatus.COMPLETED,
    });

    await ChunkGeneration.create({
      generationId: chunkGenIdA,
      documentId: docA._id,
      userId: userA._id,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 2,
      stagedChunkCount: 2,
      isMigration: false,
    });

    chunkAId = new Types.ObjectId();
    chunkA2Id = new Types.ObjectId();

    await DocumentChunk.create([
      {
        _id: chunkAId,
        documentId: docA._id,
        userId: userA._id,
        generationId: chunkGenIdA,
        chunkIndex: 0,
        content:
          "Section 8. Termination. Either party may terminate this agreement upon 30 days written notice.",
        pageStart: 5,
        pageEnd: 5,
        tokenCount: 20,
        metadata: {
          section: "Section 8",
          heading: "Termination",
        },
      },
      {
        _id: chunkA2Id,
        documentId: docA._id,
        userId: userA._id,
        generationId: chunkGenIdA,
        chunkIndex: 1,
        content:
          "Section 8.1. Automatic Renewal. If notice is not provided, the agreement automatically renews for 1 year.",
        pageStart: 5,
        pageEnd: 6,
        tokenCount: 25,
        metadata: {
          section: "Section 8.1",
          heading: "Automatic Renewal",
        },
      },
    ]);

    await EmbeddingGeneration.create({
      embeddingGenerationId: embGenIdA,
      userId: userA._id,
      documentId: docA._id,
      chunkGenerationId: chunkGenIdA,
      extractionId: new Types.ObjectId(),
      extractionVersion: 1,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: 1536,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: 2,
      jobId: new Types.ObjectId(),
    });

    mockLLM = new MockLLMProvider();
    registerLLMProvider("mock", mockLLM);
    registerLLMProvider("openai", mockLLM);

    mockVectorSearchResults = [
      {
        _id: new Types.ObjectId(),
        documentId: docA._id,
        chunkId: chunkAId,
        chunkIndex: 0,
        chunkGenerationId: chunkGenIdA,
        embeddingGenerationId: embGenIdA,
        embeddingProfileId: profile.profileId,
        score: 0.94,
        chunkDoc: {
          content:
            "Section 8. Termination. Either party may terminate this agreement upon 30 days written notice.",
          pageStart: 5,
          pageEnd: 5,
          metadata: {
            section: "Section 8",
            heading: "Termination",
          },
        },
        doc: {
          displayName: "Vendor Service Contract",
          originalName: "vendor-contract.pdf",
          isDeleted: false,
        },
      },
      {
        _id: new Types.ObjectId(),
        documentId: docA._id,
        chunkId: chunkA2Id,
        chunkIndex: 1,
        chunkGenerationId: chunkGenIdA,
        embeddingGenerationId: embGenIdA,
        embeddingProfileId: profile.profileId,
        score: 0.89,
        chunkDoc: {
          content:
            "Section 8.1. Automatic Renewal. If notice is not provided, the agreement automatically renews for 1 year.",
          pageStart: 5,
          pageEnd: 6,
          metadata: {
            section: "Section 8.1",
            heading: "Automatic Renewal",
          },
        },
        doc: {
          displayName: "Vendor Service Contract",
          originalName: "vendor-contract.pdf",
          isDeleted: false,
        },
      },
    ];

    atlasVectorSearchService.executeVectorSearch = async (options: any) => {
      if (options?.minScore && options.minScore > 0.99) {
        return [];
      }
      return mockVectorSearchResults;
    };
  });

  after(async () => {
    resetLLMProviders();
    await cleanupTestData(testEmailA);
    await cleanupTestData(testEmailB);
    await disconnectTestDb();
  });

  beforeEach(() => {
    resetLLMProviders();
    mockLLM = new MockLLMProvider();
    registerLLMProvider("openai", mockLLM);
    registerLLMProvider("mock", mockLLM);
  });

  describe("1. Preflight Validation & Security", () => {
    test("1. Rejects unauthenticated streaming request with HTTP 401 JSON before headers sent", async () => {
      const dummyId = new Types.ObjectId().toString();
      const res = await request(app)
        .post(`/api/v1/conversations/${dummyId}/messages/stream`)
        .send({ content: "Hello streaming" });

      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.headers["content-type"].includes("application/json"), true);
      assert.strictEqual(res.body.success, false);
    });

    test("2. Rejects streaming request with empty content with HTTP 400 JSON before headers sent", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Test Conv",
        status: ConversationStatus.ACTIVE,
      });

      const res = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ content: "   " });

      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.headers["content-type"].includes("application/json"), true);
      assert.strictEqual(res.body.success, false);
    });

    test("3. Cross-user isolation: User B accessing User A's conversation stream returns HTTP 404 JSON", async () => {
      const convA = await Conversation.create({
        userId: userA._id,
        title: "User A Conversation",
        status: ConversationStatus.ACTIVE,
      });

      const res = await request(app)
        .post(`/api/v1/conversations/${convA._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenB}`)
        .send({ content: "Unauthorized access" });

      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.headers["content-type"].includes("application/json"), true);
      assert.strictEqual(res.body.success, false);
    });
  });

  describe("2. End-to-End Streaming Conversation Turns", () => {
    test("4. Turn 1: Successfully streams initial grounded answer, emits valid SSE headers, full event sequence, and persists user & assistant messages in DB", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Streaming MSA Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      const res = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "What are the termination requirements under the agreement?",
          requestId: "req-stream-t1",
        });

      assert.strictEqual(res.status, 200);
      assert.ok(res.headers["content-type"].includes("text/event-stream"));
      assert.ok(res.headers["cache-control"].includes("no-cache"));
      assert.ok(res.headers["cache-control"].includes("no-transform"));
      assert.ok(res.headers["connection"].includes("keep-alive"));
      assert.strictEqual(res.headers["x-accel-buffering"], "no");

      const events = parseSSEEvents(res.text);
      assert.ok(events.length >= 4, `Expected at least 4 events, got ${events.length}`);

      // Verify event sequence: start -> metadata -> delta* -> citation* -> completed
      assert.strictEqual(events[0].event, "start");
      assert.strictEqual(events[0].data.requestId, "req-stream-t1");
      assert.strictEqual(events[0].data.conversationId, conv._id.toString());
      assert.ok(events[0].data.userMessageId);

      assert.strictEqual(events[1].event, "metadata");
      assert.strictEqual(events[1].data.insufficientEvidence, false);
      assert.ok(events[1].data.retrieval.retrievedChunks > 0);

      const deltaEvents = events.filter((e) => e.event === "delta");
      assert.ok(deltaEvents.length > 0, "Must have streamed delta events");
      const streamedText = deltaEvents.map((e) => e.data.delta).join("");

      const citationEvents = events.filter((e) => e.event === "citation");
      assert.ok(citationEvents.length > 0, "Must have citation events");
      assert.strictEqual(citationEvents[0].data.citation.sourceId, "S1");
      assert.strictEqual(
        citationEvents[0].data.citation.documentName,
        "Vendor Service Contract"
      );

      const completedEvent = events.find((e) => e.event === "completed");
      assert.ok(completedEvent, "Must have completed event");
      assert.strictEqual(completedEvent.data.content, streamedText);
      assert.strictEqual(completedEvent.data.insufficientEvidence, false);
      assert.ok(completedEvent.data.citations.length > 0);

      // Verify database persistence
      const userMsg = await Message.findOne({
        conversationId: conv._id,
        sequence: 1,
      });
      assert.ok(userMsg);
      assert.strictEqual(userMsg.role, MessageRole.USER);
      assert.strictEqual(userMsg.requestId, "req-stream-t1");
      assert.strictEqual(userMsg.status, MessageStatus.COMPLETED);

      const asstMsg = await Message.findOne({
        conversationId: conv._id,
        sequence: 2,
      });
      assert.ok(asstMsg);
      assert.strictEqual(asstMsg.role, MessageRole.ASSISTANT);
      assert.strictEqual(asstMsg.status, MessageStatus.COMPLETED);
      assert.strictEqual(asstMsg.content, streamedText);
      assert.ok(asstMsg.citations.length > 0);
      assert.strictEqual((asstMsg.metadata as any)?.requestId, "req-stream-t1");

      const updatedConv = await Conversation.findById(conv._id);
      assert.strictEqual(updatedConv?.messageCount, 2);
    });

    test("5. Turn 2: Follow-up contextual question triggers query rewriting, resolves prior context, and retains document scope across turns", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Multi-turn Streaming Conv",
        documentIds: [docA._id],
        messageCount: 2,
        status: ConversationStatus.ACTIVE,
      });

      await Message.create([
        {
          conversationId: conv._id,
          userId: userA._id,
          role: MessageRole.USER,
          content: "Tell me about Section 8 termination clause.",
          sequence: 1,
          status: MessageStatus.COMPLETED,
        },
        {
          conversationId: conv._id,
          userId: userA._id,
          role: MessageRole.ASSISTANT,
          content: "Section 8 requires 30 days written notice to terminate.",
          sequence: 2,
          status: MessageStatus.COMPLETED,
          citations: [],
        },
      ]);

      const res = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "What happens if both parties fail to provide that notice?",
          requestId: "req-stream-t2",
        });

      assert.strictEqual(res.status, 200);
      const events = parseSSEEvents(res.text);

      const metadataEvent = events.find((e) => e.event === "metadata");
      assert.ok(metadataEvent);
      assert.strictEqual(metadataEvent.data.rewriteApplied, true);
      assert.ok(
        metadataEvent.data.rewrittenQuery.toLowerCase().includes("notice") ||
          metadataEvent.data.rewrittenQuery.toLowerCase().includes("termination")
      );

      // Verify sequence 3 (user) and sequence 4 (assistant) allocated
      const userMsg2 = await Message.findOne({
        conversationId: conv._id,
        sequence: 3,
      });
      assert.ok(userMsg2);
      assert.strictEqual(userMsg2.role, MessageRole.USER);

      const asstMsg2 = await Message.findOne({
        conversationId: conv._id,
        sequence: 4,
      });
      assert.ok(asstMsg2);
      assert.strictEqual(asstMsg2.role, MessageRole.ASSISTANT);
      assert.strictEqual(asstMsg2.status, MessageStatus.COMPLETED);
    });

    test("6. Request-level document scope override validates ownership and overrides conversation scope for the streamed turn", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Scope Override Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      // User A attempting to override with User B's document must fail before stream starts
      const resUnauthDoc = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "Query with unauthorized doc override",
          documentIds: [docB._id.toString()],
        });

      assert.strictEqual(resUnauthDoc.status, 404);
      assert.strictEqual(resUnauthDoc.headers["content-type"].includes("application/json"), true);

      // Valid override with own document
      const resValidDoc = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "Query with valid doc override",
          documentIds: [docA._id.toString()],
        });

      assert.strictEqual(resValidDoc.status, 200);
      const events = parseSSEEvents(resValidDoc.text);
      assert.strictEqual(events[0].event, "start");
    });

    test("7. Early Insufficient Evidence gate returns honest response and persists assistant message without calling LLM provider", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Insufficient Evidence Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      mockLLM.recordedCalls = [];

      // Pass minScore 0.999 which vector search mock returns [] for
      const res = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "Obscure information not present in any contract",
          minScore: 0.999,
        });

      assert.strictEqual(res.status, 200);
      const events = parseSSEEvents(res.text);

      const metadataEvent = events.find((e) => e.event === "metadata");
      assert.ok(metadataEvent);
      assert.strictEqual(metadataEvent.data.insufficientEvidence, true);
      assert.strictEqual(metadataEvent.data.retrieval.retrievedChunks, 0);

      const completedEvent = events.find((e) => e.event === "completed");
      assert.ok(completedEvent);
      assert.strictEqual(completedEvent.data.insufficientEvidence, true);
      assert.deepStrictEqual(completedEvent.data.citations, []);

      // LLM was not called for generation!
      const answerCalls = mockLLM.recordedCalls.filter(
        (c) => !c.systemPrompt.includes("query rewriting")
      );
      assert.strictEqual(answerCalls.length, 0);

      // Assistant message is persisted with insufficientEvidence: true
      const asstMsg = await Message.findOne({
        conversationId: conv._id,
        role: MessageRole.ASSISTANT,
      });
      assert.ok(asstMsg);
      assert.strictEqual(asstMsg.status, MessageStatus.COMPLETED);
      assert.strictEqual((asstMsg.metadata as any)?.insufficientEvidence, true);
    });
  });

  describe("3. Citation and Grounding Safety", () => {
    test("8. Strict Citation Validation: rejects unverified model citation, emits error event with CITATION_VALIDATION_FAILED, and persists failed assistant message", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Citation Error Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      // Model cites unknown source S99
      mockLLM.configure({
        fixedResponse: {
          answer: "Hallucinated answer from unknown source [S99].",
          citations: ["S99"],
          insufficientEvidence: false,
        },
      });

      const res = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "What are the rules?",
          requestId: "req-citation-fail-1",
        });

      assert.strictEqual(res.status, 200);
      const events = parseSSEEvents(res.text);

      const errorEvent = events.find((e) => e.event === "error");
      assert.ok(errorEvent, "Must emit error event when citation validation fails");
      assert.strictEqual(errorEvent.data.code, "CITATION_VALIDATION_FAILED");
      assert.strictEqual(errorEvent.data.retryable, false);

      // Verify no completed event was emitted
      const completedEvent = events.find((e) => e.event === "completed");
      assert.strictEqual(completedEvent, undefined);

      // User message is preserved, failed assistant record is stored
      const userMsg = await Message.findOne({
        conversationId: conv._id,
        sequence: 1,
      });
      assert.ok(userMsg);
      assert.strictEqual(userMsg.role, MessageRole.USER);

      const asstMsg = await Message.findOne({
        conversationId: conv._id,
        sequence: 2,
      });
      assert.ok(asstMsg);
      assert.strictEqual(asstMsg.role, MessageRole.ASSISTANT);
      assert.strictEqual(asstMsg.status, MessageStatus.FAILED);
      assert.ok(
        String((asstMsg.metadata as any)?.error).includes(
          "unknown or unsupplied source"
        )
      );
    });
  });

  describe("4. Provider Reliability & Error Propagation", () => {
    test("9. Classifies LLM rate limit as RATE_LIMIT_EXCEEDED error event and persists failed assistant status", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Rate Limit Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      mockLLM.configure({ failWithRateLimit: true });

      const res = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "Explain termination",
          requestId: "req-ratelimit-1",
        });

      assert.strictEqual(res.status, 200);
      const events = parseSSEEvents(res.text);

      const errorEvent = events.find((e) => e.event === "error");
      assert.ok(errorEvent);
      assert.strictEqual(errorEvent.data.code, "RATE_LIMIT_EXCEEDED");
      assert.strictEqual(errorEvent.data.retryable, true);

      // User message is preserved
      const userMsg = await Message.findOne({
        conversationId: conv._id,
        sequence: 1,
      });
      assert.ok(userMsg);

      const asstMsg = await Message.findOne({
        conversationId: conv._id,
        sequence: 2,
      });
      assert.ok(asstMsg);
      assert.strictEqual(asstMsg.status, MessageStatus.FAILED);
    });

    test("10. Classifies LLM timeout as TIMEOUT error event and persists failed assistant status", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Timeout Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      mockLLM.configure({ failWithTimeout: true });

      const res = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "Explain renewal",
          requestId: "req-timeout-1",
        });

      assert.strictEqual(res.status, 200);
      const events = parseSSEEvents(res.text);

      const errorEvent = events.find((e) => e.event === "error");
      assert.ok(errorEvent);
      assert.strictEqual(errorEvent.data.code, "TIMEOUT");
      assert.strictEqual(errorEvent.data.retryable, true);
    });
  });

  describe("5. Idempotency, Retries & Concurrency", () => {
    test("11. Idempotency: Retrying a completed streaming request replays the cached answer without regenerating or creating duplicate messages", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Stream Idempotency Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      // First execution
      const res1 = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "What is Section 8?",
          requestId: "stream-idempotent-unique-1",
        });

      assert.strictEqual(res1.status, 200);
      const events1 = parseSSEEvents(res1.text);
      const completed1 = events1.find((e) => e.event === "completed");
      assert.ok(completed1);

      // Second execution with same requestId
      mockLLM.recordedCalls = [];
      const res2 = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "What is Section 8?",
          requestId: "stream-idempotent-unique-1",
        });

      assert.strictEqual(res2.status, 200);
      const events2 = parseSSEEvents(res2.text);
      const completed2 = events2.find((e) => e.event === "completed");
      assert.ok(completed2);

      // Answer was replayed identically
      assert.strictEqual(completed1.data.content, completed2.data.content);
      assert.strictEqual(completed1.data.assistantMessageId, completed2.data.assistantMessageId);

      // LLM was not called on replay!
      const answerCalls = mockLLM.recordedCalls.filter(
        (c) => !c.systemPrompt.includes("query rewriting")
      );
      assert.strictEqual(answerCalls.length, 0);

      // Exactly 2 messages in conversation (1 user, 1 assistant)
      const count = await Message.countDocuments({ conversationId: conv._id });
      assert.strictEqual(count, 2);
    });

    test("12. Idempotency: Retrying a failed streaming request updates the failed assistant message in place and reuses user message", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Stream Retry Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      // First run: LLM fails
      mockLLM.configure({ failWithRateLimit: true });
      const res1 = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "Retry test query",
          requestId: "stream-retry-req-1",
        });

      assert.strictEqual(res1.status, 200);
      const events1 = parseSSEEvents(res1.text);
      assert.ok(events1.some((e) => e.event === "error"));

      const failedAsst = await Message.findOne({
        conversationId: conv._id,
        sequence: 2,
      });
      assert.ok(failedAsst);
      assert.strictEqual(failedAsst.status, MessageStatus.FAILED);

      // Second run: LLM recovered
      mockLLM.configure({ failWithRateLimit: false });
      const res2 = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "Retry test query",
          requestId: "stream-retry-req-1",
        });

      assert.strictEqual(res2.status, 200);
      const events2 = parseSSEEvents(res2.text);
      const completed2 = events2.find((e) => e.event === "completed");
      assert.ok(completed2);

      // Assistant record was updated in place with same ID and sequence 2!
      const recoveredAsst = await Message.findOne({
        conversationId: conv._id,
        sequence: 2,
      });
      assert.ok(recoveredAsst);
      assert.strictEqual(recoveredAsst._id.toString(), failedAsst._id.toString());
      assert.strictEqual(recoveredAsst.status, MessageStatus.COMPLETED);

      // Total messages remains exactly 2
      const totalMessages = await Message.countDocuments({
        conversationId: conv._id,
      });
      assert.strictEqual(totalMessages, 2);
    });

    test("13. Concurrency: Simultaneous duplicate requestId submissions produce exactly one logical turn", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Concurrent Duplicate Stream Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      mockLLM.configure({ delayMs: 40 });

      const [res1, res2] = await Promise.all([
        request(app)
          .post(`/api/v1/conversations/${conv._id}/messages/stream`)
          .set("Authorization", `Bearer ${tokenA}`)
          .send({
            content: "Concurrent identical question",
            requestId: "concurrent-stream-req-1",
          }),
        request(app)
          .post(`/api/v1/conversations/${conv._id}/messages/stream`)
          .set("Authorization", `Bearer ${tokenA}`)
          .send({
            content: "Concurrent identical question",
            requestId: "concurrent-stream-req-1",
          }),
      ]);

      assert.strictEqual(res1.status, 200);
      assert.strictEqual(res2.status, 200);

      const totalMessages = await Message.countDocuments({
        conversationId: conv._id,
      });
      assert.strictEqual(
        totalMessages,
        2,
        "Concurrent duplicates must produce exactly 1 user and 1 assistant message"
      );
    });

    test("14. Concurrency: Simultaneous distinct requests in the same conversation serialize into clean sequential turns", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Sequential Serialization Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      mockLLM.configure({ delayMs: 30 });

      const [res1, res2] = await Promise.all([
        request(app)
          .post(`/api/v1/conversations/${conv._id}/messages/stream`)
          .set("Authorization", `Bearer ${tokenA}`)
          .send({
            content: "First concurrent question in same conversation",
            requestId: "concurrent-turn-1",
          }),
        request(app)
          .post(`/api/v1/conversations/${conv._id}/messages/stream`)
          .set("Authorization", `Bearer ${tokenA}`)
          .send({
            content: "Second concurrent question in same conversation",
            requestId: "concurrent-turn-2",
          }),
      ]);

      assert.strictEqual(res1.status, 200);
      assert.strictEqual(res2.status, 200);

      const messages = await Message.find({ conversationId: conv._id }).sort({
        sequence: 1,
      });
      assert.strictEqual(messages.length, 4);
      assert.strictEqual(messages[0].sequence, 1);
      assert.strictEqual(messages[1].sequence, 2);
      assert.strictEqual(messages[2].sequence, 3);
      assert.strictEqual(messages[3].sequence, 4);
      assert.strictEqual(messages[0].role, MessageRole.USER);
      assert.strictEqual(messages[1].role, MessageRole.ASSISTANT);
      assert.strictEqual(messages[2].role, MessageRole.USER);
      assert.strictEqual(messages[3].role, MessageRole.ASSISTANT);
    });

    test("15. Stale-lock fencing: Stale worker with lost or expired turn lock cannot persist assistant messages or corrupt sequence", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Stale Lock Fencing Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      const userObjectId = userA._id;
      const convObjectId = conv._id;
      const turnToken = "stale-worker-token-xyz";

      // Manually acquire lock with short expiration
      await conversationRAGService.acquireTurnLock(
        convObjectId,
        userObjectId,
        turnToken
      );

      // Simulate lock stealing by another worker
      await Conversation.updateOne(
        { _id: convObjectId },
        {
          $set: {
            "activeTurn.lockedBy": "new-worker-token-abc",
            "activeTurn.expiresAt": new Date(Date.now() + 30000),
          },
        }
      );

      // Stale worker attempts to persist completed assistant message
      await assert.rejects(
        async () => {
          await (conversationRAGService as any).persistCompletedAssistantMessage({
            convObjectId,
            userObjectId,
            userSequence: 1,
            answerResult: {
              answer: "Stale answer that must never be persisted",
              insufficientEvidence: false,
              citations: [],
              retrieval: { retrievedChunks: 1, usedChunks: 1 },
            },
            rewriteResult: { rewrittenQuery: "query", rewriteApplied: false },
            processingTime: 100,
            requestId: "stale-req",
            turnToken,
          });
        },
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes("Turn lock expired or was lost during processing")
      );

      // Verify no message was persisted by the stale worker
      const count = await Message.countDocuments({ conversationId: conv._id });
      assert.strictEqual(count, 0);

      // Clean up lock
      await conversationRAGService.releaseTurnLock(
        convObjectId,
        "new-worker-token-abc"
      );
    });

    test("16. Client disconnect during generation: aborts active stream, cleans up heartbeat, preserves user message, records failed assistant status, and releases turn lock", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Client Disconnect Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      mockLLM.configure({
        delayMs: 30,
        fixedStreamDeltas: ["Word1 ", "Word2 ", "Word3 ", "Word4 "],
      });

      const abortController = new AbortController();
      let deltasReceived = 0;

      // Custom mock writer to simulate client aborting halfway through
      const mockChunks: string[] = [];
      const mockWriter: any = {
        closed: false,
        init: () => {},
        startHeartbeat: () => ({ stop: async () => {} }),
        writeStart: () => true,
        writeMetadata: () => true,
        writeDelta: (delta: string) => {
          deltasReceived++;
          mockChunks.push(delta);
          if (deltasReceived === 2) {
            abortController.abort();
          }
          return true;
        },
        writeCitation: () => true,
        writeCompleted: () => true,
        writeError: () => true,
        close: () => {
          mockWriter.closed = true;
        },
      };

      await conversationRAGService.processMessageStream(
        userA._id.toString(),
        conv._id.toString(),
        {
          content: "What is Section 8?",
          requestId: "req-disconnect-1",
          signal: abortController.signal,
        },
        mockWriter
      );

      // Verify client disconnect stopped streaming after 2 deltas
      assert.strictEqual(deltasReceived, 2);

      // Verify user message is safely preserved in DB
      const userMsg = await Message.findOne({
        conversationId: conv._id,
        sequence: 1,
      });
      assert.ok(userMsg);
      assert.strictEqual(userMsg.role, MessageRole.USER);
      assert.strictEqual(userMsg.requestId, "req-disconnect-1");

      // Verify failed assistant message was recorded
      const asstMsg = await Message.findOne({
        conversationId: conv._id,
        sequence: 2,
      });
      assert.ok(asstMsg);
      assert.strictEqual(asstMsg.role, MessageRole.ASSISTANT);
      assert.strictEqual(asstMsg.status, MessageStatus.FAILED);

      // Verify turn lock was cleanly released
      const updatedConv = await Conversation.findById(conv._id);
      assert.strictEqual(updatedConv?.activeTurn?.lockedBy ?? null, null);
      assert.strictEqual(updatedConv?.activeTurn?.expiresAt ?? null, null);

      // Verify safe retry with the same requestId completes successfully
      mockLLM.configure({ delayMs: 0 });
      const resRetry = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "What is Section 8?",
          requestId: "req-disconnect-1",
        });

      assert.strictEqual(resRetry.status, 200);
      const events = parseSSEEvents(resRetry.text);
      const completed = events.find((e) => e.event === "completed");
      assert.ok(completed);

      // Total messages remains 2 (failed assistant updated in place)
      const count = await Message.countDocuments({ conversationId: conv._id });
      assert.strictEqual(count, 2);
    });

    test("17. Request body completion vs disconnect: Normal POST request body end does not trigger premature disconnect abort and completes full stream", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Normal Body Completion Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
      });

      mockLLM.configure({
        delayMs: 20,
        fixedStreamDeltas: ["Standard ", "generation ", "without ", "disconnect."],
      });

      // Standard HTTP POST request where Express receives and finishes reading the body
      const res = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages/stream`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          content: "Explain confidentiality terms",
          requestId: "req-normal-body-1",
        });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(
        res.headers["content-type"],
        "text/event-stream; charset=utf-8"
      );

      const events = parseSSEEvents(res.text);
      const start = events.find((e) => e.event === "start");
      const metadata = events.find((e) => e.event === "metadata");
      const deltas = events.filter((e) => e.event === "delta");
      const completed = events.find((e) => e.event === "completed");
      const error = events.find((e) => e.event === "error");

      assert.ok(start, "Must receive start event");
      assert.ok(metadata, "Must receive metadata event");
      assert.ok(deltas.length >= 4, "Must receive all deltas");
      assert.ok(completed, "Must receive completed event");
      assert.strictEqual(error, undefined, "Must NOT receive error event");

      // Verify DB persistence completed
      const asstMsg = await Message.findOne({
        conversationId: conv._id,
        sequence: 2,
      });
      assert.ok(asstMsg);
      assert.strictEqual(asstMsg.status, MessageStatus.COMPLETED);
    });

    test("18. Atomic transaction rollback: Stolen lock during assistant persistence rolls back message sequence increment and prevents partial writes", async () => {
      const conv = await Conversation.create({
        userId: userA._id,
        title: "Transaction Rollback Conv",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
        messageCount: 1,
      });

      const userObjectId = userA._id;
      const convObjectId = conv._id;
      const originalTurnToken = "original-worker-token";

      // Manually acquire lock
      await conversationRAGService.acquireTurnLock(
        convObjectId,
        userObjectId,
        originalTurnToken
      );

      // Concurrently steal lock by another worker
      await Conversation.updateOne(
        { _id: convObjectId },
        {
          $set: {
            "activeTurn.lockedBy": "stealing-worker-token",
            "activeTurn.expiresAt": new Date(Date.now() + 60000),
          },
        }
      );

      // Original worker attempts persistence; conditional update inside transaction matches 0 documents and aborts
      await assert.rejects(
        async () => {
          await (conversationRAGService as any).persistCompletedAssistantMessage({
            convObjectId,
            userObjectId,
            userSequence: 1,
            answerResult: {
              answer: "Answer that must be rolled back",
              insufficientEvidence: false,
              citations: [],
              retrieval: { retrievedChunks: 1, usedChunks: 1 },
            },
            rewriteResult: { rewrittenQuery: "query", rewriteApplied: false },
            processingTime: 120,
            requestId: "stolen-req-test",
            turnToken: originalTurnToken,
          });
        },
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes("Turn lock expired or was lost during processing")
      );

      // Verify transaction atomicity: messageCount is NOT incremented (remains 1)
      const freshConv = await Conversation.findById(convObjectId);
      assert.strictEqual(
        freshConv?.messageCount,
        1,
        "Transaction rollback must revert conversation messageCount increment"
      );

      // Verify no orphan assistant message exists
      const orphanMsg = await Message.findOne({
        conversationId: convObjectId,
        sequence: 2,
      });
      assert.strictEqual(orphanMsg, null, "No assistant message should be persisted");

      // Clean up lock
      await conversationRAGService.releaseTurnLock(
        convObjectId,
        "stealing-worker-token"
      );
    });
  });
});
