import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { RerankingService } from "../src/modules/search/reranking/reranking.service.js";
import { MockRerankerProvider } from "../src/modules/search/reranking/providers/mock-reranker.provider.js";
import type { SearchResultItem } from "../src/modules/search/search.types.js";
import {
  RerankerValidationError,
  RerankerTimeoutError,
} from "../src/modules/search/reranking/reranker.types.js";

describe("Phase 4.10: Reranking Service Unit Tests", () => {
  let mockProvider: MockRerankerProvider;
  let service: RerankingService;

  const createDummyCandidate = (
    chunkId: string,
    score: number,
    text: string,
    chunkIndex = 0,
    documentId = "doc-1"
  ): SearchResultItem => ({
    chunkId,
    documentId,
    documentName: "Test Document.pdf",
    chunkIndex,
    text,
    score,
    chunkGenerationId: "gen-chunk-01",
    embeddingGenerationId: "gen-emb-01",
    embeddingProfileId: "text-embedding-3-small",
    pageStart: 1,
    pageEnd: 1,
    section: "Section 1",
    heading: "Heading 1",
    rankingMethod: "vector",
  });

  beforeEach(() => {
    mockProvider = new MockRerankerProvider();
    service = new RerankingService({
      provider: mockProvider,
      candidateLimit: 5,
      defaultTopK: 3,
      failurePolicy: "fail",
    });
  });

  test("1. Re-orders candidates based on cross-encoder rerankScore", async () => {
    const candidates = [
      createDummyCandidate("c1", 0.9, "Cloud SLA and uptime guarantees"),
      createDummyCandidate("c2", 0.8, "Mutual TLS cryptographic certificate specification"),
      createDummyCandidate("c3", 0.7, "General introductory welcome information"),
    ];

    // Query heavily favors c2
    const result = await service.rerankSearchResults(
      "mutual TLS certificate revocation protocol",
      candidates,
      { topK: 3 }
    );

    assert.strictEqual(result.rerankApplied, true);
    assert.strictEqual(result.results.length, 3);
    assert.strictEqual(result.results[0].chunkId, "c2");
    assert.strictEqual(result.results[0].rerankRank, 1);
    assert.ok(result.results[0].rerankScore! > result.results[1].rerankScore!);
  });

  test("2. Preserves original retrieval scores (cosine / RRF) strictly without overwriting", async () => {
    const originalCosineScore = 0.8542;
    const candidates = [
      createDummyCandidate("c1", originalCosineScore, "Mutual TLS authentication"),
    ];

    const result = await service.rerankSearchResults("mTLS", candidates, { topK: 1 });

    const item = result.results[0];
    // Original score remains cosine similarity
    assert.strictEqual(item.score, originalCosineScore);
    // Rerank score is populated separately
    assert.ok(typeof item.rerankScore === "number");
    assert.strictEqual(item.rerankRank, 1);
    assert.strictEqual(item.rankingMethod, "rerank");
  });

  test("3. Completely preserves all citation, document lineage, and chunk metadata", async () => {
    const fullCandidate: SearchResultItem = {
      chunkId: "chk-lineage-123",
      documentId: "doc-lineage-456",
      documentName: "Lineage Verified Master Agreement.pdf",
      chunkIndex: 4,
      text: "Specific clause text for citation verification",
      score: 0.77,
      chunkGenerationId: "chunk-gen-abc",
      embeddingGenerationId: "emb-gen-xyz",
      embeddingProfileId: "text-embedding-3-small",
      pageStart: 12,
      pageEnd: 14,
      section: "Section 7.2",
      heading: "Limitation of Liability",
      rankingMethod: "vector",
    };

    const result = await service.rerankSearchResults("liability", [fullCandidate]);
    const reranked = result.results[0];

    assert.strictEqual(reranked.chunkId, fullCandidate.chunkId);
    assert.strictEqual(reranked.documentId, fullCandidate.documentId);
    assert.strictEqual(reranked.documentName, fullCandidate.documentName);
    assert.strictEqual(reranked.chunkIndex, fullCandidate.chunkIndex);
    assert.strictEqual(reranked.chunkGenerationId, fullCandidate.chunkGenerationId);
    assert.strictEqual(reranked.embeddingGenerationId, fullCandidate.embeddingGenerationId);
    assert.strictEqual(reranked.embeddingProfileId, fullCandidate.embeddingProfileId);
    assert.strictEqual(reranked.pageStart, fullCandidate.pageStart);
    assert.strictEqual(reranked.pageEnd, fullCandidate.pageEnd);
    assert.strictEqual(reranked.section, fullCandidate.section);
    assert.strictEqual(reranked.heading, fullCandidate.heading);
  });

  test("4. Enforces bounded candidate limits: slices candidates before provider call", async () => {
    // Service candidateLimit is 5
    const candidates = Array.from({ length: 10 }, (_, i) =>
      createDummyCandidate(`chk-${i}`, 0.5, `text ${i}`)
    );

    const result = await service.rerankSearchResults("test", candidates, { topK: 3 });

    assert.strictEqual(result.diagnostics.candidateCount, 5);
    assert.strictEqual(result.results.length, 3);
  });

  test("5. Deterministic tie-breaking: when rerankScores tie, falls back to original retrieval order", async () => {
    // Set both candidates to identical score override
    mockProvider.setScoreOverride("c-first", 0.88);
    mockProvider.setScoreOverride("c-second", 0.88);

    const candidates = [
      createDummyCandidate("c-first", 0.9, "text a", 0, "doc-1"),
      createDummyCandidate("c-second", 0.8, "text b", 1, "doc-1"),
    ];

    const result = await service.rerankSearchResults("query", candidates, { topK: 2 });

    // c-first was index 0 in original retrieval candidates, so it wins the tie
    assert.strictEqual(result.results[0].chunkId, "c-first");
    assert.strictEqual(result.results[1].chunkId, "c-second");
  });

  test("6. Deterministic tie-breaking: falls back to documentId, chunkIndex, and chunkId", async () => {
    mockProvider.setScoreOverride("c-b", 0.88);
    mockProvider.setScoreOverride("c-a", 0.88);

    const cB = createDummyCandidate("c-b", 0.9, "text b", 1, "doc-z");
    const cA = createDummyCandidate("c-a", 0.9, "text a", 0, "doc-a");

    const result = await service.rerankSearchResults("query", [cB, cA], { topK: 2 });

    // cB had original index 0, so it preserves earlier retrieval order
    assert.strictEqual(result.results[0].chunkId, "c-b");
    assert.strictEqual(result.results[1].chunkId, "c-a");
  });

  test("7. Handles empty candidates gracefully", async () => {
    const result = await service.rerankSearchResults("query", []);

    assert.strictEqual(result.results.length, 0);
    assert.strictEqual(result.rerankApplied, true);
    assert.strictEqual(result.diagnostics.candidateCount, 0);
  });

  test("8. Failure policy 'fail' rethrows provider error", async () => {
    mockProvider.simulateError(new RerankerTimeoutError("Timeout in provider"));

    await assert.rejects(
      async () => {
        await service.rerankSearchResults("query", [
          createDummyCandidate("c1", 0.8, "text"),
        ]);
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerTimeoutError);
        return true;
      }
    );
  });

  test("9. Failure policy 'fallback' returns original un-reranked candidates sliced to topK", async () => {
    mockProvider.simulateError(new RerankerTimeoutError("Timeout in provider"));

    const fallbackService = new RerankingService({
      provider: mockProvider,
      failurePolicy: "fallback",
    });

    const candidates = [
      createDummyCandidate("c1", 0.9, "first retrieved"),
      createDummyCandidate("c2", 0.8, "second retrieved"),
      createDummyCandidate("c3", 0.7, "third retrieved"),
    ];

    const result = await fallbackService.rerankSearchResults("query", candidates, {
      topK: 2,
    });

    assert.strictEqual(result.rerankApplied, false);
    assert.strictEqual(result.diagnostics.fallbackUsed, true);
    assert.ok(result.diagnostics.error?.includes("Timeout"));
    assert.strictEqual(result.results.length, 2);
    // Un-reranked order is preserved
    assert.strictEqual(result.results[0].chunkId, "c1");
    assert.strictEqual(result.results[1].chunkId, "c2");
    assert.strictEqual(result.results[0].rerankScore, undefined);
    assert.strictEqual(result.results[0].rerankRank, undefined);
  });

  test("10. Rejects malformed provider output with duplicate candidate IDs", async () => {
    mockProvider.simulateInvalidOutput("duplicate_id");

    await assert.rejects(
      async () => {
        await service.rerankSearchResults("query", [
          createDummyCandidate("c1", 0.8, "t1"),
          createDummyCandidate("c2", 0.7, "t2"),
        ]);
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerValidationError);
        assert.ok((err as Error).message.includes("duplicate candidate id"));
        return true;
      }
    );
  });

  test("11. Rejects malformed provider output with unknown phantom candidate ID", async () => {
    mockProvider.simulateInvalidOutput("unknown_id");

    await assert.rejects(
      async () => {
        await service.rerankSearchResults("query", [
          createDummyCandidate("c1", 0.8, "t1"),
        ]);
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerValidationError);
        assert.ok((err as Error).message.includes("unrecognized candidate id"));
        return true;
      }
    );
  });

  test("12. Rejects malformed provider output with non-finite score (NaN / Infinity)", async () => {
    mockProvider.simulateInvalidOutput("non_finite_score");

    await assert.rejects(
      async () => {
        await service.rerankSearchResults("query", [
          createDummyCandidate("c1", 0.8, "t1"),
        ]);
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerValidationError);
        assert.ok((err as Error).message.includes("non-finite score"));
        return true;
      }
    );
  });
});
