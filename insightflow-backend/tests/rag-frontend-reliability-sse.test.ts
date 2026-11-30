import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import mongoose from "mongoose";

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
import { ProcessingStatus, StorageProvider } from "../src/modules/documents/document.constants.js";
import { OllamaEmbeddingProvider } from "../src/modules/embeddings/providers/ollama-embedding.provider.js";
import { getDefaultEmbeddingProfile } from "../src/modules/embeddings/embedding-profile.js";
import { generateAccessToken } from "../src/utils/jwt.util.js";
import { env } from "../src/config/env.js";
import app from "../src/app.js";

const RESUME_CHUNKS = [
  {
    section: "EDUCATION",
    heading: "Education",
    text: `EDUCATION
B.Tech in Computer Science and Engineering
Charotar University of Science and Technology (CHARUSAT), Changa, Gujarat
2022 - 2026 | Current CGPA: 8.95 / 10.0

Class XII (HSC) - Science Stream
GSEB Board | 2022 | Percentage: 86.4%

Class X (SSC)
GSEB Board | 2020 | Percentage: 91.2%`,
  },
  {
    section: "TECHNICAL SKILLS",
    heading: "Technical Skills",
    text: `TECHNICAL SKILLS
Frontend: React, TypeScript, Next.js, Tailwind CSS, Zustand, Vite, HTML5, CSS3
Backend: Node.js, Express, MongoDB, Mongoose, PostgreSQL, REST APIs, Server-Sent Events (SSE)
AI & RAG: Ollama, nomic-embed-text, Gemma 3, Hybrid Retrieval (Vector + BM25 + RRF)`,
  },
  {
    section: "PROJECTS",
    heading: "Projects",
    text: `PROJECTS
InsightFlow – Local-First Grounded RAG Knowledge Assistant
• Built an autonomous zero-cost RAG pipeline using Node.js, Express, MongoDB Community, and Ollama.
• Implemented hybrid retrieval combining dense vector search with BM25 lexical scoring and RRF fusion.
• Added real-time Server-Sent Events (SSE) streaming with strict citation validation.

DevPulse – Developer Productivity Dashboard
• Created a React and TypeScript dashboard for tracking GitHub PR cycle times and CI health.

APIForge – Automated OpenAPI Mock Server
• Built a Node.js CLI tool to generate mock REST endpoints from OpenAPI 3.1 specifications.`,
  },
  {
    section: "ACHIEVEMENTS",
    heading: "Achievements",
    text: `ACHIEVEMENTS
• Winner, Smart India Hackathon (SIH) Regional Round 2024 for AI-assisted document verification.
• Top 5 Finalist, CHARUSAT TechFest Coding Challenge 2024 among 120+ teams.
• Solved 450+ algorithmic problems across LeetCode and CodeChef.`,
  },
];

interface ParsedSSEEvent {
  event: string;
  data: any;
}

async function parseSSEStream(response: Response): Promise<ParsedSSEEvent[]> {
  const text = await response.text();
  const blocks = text.split(/\r?\n\r?\n/).filter((b) => b.trim().length > 0);
  const events: ParsedSSEEvent[] = [];
  for (const block of blocks) {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
      }
    }
    if (dataLines.length > 0) {
      const raw = dataLines.join("\n");
      try {
        events.push({ event: eventName, data: JSON.parse(raw) });
      } catch {
        events.push({ event: eventName, data: raw });
      }
    }
  }
  return events;
}

async function checkOllamaReady(): Promise<boolean> {
  try {
    const res = await fetch(`${env.OLLAMA_BASE_URL}/api/tags`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return false;
    const json: any = await res.json();
    const names: string[] = (json.models ?? []).map((m: any) => String(m.name || ""));
    return (
      names.some((n) => n.startsWith("nomic-embed-text")) &&
      names.some((n) => n.startsWith("gemma3"))
    );
  } catch {
    return false;
  }
}

const isLocalOllamaEnabled =
  env.RETRIEVAL_ENGINE === "local" &&
  env.EMBEDDING_PROVIDER === "ollama" &&
  env.LLM_PROVIDER === "ollama";

describe("Frontend RAG Reliability HTTP SSE Integration Tests (insightflow_test)", () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const testEmail = `sse-reliability-${runId}@insightflow-test.io`;

  let user: any;
  let doc: any;
  let server: http.Server;
  let baseUrl: string;
  let token: string;
  let ollamaReady = false;

  before(async () => {
    if (!isLocalOllamaEnabled) {
      return;
    }

    ollamaReady = await checkOllamaReady();
    if (!ollamaReady) {
      return;
    }

    const dbName = extractAndValidateDatabaseName(process.env.TEST_MONGODB_URI || "");
    assert.strictEqual(dbName, "insightflow_test");

    await connectTestDb();
    await cleanupTestData(testEmail);

    user = await User.create({
      fullName: "SSE Reliability Test User",
      email: testEmail,
      passwordHash: "hashed_pw_123",
    });

    doc = await DocumentModel.create({
      userId: user._id,
      originalName: "Devam_Resume.pdf",
      displayName: "Devam_Resume.pdf",
      mimeType: "application/pdf",
      extension: ".pdf",
      fileSize: 12345,
      storagePath: `test/${runId}/resume.pdf`,
      storageKey: `test/${runId}/resume.pdf`,
      storageProvider: StorageProvider.LOCAL,
      processingStatus: ProcessingStatus.COMPLETED,
    });

    const chunkGenId = `cg-${runId}`;
    await ChunkGeneration.create({
      userId: user._id,
      documentId: doc._id,
      generationId: chunkGenId,
      status: ChunkGenerationStatus.ACTIVE,
      expectedChunkCount: RESUME_CHUNKS.length,
      stagedChunkCount: RESUME_CHUNKS.length,
      extractionVersion: 1,
    });

    const profile = getDefaultEmbeddingProfile();
    const embGenId = `eg-${runId}`;
    const dummyId = new mongoose.Types.ObjectId();
    await EmbeddingGeneration.create({
      userId: user._id,
      documentId: doc._id,
      chunkGenerationId: chunkGenId,
      embeddingGenerationId: embGenId,
      extractionId: dummyId,
      extractionVersion: 1,
      jobId: dummyId,
      embeddingProfileId: profile.profileId,
      provider: profile.provider,
      model: profile.model,
      dimensions: profile.dimensions,
      profileVersion: profile.version,
      status: EmbeddingGenerationStatus.ACTIVE,
      expectedChunkCount: RESUME_CHUNKS.length,
      stagedEmbeddingCount: RESUME_CHUNKS.length,
    });

    doc.activeChunkGenerationId = chunkGenId;
    doc.activeEmbeddingGenerations = new Map([[profile.profileId, embGenId]]) as any;
    await doc.save();

    const embedder = new OllamaEmbeddingProvider({ baseURL: env.OLLAMA_BASE_URL });
    const embRes = await embedder.embed({
      texts: RESUME_CHUNKS.map((c) => c.text),
      model: profile.model,
      dimensions: profile.dimensions,
      inputType: "document",
    });

    for (let i = 0; i < RESUME_CHUNKS.length; i++) {
      const c = RESUME_CHUNKS[i];
      const chunk = await DocumentChunk.create({
        userId: user._id,
        documentId: doc._id,
        generationId: chunkGenId,
        chunkIndex: i,
        content: c.text,
        tokenCount: Math.ceil(c.text.length / 4),
        pageStart: 1,
        pageEnd: 1,
        metadata: { section: c.section, heading: c.heading },
      });

      await DocumentEmbedding.create({
        userId: user._id,
        documentId: doc._id,
        chunkId: chunk._id,
        chunkIndex: i,
        chunkGenerationId: chunkGenId,
        embeddingGenerationId: embGenId,
        embeddingProfileId: profile.profileId,
        provider: profile.provider,
        model: profile.model,
        dimensions: profile.dimensions,
        inputHash: crypto.createHash("sha256").update(c.text).digest("hex"),
        embedding: embRes.vectors[i].embedding,
      });
    }

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
    token = generateAccessToken({
      sub: user._id.toString(),
      email: testEmail,
      role: "user",
      sessionId: new mongoose.Types.ObjectId().toString(),
      tokenVersion: 0,
    });
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (user) {
      await cleanupTestData(testEmail);
      await disconnectTestDb();
    }
  });

  async function createConversation(): Promise<string> {
    const res = await fetch(`${baseUrl}/conversations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        title: "SSE Reliability Test",
        documentIds: [doc._id.toString()],
      }),
    });
    assert.strictEqual(res.status, 201);
    const json: any = await res.json();
    return json.data.conversation.id || json.data.conversation._id;
  }

  async function sendSSEQuery(convId: string, content: string): Promise<{
    status: number;
    events: ParsedSSEEvent[];
    completed: any;
    errorEvent: any;
  }> {
    const res = await fetch(`${baseUrl}/conversations/${convId}/messages/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Accept: "text/event-stream",
      },
      body: JSON.stringify({ content }),
    });
    const events = await parseSSEStream(res);
    const completed = events.find((e) => e.event === "completed")?.data;
    const errorEvent = events.find((e) => e.event === "error")?.data;
    return { status: res.status, events, completed, errorEvent };
  }

  test("1. Typo query 'Where i stuing' returns CHARUSAT with Education citation", async (t) => {
    if (!isLocalOllamaEnabled || !ollamaReady) {
      t.skip("Requires local Ollama + RETRIEVAL_ENGINE=local");
      return;
    }
    const convId = await createConversation();
    const { status, completed, errorEvent } = await sendSSEQuery(convId, "Where i stuing");
    assert.strictEqual(status, 200);
    assert.strictEqual(errorEvent, undefined, `Unexpected SSE error: ${JSON.stringify(errorEvent)}`);
    assert.ok(completed, "Expected completed SSE event");
    assert.match(completed.content, /charotar|charusat/i);
    assert.ok(completed.citations.length >= 1, "Expected at least one citation");
    assert.strictEqual(completed.citations[0].section, "EDUCATION");
  });

  test("2. Standard query 'Where am I studying?' returns CHARUSAT with Education citation", async (t) => {
    if (!isLocalOllamaEnabled || !ollamaReady) {
      t.skip("Requires local Ollama + RETRIEVAL_ENGINE=local");
      return;
    }
    const convId = await createConversation();
    const { status, completed, errorEvent } = await sendSSEQuery(convId, "Where am I studying?");
    assert.strictEqual(status, 200);
    assert.strictEqual(errorEvent, undefined);
    assert.ok(completed);
    assert.match(completed.content, /charotar|charusat/i);
    assert.ok(completed.citations.length >= 1);
    assert.strictEqual(completed.citations[0].section, "EDUCATION");
  });

  test("3. Short single-word query 'frontend' succeeds via SSE with Technical Skills citation", async (t) => {
    if (!isLocalOllamaEnabled || !ollamaReady) {
      t.skip("Requires local Ollama + RETRIEVAL_ENGINE=local");
      return;
    }
    const convId = await createConversation();
    const { status, completed, errorEvent } = await sendSSEQuery(convId, "frontend");
    assert.strictEqual(status, 200);
    assert.strictEqual(errorEvent, undefined, `Unexpected SSE error: ${JSON.stringify(errorEvent)}`);
    assert.ok(completed);
    assert.strictEqual(completed.insufficientEvidence, false);
    assert.match(completed.content, /react/i);
    assert.match(completed.content, /typescript/i);
    assert.ok(completed.citations.length >= 1);
  });

  test("4. 'What frontend technologies do I know?' returns frontend stack with citation", async (t) => {
    if (!isLocalOllamaEnabled || !ollamaReady) {
      t.skip("Requires local Ollama + RETRIEVAL_ENGINE=local");
      return;
    }
    const convId = await createConversation();
    const { status, completed, errorEvent } = await sendSSEQuery(
      convId,
      "What frontend technologies do I know?"
    );
    assert.strictEqual(status, 200);
    assert.strictEqual(errorEvent, undefined);
    assert.ok(completed);
    assert.strictEqual(completed.insufficientEvidence, false);
    assert.match(completed.content, /react/i);
    assert.ok(completed.citations.length >= 1);
  });

  test("5. 'What are my achievements?' and 'What are my other achievements?' succeed with citations", async (t) => {
    if (!isLocalOllamaEnabled || !ollamaReady) {
      t.skip("Requires local Ollama + RETRIEVAL_ENGINE=local");
      return;
    }
    const convId = await createConversation();
    const r1 = await sendSSEQuery(convId, "What are my achievements?");
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.errorEvent, undefined, `Unexpected SSE error: ${JSON.stringify(r1.errorEvent)}`);
    assert.ok(r1.completed);
    assert.match(r1.completed.content, /smart india hackathon|sih/i);
    assert.ok(r1.completed.citations.length >= 1);

    const r2 = await sendSSEQuery(convId, "What are my other achievements?");
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.errorEvent, undefined);
    assert.ok(r2.completed);
    assert.match(r2.completed.content, /charusat|techfest|450\+|leetcode|codechef/i);
    assert.ok(r2.completed.citations.length >= 1);
  });

  test("6. 'What are my skills?' returns technical skills with citation", async (t) => {
    if (!isLocalOllamaEnabled || !ollamaReady) {
      t.skip("Requires local Ollama + RETRIEVAL_ENGINE=local");
      return;
    }
    const convId = await createConversation();
    const { status, completed, errorEvent } = await sendSSEQuery(convId, "What are my skills?");
    assert.strictEqual(status, 200);
    assert.strictEqual(errorEvent, undefined);
    assert.ok(completed);
    assert.strictEqual(completed.insufficientEvidence, false);
    assert.match(completed.content, /react|node\.js|mongodb|typescript/i);
    assert.ok(completed.citations.length >= 1);
  });

  test("7. 'What are my other projects?' returns project details with citation", async (t) => {
    if (!isLocalOllamaEnabled || !ollamaReady) {
      t.skip("Requires local Ollama + RETRIEVAL_ENGINE=local");
      return;
    }
    const convId = await createConversation();
    await sendSSEQuery(convId, "Tell me about my InsightFlow project.");
    const r2 = await sendSSEQuery(convId, "What are my other projects?");
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.errorEvent, undefined);
    assert.ok(r2.completed);
    assert.match(r2.completed.content, /devpulse|apiforge/i);
    assert.ok(r2.completed.citations.length >= 1);
  });

  test("8. Multi-question message with 3 independently answerable resume questions answers all 3", async (t) => {
    if (!isLocalOllamaEnabled || !ollamaReady) {
      t.skip("Requires local Ollama + RETRIEVAL_ENGINE=local");
      return;
    }
    const convId = await createConversation();
    const { status, completed, errorEvent } = await sendSSEQuery(
      convId,
      "1. Where am I studying? 2. What frontend technologies do I know? 3. What are my achievements?"
    );
    assert.strictEqual(status, 200);
    assert.strictEqual(errorEvent, undefined);
    assert.ok(completed);
    assert.match(completed.content, /charotar|charusat/i);
    assert.match(completed.content, /react/i);
    assert.match(completed.content, /smart india hackathon|sih|techfest|450/i);
    assert.ok(completed.citations.length >= 2, "Expected citations across multiple sections");
  });

  test("9. 'What are others answers?' resolves from history or asks for clarification without false no-info", async (t) => {
    if (!isLocalOllamaEnabled || !ollamaReady) {
      t.skip("Requires local Ollama + RETRIEVAL_ENGINE=local");
      return;
    }
    // Without prior history: should ask for clarification or list available sections, not claim no info
    const convId = await createConversation();
    const r1 = await sendSSEQuery(convId, "What are others answers?");
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.errorEvent, undefined);
    assert.ok(r1.completed);
    assert.doesNotMatch(
      r1.completed.content,
      /do not contain enough information|couldn't find enough relevant information/i
    );
    assert.match(
      r1.completed.content,
      /clarif|which|topic|section|education|skills|projects|achievements/i
    );
  });

  test("10. Unsupported question ('What is my MBA GPA?') returns insufficient evidence", async (t) => {
    if (!isLocalOllamaEnabled || !ollamaReady) {
      t.skip("Requires local Ollama + RETRIEVAL_ENGINE=local");
      return;
    }
    const convId = await createConversation();
    const { status, completed, errorEvent } = await sendSSEQuery(convId, "What is my MBA GPA?");
    assert.strictEqual(status, 200);
    assert.strictEqual(errorEvent, undefined);
    assert.ok(completed);
    assert.strictEqual(completed.insufficientEvidence, true);
  });
});
