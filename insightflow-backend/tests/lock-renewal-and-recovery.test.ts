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
import { getDefaultEmbeddingProfile, sanitizeProfileKey } from "../src/modules/embeddings/embedding-profile.js";
import { ProcessingStatus, StorageProvider } from "../src/modules/documents/document.constants.js";
import { ConversationStatus } from "../src/modules/conversations/conversation.constants.js";
import { MessageRole, MessageStatus } from "../src/modules/messages/message.constants.js";
import { UserRole } from "../src/modules/users/user.constants.js";
import { generateAccessToken } from "../src/utils/jwt.util.js";
import { atlasVectorSearchService } from "../src/modules/search/vector-search.service.js";
import { registerLLMProvider, resetLLMProviders } from "../src/modules/rag/llm/llm-provider.factory.js";
import { MockLLMProvider } from "../src/modules/rag/llm/mock-llm.provider.js";
import { ConversationRAGService } from "../src/modules/rag/conversation-rag.service.js";

describe("Phase 4.7.1: Lock Renewal, Idempotency Recovery & Fencing Tests", () => {
  const testEmailA = "phase471-user-a@insightflow.io";

  let userA: any;
  let tokenA: string;
  let docA: any;
  let chunkGenIdA: string;
  let embGenIdA: string;
  let chunkAId: Types.ObjectId;

  let mockLLM: MockLLMProvider;
  let mockVectorSearchResults: any[];
  const profile = getDefaultEmbeddingProfile();
  const profileKey = sanitizeProfileKey(profile.profileId);

  before(async () => {
    await connectTestDb();
    await cleanupTestData(testEmailA);

    userA = await User.create({
      email: testEmailA,
      passwordHash: "pass_a",
      fullName: "Phase 4.7.1 User A",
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

    chunkGenIdA = `chunk-gen-p471-${Date.now()}`;
    embGenIdA = `emb-gen-p471-${Date.now()}`;

    docA = await DocumentModel.create({
      userId: userA._id,
      originalName: "msa-p471.pdf",
      displayName: "Master Services Agreement P471",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 4000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "msa-p471-key",
      storagePath: "msa-p471-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGenIdA,
      activeEmbeddingGenerations: {
        [profileKey]: embGenIdA,
      },
    });

    await ChunkGeneration.create({
      generationId: chunkGenIdA,
      documentId: docA._id,
      userId: userA._id,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: 1,
      stagedChunkCount: 1,
      isMigration: false,
    });

    chunkAId = new Types.ObjectId();

    await DocumentChunk.create({
      _id: chunkAId,
      documentId: docA._id,
      userId: userA._id,
      generationId: chunkGenIdA,
      chunkIndex: 0,
      content: "Section 12. Limitation of Liability. Neither party shall be liable for indirect damages.",
      pageStart: 10,
      pageEnd: 10,
      tokenCount: 20,
      metadata: {
        section: "Section 12",
        heading: "Limitation of Liability",
      },
    });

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
      expectedChunkCount: 1,
      jobId: new Types.ObjectId(),
    });

    mockVectorSearchResults = [
      {
        _id: new Types.ObjectId(),
        documentId: docA._id,
        chunkId: chunkAId,
        chunkIndex: 0,
        chunkGenerationId: chunkGenIdA,
        embeddingGenerationId: embGenIdA,
        embeddingProfileId: profile.profileId,
        score: 0.95,
        chunkDoc: {
          content: "Section 12. Limitation of Liability. Neither party shall be liable for indirect damages.",
          pageStart: 10,
          pageEnd: 10,
          metadata: {
            section: "Section 12",
            heading: "Limitation of Liability",
          },
        },
        doc: {
          displayName: "Master Services Agreement P471",
          originalName: "msa-p471.pdf",
          isDeleted: false,
        },
      },
    ];

    atlasVectorSearchService.executeVectorSearch = async () => mockVectorSearchResults;
  });

  after(async () => {
    resetLLMProviders();
    await cleanupTestData(testEmailA);
    await disconnectTestDb();
  });

  beforeEach(() => {
    resetLLMProviders();
    mockLLM = new MockLLMProvider();
    registerLLMProvider("openai", mockLLM);
    registerLLMProvider("mock", mockLLM);
  });

  test("1. Lock Renewal: Active heartbeat extends lock expiration during long-running turns", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Lock Renewal Conversation",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    // Configure a realistic test TTL (1500ms) with renewal interval (400ms) to tolerate Atlas network latency
    const shortTtlService = new ConversationRAGService({
      turnLockTtlMs: 1500,
      turnLockRenewalIntervalMs: 400,
    });

    // Simulate LLM delay of 2200ms (exceeding initial 1500ms TTL)
    mockLLM.configure({ delayMs: 2200 });

    const result = await shortTtlService.processMessage(
      userA._id.toString(),
      conv._id.toString(),
      { content: "What is Section 12 liability limitation?" }
    );

    assert.ok(result.answer);
    assert.strictEqual(result.userMessage.sequence, 1);
    assert.strictEqual(result.assistantMessage.sequence, 2);

    // Verify lock was cleanly released at the end
    const refreshed = await Conversation.findById(conv._id);
    assert.strictEqual(refreshed?.activeTurn?.lockedBy, null);
  });

  test("2. Stale-Lock Fencing: Prevents message persistence if turn lock was stolen or expired", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Stale Fencing Conversation",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    const fencedService = new ConversationRAGService({
      turnLockTtlMs: 2000,
      turnLockRenewalIntervalMs: 500,
    });

    // Intercept LLM to steal the lock halfway through
    let lockStolen = false;
    mockLLM.generateAnswer = async () => {
      // Simulate lock steal by another worker
      await Conversation.updateOne(
        { _id: conv._id },
        {
          $set: {
            "activeTurn.lockedBy": "stolen-by-worker-2",
            "activeTurn.expiresAt": new Date(Date.now() + 60000),
          },
        }
      );
      lockStolen = true;
      return {
        rawContent: JSON.stringify({ answer: "Grounded answer from stolen turn", citations: ["S1"], insufficientEvidence: false }),
        parsedOutput: { answer: "Grounded answer from stolen turn", citations: ["S1"], insufficientEvidence: false },
        model: "mock-llm-v1",
      };
    };

    await assert.rejects(
      async () => {
        await fencedService.processMessage(
          userA._id.toString(),
          conv._id.toString(),
          { content: "This should be fenced because lock was stolen" }
        );
      },
      (err: any) => {
        assert.strictEqual(err.statusCode, 409);
        assert.ok(err.message.includes("lock expired or was lost"));
        return true;
      }
    );

    assert.strictEqual(lockStolen, true);

    // Verify assistant message was NOT persisted by the stale worker
    const asstMsg = await Message.findOne({
      conversationId: conv._id,
      role: MessageRole.ASSISTANT,
    });
    assert.strictEqual(asstMsg, null, "Stale worker must be fenced from writing assistant message");
  });

  test("3. Idempotency Index: Partial unique index enforces requestId uniqueness on user messages while allowing assistant messages", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Index Verification Conversation",
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    const testRequestId = `unique-idx-${Date.now()}`;

    // Insert user message with requestId
    const userMsg = await Message.create({
      conversationId: conv._id,
      userId: userA._id,
      role: MessageRole.USER,
      content: "First User Question",
      sequence: 1,
      requestId: testRequestId,
      status: MessageStatus.COMPLETED,
    });
    assert.ok(userMsg);

    // Assistant message does NOT carry top-level requestId (only in metadata)
    const asstMsg = await Message.create({
      conversationId: conv._id,
      userId: userA._id,
      role: MessageRole.ASSISTANT,
      content: "First Assistant Answer",
      sequence: 2,
      status: MessageStatus.COMPLETED,
      metadata: { requestId: testRequestId },
    });
    assert.ok(asstMsg, "Assistant message without top-level requestId must be accepted");

    // Attempting to insert a duplicate USER message with the same requestId must throw duplicate key error
    await assert.rejects(
      async () => {
        await Message.create({
          conversationId: conv._id,
          userId: userA._id,
          role: MessageRole.USER,
          content: "Duplicate User Question",
          sequence: 3,
          requestId: testRequestId,
          status: MessageStatus.COMPLETED,
        });
      },
      (err: any) => {
        assert.strictEqual(err.code, 11000);
        return true;
      }
    );
  });

  test("4. Crash Recovery: Recovers from crash after user persistence without creating duplicate user messages", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Crash Recovery Conversation",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 1,
    });

    const crashRequestId = `crash-recovery-${Date.now()}`;

    // Simulate state after crash: user message exists with requestId, but no assistant message exists
    await Message.create({
      conversationId: conv._id,
      userId: userA._id,
      role: MessageRole.USER,
      content: "Question before crash",
      sequence: 1,
      requestId: crashRequestId,
      status: MessageStatus.COMPLETED,
    });

    // Client retries with same requestId
    const res = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        content: "Question before crash",
        requestId: crashRequestId,
      });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.userMessage.sequence, 1);
    assert.strictEqual(res.body.data.assistantMessage.sequence, 2);

    // Database check: exactly 1 user message and 1 assistant message exist
    const messages = await Message.find({ conversationId: conv._id }).sort({ sequence: 1 });
    assert.strictEqual(messages.length, 2);
    assert.strictEqual(messages[0].role, "user");
    assert.strictEqual(messages[0].requestId, crashRequestId);
    assert.strictEqual(messages[1].role, "assistant");
    assert.strictEqual(messages[1].status, "completed");
  });

  test("5. Failed Assistant Recovery: Retrying a turn with a previously failed assistant message updates it in-place", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Failed Assistant Recovery Conv",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 2,
    });

    const retryRequestId = `failed-asst-req-${Date.now()}`;

    // Simulate prior failure: user message exists (seq 1), assistant message exists with status FAILED (seq 2)
    await Message.create({
      conversationId: conv._id,
      userId: userA._id,
      role: MessageRole.USER,
      content: "Question with previous failure",
      sequence: 1,
      requestId: retryRequestId,
      status: MessageStatus.COMPLETED,
    });

    const failedAsst = await Message.create({
      conversationId: conv._id,
      userId: userA._id,
      role: MessageRole.ASSISTANT,
      content: "Failed to generate answer",
      sequence: 2,
      status: MessageStatus.FAILED,
      metadata: { error: "LLM rate limit", requestId: retryRequestId },
    });

    // Retry with same requestId
    const res = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        content: "Question with previous failure",
        requestId: retryRequestId,
      });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.assistantMessage.id, failedAsst._id.toString());
    assert.strictEqual(res.body.data.assistantMessage.status, "completed");
    assert.strictEqual(res.body.data.assistantMessage.sequence, 2);

    // Verify messages in DB: still exactly 2 messages (no duplicate assistant inserted at seq 3)
    const messages = await Message.find({ conversationId: conv._id }).sort({ sequence: 1 });
    assert.strictEqual(messages.length, 2);
    assert.strictEqual(messages[0].sequence, 1);
    assert.strictEqual(messages[1].sequence, 2);
    assert.strictEqual(messages[1].status, "completed");
  });
});
