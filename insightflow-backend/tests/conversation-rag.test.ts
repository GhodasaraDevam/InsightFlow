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

describe("Phase 4.7: Multi-Turn Conversation & Context-Aware RAG API Tests", () => {
  const testEmailA = "rag-conv-user-a@insightflow.io";
  const testEmailB = "rag-conv-user-b@insightflow.io";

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
      fullName: "Conversation RAG User A",
      role: UserRole.USER,
      tokenVersion: 0,
    });

    userB = await User.create({
      email: testEmailB,
      passwordHash: "pass_b",
      fullName: "Conversation RAG User B",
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

    chunkGenIdA = `chunk-gen-conv-${Date.now()}`;
    embGenIdA = `emb-gen-conv-${Date.now()}`;

    docA = await DocumentModel.create({
      userId: userA._id,
      originalName: "master-services-agreement.pdf",
      displayName: "Master Services Agreement",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 4000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "msa-key",
      storagePath: "msa-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGenIdA,
      activeEmbeddingGenerations: {
        [profileKey]: embGenIdA,
      },
    });

    docB = await DocumentModel.create({
      userId: userB._id,
      originalName: "user-b-confidential.pdf",
      displayName: "User B Confidential",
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
        content: "Section 8. Termination. Either party may terminate this agreement upon 30 days written notice.",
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
        content: "Section 8.1. Failure to Provide Notice. If notice is not provided, the agreement automatically renews for 1 year.",
        pageStart: 5,
        pageEnd: 6,
        tokenCount: 25,
        metadata: {
          section: "Section 8.1",
          heading: "Failure to Provide Notice",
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
        score: 0.92,
        chunkDoc: {
          content: "Section 8. Termination. Either party may terminate this agreement upon 30 days written notice.",
          pageStart: 5,
          pageEnd: 5,
          metadata: {
            section: "Section 8",
            heading: "Termination",
          },
        },
        doc: {
          displayName: "Master Services Agreement",
          originalName: "master-services-agreement.pdf",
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
        score: 0.88,
        chunkDoc: {
          content: "Section 8.1. Failure to Provide Notice. If notice is not provided, the agreement automatically renews for 1 year.",
          pageStart: 5,
          pageEnd: 6,
          metadata: {
            section: "Section 8.1",
            heading: "Failure to Provide Notice",
          },
        },
        doc: {
          displayName: "Master Services Agreement",
          originalName: "master-services-agreement.pdf",
          isDeleted: false,
        },
      },
    ];

    // Mock vector search
    atlasVectorSearchService.executeVectorSearch = async (options: any) => {
      // Simulate Insufficient Evidence if query minScore is high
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

  test("1. Rejects unauthenticated message request with HTTP 401", async () => {
    const dummyId = new Types.ObjectId().toString();
    const res = await request(app)
      .post(`/api/v1/conversations/${dummyId}/messages`)
      .send({ content: "Hello" });

    assert.strictEqual(res.status, 401);
  });

  test("2. Rejects message request with empty content with HTTP 400", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Test Conv",
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    const res = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ content: "   " });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
  });

  test("3. Cross-user isolation: User B posting to User A's conversation returns HTTP 404", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "User A Private Conversation",
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    const res = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ content: "I want to snoop" });

    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.message, "Conversation not found");
  });

  test("4. Turn 1: Successfully generates initial grounded answer and allocates sequence 1 (user) and sequence 2 (assistant)", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Multi-Turn Agreement Chat",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    const res = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        content: "What are the termination conditions?",
      });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.success, true);

    // Verify User Message
    const userMsg = res.body.data.userMessage;
    assert.strictEqual(userMsg.role, "user");
    assert.strictEqual(userMsg.content, "What are the termination conditions?");
    assert.strictEqual(userMsg.sequence, 1);
    assert.strictEqual(userMsg.status, "completed");

    // Verify Assistant Message
    const asstMsg = res.body.data.assistantMessage;
    assert.strictEqual(asstMsg.role, "assistant");
    assert.strictEqual(asstMsg.sequence, 2);
    assert.strictEqual(asstMsg.status, "completed");
    assert.ok(asstMsg.content.includes("grounded in S1"));
    assert.strictEqual(asstMsg.citations.length, 1);
    assert.strictEqual(asstMsg.citations[0].documentId, docA._id.toString());
    assert.strictEqual(asstMsg.citations[0].sourceId, "S1");

    // Verify Query Rewrite was NOT applied on Turn 1 (no prior history)
    assert.strictEqual(res.body.data.rewriteApplied, false);
    assert.strictEqual(res.body.data.rewrittenQuery, "What are the termination conditions?");

    // Verify Conversation record updated
    const refreshedConv = await Conversation.findById(conv._id);
    assert.strictEqual(refreshedConv?.messageCount, 2);
    assert.ok(refreshedConv?.lastMessageAt);
  });

  test("5. Turn 2: Follow-up question with contextual reference triggers query rewriting and resolves prior context", async () => {
    // Set up conversation with Turn 1 already in history
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Active Contract Chat",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 2,
    });

    await Message.create([
      {
        conversationId: conv._id,
        userId: userA._id,
        role: MessageRole.USER,
        content: "What are the termination conditions in the agreement?",
        sequence: 1,
        status: MessageStatus.COMPLETED,
      },
      {
        conversationId: conv._id,
        userId: userA._id,
        role: MessageRole.ASSISTANT,
        content: "Under Section 8, either party may terminate upon 30 days written notice.",
        sequence: 2,
        status: MessageStatus.COMPLETED,
      },
    ]);

    // Send follow-up question
    const res = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        content: "What happens if that notice is not provided?",
      });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.success, true);

    // Verify Sequences
    assert.strictEqual(res.body.data.userMessage.sequence, 3);
    assert.strictEqual(res.body.data.assistantMessage.sequence, 4);

    // Verify Query Rewrite was APPLIED
    assert.strictEqual(res.body.data.rewriteApplied, true);
    assert.ok(
      res.body.data.rewrittenQuery.includes("termination agreement and notice clauses"),
      `Expected rewritten query to expand context, got: '${res.body.data.rewrittenQuery}'`
    );

    // Verify citations and groundedness
    assert.strictEqual(res.body.data.citations.length, 1);
    assert.strictEqual(res.body.data.citations[0].documentId, docA._id.toString());
  });

  test("6. Automatically retains document scope from conversation across turns", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Scoped Conversation",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    let capturedFilterDocId: any;
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    atlasVectorSearchService.executeVectorSearch = async (options: any) => {
      capturedFilterDocId = options?.filter?.documentId;
      return mockVectorSearchResults;
    };

    try {
      const res = await request(app)
        .post(`/api/v1/conversations/${conv._id}/messages`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ content: "What is Section 8?" });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(capturedFilterDocId?.toString(), docA._id.toString());
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("7. Explicit documentIds override in request validates ownership and replaces conversation scope for the turn", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Scoped Conversation",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    // Rejects if override belongs to User B
    const badRes = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        content: "What is Section 8?",
        documentIds: [docB._id.toString()],
      });

    assert.strictEqual(badRes.status, 404);
    assert.strictEqual(badRes.body.message, "One or more specified documents not found or inaccessible");
  });

  test("8. Insufficient evidence gate returns honest response and persists assistant message", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "No Evidence Conversation",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    // Request with minScore 1.0 (triggering our test mock to return 0 chunks)
    const res = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        content: "What is the interplanetary travel policy?",
        minScore: 1.0,
      });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.insufficientEvidence, true);
    assert.ok(res.body.data.answer.includes("couldn't find enough relevant information"));
    assert.strictEqual(res.body.data.citations.length, 0);

    // Verify messages in DB
    const messages = await Message.find({ conversationId: conv._id }).sort({ sequence: 1 });
    assert.strictEqual(messages.length, 2);
    assert.strictEqual(messages[0].role, "user");
    assert.strictEqual(messages[1].role, "assistant");
    assert.strictEqual(messages[1].status, "completed");
  });

  test("9. User message is preserved and assistant failure is recorded when LLM provider errors", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Failing Conversation",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    mockLLM.configure({ failWithRateLimit: true });

    const res = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        content: "This question will trigger a rate limit in LLM",
      });

    // Endpoint returns 429
    assert.strictEqual(res.status, 429);

    // Critical assertion: User message was NOT lost!
    const userMsg = await Message.findOne({
      conversationId: conv._id,
      role: MessageRole.USER,
    });
    assert.ok(userMsg, "User message must be persisted despite downstream failure");
    assert.strictEqual(userMsg.content, "This question will trigger a rate limit in LLM");
    assert.strictEqual(userMsg.sequence, 1);

    // Assistant message is recorded with FAILED status
    const asstMsg = await Message.findOne({
      conversationId: conv._id,
      role: MessageRole.ASSISTANT,
    });
    assert.ok(asstMsg, "Assistant message must be recorded with failed status");
    assert.strictEqual(asstMsg.status, MessageStatus.FAILED);
    assert.strictEqual(asstMsg.sequence, 2);
  });

  test("10. Idempotency: Retrying a completed request returns the cached result without creating duplicate messages", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Idempotent Conversation",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    const requestId = `client-req-${Date.now()}`;

    // First attempt
    const res1 = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        content: "What are the termination conditions?",
        requestId,
      });

    assert.strictEqual(res1.status, 200);
    const firstAnswer = res1.body.data.answer;
    const firstAssistantSeq = res1.body.data.assistantMessage.sequence;

    // Retry attempt with same requestId
    const res2 = await request(app)
      .post(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        content: "What are the termination conditions?",
        requestId,
      });

    assert.strictEqual(res2.status, 200);
    assert.strictEqual(res2.body.data.answer, firstAnswer);
    assert.strictEqual(res2.body.data.assistantMessage.sequence, firstAssistantSeq);

    // Verify database: exactly 1 user message and 1 assistant message exist
    const messages = await Message.find({ conversationId: conv._id });
    assert.strictEqual(messages.length, 2, "Must not create duplicate messages for retried requestId");
  });

  test("11. Idempotency: Concurrent duplicate submissions with same requestId produce exactly one message pair", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Concurrent Duplicate Conv",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    const requestId = `concurrent-req-${Date.now()}`;

    // Send two requests at the exact same time with identical requestId
    const [res1, res2] = await Promise.all([
      request(app)
        .post(`/api/v1/conversations/${conv._id}/messages`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ content: "What is Section 8?", requestId }),
      request(app)
        .post(`/api/v1/conversations/${conv._id}/messages`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ content: "What is Section 8?", requestId }),
    ]);

    assert.strictEqual(res1.status, 200);
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(res1.body.data.answer, res2.body.data.answer);

    // Database check: exactly 2 messages in conversation
    const messages = await Message.find({ conversationId: conv._id });
    assert.strictEqual(messages.length, 2, "Exactly one user and one assistant message must exist");
  });

  test("12. Concurrency: Simultaneous distinct requests in same conversation serialize into clean sequential turns without interleaving", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Concurrent Same Conv",
      documentIds: [docA._id],
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    // Send two distinct questions to the SAME conversation simultaneously
    const [resA, resB] = await Promise.all([
      request(app)
        .post(`/api/v1/conversations/${conv._id}/messages`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ content: "Question 1: What is Section 8?" }),
      request(app)
        .post(`/api/v1/conversations/${conv._id}/messages`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ content: "Question 2: What is the notice period?" }),
    ]);

    assert.strictEqual(resA.status, 200);
    assert.strictEqual(resB.status, 200);

    // Fetch all messages in conversation ordered by sequence
    const messages = await Message.find({ conversationId: conv._id }).sort({ sequence: 1 });
    assert.strictEqual(messages.length, 4, "Expected 2 complete turns (4 messages)");

    // Turn 1 must be User then Assistant
    assert.strictEqual(messages[0].role, "user");
    assert.strictEqual(messages[0].sequence, 1);
    assert.strictEqual(messages[1].role, "assistant");
    assert.strictEqual(messages[1].sequence, 2);

    // Turn 2 must be User then Assistant
    assert.strictEqual(messages[2].role, "user");
    assert.strictEqual(messages[2].sequence, 3);
    assert.strictEqual(messages[3].role, "assistant");
    assert.strictEqual(messages[3].sequence, 4);

    // Confirms conversation is not interleaved (User, User, Assistant, Assistant)
  });

  test("13. Concurrency: Simultaneous requests in separate conversations process in parallel without blocking", async () => {
    const [conv1, conv2] = await Promise.all([
      Conversation.create({
        userId: userA._id,
        title: "Separate Conv 1",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
        messageCount: 0,
      }),
      Conversation.create({
        userId: userA._id,
        title: "Separate Conv 2",
        documentIds: [docA._id],
        status: ConversationStatus.ACTIVE,
        messageCount: 0,
      }),
    ]);

    const [res1, res2] = await Promise.all([
      request(app)
        .post(`/api/v1/conversations/${conv1._id}/messages`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ content: "Question in Conv 1" }),
      request(app)
        .post(`/api/v1/conversations/${conv2._id}/messages`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ content: "Question in Conv 2" }),
    ]);

    assert.strictEqual(res1.status, 200);
    assert.strictEqual(res2.status, 200);

    const msgs1 = await Message.find({ conversationId: conv1._id }).sort({ sequence: 1 });
    const msgs2 = await Message.find({ conversationId: conv2._id }).sort({ sequence: 1 });

    assert.strictEqual(msgs1.length, 2);
    assert.strictEqual(msgs1[0].sequence, 1);
    assert.strictEqual(msgs1[1].sequence, 2);

    assert.strictEqual(msgs2.length, 2);
    assert.strictEqual(msgs2[0].sequence, 1);
    assert.strictEqual(msgs2[1].sequence, 2);
  });
});
