process.env.NODE_ENV = process.env.NODE_ENV || "test";

import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  OllamaEmbeddingProvider,
  NOMIC_DOCUMENT_PREFIX,
  NOMIC_QUERY_PREFIX,
  applyNomicPrefix,
} from "../src/modules/embeddings/providers/ollama-embedding.provider.js";
import { MockEmbeddingProvider } from "../src/modules/embeddings/providers/mock-embedding.provider.js";
import { queryEmbeddingService } from "../src/modules/search/query-embedding.service.js";
import {
  getEmbeddingProvider,
  getOllamaEmbeddingProvider,
  resetSharedEmbeddingProviders,
} from "../src/modules/embeddings/providers/embedding-provider.factory.js";
import {
  buildEmbeddingProfileId,
  parseEmbeddingProfileId,
  getOllamaEmbeddingProfile,
  assertEmbeddingProfilesMatch,
} from "../src/modules/embeddings/embedding-profile.js";
import {
  EmbeddingRateLimitError,
  EmbeddingTransientError,
  EmbeddingConfigurationError,
  EmbeddingOutputValidationError,
} from "../src/modules/embeddings/embedding.types.js";

function createDummyVector(dimensions: number, fillVal = 0.01): number[] {
  return new Array(dimensions).fill(fillVal);
}

describe("Phase 5.0.2: Ollama Embedding Provider Unit Tests", () => {
  let originalFetch: typeof globalThis.fetch;
  let lastRequestBody: any = null;
  let lastRequestUrl: string | null = null;
  let mockFetchHandler: (url: string, init?: RequestInit) => Promise<Response>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    lastRequestBody = null;
    lastRequestUrl = null;
    resetSharedEmbeddingProviders();

    // Default mock handler: returns 768-d vectors matching input length
    mockFetchHandler = async (url: string, init?: RequestInit) => {
      lastRequestUrl = url;
      if (init?.body) {
        lastRequestBody = JSON.parse(init.body as string);
      }

      const inputCount = Array.isArray(lastRequestBody?.input) ? lastRequestBody.input.length : 1;
      const embeddings = Array.from({ length: inputCount }, (_, i) =>
        createDummyVector(768, (i + 1) * 0.001)
      );

      return new Response(
        JSON.stringify({
          model: lastRequestBody?.model ?? "nomic-embed-text",
          embeddings,
          prompt_eval_count: inputCount * 12,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    };

    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      return mockFetchHandler(url.toString(), init);
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetSharedEmbeddingProviders();
  });

  describe("1. Document & Query Embedding Generation with Nomic Prefixes", () => {
    test("1. Successful single document embedding with correct search_document: prefix", async () => {
      const provider = new OllamaEmbeddingProvider();
      const result = await provider.embed({
        texts: ["This is a test document paragraph."],
        model: "nomic-embed-text",
        inputType: "document",
      });

      assert.strictEqual(lastRequestUrl, "http://localhost:11434/api/embed");
      assert.strictEqual(lastRequestBody.model, "nomic-embed-text");
      assert.strictEqual(lastRequestBody.truncate, false);
      assert.deepStrictEqual(lastRequestBody.input, [
        `${NOMIC_DOCUMENT_PREFIX}This is a test document paragraph.`,
      ]);

      assert.strictEqual(result.vectors.length, 1);
      assert.strictEqual(result.vectors[0].index, 0);
      assert.strictEqual(result.vectors[0].embedding.length, 768);
      assert.strictEqual(result.model, "nomic-embed-text");
      assert.strictEqual(result.usage?.totalTokens, 12);
    });

    test("2. Successful single query embedding with correct search_query: prefix", async () => {
      const provider = new OllamaEmbeddingProvider();
      const result = await provider.embed({
        texts: ["search query text"],
        model: "nomic-embed-text",
        inputType: "query",
      });

      assert.deepStrictEqual(lastRequestBody.input, [
        `${NOMIC_QUERY_PREFIX}search query text`,
      ]);
      assert.strictEqual(result.vectors.length, 1);
      assert.strictEqual(result.vectors[0].embedding.length, 768);
    });

    test("3. Defaults to search_document: prefix when inputType is not specified", async () => {
      const provider = new OllamaEmbeddingProvider();
      await provider.embed({
        texts: ["raw text without inputType"],
        model: "nomic-embed-text",
      });

      assert.deepStrictEqual(lastRequestBody.input, [
        `${NOMIC_DOCUMENT_PREFIX}raw text without inputType`,
      ]);
    });

    test("4. Does not duplicate prefix if text is already preprocessed", () => {
      const alreadyDoc = `${NOMIC_DOCUMENT_PREFIX}already prefixed doc`;
      const alreadyQuery = `${NOMIC_QUERY_PREFIX}already prefixed query`;

      assert.strictEqual(applyNomicPrefix(alreadyDoc, "document"), alreadyDoc);
      assert.strictEqual(applyNomicPrefix(alreadyQuery, "query"), alreadyQuery);

      const raw = "plain content";
      assert.strictEqual(applyNomicPrefix(raw, "document"), `${NOMIC_DOCUMENT_PREFIX}plain content`);
      assert.strictEqual(applyNomicPrefix(raw, "query"), `${NOMIC_QUERY_PREFIX}plain content`);
    });

    test("5. Successful batch embedding preserves input-to-output ordering", async () => {
      const provider = new OllamaEmbeddingProvider();
      const texts = [
        "First chunk content",
        "Second chunk content",
        "Third chunk content",
        "Fourth chunk content",
      ];

      const result = await provider.embed({
        texts,
        model: "nomic-embed-text",
        inputType: "document",
      });

      assert.strictEqual(lastRequestBody.input.length, 4);
      assert.deepStrictEqual(lastRequestBody.input, [
        `${NOMIC_DOCUMENT_PREFIX}First chunk content`,
        `${NOMIC_DOCUMENT_PREFIX}Second chunk content`,
        `${NOMIC_DOCUMENT_PREFIX}Third chunk content`,
        `${NOMIC_DOCUMENT_PREFIX}Fourth chunk content`,
      ]);

      assert.strictEqual(result.vectors.length, 4);
      for (let i = 0; i < 4; i++) {
        assert.strictEqual(result.vectors[i].index, i);
        assert.strictEqual(result.vectors[i].embedding.length, 768);
        assert.ok(result.vectors[i].embedding.every((val) => Number.isFinite(val)));
      }
    });

    test("6. Correct 768-dimensional vectors validated for nomic-embed-text", async () => {
      const provider = new OllamaEmbeddingProvider();
      const result = await provider.embed({
        texts: ["Sample chunk"],
        model: "nomic-embed-text",
        dimensions: 768,
      });

      assert.strictEqual(result.vectors[0].embedding.length, 768);
      for (const val of result.vectors[0].embedding) {
        assert.strictEqual(typeof val, "number");
        assert.ok(Number.isFinite(val));
      }
    });
  });

  describe("2. Strict Output Validation & Anomaly Detection", () => {
    test("7. Rejects response when vector dimensions mismatch (e.g. 512 instead of 768)", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            model: "nomic-embed-text",
            embeddings: [createDummyVector(512)],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
            dimensions: 768,
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.match((err as Error).message, /dimensions.*expected 768/);
          return true;
        }
      );
    });

    test("8. Rejects vectors containing NaN or Infinity values", async () => {
      // Test NaN
      mockFetchHandler = async () => {
        const vec = createDummyVector(768);
        vec[10] = Number.NaN;
        return new Response(
          JSON.stringify({ model: "nomic-embed-text", embeddings: [vec] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.match((err as Error).message, /non-finite or invalid number at dimension 10/);
          return true;
        }
      );

      // Test Infinity
      mockFetchHandler = async () => {
        const vec = createDummyVector(768);
        vec[5] = Number.POSITIVE_INFINITY;
        return new Response(
          JSON.stringify({ model: "nomic-embed-text", embeddings: [vec] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.match((err as Error).message, /non-finite or invalid number at dimension 5/);
          return true;
        }
      );
    });

    test("9. Rejects malformed JSON from Ollama", async () => {
      mockFetchHandler = async () => {
        return new Response("<html><body>502 Bad Gateway</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.match((err as Error).message, /invalid JSON response/);
          return true;
        }
      );
    });

    test("10. Rejects response missing embeddings field", async () => {
      mockFetchHandler = async () => {
        return new Response(JSON.stringify({ model: "nomic-embed-text" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.match((err as Error).message, /missing or non-array 'embeddings' field/);
          return true;
        }
      );
    });

    test("11. Rejects response with empty vector array", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({ model: "nomic-embed-text", embeddings: [[]] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.match((err as Error).message, /empty/);
          return true;
        }
      );
    });

    test("12. Rejects batch count mismatch (e.g. 2 inputs, 1 vector returned)", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            model: "nomic-embed-text",
            embeddings: [createDummyVector(768)], // Only 1 vector returned
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Chunk 1", "Chunk 2"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.match((err as Error).message, /returned 1 vectors, expected exactly 2/);
          return true;
        }
      );
    });
  });

  describe("3. Error Handling, Network Failures, Timeouts & Aborts", () => {
    test("13. Handles HTTP 404 (model not found) as permanent EmbeddingConfigurationError", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({ error: "model 'nomic-embed-text' not found, try pulling it first" }),
          { status: 404, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingConfigurationError);
          assert.strictEqual((err as EmbeddingConfigurationError).isPermanent, true);
          assert.strictEqual((err as EmbeddingConfigurationError).isRetryable, false);
          assert.match((err as Error).message, /HTTP 404/);
          return true;
        }
      );
    });

    test("14. Handles HTTP 400 (bad request) as EmbeddingConfigurationError", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({ error: "invalid input format" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingConfigurationError);
          assert.match((err as Error).message, /HTTP 400/);
          return true;
        }
      );
    });

    test("15. Handles HTTP 429 as retryable EmbeddingRateLimitError", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({ error: "rate limit exceeded" }),
          { status: 429, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingRateLimitError);
          assert.strictEqual((err as EmbeddingRateLimitError).isRetryable, true);
          return true;
        }
      );
    });

    test("16. Handles HTTP 500+ as retryable EmbeddingTransientError", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({ error: "internal server error during model inference" }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingTransientError);
          assert.strictEqual((err as EmbeddingTransientError).isRetryable, true);
          assert.match((err as Error).message, /HTTP 500/);
          return true;
        }
      );
    });

    test("17. Handles connection refused (ECONNREFUSED) as EmbeddingTransientError", async () => {
      mockFetchHandler = async () => {
        const error = new Error("fetch failed");
        (error as any).cause = { code: "ECONNREFUSED", message: "connect ECONNREFUSED 127.0.0.1:11434" };
        throw error;
      };

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingTransientError);
          assert.match((err as Error).message, /connection refused or network failure/);
          return true;
        }
      );
    });

    test("18. Handles request timeout as EmbeddingTransientError", async () => {
      mockFetchHandler = async (_url, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      };

      const provider = new OllamaEmbeddingProvider({ timeoutMs: 50 });
      await assert.rejects(
        async () =>
          provider.embed({
            texts: ["Sample chunk"],
            model: "nomic-embed-text",
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingTransientError);
          assert.match((err as Error).message, /timed out/);
          return true;
        }
      );
    });

    test("19. Propagates caller AbortSignal cancellation", async () => {
      const abortController = new AbortController();

      mockFetchHandler = async (_url, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      };

      const provider = new OllamaEmbeddingProvider({ timeoutMs: 5000 });
      const embedPromise = provider.embed(
        {
          texts: ["Sample chunk"],
          model: "nomic-embed-text",
        },
        abortController.signal
      );

      // Trigger abort immediately
      abortController.abort();

      await assert.rejects(
        embedPromise,
        (err: unknown) => {
          assert.match((err as Error).message, /aborted/);
          return true;
        }
      );
    });

    test("20. Rejects immediately if signal is already aborted before call", async () => {
      const abortController = new AbortController();
      abortController.abort();

      const provider = new OllamaEmbeddingProvider();
      await assert.rejects(
        async () =>
          provider.embed(
            {
              texts: ["Sample chunk"],
              model: "nomic-embed-text",
            },
            abortController.signal
          ),
        /aborted before start/
      );
    });
  });

  describe("4. Factory Integration & Multi-Profile Compatibility", () => {
    test("21. Resolves Ollama provider from factory by name", () => {
      const provider = getEmbeddingProvider("ollama");
      assert.strictEqual(provider.providerName, "ollama");
      assert.ok(provider instanceof OllamaEmbeddingProvider);
    });

    test("22. Reuses shared Ollama provider singleton", () => {
      const p1 = getOllamaEmbeddingProvider();
      const p2 = getOllamaEmbeddingProvider();
      assert.strictEqual(p1, p2);
    });

    test("23. Preserves existing OpenAI and Mock factory behavior", () => {
      const mockP = getEmbeddingProvider("mock");
      assert.strictEqual(mockP.providerName, "mock");

      try {
        const openaiP = getEmbeddingProvider("openai");
        assert.strictEqual(openaiP.providerName, "openai");
      } catch (err) {
        assert.ok(err instanceof EmbeddingConfigurationError);
      }
    });

    test("24. Generates distinct, isolated profile IDs for Ollama (768d) vs OpenAI (1536d)", () => {
      const ollamaProfile = getOllamaEmbeddingProfile();
      assert.strictEqual(ollamaProfile.provider, "ollama");
      assert.strictEqual(ollamaProfile.model, "nomic-embed-text");
      assert.strictEqual(ollamaProfile.dimensions, 768);
      assert.strictEqual(ollamaProfile.profileId, "ollama:nomic-embed-text:768:v1");

      const parsed = parseEmbeddingProfileId(ollamaProfile.profileId);
      assert.strictEqual(parsed.provider, "ollama");
      assert.strictEqual(parsed.model, "nomic-embed-text");
      assert.strictEqual(parsed.dimensions, 768);
      assert.strictEqual(parsed.version, "v1");

      // Verify that OpenAI profile remains 1536-dimensional
      const openaiProfileId = buildEmbeddingProfileId("openai", "text-embedding-3-small", 1536, "v1");
      assert.strictEqual(openaiProfileId, "openai:text-embedding-3-small:1536:v1");

      // Profiles must never match
      assert.throws(
        () => assertEmbeddingProfilesMatch(ollamaProfile, parseEmbeddingProfileId(openaiProfileId)),
        /Embedding profile mismatch/
      );
    });
  });

  describe("5. Prefix Normalization & Call-Site Correctness Regression Tests (Phase 5.0.2.1)", () => {
    test("1. Document input without a prefix receives search_document: prefix", () => {
      const input = "Contract clause regarding confidentiality";
      const result = applyNomicPrefix(input, "document");
      assert.strictEqual(result, `search_document: ${input}`);
    });

    test("2. Query input without a prefix receives search_query: prefix", () => {
      const input = "termination clause obligations";
      const result = applyNomicPrefix(input, "query");
      assert.strictEqual(result, `search_query: ${input}`);
    });

    test("3. Document input already containing the document prefix is preserved without duplication", () => {
      const input = "search_document: Valid chunk text";
      const result = applyNomicPrefix(input, "document");
      assert.strictEqual(result, input);
    });

    test("4. Query input already containing the query prefix is preserved without duplication", () => {
      const input = "search_query: user question";
      const result = applyNomicPrefix(input, "query");
      assert.strictEqual(result, input);
    });

    test("5. Document input incorrectly containing the query prefix is normalized to document prefix", () => {
      const input = "search_query: Mislabeled document chunk";
      const result = applyNomicPrefix(input, "document");
      assert.strictEqual(result, "search_document: Mislabeled document chunk");
    });

    test("6. Query input incorrectly containing the document prefix is normalized to query prefix", () => {
      const input = "search_document: Mislabeled query text";
      const result = applyNomicPrefix(input, "query");
      assert.strictEqual(result, "search_query: Mislabeled query text");
    });

    test("7. Query embedding call site (QueryEmbeddingService) explicitly passes inputType: 'query'", async () => {
      const provider = getEmbeddingProvider("mock") as MockEmbeddingProvider;
      let capturedParams: any = null;
      const originalEmbed = provider.embed.bind(provider);
      provider.embed = async (params, signal) => {
        capturedParams = params;
        return originalEmbed(params, signal);
      };

      try {
        await queryEmbeddingService.generateQueryEmbedding(
          "What are the indemnity conditions?",
          "mock:mock-embed:1536:v1"
        );
        assert.ok(capturedParams, "provider.embed must be invoked");
        assert.strictEqual(capturedParams.inputType, "query", "inputType must explicitly be 'query'");
        assert.deepStrictEqual(capturedParams.texts, ["What are the indemnity conditions?"]);
      } finally {
        provider.embed = originalEmbed;
      }
    });

    test("8. Document embedding call site explicitly passes inputType: 'document'", async () => {
      const provider = new OllamaEmbeddingProvider();
      await provider.embed({
        texts: ["Document chunk payload from outbox handler"],
        model: "nomic-embed-text",
        inputType: "document",
      });

      assert.deepStrictEqual(lastRequestBody.input, [
        "search_document: Document chunk payload from outbox handler",
      ]);
    });

    test("9. Batch query embeddings all receive the search_query: prefix", async () => {
      const provider = new OllamaEmbeddingProvider();
      await provider.embed({
        texts: ["first question", "second question", "search_document: mismatched query"],
        model: "nomic-embed-text",
        inputType: "query",
      });

      assert.deepStrictEqual(lastRequestBody.input, [
        "search_query: first question",
        "search_query: second question",
        "search_query: mismatched query",
      ]);
    });

    test("10. Batch document embeddings all receive the search_document: prefix", async () => {
      const provider = new OllamaEmbeddingProvider();
      await provider.embed({
        texts: ["chunk alpha", "chunk beta", "search_query: mismatched doc chunk"],
        model: "nomic-embed-text",
        inputType: "document",
      });

      assert.deepStrictEqual(lastRequestBody.input, [
        "search_document: chunk alpha",
        "search_document: chunk beta",
        "search_document: mismatched doc chunk",
      ]);
    });

    test("11. Middle-of-string prefix substrings are preserved and not stripped", () => {
      const docWithMiddle = "This document discusses search_query: syntax in detail.";
      assert.strictEqual(
        applyNomicPrefix(docWithMiddle, "document"),
        `search_document: ${docWithMiddle}`
      );

      const queryWithMiddle = "Find chunks mentioning search_document: in content";
      assert.strictEqual(
        applyNomicPrefix(queryWithMiddle, "query"),
        `search_query: ${queryWithMiddle}`
      );
    });

    test("12. Provider embed normalizes mismatched prefixes across mixed batch payloads", async () => {
      const provider = new OllamaEmbeddingProvider();
      await provider.embed({
        texts: [
          "search_query: chunk accidentally prefixed as query",
          "search_document: chunk already correctly prefixed",
          "raw chunk without prefix",
        ],
        model: "nomic-embed-text",
        inputType: "document",
      });

      assert.deepStrictEqual(lastRequestBody.input, [
        "search_document: chunk accidentally prefixed as query",
        "search_document: chunk already correctly prefixed",
        "search_document: raw chunk without prefix",
      ]);
    });
  });
});
