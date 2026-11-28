import { test, describe, before, after } from "node:test";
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

describe("Phase 4.5: Semantic Search API Endpoint Tests (POST /api/v1/search/semantic)", () => {
  const testEmailA = "search-api-user-a@insightflow.io";
  const testEmailB = "search-api-user-b@insightflow.io";

  let userA: any;
  let userB: any;
  let tokenA: string;

  let docA: any;
  let docB: any;
  let chunkGenIdA: string;
  let embGenIdA: string;
  let chunkAId: Types.ObjectId;

  const profile = getDefaultEmbeddingProfile();
  const profileKey = sanitizeProfileKey(profile.profileId);

  before(async () => {
    await connectTestDb();
    await cleanupTestData(testEmailA);
    await cleanupTestData(testEmailB);

    userA = await User.create({
      email: testEmailA,
      passwordHash: "pass_a",
      fullName: "Search API User A",
      role: UserRole.USER,
      tokenVersion: 0,
    });

    userB = await User.create({
      email: testEmailB,
      passwordHash: "pass_b",
      fullName: "Search API User B",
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

    chunkGenIdA = `chunk-gen-api-${Date.now()}`;
    embGenIdA = `emb-gen-api-${Date.now()}`;

    docA = await DocumentModel.create({
      userId: userA._id,
      originalName: "financial-terms.pdf",
      displayName: "Financial Terms Agreement",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 3000,
      storageProvider: StorageProvider.CLOUDINARY,
      storageKey: "fin-key",
      storagePath: "fin-path",
      processingStatus: ProcessingStatus.COMPLETED,
      activeChunkGenerationId: chunkGenIdA,
      activeEmbeddingGenerations: {
        [profileKey]: embGenIdA,
      },
    });

    docB = await DocumentModel.create({
      userId: userB._id,
      originalName: "user-b-confidential.pdf",
      displayName: "Confidential B",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 3000,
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
      content: "Interest rate is fixed at 5% per annum payable semi-annually.",
      pageStart: 1,
      pageEnd: 1,
      metadata: {
        section: "Section 2",
        heading: "Interest Rates",
      },
    });
    chunkAId = chunk._id;
  });

  after(async () => {
    await cleanupTestData(testEmailA);
    await cleanupTestData(testEmailB);
    await disconnectTestDb();
  });

  test("1. Rejects request without Authorization header with HTTP 401", async () => {
    const res = await request(app)
      .post("/api/v1/search/semantic")
      .send({ query: "What are the interest rates?" });

    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.success, false);
    assert.ok(res.body.message.includes("Authorization"));
  });

  test("2. Rejects request with malformed Authorization token with HTTP 401", async () => {
    const res = await request(app)
      .post("/api/v1/search/semantic")
      .set("Authorization", "Bearer invalid-token-string")
      .send({ query: "What are the interest rates?" });

    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.success, false);
  });

  test("3. Rejects empty query payload with HTTP 400 validation error", async () => {
    const res = await request(app)
      .post("/api/v1/search/semantic")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ query: "    " });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
    assert.strictEqual(res.body.message, "Validation failed");
    assert.ok(res.body.errors.some((e: any) => e.field === "query"));
  });

  test("4. Rejects oversized query payload with HTTP 400 validation error", async () => {
    const res = await request(app)
      .post("/api/v1/search/semantic")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ query: "x".repeat(2001) });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
    assert.strictEqual(res.body.message, "Validation failed");
  });

  test("5. Rejects malformed documentIds format with HTTP 400", async () => {
    const res = await request(app)
      .post("/api/v1/search/semantic")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        query: "What is interest?",
        documentIds: ["not-a-valid-hex-object-id"],
      });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
  });

  test("6. Rejects out-of-range topK with HTTP 400", async () => {
    const res = await request(app)
      .post("/api/v1/search/semantic")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        query: "What is interest?",
        topK: 0,
      });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
  });

  test("7. Cross-user document isolation: User A requesting User B's document returns 404 without leaking info", async () => {
    const res = await request(app)
      .post("/api/v1/search/semantic")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        query: "What is in confidential B?",
        documentIds: [docB._id.toString()],
      });

    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.success, false);
    assert.ok(res.body.message.includes("not found or are not accessible"));
  });

  test("8. Successfully performs semantic search and returns ranked traceable chunks with HTTP 200", async () => {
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
          score: 0.92345,
          chunkDoc: {
            content: "Interest rate is fixed at 5% per annum payable semi-annually.",
            pageStart: 1,
            pageEnd: 1,
            metadata: {
              section: "Section 2",
              heading: "Interest Rates",
            },
          },
          doc: {
            displayName: "Financial Terms Agreement",
            originalName: "financial-terms.pdf",
            isDeleted: false,
          },
        },
      ];

      const res = await request(app)
        .post("/api/v1/search/semantic")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          query: "What is the annual fixed interest rate?",
          documentIds: [docA._id.toString()],
          topK: 5,
        });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.message, "Semantic search completed successfully");
      assert.strictEqual(res.body.data.query, "What is the annual fixed interest rate?");
      assert.strictEqual(res.body.data.total, 1);
      assert.strictEqual(res.body.data.results.length, 1);

      const result = res.body.data.results[0];
      assert.strictEqual(result.chunkId, chunkAId.toString());
      assert.strictEqual(result.documentId, docA._id.toString());
      assert.strictEqual(result.documentName, "Financial Terms Agreement");
      assert.strictEqual(result.chunkIndex, 0);
      assert.strictEqual(
        result.text,
        "Interest rate is fixed at 5% per annum payable semi-annually."
      );
      assert.strictEqual(result.pageStart, 1);
      assert.strictEqual(result.pageEnd, 1);
      assert.strictEqual(result.section, "Section 2");
      assert.strictEqual(result.heading, "Interest Rates");
      assert.strictEqual(result.score, 0.9235);
      assert.strictEqual(result.chunkGenerationId, chunkGenIdA);
      assert.strictEqual(result.embeddingGenerationId, embGenIdA);
      assert.strictEqual(result.embeddingProfileId, profile.profileId);

      // Verify strict response privacy: no embeddings, no internal hashes, no credentials
      assert.strictEqual(result.embedding, undefined);
      assert.strictEqual(result.inputHash, undefined);
      assert.strictEqual(result.storagePath, undefined);
      assert.strictEqual(result.storageKey, undefined);
      assert.strictEqual(result.leaseToken, undefined);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });

  test("9. Rejects invalid retrieval mode with HTTP 400 validation error", async () => {
    const res = await request(app)
      .post("/api/v1/search")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        query: "test query",
        mode: "invalid_mode",
      });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
  });

  test("10. Executes hybrid search via POST /api/v1/search returning fused RRF results with HTTP 200", async () => {
    const originalVectorExecute = atlasVectorSearchService.executeVectorSearch;
    const { atlasLexicalSearchService } = await import(
      "../src/modules/search/lexical-search.service.js"
    );
    const originalLexicalExecute = atlasLexicalSearchService.executeLexicalSearch;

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
          chunkDoc: {
            content: "Interest rate is fixed at 5% per annum payable semi-annually.",
            pageStart: 1,
            pageEnd: 1,
          },
          doc: {
            displayName: "Financial Terms Agreement",
            originalName: "financial-terms.pdf",
            isDeleted: false,
          },
        },
      ];

      atlasLexicalSearchService.executeLexicalSearch = async () => [
        {
          _id: chunkAId,
          documentId: docA._id,
          generationId: chunkGenIdA,
          chunkIndex: 0,
          content: "Interest rate is fixed at 5% per annum payable semi-annually.",
          score: 12.8,
          pageStart: 1,
          pageEnd: 1,
          doc: {
            displayName: "Financial Terms Agreement",
            originalName: "financial-terms.pdf",
            isDeleted: false,
          },
        },
      ];

      const res = await request(app)
        .post("/api/v1/search")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          query: "fixed interest rate 5%",
          mode: "hybrid",
          documentIds: [docA._id.toString()],
          topK: 5,
        });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.message, "Hybrid search completed successfully");
      assert.strictEqual(res.body.data.total, 1);
      assert.strictEqual(res.body.data.results.length, 1);

      const result = res.body.data.results[0];
      assert.strictEqual(result.chunkId, chunkAId.toString());
      // Fused RRF score for rank 1 vector + rank 1 lexical with k=60:
      // 1/61 + 1/61 = 2/61 ≈ 0.032787
      assert.strictEqual(result.score, 0.032787);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalVectorExecute;
      atlasLexicalSearchService.executeLexicalSearch = originalLexicalExecute;
    }
  });

  test("11. Rejects hybrid search request with minScore with HTTP 400 validation error", async () => {
    const res = await request(app)
      .post("/api/v1/search")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({
        query: "interest rate clause",
        mode: "hybrid",
        minScore: 0.85,
      });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
    const hasMinScoreError = JSON.stringify(res.body).includes("minScore");
    assert.ok(hasMinScoreError, "Expected error response to explain that minScore cannot be used in hybrid mode");
  });

  test("12. Allows vector search request with minScore with HTTP 200", async () => {
    const originalExecute = atlasVectorSearchService.executeVectorSearch;
    try {
      atlasVectorSearchService.executeVectorSearch = async () => [];

      const res = await request(app)
        .post("/api/v1/search")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          query: "interest rate clause",
          mode: "vector",
          minScore: 0.85,
        });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.data.total, 0);
    } finally {
      atlasVectorSearchService.executeVectorSearch = originalExecute;
    }
  });
});
