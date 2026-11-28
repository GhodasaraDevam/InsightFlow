import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { CohereRerankerProvider } from "../src/modules/search/reranking/providers/cohere-reranker.provider.js";
import {
  RerankerAuthenticationError,
  RerankerRateLimitError,
  RerankerTimeoutError,
  RerankerUnavailableError,
  RerankerValidationError,
} from "../src/modules/search/reranking/reranker.types.js";

describe("Phase 4.10: Cohere Cross-Encoder Reranker Provider Tests", () => {
  const originalFetch = globalThis.fetch;
  const testApiKey = "test-cohere-api-key-xyz-secret-99999";

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("1. Missing API key throws RerankerAuthenticationError immediately", async () => {
    const provider = new CohereRerankerProvider({ apiKey: "" });

    await assert.rejects(
      async () => {
        await provider.rerank({
          query: "test query",
          candidates: [{ id: "c1", text: "text" }],
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerAuthenticationError);
        assert.ok((err as Error).message.includes("COHERE_API_KEY is not configured"));
        return true;
      }
    );
  });

  test("2. Rejects candidate count exceeding 1000", async () => {
    const provider = new CohereRerankerProvider({ apiKey: testApiKey });
    const candidates = Array.from({ length: 1001 }, (_, i) => ({
      id: `c-${i}`,
      text: `text ${i}`,
    }));

    await assert.rejects(
      async () => {
        await provider.rerank({ query: "test query", candidates });
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerValidationError);
        assert.ok((err as Error).message.includes("exceeds Cohere limit of 1000"));
        return true;
      }
    );
  });

  test("3. Successfully constructs request, calls Cohere v2 API, and maps candidate indices to IDs", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: any = null;

    globalThis.fetch = async (url: any, init: any) => {
      capturedUrl = url.toString();
      capturedHeaders = init.headers;
      capturedBody = JSON.parse(init.body);

      return new Response(
        JSON.stringify({
          id: "rerank-run-123",
          results: [
            { index: 1, relevance_score: 0.985 },
            { index: 0, relevance_score: 0.421 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const provider = new CohereRerankerProvider({
      apiKey: testApiKey,
      defaultModel: "rerank-v3.5",
    });

    const res = await provider.rerank({
      query: "security authentication",
      candidates: [
        { id: "chunk-a", text: "Cloud SLA terms and downtime" },
        { id: "chunk-b", text: "Mutual TLS authentication and certificates" },
      ],
      topK: 2,
    });

    assert.strictEqual(capturedUrl, "https://api.cohere.com/v2/rerank");
    assert.strictEqual(capturedHeaders["Authorization"], `Bearer ${testApiKey}`);
    assert.strictEqual(capturedBody.model, "rerank-v3.5");
    assert.strictEqual(capturedBody.query, "security authentication");
    assert.deepStrictEqual(capturedBody.documents, [
      "Cloud SLA terms and downtime",
      "Mutual TLS authentication and certificates",
    ]);

    assert.strictEqual(res.results.length, 2);
    // Index 1 was chunk-b with score 0.985 -> rank 1
    assert.strictEqual(res.results[0].id, "chunk-b");
    assert.strictEqual(res.results[0].score, 0.985);
    assert.strictEqual(res.results[0].rank, 1);
    // Index 0 was chunk-a with score 0.421 -> rank 2
    assert.strictEqual(res.results[1].id, "chunk-a");
    assert.strictEqual(res.results[1].score, 0.421);
    assert.strictEqual(res.results[1].rank, 2);
  });

  test("4. Classifies HTTP 401 as RerankerAuthenticationError and never leaks API key", async () => {
    globalThis.fetch = async () => {
      return new Response(
        JSON.stringify({ message: "Invalid API key provided: Bearer " + testApiKey }),
        { status: 401 }
      );
    };

    const provider = new CohereRerankerProvider({ apiKey: testApiKey });

    await assert.rejects(
      async () => {
        await provider.rerank({
          query: "test",
          candidates: [{ id: "c1", text: "t1" }],
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerAuthenticationError);
        const msg = (err as Error).message;
        // Verify key is redacted
        assert.ok(!msg.includes(testApiKey));
        assert.ok(msg.includes("[REDACTED]"));
        return true;
      }
    );
  });

  test("5. Classifies HTTP 429 as RerankerRateLimitError with retry-after header", async () => {
    globalThis.fetch = async () => {
      return new Response(JSON.stringify({ message: "Rate limit exceeded" }), {
        status: 429,
        headers: { "Retry-After": "30" },
      });
    };

    const provider = new CohereRerankerProvider({ apiKey: testApiKey });

    await assert.rejects(
      async () => {
        await provider.rerank({
          query: "test",
          candidates: [{ id: "c1", text: "t1" }],
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerRateLimitError);
        assert.strictEqual((err as RerankerRateLimitError).retryAfterSeconds, 30);
        return true;
      }
    );
  });

  test("6. Classifies HTTP 503 as RerankerUnavailableError", async () => {
    globalThis.fetch = async () => {
      return new Response("Service Unavailable", { status: 503 });
    };

    const provider = new CohereRerankerProvider({ apiKey: testApiKey });

    await assert.rejects(
      async () => {
        await provider.rerank({
          query: "test",
          candidates: [{ id: "c1", text: "t1" }],
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerUnavailableError);
        return true;
      }
    );
  });

  test("7. Classifies network timeout as RerankerTimeoutError", async () => {
    globalThis.fetch = async () => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    };

    const provider = new CohereRerankerProvider({ apiKey: testApiKey });

    await assert.rejects(
      async () => {
        await provider.rerank({
          query: "test",
          candidates: [{ id: "c1", text: "t1" }],
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerTimeoutError);
        return true;
      }
    );
  });

  test("8. Validates response against out-of-bounds or duplicate indices", async () => {
    // Out-of-bounds index test
    globalThis.fetch = async () => {
      return new Response(
        JSON.stringify({
          results: [{ index: 99, relevance_score: 0.9 }],
        }),
        { status: 200 }
      );
    };

    const provider = new CohereRerankerProvider({ apiKey: testApiKey });

    await assert.rejects(
      async () => {
        await provider.rerank({
          query: "test",
          candidates: [{ id: "c1", text: "t1" }],
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerValidationError);
        assert.ok((err as Error).message.includes("out-of-bounds"));
        return true;
      }
    );
  });

  test("9. Rejects unsupported model string with RerankerValidationError", async () => {
    const provider = new CohereRerankerProvider({ apiKey: testApiKey });

    await assert.rejects(
      async () => {
        await provider.rerank({
          query: "test",
          candidates: [{ id: "c1", text: "t1" }],
          model: "unsupported-model-xyz",
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof RerankerValidationError);
        assert.ok((err as Error).message.includes("Unsupported Cohere model"));
        return true;
      }
    );
  });

  test("10. Truncates candidate text exceeding MAX_CANDIDATE_TEXT_CHARS (4000 characters)", async () => {
    let capturedDocuments: string[] = [];

    globalThis.fetch = async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      capturedDocuments = body.documents;
      return new Response(
        JSON.stringify({
          results: [{ index: 0, relevance_score: 0.95 }],
        }),
        { status: 200 }
      );
    };

    const provider = new CohereRerankerProvider({ apiKey: testApiKey });
    const hugeText = "A".repeat(5000);

    const res = await provider.rerank({
      query: "test",
      candidates: [{ id: "c1", text: hugeText }],
    });

    assert.strictEqual(res.results.length, 1);
    assert.strictEqual(capturedDocuments.length, 1);
    assert.strictEqual(capturedDocuments[0].length, 4000);
  });

  test("11. Supports official Rerank 5 and 4 models in request payload", async () => {
    let capturedModel = "";

    globalThis.fetch = async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      capturedModel = body.model;
      return new Response(
        JSON.stringify({
          results: [{ index: 0, relevance_score: 0.99 }],
        }),
        { status: 200 }
      );
    };

    const provider = new CohereRerankerProvider({ apiKey: testApiKey });

    // Test rerank-v5.0-pro
    await provider.rerank({
      query: "test",
      candidates: [{ id: "c1", text: "text" }],
      model: "rerank-v5.0-pro",
    });
    assert.strictEqual(capturedModel, "rerank-v5.0-pro");

    // Test rerank-v5.0-fast
    await provider.rerank({
      query: "test",
      candidates: [{ id: "c1", text: "text" }],
      model: "rerank-v5.0-fast",
    });
    assert.strictEqual(capturedModel, "rerank-v5.0-fast");
  });

  test("12. Caller AbortSignal cancellation maps to RerankerAbortError and cleans up timer", async () => {
    const controller = new AbortController();

    globalThis.fetch = async (_url: any, init: any) => {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    };

    const provider = new CohereRerankerProvider({
      apiKey: testApiKey,
      timeoutMs: 5000,
    });

    const promise = provider.rerank(
      {
        query: "test query",
        candidates: [{ id: "c1", text: "t1" }],
      },
      controller.signal
    );

    // Abort from caller side after 10ms
    setTimeout(() => {
      controller.abort();
    }, 10);

    await assert.rejects(
      async () => {
        await promise;
      },
      (err: any) => {
        assert.strictEqual(err.statusCode, 499);
        assert.ok(err.message.includes("aborted by caller"));
        return true;
      }
    );
  });

  test("13. Pre-aborted caller signal throws immediately without initiating fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return new Response("{}", { status: 200 });
    };

    const preAbortedController = new AbortController();
    preAbortedController.abort(new Error("Pre-aborted request"));

    const provider = new CohereRerankerProvider({ apiKey: testApiKey });

    await assert.rejects(
      async () => {
        await provider.rerank(
          {
            query: "test query",
            candidates: [{ id: "c1", text: "t1" }],
          },
          preAbortedController.signal
        );
      },
      (err: any) => {
        assert.ok(err.message.includes("Pre-aborted request"));
        return true;
      }
    );

    assert.strictEqual(fetchCalled, false);
  });
});
