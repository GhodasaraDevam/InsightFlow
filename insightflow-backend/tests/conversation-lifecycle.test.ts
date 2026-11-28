import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { Types } from "mongoose";
import app from "../src/app.js";
import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";
import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { Conversation } from "../src/modules/conversations/conversation.model.js";
import { Message } from "../src/modules/messages/message.model.js";
import { ConversationStatus } from "../src/modules/conversations/conversation.constants.js";
import { MessageRole, MessageStatus } from "../src/modules/messages/message.constants.js";
import { ProcessingStatus, StorageProvider } from "../src/modules/documents/document.constants.js";
import { UserRole } from "../src/modules/users/user.constants.js";
import { generateAccessToken } from "../src/utils/jwt.util.js";

describe("Phase 4.7: Conversation Lifecycle & Message Listing Tests", () => {
  const testEmailA = "conv-lifecycle-user-a@insightflow.io";
  const testEmailB = "conv-lifecycle-user-b@insightflow.io";

  let userA: any;
  let userB: any;
  let tokenA: string;
  let tokenB: string;

  let docA: any;
  let docB: any;

  before(async () => {
    await connectTestDb();
    await cleanupTestData(testEmailA);
    await cleanupTestData(testEmailB);

    userA = await User.create({
      email: testEmailA,
      passwordHash: "pass_a",
      fullName: "Conversation Lifecycle User A",
      role: UserRole.USER,
      tokenVersion: 0,
    });

    userB = await User.create({
      email: testEmailB,
      passwordHash: "pass_b",
      fullName: "Conversation Lifecycle User B",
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

    docA = await DocumentModel.create({
      userId: userA._id,
      originalName: "contract-a.pdf",
      displayName: "Contract A",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 4000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "contract-a-key",
      storagePath: "contract-a-path",
      processingStatus: ProcessingStatus.COMPLETED,
    });

    docB = await DocumentModel.create({
      userId: userB._id,
      originalName: "contract-b.pdf",
      displayName: "Contract B",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 4000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "contract-b-key",
      storagePath: "contract-b-path",
      processingStatus: ProcessingStatus.COMPLETED,
    });
  });

  after(async () => {
    await cleanupTestData(testEmailA);
    await cleanupTestData(testEmailB);
    await disconnectTestDb();
  });

  test("1. Rejects unauthenticated conversation creation with HTTP 401", async () => {
    const res = await request(app)
      .post("/api/v1/conversations")
      .send({ title: "Unauthorized Conversation" });

    assert.strictEqual(res.status, 401);
  });

  test("2. Rejects conversation creation with empty title with HTTP 400", async () => {
    const res = await request(app)
      .post("/api/v1/conversations")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ title: "   " });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
  });

  test("3. Rejects conversation referencing more than 50 documents with HTTP 400", async () => {
    const excessiveIds = Array.from({ length: 51 }, () => new Types.ObjectId().toString());
    const res = await request(app)
      .post("/api/v1/conversations")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ title: "Oversized Scope", documentIds: excessiveIds });

    assert.strictEqual(res.status, 400);
  });

  test("4. Cross-user document isolation: User A creating conversation with User B's document returns HTTP 404", async () => {
    const res = await request(app)
      .post("/api/v1/conversations")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        title: "Sneaky Cross-Tenant Conversation",
        documentIds: [docB._id.toString()],
      });

    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.success, false);
    assert.strictEqual(res.body.message, "One or more specified documents not found or inaccessible");
  });

  test("5. Successfully creates a conversation with document scope with HTTP 201", async () => {
    const res = await request(app)
      .post("/api/v1/conversations")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        title: "Vendor Agreement Review",
        description: "Reviewing clause 8 and liability limits",
        documentIds: [docA._id.toString()],
      });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.success, true);
    assert.ok(res.body.data.conversation.id);
    assert.strictEqual(res.body.data.conversation.title, "Vendor Agreement Review");
    assert.strictEqual(res.body.data.conversation.description, "Reviewing clause 8 and liability limits");
    assert.strictEqual(res.body.data.conversation.documentIds.length, 1);
    assert.strictEqual(res.body.data.conversation.documentIds[0], docA._id.toString());
    assert.strictEqual(res.body.data.conversation.status, ConversationStatus.ACTIVE);
    assert.strictEqual(res.body.data.conversation.messageCount, 0);
  });

  test("6. Lists conversations for authenticated user with pagination with HTTP 200", async () => {
    const res = await request(app)
      .get("/api/v1/conversations?page=1&limit=10")
      .set("Authorization", `Bearer ${tokenA}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.success, true);
    assert.ok(Array.isArray(res.body.data.conversations));
    assert.ok(res.body.data.conversations.length >= 1);
    assert.strictEqual(res.body.data.pagination.page, 1);
    assert.strictEqual(res.body.data.pagination.limit, 10);
  });

  test("7. Tenant isolation: User B cannot see User A's conversations in list", async () => {
    const resB = await request(app)
      .get("/api/v1/conversations")
      .set("Authorization", `Bearer ${tokenB}`);

    assert.strictEqual(resB.status, 200);
    assert.strictEqual(resB.body.data.conversations.length, 0);
  });

  test("8. Cross-user conversation retrieval returns HTTP 404 without leaking existence", async () => {
    // User A creates conversation
    const createRes = await request(app)
      .post("/api/v1/conversations")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ title: "User A Confidential Talk" });

    const convId = createRes.body.data.conversation.id;

    // User B tries to retrieve it
    const resB = await request(app)
      .get(`/api/v1/conversations/${convId}`)
      .set("Authorization", `Bearer ${tokenB}`);

    assert.strictEqual(resB.status, 404);
    assert.strictEqual(resB.body.message, "Conversation not found");
  });

  test("9. Updates conversation title, description and documents with HTTP 200", async () => {
    const createRes = await request(app)
      .post("/api/v1/conversations")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ title: "Original Title" });

    const convId = createRes.body.data.conversation.id;

    const updateRes = await request(app)
      .patch(`/api/v1/conversations/${convId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        title: "Updated Title",
        description: "New Description",
        documentIds: [docA._id.toString()],
      });

    assert.strictEqual(updateRes.status, 200);
    assert.strictEqual(updateRes.body.data.conversation.title, "Updated Title");
    assert.strictEqual(updateRes.body.data.conversation.description, "New Description");
    assert.strictEqual(updateRes.body.data.conversation.documentIds[0], docA._id.toString());
  });

  test("10. Rejects updating conversation with User B's document with HTTP 404", async () => {
    const createRes = await request(app)
      .post("/api/v1/conversations")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ title: "My Conversation" });

    const convId = createRes.body.data.conversation.id;

    const updateRes = await request(app)
      .patch(`/api/v1/conversations/${convId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        documentIds: [docB._id.toString()],
      });

    assert.strictEqual(updateRes.status, 404);
    assert.strictEqual(updateRes.body.message, "One or more specified documents not found or inaccessible");
  });

  test("11. Deletes (archives) conversation with HTTP 200 and subsequent get returns HTTP 404", async () => {
    const createRes = await request(app)
      .post("/api/v1/conversations")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ title: "Conversation to Delete" });

    const convId = createRes.body.data.conversation.id;

    const delRes = await request(app)
      .delete(`/api/v1/conversations/${convId}`)
      .set("Authorization", `Bearer ${tokenA}`);

    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(delRes.body.message, "Conversation deleted successfully");

    // Subsequent retrieval returns 404
    const getRes = await request(app)
      .get(`/api/v1/conversations/${convId}`)
      .set("Authorization", `Bearer ${tokenA}`);

    assert.strictEqual(getRes.status, 404);
  });

  test("12. Lists messages for conversation with deterministic ordering and pagination", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "Chat with History",
      status: ConversationStatus.ACTIVE,
      messageCount: 3,
    });

    await Message.create({
      conversationId: conv._id,
      userId: userA._id,
      role: MessageRole.USER,
      content: "First question",
      sequence: 1,
      status: MessageStatus.COMPLETED,
    });

    await Message.create({
      conversationId: conv._id,
      userId: userA._id,
      role: MessageRole.ASSISTANT,
      content: "First answer",
      sequence: 2,
      status: MessageStatus.COMPLETED,
    });

    await Message.create({
      conversationId: conv._id,
      userId: userA._id,
      role: MessageRole.USER,
      content: "Second question",
      sequence: 3,
      status: MessageStatus.COMPLETED,
    });

    // Ascending order
    const resAsc = await request(app)
      .get(`/api/v1/conversations/${conv._id}/messages?sortOrder=asc`)
      .set("Authorization", `Bearer ${tokenA}`);

    assert.strictEqual(resAsc.status, 200);
    assert.strictEqual(resAsc.body.data.messages.length, 3);
    assert.strictEqual(resAsc.body.data.messages[0].sequence, 1);
    assert.strictEqual(resAsc.body.data.messages[1].sequence, 2);
    assert.strictEqual(resAsc.body.data.messages[2].sequence, 3);

    // Descending order
    const resDesc = await request(app)
      .get(`/api/v1/conversations/${conv._id}/messages?sortOrder=desc`)
      .set("Authorization", `Bearer ${tokenA}`);

    assert.strictEqual(resDesc.status, 200);
    assert.strictEqual(resDesc.body.data.messages[0].sequence, 3);
    assert.strictEqual(resDesc.body.data.messages[2].sequence, 1);
  });

  test("13. Tenant isolation: User B cannot list messages from User A's conversation", async () => {
    const conv = await Conversation.create({
      userId: userA._id,
      title: "User A Secret Messages",
      status: ConversationStatus.ACTIVE,
      messageCount: 1,
    });

    await Message.create({
      conversationId: conv._id,
      userId: userA._id,
      role: MessageRole.USER,
      content: "Top secret content",
      sequence: 1,
      status: MessageStatus.COMPLETED,
    });

    const resB = await request(app)
      .get(`/api/v1/conversations/${conv._id}/messages`)
      .set("Authorization", `Bearer ${tokenB}`);

    assert.strictEqual(resB.status, 404);
    assert.strictEqual(resB.body.message, "Conversation not found");
  });
});
