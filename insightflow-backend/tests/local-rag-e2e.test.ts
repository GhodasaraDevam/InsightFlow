import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import mongoose, { Types } from "mongoose";

import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";
import { extractAndValidateDatabaseName } from "./test-env-guard.js";
import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";
import { ChunkGeneration } from "../src/modules/document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../src/modules/document-chunks/chunk-generation.types.js";
import { DocumentEmbedding } from "../src/modules/embeddings/document-embedding.model.js";
import { EmbeddingGeneration } from "../src/modules/embeddings/embedding-generation.model.js";
import { EmbeddingGenerationStatus } from "../src/modules/embeddings/embedding-generation.types.js";
import { Conversation } from "../src/modules/conversations/conversation.model.js";
import { Message } from "../src/modules/messages/message.model.js";
import { ProcessingJob } from "../src/modules/processing-jobs/processing-job.model.js";
import { JobType, JobStatus } from "../src/modules/processing-jobs/processing-job.constants.js";
import { ProcessingStatus, StorageProvider } from "../src/modules/documents/document.constants.js";
import { MessageRole, MessageStatus } from "../src/modules/messages/message.constants.js";

import { DocumentService } from "../src/modules/documents/document.service.js";
import { DocumentWorker } from "../src/workers/document-worker.js";
import { localStorageProvider } from "../src/modules/storage/local-storage.provider.js";
import { RetrievalService } from "../src/modules/search/retrieval.service.js";
import { GroundedAnswerService } from "../src/modules/rag/grounded-answer.service.js";
import { ConversationRAGService } from "../src/modules/rag/conversation-rag.service.js";
import { QueryRewriterService } from "../src/modules/rag/query-rewriter/query-rewriter.service.js";
import { MockLLMProvider } from "../src/modules/rag/llm/mock-llm.provider.js";
import { MockRerankerProvider } from "../src/modules/search/reranking/providers/mock-reranker.provider.js";
import { RerankingService } from "../src/modules/search/reranking/reranking.service.js";
import { SSEWriter } from "../src/modules/rag/sse/sse-writer.js";
import { buildEmbeddingProfileId, sanitizeProfileKey } from "../src/modules/embeddings/embedding-profile.js";
import { generateDeterministicVector } from "../src/modules/embeddings/providers/mock-embedding.provider.js";
import { env } from "../src/config/env.js";

const VALID_PDF_CONTENT = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>
endobj
4 0 obj
<< /Length 246 >>
stream
BT
/F1 16 Tf
50 720 Td
(InsightFlow Architecture Overview: The system supports an autonomous zero-cost local RAG pipeline.) Tj
0 -30 Td
(It uses Ollama for local embeddings with nomic-embed-text and Gemma 3 for grounded question answering.) Tj
ET
endstream
endobj
5 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
xref
0 6
${"0000000000 65535 f "}
${"0000000009 00000 n "}
${"0000000058 00000 n "}
${"0000000115 00000 n "}
${"0000000241 00000 n "}
${"0000000538 00000 n "}
trailer
<< /Size 6 /Root 1 0 R >>
startxref
608
%%EOF`;

describe("Phase 5.0.8: End-to-End Local RAG Integration Pipeline Tests", () => {
  const testRunId = crypto.randomUUID().slice(0, 8);
  const testUserAEmail = `e2e-rag-user-a-${testRunId}@insightflow-test.io`;
  const testUserBEmail = `e2e-rag-user-b-${testRunId}@insightflow-test.io`;

  let userA: any;
  let userB: any;
  let sharedDocId: Types.ObjectId;
  let tempStorageDir: string;
  let originalStorageProvider: string;
  let originalLocalStoragePath: string;
  let originalEmbeddingProvider: string;
  let originalEmbeddingModel: string;
  let originalEmbeddingDimensions: number;
  let originalLlmProvider: string;
  let originalLlmModel: string;
  let originalRetrievalEngine: string;
  let isReplicaSet = false;

  let mockLLM: MockLLMProvider;
  let mockReranker: MockRerankerProvider;
  let localRetrievalService: RetrievalService;
  let groundedAnswerService: GroundedAnswerService;
  let queryRewriterService: QueryRewriterService;
  let conversationRAGService: ConversationRAGService;

  before(async () => {
    // 1. Enforce strict database name validation
    const activeTestUri = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/insightflow_test";
    const dbName = extractAndValidateDatabaseName(activeTestUri);
    assert.strictEqual(dbName, "insightflow_test", "Integration tests must only execute against 'insightflow_test'");
    assert.notStrictEqual(dbName, "insightflow_local", "Must NEVER connect test suite to 'insightflow_local'");

    await connectTestDb();
    await cleanupTestData(testUserAEmail);
    await cleanupTestData(testUserBEmail);

    // Check if connected MongoDB deployment supports multi-document transactions (replica set)
    try {
      const admin = mongoose.connection.db!.admin();
      await admin.command({ replSetGetStatus: 1 });
      isReplicaSet = true;
    } catch {
      isReplicaSet = false;
    }

    // 2. Setup isolated temporary filesystem directory for documents
    tempStorageDir = path.join(os.tmpdir(), `insightflow_e2e_storage_${testRunId}`);
    await fs.mkdir(tempStorageDir, { recursive: true, mode: 0o700 });

    originalStorageProvider = env.STORAGE_PROVIDER;
    originalLocalStoragePath = env.LOCAL_STORAGE_PATH;
    originalEmbeddingProvider = env.EMBEDDING_PROVIDER;
    originalEmbeddingModel = env.EMBEDDING_MODEL;
    originalEmbeddingDimensions = env.EMBEDDING_DIMENSIONS;
    originalLlmProvider = env.LLM_PROVIDER;
    originalLlmModel = env.LLM_MODEL;
    originalRetrievalEngine = env.RETRIEVAL_ENGINE;

    (env as { STORAGE_PROVIDER: string }).STORAGE_PROVIDER = "local";
    (env as { LOCAL_STORAGE_PATH: string }).LOCAL_STORAGE_PATH = tempStorageDir;
    (localStorageProvider as unknown as { storageRoot: string }).storageRoot = tempStorageDir;
    (env as { EMBEDDING_PROVIDER: string }).EMBEDDING_PROVIDER = "ollama";
    (env as { EMBEDDING_MODEL: string }).EMBEDDING_MODEL = "nomic-embed-text";
    (env as { EMBEDDING_DIMENSIONS: number }).EMBEDDING_DIMENSIONS = 768;
    (env as { LLM_PROVIDER: string }).LLM_PROVIDER = "ollama";
    (env as { LLM_MODEL: string }).LLM_MODEL = "gemma3:4b";
    (env as { RETRIEVAL_ENGINE: string }).RETRIEVAL_ENGINE = "local";

    // 3. Create isolated test tenants
    userA = await User.create({
      email: testUserAEmail,
      passwordHash: "hashed_password_1234",
      fullName: "Local RAG User A",
    });

    userB = await User.create({
      email: testUserBEmail,
      passwordHash: "hashed_password_5678",
      fullName: "Local RAG User B",
    });

    // 4. Initialize providers with exact Ollama Nomic 768-dim profile and Gemma 3 model
    mockLLM = new MockLLMProvider();
    mockReranker = new MockRerankerProvider();
    const rerankingService = new RerankingService({ provider: mockReranker });

    localRetrievalService = new RetrievalService({
      retrievalEngine: "local",
      rerankingService,
    });

    groundedAnswerService = new GroundedAnswerService({
      retrieval: localRetrievalService,
      llmProvider: mockLLM,
    });

    queryRewriterService = new QueryRewriterService({
      llmProvider: mockLLM,
    });

    conversationRAGService = new ConversationRAGService({
      groundedAnswerService,
      queryRewriterService,
    });
  });

  after(async () => {
    // Restore env and localStorageProvider
    (env as { STORAGE_PROVIDER: string }).STORAGE_PROVIDER = originalStorageProvider;
    (env as { LOCAL_STORAGE_PATH: string }).LOCAL_STORAGE_PATH = originalLocalStoragePath;
    (localStorageProvider as unknown as { storageRoot: string }).storageRoot = originalLocalStoragePath;
    (env as { EMBEDDING_PROVIDER: string }).EMBEDDING_PROVIDER = originalEmbeddingProvider;
    (env as { EMBEDDING_MODEL: string }).EMBEDDING_MODEL = originalEmbeddingModel;
    (env as { EMBEDDING_DIMENSIONS: number }).EMBEDDING_DIMENSIONS = originalEmbeddingDimensions;
    (env as { LLM_PROVIDER: string }).LLM_PROVIDER = originalLlmProvider;
    (env as { LLM_MODEL: string }).LLM_MODEL = originalLlmModel;
    (env as { RETRIEVAL_ENGINE: string }).RETRIEVAL_ENGINE = originalRetrievalEngine;

    // Clean up temporary storage directory
    try {
      await fs.rm(tempStorageDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }

    await cleanupTestData(testUserAEmail);
    await cleanupTestData(testUserBEmail);
    await disconnectTestDb();
  });

  test("1. End-to-end Local Document Upload, Storage & Processing Lifecycle", async (t) => {
    const documentService = new DocumentService();
    const pdfBuffer = Buffer.from(VALID_PDF_CONTENT, "utf8");

    const mockFile: Express.Multer.File = {
      buffer: pdfBuffer,
      originalname: "enterprise-architecture.pdf",
      fieldname: "file",
      encoding: "7bit",
      mimetype: "application/pdf",
      size: pdfBuffer.length,
      stream: null as any,
      destination: "",
      filename: "",
      path: "",
    };

    // Stage A: Document Upload & Local Filesystem Storage
    const uploadResult = await documentService.uploadDocument(userA._id.toString(), mockFile);
    assert.ok(uploadResult.id, "Upload must return a valid document ID");
    assert.strictEqual(uploadResult.storageProvider, "local");
    assert.strictEqual(uploadResult.originalName, "enterprise-architecture.pdf");
    assert.strictEqual(uploadResult.processingStatus, ProcessingStatus.QUEUED);

    const docId = new Types.ObjectId(uploadResult.id);
    const dbDoc = await DocumentModel.findById(docId);
    assert.ok(dbDoc, "Document record must exist in MongoDB");
    assert.strictEqual(dbDoc.storageProvider, StorageProvider.LOCAL);
    assert.ok(dbDoc.storageKey, "Document must have opaque storageKey");
    assert.strictEqual(dbDoc.fileSize, pdfBuffer.length);

    // Verify physical file was persisted on the filesystem
    const diskContent = await localStorageProvider.read(dbDoc.storageKey, {
      checksum: dbDoc.checksum,
      expectedSize: dbDoc.fileSize,
    });
    assert.strictEqual(diskContent.toString("utf8"), VALID_PDF_CONTENT);

    // Verify initial ProcessingJob enqueued with autoEnqueueEmbedding: true
    const initialJob = await ProcessingJob.findOne({
      documentId: docId,
      userId: userA._id,
      jobType: JobType.FULL_PROCESSING,
    });
    assert.ok(initialJob, "FULL_PROCESSING job must be enqueued");
    assert.strictEqual(initialJob.status, JobStatus.QUEUED);
    assert.strictEqual(initialJob.metadata?.autoEnqueueEmbedding, true);

    sharedDocId = docId;

    assert.strictEqual(isReplicaSet, true, "MongoDB deployment must be a replica set (mongod --replSet rs0)");

    // Stage B: Worker execution when running with replica set
    const worker = new DocumentWorker({
      workerId: `worker-e2e-${testRunId}`,
      userId: userA._id,
      pollIntervalMs: 100,
    });

    const chunkingJob = await worker.processNextJob();
    assert.ok(chunkingJob, "Worker must process FULL_PROCESSING job");
    const dbChunkingJob = await ProcessingJob.findById(chunkingJob._id);
    assert.strictEqual(dbChunkingJob?.status, JobStatus.COMPLETED);

    const docAfterChunking = await DocumentModel.findById(docId);
    assert.ok(docAfterChunking?.activeChunkGenerationId);
    assert.strictEqual(docAfterChunking.processingStatus, ProcessingStatus.COMPLETED);

    const embeddingJob = await worker.processNextJob();
    assert.ok(embeddingJob, "Worker must process follow-up EMBEDDING job");
    const dbEmbeddingJob = await ProcessingJob.findById(embeddingJob._id);
    assert.strictEqual(dbEmbeddingJob?.status, JobStatus.COMPLETED);

    await worker.stop(5000);

    const docAfterEmbed = await DocumentModel.findById(docId);
    assert.strictEqual(docAfterEmbed?.embeddingStatus, "completed");

    const profileId = buildEmbeddingProfileId("ollama", "nomic-embed-text", 768, "v1");
    const activeGenId =
      (docAfterEmbed?.activeEmbeddingGenerations as any)?.get?.(sanitizeProfileKey(profileId)) ??
      docAfterEmbed?.activeEmbeddingGenerations?.[sanitizeProfileKey(profileId)] ??
      (docAfterEmbed?.toObject?.() as any)?.activeEmbeddingGenerations?.[sanitizeProfileKey(profileId)];
    assert.ok(activeGenId, "Document must have active embedding generation lineage");

    const storedEmbeddings = await DocumentEmbedding.find({ documentId: docId });
    assert.ok(storedEmbeddings.length > 0, "Embeddings must be stored in MongoDB");
    assert.strictEqual(storedEmbeddings[0].dimensions, 768, "Dimensions must be 768");
  });

  test("2. End-to-end Local Hybrid Retrieval, Reranking, Grounded Citations & SSE Streaming", async () => {
    assert.ok(sharedDocId, "sharedDocId must be set by Test 1");
    const docA = await DocumentModel.findById(sharedDocId);
    assert.ok(docA, "Document processed by worker must exist in MongoDB");

    const profileId = buildEmbeddingProfileId("ollama", "nomic-embed-text", 768, "v1");

    const chunks = await DocumentChunk.find({ documentId: docA._id }).sort({ chunkIndex: 1 });
    assert.ok(chunks.length > 0, "Document must have persisted chunks from worker extraction");
    const chunk1 = chunks[0];

    // -------------------------------------------------------------------------
    // Stage D: Local Retrieval (Vector + BM25 + RRF + Mock Reranking)
    // -------------------------------------------------------------------------

    // D1. Local Vector Search
    const vectorResult = await localRetrievalService.search(userA._id.toString(), {
      query: "What model does InsightFlow use?",
      mode: "vector",
      topK: 5,
      profileId,
      documentIds: [docA._id.toString()],
    });
    assert.ok(vectorResult.results.length > 0, "Vector retrieval must return results");
    assert.strictEqual(vectorResult.results[0].rankingMethod, "vector");

    // D2. Local Hybrid Search (RRF) with Mock Reranking
    // First, verify that rerank=true is rejected when RERANKER_ENABLED=false
    await assert.rejects(
      () =>
        localRetrievalService.search(userA._id.toString(), {
          query: "architecture Gemma 3 zero-cost",
          mode: "hybrid",
          topK: 5,
          profileId,
          rerank: true,
          documentIds: [docA._id.toString()],
        }),
      (err: any) => err.message.includes("RERANKER_ENABLED=false")
    );

    // Explicitly enable reranker to verify mock reranker execution
    (env as { RERANKER_ENABLED: boolean }).RERANKER_ENABLED = true;

    const hybridResult = await localRetrievalService.search(userA._id.toString(), {
      query: "architecture Gemma 3 zero-cost",
      mode: "hybrid",
      topK: 5,
      profileId,
      rerank: true,
      documentIds: [docA._id.toString()],
    });
    assert.ok(hybridResult.results.length > 0, "Hybrid retrieval must return results");
    assert.strictEqual(hybridResult.results[0].rankingMethod, "rerank");
    assert.ok(hybridResult.results[0].text.includes("InsightFlow Architecture"));

    (env as { RERANKER_ENABLED: boolean }).RERANKER_ENABLED = false;

    // D3. Tenant Isolation Check: User B cannot retrieve User A's chunks
    const userBSearchResult = await localRetrievalService.search(userB._id.toString(), {
      query: "InsightFlow Enterprise Architecture",
      mode: "hybrid",
      topK: 5,
      profileId,
    });
    assert.strictEqual(userBSearchResult.results.length, 0, "Cross-tenant retrieval must return zero results");

    // -------------------------------------------------------------------------
    // Stage E: Grounded Answer Generation with Citations
    // -------------------------------------------------------------------------
    mockLLM.configure({
      fixedResponse: {
        answer: "InsightFlow utilizes Gemma 3 and nomic-embed-text for zero-cost operation [S1].",
        citations: ["S1"],
        insufficientEvidence: false,
      },
    });

    const groundedAnswer = await groundedAnswerService.generateAnswer(userA._id.toString(), {
      query: "How does InsightFlow operate at zero cost?",
      documentIds: [docA._id.toString()],
      profileId,
      minScore: 0.0,
    });

    assert.strictEqual(groundedAnswer.insufficientEvidence, false);
    assert.ok(groundedAnswer.answer.includes("Gemma 3"));
    assert.strictEqual(groundedAnswer.citations.length, 1);
    assert.strictEqual(groundedAnswer.citations[0].sourceId, "S1");
    assert.strictEqual(groundedAnswer.citations[0].documentId, docA._id.toString());
    assert.strictEqual(groundedAnswer.citations[0].chunkId, chunk1._id.toString());

    // -------------------------------------------------------------------------
    // Stage F: Conversation Persistence & Real-Time SSE Streaming
    // -------------------------------------------------------------------------
    const conversation = await Conversation.create({
      userId: userA._id,
      title: "Local RAG E2E Test Conversation",
      documentIds: [docA._id],
      status: "active",
      messageCount: 0,
    });

    const emittedEvents: Array<{ event: string; data: any }> = [];
    const mockRes: any = {
      status: () => mockRes,
      setHeader: () => mockRes,
      flushHeaders: () => {},
      headersSent: false,
      writeHead: () => {},
      write: (data: string) => {
        const lines = data.split("\n");
        let event = "message";
        let payload = "";
        for (const line of lines) {
          if (line.startsWith("event:")) event = line.replace("event:", "").trim();
          if (line.startsWith("data:")) payload = line.replace("data:", "").trim();
        }
        if (payload) {
          try {
            emittedEvents.push({ event, data: JSON.parse(payload) });
          } catch {
            emittedEvents.push({ event, data: payload });
          }
        }
      },
      flush: () => {},
      end: () => {},
      on: () => {},
      once: () => {},
      removeListener: () => {},
      emit: () => {},
      writableEnded: false,
    };

    const sseWriter = new SSEWriter(mockRes);

    await conversationRAGService.processMessageStream(
      userA._id.toString(),
      conversation._id.toString(),
      {
        content: "What models are used in InsightFlow?",
        documentIds: [docA._id.toString()],
        profileId,
        minScore: 0.0,
        requestId: `req-${testRunId}`,
      },
      sseWriter
    );

    // Verify durable conversation and message persistence in MongoDB
    const persistedMessages = await Message.find({
      conversationId: conversation._id,
      userId: userA._id,
    }).sort({ sequence: 1 });

    assert.strictEqual(persistedMessages.length, 2, "Both user and assistant messages must be saved");
    assert.strictEqual(persistedMessages[0].role, MessageRole.USER);
    assert.strictEqual(persistedMessages[0].sequence, 1);
    assert.strictEqual(persistedMessages[1].role, MessageRole.ASSISTANT);
    assert.strictEqual(persistedMessages[1].sequence, 2);
    assert.strictEqual(persistedMessages[1].status, MessageStatus.COMPLETED);
    assert.ok(persistedMessages[1].citations.length > 0, "Assistant message must persist validated citations");

    // Verify SSE Event Sequence
    const eventTypes = emittedEvents.map((e) => e.event);
    assert.ok(eventTypes.includes("start"), "SSE must emit 'start' event");
    assert.ok(eventTypes.includes("metadata"), "SSE must emit 'metadata' event");
    assert.ok(eventTypes.includes("delta"), "SSE must emit 'delta' event");
    assert.ok(eventTypes.includes("citation"), "SSE must emit 'citation' event");
    assert.ok(eventTypes.includes("completed"), "SSE must emit 'completed' event");

    // -------------------------------------------------------------------------
    // Verification: Soft-deleted document exclusion
    // -------------------------------------------------------------------------
    await DocumentModel.updateOne({ _id: docA._id }, { $set: { isDeleted: true } });

    const postDeleteSearch = await localRetrievalService.search(userA._id.toString(), {
      query: "architecture",
      mode: "hybrid",
      topK: 5,
      profileId,
    });
    assert.strictEqual(postDeleteSearch.results.length, 0, "Soft-deleted documents must be excluded from retrieval");
  });
});
