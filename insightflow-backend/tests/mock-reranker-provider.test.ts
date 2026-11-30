import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { MockRerankerProvider } from "../src/modules/search/reranking/providers/mock-reranker.provider.js";
import {
  RerankerTimeoutError,
  RerankerValidationError,
} from "../src/modules/search/reranking/reranker.types.js";

describe("Phase 4.10: Mock Cross-Encoder Reranker Provider Tests", () => {
  let provider: MockRerankerProvider;

  beforeEach(() => {
    provider = new MockRerankerProvider();
  });

  test("1. Computes deterministic scores for query and candidates", async () => {
    const candidates = [
      { id: "c1", text: "Mutual TLS and cryptographic certificates using OCSP" },
      { id: "c2", text: "Home office equipment allowance and remote workspace" },
      { id: "c3", text: "General introductory cloud architecture information" },
    ];

    const res1 = await provider.rerank({
      query: "mutual TLS certificate revocation",
      candidates,
    });

    const res2 = await provider.rerank({
      query: "mutual TLS certificate revocation",
      candidates,
    });

    assert.strictEqual(res1.results.length, 3);
    assert.strictEqual(res2.results.length, 3);
    // Byte-for-byte identical output on repeated runs
    assert.deepStrictEqual(res1.results, res2.results);
    // c1 is ranked first because of higher lexical/semantic overlap
    assert.strictEqual(res1.results[0].id, "c1");
    assert.strictEqual(res1.results[0].rank, 1);
    assert.ok(res1.results[0].score > res1.results[1].score);
  });

  test("2. Rejects empty query with RerankerValidationError", async () => {
    await assert.rejects(
      async () => {
        await provider.rerank({
          query: "   ",
          candidates: [{ id: "c1", text: "some text" }],
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerValidationError);
        assert.ok((err as Error).message.includes("Query cannot be empty"));
        return true;
      }
    );
  });

  test("3. Handles empty candidate list gracefully", async () => {
    const res = await provider.rerank({
      query: "test query",
      candidates: [],
    });

    assert.strictEqual(res.results.length, 0);
    assert.strictEqual(res.provider, "mock");
  });

  test("4. Supports candidate score overrides for testing specific ranking permutations", async () => {
    provider.setScoreOverride("c-low", 0.15);
    provider.setScoreOverride("c-high", 0.99);

    const res = await provider.rerank({
      query: "test",
      candidates: [
        { id: "c-low", text: "text a" },
        { id: "c-high", text: "text b" },
      ],
    });

    assert.strictEqual(res.results[0].id, "c-high");
    assert.strictEqual(res.results[0].score, 0.99);
    assert.strictEqual(res.results[1].id, "c-low");
    assert.strictEqual(res.results[1].score, 0.15);
  });

  test("5. Supports custom scoring functions", async () => {
    provider.setCustomScorer((_query, candidate) => {
      return candidate.id === "target" ? 0.95 : 0.2;
    });

    const res = await provider.rerank({
      query: "test",
      candidates: [
        { id: "other", text: "text" },
        { id: "target", text: "text" },
      ],
    });

    assert.strictEqual(res.results[0].id, "target");
    assert.strictEqual(res.results[0].score, 0.95);
  });

  test("6. Simulates provider errors for error handling tests", async () => {
    const testError = new Error("Simulated backend failure");
    provider.simulateError(testError);

    await assert.rejects(
      async () => {
        await provider.rerank({
          query: "test",
          candidates: [{ id: "c1", text: "text" }],
        });
      },
      (err: unknown) => {
        assert.strictEqual(err, testError);
        return true;
      }
    );
  });

  test("7. Respects AbortSignal timeout and cancellation", async () => {
    provider.simulateDelay(100);
    const controller = new AbortController();

    setTimeout(() => controller.abort(), 20);

    await assert.rejects(
      async () => {
        await provider.rerank(
          {
            query: "test",
            candidates: [{ id: "c1", text: "text" }],
          },
          controller.signal
        );
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerTimeoutError);
        assert.ok((err as Error).message.includes("aborted"));
        return true;
      }
    );
  });

  test("8. Simulates malformed output modes for service validation testing", async () => {
    const candidates = [
      { id: "c1", text: "t1" },
      { id: "c2", text: "t2" },
    ];

    // Missing ID mode
    provider.simulateInvalidOutput("missing_id");
    const missingRes = await provider.rerank({ query: "q", candidates });
    assert.strictEqual(missingRes.results.length, 1);
    assert.strictEqual(missingRes.results[0].id, "c2");

    // Unknown ID mode
    provider.simulateInvalidOutput("unknown_id");
    const unknownRes = await provider.rerank({ query: "q", candidates });
    assert.ok(unknownRes.results.some((r) => r.id === "unknown-phantom-chunk-id"));

    // Duplicate ID mode
    provider.simulateInvalidOutput("duplicate_id");
    const dupRes = await provider.rerank({ query: "q", candidates });
    assert.strictEqual(dupRes.results[0].id, dupRes.results[1].id);

    // Non-finite score mode
    provider.simulateInvalidOutput("non_finite_score");
    const nonFiniteRes = await provider.rerank({ query: "q", candidates });
    assert.ok(Number.isNaN(nonFiniteRes.results[0].score));
  });

  test("9. Regression: prefers exact keyword match (HSC vs SSC) without stop-word dilution", async () => {
    const candidates = [
      { id: "ssc-chunk", text: "What is my result? Class X (SSC) 93.16%" },
      { id: "hsc-chunk", text: "Class XII (HSC) result 71.38% percentage" },
    ];

    const res1 = await provider.rerank({ query: "What is my HSC result?", candidates });
    assert.strictEqual(res1.results[0].id, "hsc-chunk");
    assert.ok(res1.results[0].score > res1.results[1].score);

    const res2 = await provider.rerank({ query: "What is my HSC percentage?", candidates });
    assert.strictEqual(res2.results[0].id, "hsc-chunk");
    assert.ok(res2.results[0].score > res2.results[1].score);
  });
});
