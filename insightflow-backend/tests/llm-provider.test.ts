import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { MockLLMProvider } from "../src/modules/rag/llm/mock-llm.provider.js";
import { OpenAILLMProvider } from "../src/modules/rag/llm/openai-llm.provider.js";
import {
  getLLMProvider,
  registerLLMProvider,
  resetLLMProviders,
} from "../src/modules/rag/llm/llm-provider.factory.js";
import {
  LLMRateLimitError,
  LLMTransientError,
  LLMTimeoutError,
  LLMConfigurationError,
  LLMOutputValidationError,
} from "../src/modules/rag/llm/llm.types.js";

describe("Phase 4.6: LLM Provider Architecture & Unit Tests", () => {
  let mockProvider: MockLLMProvider;

  beforeEach(() => {
    resetLLMProviders();
    mockProvider = new MockLLMProvider();
  });

  describe("1. Provider Factory & Resolution", () => {
    test("resolves mock provider when requested", () => {
      const provider = getLLMProvider("mock");
      assert.strictEqual(provider.providerName, "mock");
    });

    test("allows registering custom provider instance", () => {
      const customMock = new MockLLMProvider({ model: "custom-test-model" });
      registerLLMProvider("custom", customMock);
      const resolved = getLLMProvider("custom");
      assert.strictEqual(resolved, customMock);
    });

    test("rejects unsupported provider name with LLMConfigurationError", () => {
      assert.throws(
        () => getLLMProvider("unsupported_xyz"),
        (err: unknown) =>
          err instanceof LLMConfigurationError &&
          err.statusCode === 500 &&
          err.message.includes("Unsupported or unregistered LLM provider")
      );
    });
  });

  describe("2. Mock LLM Provider Invariants & Determinism", () => {
    test("generates deterministic grounded response from context", async () => {
      const result = await mockProvider.generateAnswer({
        systemPrompt: "You are a grounded assistant",
        userPrompt: "<CONTEXT>\n--- BEGIN SOURCE [S1] ---\nPayment terms are 30 days.\n--- END SOURCE [S1] ---\n</CONTEXT>\n\nQuestion: What are terms?",
      });

      assert.strictEqual(result.model, "mock-llm-v1");
      assert.ok(result.parsedOutput);
      assert.strictEqual(typeof result.parsedOutput.answer, "string");
      assert.deepStrictEqual(result.parsedOutput.citations, ["S1"]);
      assert.strictEqual(result.parsedOutput.insufficientEvidence, false);
      assert.strictEqual(mockProvider.recordedCalls.length, 1);
    });

    test("returns insufficient evidence when prompt has no source markers", async () => {
      const result = await mockProvider.generateAnswer({
        systemPrompt: "You are a grounded assistant",
        userPrompt: "No sources provided here.",
      });

      assert.ok(result.parsedOutput);
      assert.strictEqual(result.parsedOutput.insufficientEvidence, true);
      assert.deepStrictEqual(result.parsedOutput.citations, []);
    });

    test("throws LLMRateLimitError when failWithRateLimit is configured", async () => {
      mockProvider.configure({ failWithRateLimit: true });

      await assert.rejects(
        async () =>
          mockProvider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMRateLimitError &&
          err.statusCode === 429 &&
          err.retryAfterSeconds === 60
      );
    });

    test("throws LLMTransientError when failWithTransient is configured", async () => {
      mockProvider.configure({ failWithTransient: true });

      await assert.rejects(
        async () =>
          mockProvider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMTransientError &&
          err.statusCode === 503
      );
    });

    test("throws LLMTimeoutError when failWithTimeout is configured", async () => {
      mockProvider.configure({ failWithTimeout: true });

      await assert.rejects(
        async () =>
          mockProvider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMTimeoutError &&
          err.statusCode === 504
      );
    });

    test("throws LLMConfigurationError when failWithConfigError is configured", async () => {
      mockProvider.configure({ failWithConfigError: true });

      await assert.rejects(
        async () =>
          mockProvider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMConfigurationError &&
          err.statusCode === 500
      );
    });

    test("throws LLMOutputValidationError when empty output is returned", async () => {
      mockProvider.configure({ failWithEmptyOutput: true });

      await assert.rejects(
        async () =>
          mockProvider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("blank output")
      );
    });

    test("throws LLMOutputValidationError when malformed JSON is returned", async () => {
      mockProvider.configure({ failWithMalformedJson: true });

      await assert.rejects(
        async () =>
          mockProvider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("unparseable JSON")
      );
    });

    test("supports fixed response override for controlled test scenarios", async () => {
      mockProvider.configure({
        fixedResponse: {
          answer: "Controlled payment answer.",
          citations: ["S1", "S2"],
          insufficientEvidence: false,
        },
      });

      const result = await mockProvider.generateAnswer({
        systemPrompt: "test",
        userPrompt: "test",
      });

      assert.strictEqual(result.parsedOutput?.answer, "Controlled payment answer.");
      assert.deepStrictEqual(result.parsedOutput?.citations, ["S1", "S2"]);
    });
  });

  describe("3. OpenAI Provider Configuration & Error Handling", () => {
    test("rejects initialization when API key is missing", () => {
      const origKey = process.env.OPENAI_API_KEY;
      const origEnv = process.env.NODE_ENV;
      try {
        delete process.env.OPENAI_API_KEY;
        process.env.NODE_ENV = "production";
        assert.throws(
          () => new OpenAILLMProvider({ apiKey: "" }),
          (err: unknown) =>
            err instanceof LLMConfigurationError &&
            err.statusCode === 500 &&
            err.message.includes("OpenAI API key is missing")
        );
      } finally {
        if (origKey !== undefined) process.env.OPENAI_API_KEY = origKey;
        process.env.NODE_ENV = origEnv;
      }
    });

    test("handles aborted signal immediately before network call", async () => {
      const provider = new OpenAILLMProvider({ apiKey: "test-fake-key" });
      const controller = new AbortController();
      controller.abort();

      await assert.rejects(
        async () =>
          provider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
            signal: controller.signal,
          }),
        (err: unknown) =>
          err instanceof LLMTimeoutError &&
          err.statusCode === 504 &&
          err.message.includes("aborted before start")
      );
    });

    test("normalizes 429 rate limit errors from OpenAI", async () => {
      const provider = new OpenAILLMProvider({ apiKey: "test-fake-key" });
      // Inject stubbed client throwing 429
      (provider as any).client = {
        chat: {
          completions: {
            create: async () => {
              const err: any = new Error("Rate limit reached for requests");
              err.status = 429;
              err.headers = { "retry-after": "15" };
              throw err;
            },
          },
        },
      };

      await assert.rejects(
        async () =>
          provider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMRateLimitError &&
          err.statusCode === 429 &&
          err.retryAfterSeconds === 15
      );
    });

    test("normalizes 503 transient errors from OpenAI", async () => {
      const provider = new OpenAILLMProvider({ apiKey: "test-fake-key" });
      (provider as any).client = {
        chat: {
          completions: {
            create: async () => {
              const err: any = new Error("The engine is currently overloaded");
              err.status = 503;
              throw err;
            },
          },
        },
      };

      await assert.rejects(
        async () =>
          provider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMTransientError &&
          err.statusCode === 503
      );
    });

    test("normalizes empty message content as LLMOutputValidationError", async () => {
      const provider = new OpenAILLMProvider({ apiKey: "test-fake-key" });
      (provider as any).client = {
        chat: {
          completions: {
            create: async () => ({
              model: "gpt-4o-mini",
              choices: [{ message: { content: "   " } }],
            }),
          },
        },
      };

      await assert.rejects(
        async () =>
          provider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("blank message content")
      );
    });

    test("normalizes unparseable JSON as LLMOutputValidationError", async () => {
      const provider = new OpenAILLMProvider({ apiKey: "test-fake-key" });
      (provider as any).client = {
        chat: {
          completions: {
            create: async () => ({
              model: "gpt-4o-mini",
              choices: [{ message: { content: "This is plain text, not JSON" } }],
            }),
          },
        },
      };

      await assert.rejects(
        async () =>
          provider.generateAnswer({
            systemPrompt: "test",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("Failed to parse model JSON output")
      );
    });
  });
});
