import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { Types } from "mongoose";
import app from "../src/app.js";
import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";
import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { ChunkGeneration } from "../src/modules/document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../src/modules/document-chunks/chunk-generation.types.js";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";
import { EmbeddingGeneration } from "../src/modules/embeddings/embedding-generation.model.js";
import { EmbeddingGenerationStatus } from "../src/modules/embeddings/embedding-generation.types.js";
import { getDefaultEmbeddingProfile, sanitizeProfileKey } from "../src/modules/embeddings/embedding-profile.js";
import { ProcessingStatus, StorageProvider } from "../src/modules/documents/document.constants.js";
import { UserRole } from "../src/modules/users/user.constants.js";
import { generateAccessToken } from "../src/utils/jwt.util.js";
import { atlasVectorSearchService } from "../src/modules/search/vector-search.service.js";
import { registerLLMProvider, resetLLMProviders } from "../src/modules/rag/llm/llm-provider.factory.js";
import { MockLLMProvider } from "../src/modules/rag/llm/mock-llm.provider.js";

describe("Phase 4.6: Answer Generation API Tests (POST /api/v1/answers)", () => {
  const testEmailA = "answer-api-user-a@insightflow.io";
  const testEmailB = "answer-api-user-b@insightflow.io";

  let userA: any;
  let userB: any;
  let tokenA: string;

  let docA: any;
  let docB: any;
  let chunkGenIdA: string;
  let embGenIdA: string;
  let chunkAId: Types.ObjectId;

  let mockLLM: MockLLMProvider;
  const profile = getDefaultEmbeddingProfile();
  const profileKey = sanitizeProfileKey(profile.profileId);

  before(async () => {
    await connectTestDb();
    await cleanupTestData(testEmailA);
    await cleanupTestData(testEmailB);

    userA = await User.create({
      email: testEmailA,
      passwordHash: "pass_a",
      fullName: "Answer API User A",
      role: UserRole.USER,
      tokenVersion: 0,
    });

    userB = await User.create({
      email: testEmailB,
      passwordHash: "pass_b",
      fullName: "Answer API User B",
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

    chunkGenIdA = `chunk-gen-ans-${Date.now()}`;
    embGenIdA = `emb-gen-ans-${Date.now()}`;

    docA = await DocumentModel.create({
      userId: userA._id,
      originalName: "vendor-contract.pdf",
      displayName: "Vendor Contract Agreement",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 4000,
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
      originalName: "user-b-secret.pdf",
      displayName: "User B Private Document",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 4000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "b-private-key",
      storagePath: "b-private-path",
      processingStatus: ProcessingStatus.COMPLETED,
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

    const chunk = await DocumentChunk.create({
      userId: userA._id,
      documentId: docA._id,
      generationId: chunkGenIdA,
      chunkIndex: 0,
      content: "Net payment is due forty-five (45) days after receipt of valid invoice.",
      pageStart: 3,
      pageEnd: 3,
      metadata: {
        section: "Article 5",
        heading: "Payment Terms",
      },
    });
    chunkAId = chunk._id;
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

  test("1. Rejects unauthenticated answer request with HTTP 401", async () => {
    const res = await request(app)
      .post("/api/v1/answers")
      .send({ query: "What are the payment terms?" });

    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.success, false);
  });

  test("2. Rejects missing or empty query with HTTP 400", async () => {
    const res = await request(app)
      .post("/api/v1/answers")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ query: "   " });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
  });

  test("3. Rejects oversized query exceeding character limits with HTTP 400", async () => {
    const res = await request(app)
      .post("/api/v1/answers")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ query: "a".repeat(2001) });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
  });

  test("4. Rejects malformed document ID with HTTP 400", async () => {
    const res = await request(app)
      .post("/api/v1/answers")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        query: "What are the payment terms?",
        documentIds: ["not-a-valid-hex-id"],
      });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
  });

  test("5. Cross-user document isolation: User A requesting User B's document returns 404 without leaking info", async () => {
    const res = await request(app)
      .post("/api/v1/answers")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        query: "What is in User B document?",
        documentIds: [docB._id.toString()],
      });

    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.success, false);
    assert.match(res.body.message, /not found/i);
  });

  test("6. Successfully generates grounded answer with traceable citations with HTTP 200", async () => {
    // Stub vector search to return the test chunk with high relevance score
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async () => [
        {
          _id: new Types.ObjectId(),
          documentId: docA._id,
          chunkId: chunkAId,
          chunkIndex: 0,
          chunkGenerationId: chunkGenIdA,
          embeddingGenerationId: embGenIdA,
          embeddingProfileId: profile.profileId,
          score: 0.9125,
          chunkDoc: {
            content: "Net payment is due forty-five (45) days after receipt of valid invoice.",
            pageStart: 3,
            pageEnd: 3,
            metadata: {
              section: "Article 5",
              heading: "Payment Terms",
            },
          },
          doc: {
            displayName: "Vendor Contract Agreement",
            originalName: "vendor-contract.pdf",
            isDeleted: false,
          },
        },
      ];

      mockLLM.configure({
        fixedResponse: {
          answer: "According to the contract, net payment is due within 45 days of invoice receipt [S1].",
          citations: ["S1"],
          insufficientEvidence: false,
        },
      });

      const res = await request(app)
        .post("/api/v1/answers")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          query: "When is payment due?",
          documentIds: [docA._id.toString()],
          topK: 5,
          minScore: 0.65,
        });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.data.insufficientEvidence, false);
      assert.strictEqual(
        res.body.data.answer,
        "According to the contract, net payment is due within 45 days of invoice receipt [S1]."
      );
      assert.strictEqual(res.body.data.citations.length, 1);

      const citation = res.body.data.citations[0];
      assert.strictEqual(citation.sourceId, "S1");
      assert.strictEqual(citation.documentId, docA._id.toString());
      assert.strictEqual(citation.documentName, "Vendor Contract Agreement");
      assert.strictEqual(citation.chunkId, chunkAId.toString());
      assert.strictEqual(citation.pageStart, 3);
      assert.strictEqual(citation.pageEnd, 3);
      assert.strictEqual(citation.section, "Article 5");
      assert.strictEqual(citation.heading, "Payment Terms");
      assert.strictEqual(
        citation.snippet,
        "Net payment is due forty-five (45) days after receipt of valid invoice."
      );

      assert.strictEqual(res.body.data.retrieval.retrievedChunks, 1);
      assert.strictEqual(res.body.data.retrieval.usedChunks, 1);

      // Verify no sensitive internal data leakage
      const rawData = res.body.data;
      assert.strictEqual(rawData.embedding, undefined);
      assert.strictEqual(rawData.inputHash, undefined);
      assert.strictEqual(rawData.storagePath, undefined);
      assert.strictEqual(rawData.storageKey, undefined);
      assert.strictEqual(rawData.leaseToken, undefined);
      assert.strictEqual(rawData.jobId, undefined);
      assert.strictEqual(citation.embedding, undefined);
      assert.strictEqual(citation.storagePath, undefined);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("7. Returns insufficient evidence (HTTP 200) when vector search finds no matching chunks", async () => {
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async () => [];

      const res = await request(app)
        .post("/api/v1/answers")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          query: "What is the policy on extraterrestrial space travel?",
          documentIds: [docA._id.toString()],
        });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.data.insufficientEvidence, true);
      assert.deepStrictEqual(res.body.data.citations, []);
      assert.strictEqual(res.body.data.retrieval.retrievedChunks, 0);
      assert.strictEqual(res.body.data.retrieval.usedChunks, 0);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("8. Classifies LLM provider rate limit as HTTP 429", async () => {
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async () => [
        {
          _id: new Types.ObjectId(),
          documentId: docA._id,
          chunkId: chunkAId,
          chunkIndex: 0,
          chunkGenerationId: chunkGenIdA,
          embeddingGenerationId: embGenIdA,
          embeddingProfileId: profile.profileId,
          score: 0.95,
          chunkDoc: { content: "Sample content" },
          doc: { displayName: "Vendor Contract Agreement", isDeleted: false },
        },
      ];

      mockLLM.configure({ failWithRateLimit: true });

      const res = await request(app)
        .post("/api/v1/answers")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          query: "Rate limit test query",
          documentIds: [docA._id.toString()],
        });

      assert.strictEqual(res.status, 429);
      assert.strictEqual(res.body.success, false);
      assert.match(res.body.message, /rate limit/i);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("9. Classifies LLM provider transient error as HTTP 503", async () => {
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async () => [
        {
          _id: new Types.ObjectId(),
          documentId: docA._id,
          chunkId: chunkAId,
          chunkIndex: 0,
          chunkGenerationId: chunkGenIdA,
          embeddingGenerationId: embGenIdA,
          embeddingProfileId: profile.profileId,
          score: 0.95,
          chunkDoc: { content: "Sample content" },
          doc: { displayName: "Vendor Contract Agreement", isDeleted: false },
        },
      ];

      mockLLM.configure({ failWithTransient: true });

      const res = await request(app)
        .post("/api/v1/answers")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          query: "Transient test query",
          documentIds: [docA._id.toString()],
        });

      assert.strictEqual(res.status, 503);
      assert.strictEqual(res.body.success, false);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("10. Classifies LLM provider timeout as HTTP 504", async () => {
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async () => [
        {
          _id: new Types.ObjectId(),
          documentId: docA._id,
          chunkId: chunkAId,
          chunkIndex: 0,
          chunkGenerationId: chunkGenIdA,
          embeddingGenerationId: embGenIdA,
          embeddingProfileId: profile.profileId,
          score: 0.95,
          chunkDoc: { content: "Sample content" },
          doc: { displayName: "Vendor Contract Agreement", isDeleted: false },
        },
      ];

      mockLLM.configure({ failWithTimeout: true });

      const res = await request(app)
        .post("/api/v1/answers")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          query: "Timeout test query",
          documentIds: [docA._id.toString()],
        });

      assert.strictEqual(res.status, 504);
      assert.strictEqual(res.body.success, false);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("11. Rejects unknown citation generated by model as HTTP 422", async () => {
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async () => [
        {
          _id: new Types.ObjectId(),
          documentId: docA._id,
          chunkId: chunkAId,
          chunkIndex: 0,
          chunkGenerationId: chunkGenIdA,
          embeddingGenerationId: embGenIdA,
          embeddingProfileId: profile.profileId,
          score: 0.95,
          chunkDoc: { content: "Sample content" },
          doc: { displayName: "Vendor Contract Agreement", isDeleted: false },
        },
      ];

      mockLLM.configure({
        fixedResponse: {
          answer: "Hallucinated statement.",
          citations: ["S999"], // S999 does not exist in context
          insufficientEvidence: false,
        },
      });

      const res = await request(app)
        .post("/api/v1/answers")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          query: "Hallucination test query",
          documentIds: [docA._id.toString()],
        });

      assert.strictEqual(res.status, 422);
      assert.strictEqual(res.body.success, false);
      assert.match(res.body.message, /unknown or unsupplied source identifier/i);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("12. Classifies malformed model output as HTTP 502", async () => {
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async () => [
        {
          _id: new Types.ObjectId(),
          documentId: docA._id,
          chunkId: chunkAId,
          chunkIndex: 0,
          chunkGenerationId: chunkGenIdA,
          embeddingGenerationId: embGenIdA,
          embeddingProfileId: profile.profileId,
          score: 0.95,
          chunkDoc: { content: "Sample content" },
          doc: { displayName: "Vendor Contract Agreement", isDeleted: false },
        },
      ];

      mockLLM.configure({ failWithMalformedJson: true });

      const res = await request(app)
        .post("/api/v1/answers")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          query: "Malformed JSON test query",
          documentIds: [docA._id.toString()],
        });

      assert.strictEqual(res.status, 502);
      assert.strictEqual(res.body.success, false);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });
});
