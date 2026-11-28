import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { GroundedAnswerService, INSUFFICIENT_EVIDENCE_DEFAULT_MESSAGE } from "../src/modules/rag/grounded-answer.service.js";
import { ContextAssemblyService } from "../src/modules/rag/context-assembly.service.js";
import { MockLLMProvider } from "../src/modules/rag/llm/mock-llm.provider.js";
import {
  RAGError,
  CitationValidationError,
} from "../src/modules/rag/rag.types.js";
import type { SearchResultItem } from "../src/modules/search/search.types.js";

function makeSearchResultItem(overrides: Partial<SearchResultItem> = {}): SearchResultItem {
  const id = Math.random().toString(36).substring(2, 10);
  return {
    chunkId: overrides.chunkId ?? `chunk-${id}`,
    documentId: overrides.documentId ?? new Types.ObjectId().toString(),
    documentName: overrides.documentName ?? "employment-agreement.pdf",
    chunkIndex: overrides.chunkIndex ?? 0,
    text: overrides.text ?? "Employees are entitled to 20 business days of paid annual leave.",
    score: overrides.score ?? 0.88,
    pageStart: overrides.pageStart ?? 4,
    pageEnd: overrides.pageEnd ?? 5,
    section: overrides.section ?? "Benefits",
    heading: overrides.heading ?? "Vacation Policy",
    chunkGenerationId: "cg-test",
    embeddingGenerationId: "eg-test",
    embeddingProfileId: "openai-text-embedding-3-small-1536",
  };
}

describe("Phase 4.6: Grounded Answer Generation & Citation Validation Tests", () => {
  let mockLLM: MockLLMProvider;
  let mockRetrieval: any;
  let answerService: GroundedAnswerService;
  const testUserId = new Types.ObjectId();

  beforeEach(() => {
    mockLLM = new MockLLMProvider();
    mockRetrieval = {
      search: async () => ({
        query: "What is the vacation policy?",
        results: [makeSearchResultItem({ chunkId: "chunk-s1", score: 0.90 })],
        total: 1,
      }),
    };
    answerService = new GroundedAnswerService({
      retrieval: mockRetrieval,
      contextAssembly: new ContextAssemblyService(),
      llmProvider: mockLLM,
      strictCitationValidation: true,
    });
  });

  test("1. Generates grounded answer with valid verified source citations", async () => {
    mockLLM.configure({
      fixedResponse: {
        answer: "Employees receive 20 days of annual vacation [S1].",
        citations: ["S1"],
        insufficientEvidence: false,
      },
    });

    const response = await answerService.generateAnswer(testUserId, {
      query: "What is the vacation policy?",
    });

    assert.strictEqual(response.answer, "Employees receive 20 days of annual vacation [S1].");
    assert.strictEqual(response.insufficientEvidence, false);
    assert.strictEqual(response.citations.length, 1);

    const cit = response.citations[0];
    assert.strictEqual(cit.sourceId, "S1");
    assert.strictEqual(cit.chunkId, "chunk-s1");
    assert.strictEqual(cit.documentName, "employment-agreement.pdf");
    assert.strictEqual(cit.pageStart, 4);
    assert.strictEqual(cit.pageEnd, 5);
    assert.strictEqual(cit.section, "Benefits");
    assert.strictEqual(cit.heading, "Vacation Policy");
    assert.strictEqual(cit.snippet, "Employees are entitled to 20 business days of paid annual leave.");
    assert.strictEqual(response.retrieval.retrievedChunks, 1);
    assert.strictEqual(response.retrieval.usedChunks, 1);
  });

  test("2. Rejects unknown or fabricated source citation (strict validation)", async () => {
    mockLLM.configure({
      fixedResponse: {
        answer: "Fictitious statement citing non-existent source [S99].",
        citations: ["S99"],
        insufficientEvidence: false,
      },
    });

    await assert.rejects(
      async () =>
        answerService.generateAnswer(testUserId, {
          query: "What is the vacation policy?",
        }),
      (err: unknown) =>
        err instanceof CitationValidationError &&
        err.statusCode === 422 &&
        err.message.includes("Model cited unknown or unsupplied source identifier: 'S99'")
    );
  });

  test("3. Rejects citation referencing a source excluded by context budget", async () => {
    // Retrieval returns 3 chunks, but contextAssembly maxContextChunks is 1
    mockRetrieval.search = async () => ({
      query: "Test",
      results: [
        makeSearchResultItem({ chunkId: "c1", score: 0.95 }),
        makeSearchResultItem({ chunkId: "c2", score: 0.85 }),
      ],
      total: 2,
    });

    const tightService = new GroundedAnswerService({
      retrieval: mockRetrieval,
      contextAssembly: new ContextAssemblyService({ maxContextChunks: 1 }),
      llmProvider: mockLLM,
      strictCitationValidation: true,
    });

    // Model tries to cite S2, which was excluded
    mockLLM.configure({
      fixedResponse: {
        answer: "Claim supported by second chunk [S2].",
        citations: ["S2"],
        insufficientEvidence: false,
      },
    });

    await assert.rejects(
      async () =>
        tightService.generateAnswer(testUserId, {
          query: "Test",
        }),
      (err: unknown) =>
        err instanceof CitationValidationError &&
        err.statusCode === 422 &&
        err.message.includes("Model cited unknown or unsupplied source identifier: 'S2'")
    );
  });

  test("4. Early Insufficient Evidence gate: returns immediately when 0 chunks retrieved without calling LLM", async () => {
    let llmCalled = false;
    mockLLM.generateAnswer = async () => {
      llmCalled = true;
      throw new Error("LLM should not be called when 0 chunks are retrieved");
    };

    mockRetrieval.search = async () => ({
      query: "Unanswerable query",
      results: [],
      total: 0,
    });

    const response = await answerService.generateAnswer(testUserId, {
      query: "Unanswerable query",
    });

    assert.strictEqual(response.answer, INSUFFICIENT_EVIDENCE_DEFAULT_MESSAGE);
    assert.strictEqual(response.insufficientEvidence, true);
    assert.deepStrictEqual(response.citations, []);
    assert.strictEqual(response.retrieval.retrievedChunks, 0);
    assert.strictEqual(response.retrieval.usedChunks, 0);
    assert.strictEqual(llmCalled, false, "LLM must not be called when retrieval returns 0 chunks");
  });

  test("5. Early Insufficient Evidence gate: returns immediately when all retrieved chunks fall below minScore", async () => {
    let llmCalled = false;
    mockLLM.generateAnswer = async () => {
      llmCalled = true;
      throw new Error("LLM should not be called when all chunks are below minScore");
    };

    mockRetrieval.search = async () => ({
      query: "Low score query",
      results: [
        makeSearchResultItem({ chunkId: "c1", score: 0.40 }),
        makeSearchResultItem({ chunkId: "c2", score: 0.35 }),
      ],
      total: 2,
    });

    const response = await answerService.generateAnswer(testUserId, {
      query: "Low score query",
      minScore: 0.65,
    });

    assert.strictEqual(response.answer, INSUFFICIENT_EVIDENCE_DEFAULT_MESSAGE);
    assert.strictEqual(response.insufficientEvidence, true);
    assert.deepStrictEqual(response.citations, []);
    assert.strictEqual(llmCalled, false, "LLM must not be called when all chunks are below threshold");
  });

  test("6. Honest partial evidence response when model signals insufficientEvidence: true", async () => {
    mockLLM.configure({
      fixedResponse: {
        answer: "The agreement specifies 20 vacation days [S1], but does not mention sick leave policy.",
        citations: ["S1"],
        insufficientEvidence: true,
      },
    });

    const response = await answerService.generateAnswer(testUserId, {
      query: "What are the vacation and sick leave policies?",
    });

    assert.strictEqual(response.insufficientEvidence, true);
    assert.strictEqual(response.citations.length, 1);
    assert.strictEqual(response.citations[0].sourceId, "S1");
    assert.match(response.answer, /does not mention sick leave policy/);
  });

  test("7. Tolerates citation formats like '[S1]' or 's1' by normalizing to 'S1'", async () => {
    mockLLM.configure({
      fixedResponse: {
        answer: "Answer text.",
        citations: ["[S1]", "s1"],
        insufficientEvidence: false,
      },
    });

    const response = await answerService.generateAnswer(testUserId, {
      query: "Test query",
    });

    assert.strictEqual(response.citations.length, 1);
    assert.strictEqual(response.citations[0].sourceId, "S1");
  });

  test("8. Bounds citation snippets to sensible maximum length", async () => {
    const hugeChunkText = "Important policy sentence. " + "A".repeat(500);
    mockRetrieval.search = async () => ({
      query: "Test",
      results: [makeSearchResultItem({ chunkId: "c-huge", text: hugeChunkText })],
      total: 1,
    });

    mockLLM.configure({
      fixedResponse: {
        answer: "Answer citing huge chunk.",
        citations: ["S1"],
        insufficientEvidence: false,
      },
    });

    const response = await answerService.generateAnswer(testUserId, {
      query: "Test",
    });

    assert.strictEqual(response.citations.length, 1);
    assert.ok(response.citations[0].snippet.length <= 200);
    assert.ok(response.citations[0].snippet.startsWith("Important policy sentence."));
  });

  test("9. Rejects unauthenticated caller with 401", async () => {
    await assert.rejects(
      async () =>
        answerService.generateAnswer("", { query: "Test" }),
      (err: unknown) =>
        err instanceof RAGError &&
        err.statusCode === 401
    );
  });

  test("10. Rejects empty or oversized queries with 400", async () => {
    await assert.rejects(
      async () =>
        answerService.generateAnswer(testUserId, { query: "   " }),
      (err: unknown) =>
        err instanceof RAGError &&
        err.statusCode === 400 &&
        err.message.includes("Query cannot be empty")
    );

    await assert.rejects(
      async () =>
        answerService.generateAnswer(testUserId, { query: "a".repeat(2001) }),
      (err: unknown) =>
        err instanceof RAGError &&
        err.statusCode === 400 &&
        err.message.includes("Query exceeds maximum permitted length")
    );
  });
});
