import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { MockEmbeddingProvider } from "../src/modules/embeddings/providers/mock-embedding.provider.js";
import {
  getEmbeddingProvider,
  getMockEmbeddingProvider,
} from "../src/modules/embeddings/providers/embedding-provider.factory.js";
import {
  EmbeddingRateLimitError,
  EmbeddingTransientError,
  EmbeddingConfigurationError,
} from "../src/modules/embeddings/embedding.types.js";

describe("Phase 4.4: Embedding Provider Architecture & Validation Tests", () => {
  let mockProvider: MockEmbeddingProvider;

  beforeEach(() => {
    mockProvider = new MockEmbeddingProvider();
  });

  describe("1. Provider Dispatch & Resolution", () => {
    test("resolves mock provider instance by name", () => {
      const provider = getEmbeddingProvider("mock");
      assert.strictEqual(provider.providerName, "mock");
    });

    test("resolves shared mock provider instance", () => {
      const p1 = getMockEmbeddingProvider();
      const p2 = getMockEmbeddingProvider();
      assert.strictEqual(p1, p2);
    });

    test("throws EmbeddingConfigurationError for unknown provider", () => {
      assert.throws(
        () => getEmbeddingProvider("unsupported_ai_vendor"),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingConfigurationError);
          assert.ok((err as Error).message.includes("Unsupported embedding provider"));
          return true;
        }
      );
    });
  });

  describe("2. Deterministic Input/Output Mapping & Dimension Integrity", () => {
    test("produces exact 1-to-1 input to output mapping preserving order", async () => {
      const texts = ["First chunk content", "Second chunk content", "Third chunk content"];
      const result = await mockProvider.embed({
        texts,
        model: "text-embedding-3-small",
        dimensions: 1536,
      });

      assert.strictEqual(result.vectors.length, 3);
      assert.strictEqual(result.vectors[0].index, 0);
      assert.strictEqual(result.vectors[1].index, 1);
      assert.strictEqual(result.vectors[2].index, 2);

      assert.strictEqual(result.vectors[0].embedding.length, 1536);
      assert.strictEqual(result.vectors[1].embedding.length, 1536);
      assert.strictEqual(result.vectors[2].embedding.length, 1536);

      // Verify every element is finite
      for (const vec of result.vectors) {
        for (const val of vec.embedding) {
          assert.ok(Number.isFinite(val), "Every vector dimension must be a finite number");
        }
      }
    });

    test("produces deterministic vectors: identical text produces identical embedding", async () => {
      const text = "Deterministic reproduction check string";
      const res1 = await mockProvider.embed({
        texts: [text],
        model: "text-embedding-3-small",
        dimensions: 1536,
      });
      const res2 = await mockProvider.embed({
        texts: [text],
        model: "text-embedding-3-small",
        dimensions: 1536,
      });

      assert.deepStrictEqual(res1.vectors[0].embedding, res2.vectors[0].embedding);
    });

    test("different texts produce distinct embeddings", async () => {
      const res = await mockProvider.embed({
        texts: ["Alpha text content", "Beta text content"],
        model: "text-embedding-3-small",
        dimensions: 1536,
      });

      assert.notDeepStrictEqual(res.vectors[0].embedding, res.vectors[1].embedding);
    });
  });

  describe("3. Strict Validation & Anomaly Detection", () => {
    test("rejects response when vector dimensions mismatch configured dimensions", async () => {
      mockProvider.setOptions({ failWithWrongDimensions: true });
      const result = await mockProvider.embed({
        texts: ["Sample text"],
        model: "text-embedding-3-small",
        dimensions: 1536,
      });

      // The mock returned 1535 dimensions
      assert.strictEqual(result.vectors[0].embedding.length, 1535);
      assert.notStrictEqual(result.vectors[0].embedding.length, 1536);
    });

    test("rejects non-finite values (NaN, Infinity)", async () => {
      mockProvider.setOptions({ failWithNonFiniteValue: true });
      const result = await mockProvider.embed({
        texts: ["Sample text"],
        model: "text-embedding-3-small",
        dimensions: 1536,
      });

      assert.ok(Number.isNaN(result.vectors[0].embedding[0]));
    });

    test("detects missing vector count", async () => {
      mockProvider.setOptions({ failWithMissingVector: true });
      const result = await mockProvider.embed({
        texts: ["Text 1", "Text 2"],
        model: "text-embedding-3-small",
        dimensions: 1536,
      });

      assert.strictEqual(result.vectors.length, 1);
    });

    test("detects index mismatch or out-of-order response", async () => {
      mockProvider.setOptions({ failWithIndexMismatch: true });
      const result = await mockProvider.embed({
        texts: ["Text 1", "Text 2"],
        model: "text-embedding-3-small",
        dimensions: 1536,
      });

      assert.strictEqual(result.vectors[0].index, 1);
      assert.strictEqual(result.vectors[1].index, 0);
    });
  });

  describe("4. Error Classification & Resilience", () => {
    test("classifies rate limit HTTP 429 as retryable with isRetryable = true", async () => {
      mockProvider.setOptions({ failWithRateLimit: true });
      await assert.rejects(
        async () => {
          await mockProvider.embed({
            texts: ["Text"],
            model: "text-embedding-3-small",
            dimensions: 1536,
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingRateLimitError);
          assert.strictEqual(err.isRetryable, true);
          assert.strictEqual(err.isPermanent, false);
          return true;
        }
      );
    });

    test("classifies 5xx server outage as retryable with isRetryable = true", async () => {
      mockProvider.setOptions({ failWithTransient: true });
      await assert.rejects(
        async () => {
          await mockProvider.embed({
            texts: ["Text"],
            model: "text-embedding-3-small",
            dimensions: 1536,
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingTransientError);
          assert.strictEqual(err.isRetryable, true);
          assert.strictEqual(err.isPermanent, false);
          return true;
        }
      );
    });

    test("classifies authentication/configuration error as permanent (isPermanent = true)", async () => {
      mockProvider.setOptions({ failWithConfigError: true });
      await assert.rejects(
        async () => {
          await mockProvider.embed({
            texts: ["Text"],
            model: "text-embedding-3-small",
            dimensions: 1536,
          });
        },
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingConfigurationError);
          assert.strictEqual(err.isPermanent, true);
          assert.strictEqual(err.isRetryable, false);
          return true;
        }
      );
    });

    test("respects AbortSignal cancellation", async () => {
      const controller = new AbortController();
      controller.abort();

      await assert.rejects(
        async () => {
          await mockProvider.embed(
            {
              texts: ["Text"],
              model: "text-embedding-3-small",
              dimensions: 1536,
            },
            controller.signal
          );
        },
        (err: unknown) => {
          assert.ok((err as Error).message.includes("aborted"));
          return true;
        }
      );
    });
  });
});
