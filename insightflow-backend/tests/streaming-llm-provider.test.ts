import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { MockLLMProvider } from "../src/modules/rag/llm/mock-llm.provider.js";
import {
  StreamingJsonAnswerExtractor,
  OpenAILLMProvider,
} from "../src/modules/rag/llm/openai-llm.provider.js";
import {
  LLMRateLimitError,
  LLMTransientError,
  LLMTimeoutError,
  LLMConfigurationError,
  LLMOutputValidationError,
} from "../src/modules/rag/llm/llm.types.js";

describe("Phase 4.8: Streaming LLM Provider Unit Tests", () => {
  let mockProvider: MockLLMProvider;

  beforeEach(() => {
    mockProvider = new MockLLMProvider();
  });

  describe("1. Mock LLM Provider Streaming & Determinism", () => {
    test("streams delta sequence matching final generated content", async () => {
      const deltas: string[] = [];
      const result = await mockProvider.generateAnswerStream({
        systemPrompt: "You are a grounded assistant",
        userPrompt:
          "<CONTEXT>\n--- BEGIN SOURCE [S1] ---\nInsightFlow provides streaming RAG.\n--- END SOURCE [S1] ---\n</CONTEXT>\n\nQuestion: What does InsightFlow provide?",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.ok(deltas.length > 0, "Deltas should not be empty");
      const reconstructedAnswer = deltas.join("");
      assert.strictEqual(
        reconstructedAnswer,
        result.parsedOutput?.answer,
        "Reconstructed streamed text must match final parsed answer"
      );
      assert.strictEqual(result.model, "mock-llm-v1");
      assert.deepStrictEqual(result.parsedOutput?.citations, ["S1"]);
      assert.strictEqual(result.parsedOutput?.insufficientEvidence, false);
      assert.ok(result.usage?.totalTokens);
    });

    test("supports fixedStreamDeltas override", async () => {
      const customDeltas = ["Alpha ", "Beta ", "Gamma"];
      mockProvider.configure({
        fixedStreamDeltas: customDeltas,
        fixedResponse: {
          answer: "Alpha Beta Gamma",
          citations: ["S1"],
        },
      });

      const receivedDeltas: string[] = [];
      const result = await mockProvider.generateAnswerStream({
        systemPrompt: "system",
        userPrompt: "user",
        onDelta: (d) => {
          receivedDeltas.push(d);
        },
      });

      assert.deepStrictEqual(receivedDeltas, customDeltas);
      assert.strictEqual(result.parsedOutput?.answer, "Alpha Beta Gamma");
    });

    test("handles insufficient evidence gracefully in streaming", async () => {
      const deltas: string[] = [];
      const result = await mockProvider.generateAnswerStream({
        systemPrompt: "You are a grounded assistant",
        userPrompt: "Question without context",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.ok(deltas.length > 0);
      assert.strictEqual(result.parsedOutput?.insufficientEvidence, true);
      assert.deepStrictEqual(result.parsedOutput?.citations, []);
      assert.ok(
        typeof result.parsedOutput?.answer === "string" &&
          result.parsedOutput.answer.includes("relevant information")
      );
    });
  });

  describe("2. Provider Error Simulation & Abort Handling", () => {
    test("handles pre-aborted signal before starting stream", async () => {
      const controller = new AbortController();
      controller.abort();

      await assert.rejects(
        async () => {
          await mockProvider.generateAnswerStream({
            systemPrompt: "sys",
            userPrompt: "usr",
            signal: controller.signal,
          });
        },
        (err: unknown) =>
          err instanceof LLMTimeoutError &&
          err.statusCode === 504 &&
          err.message.includes("aborted")
      );
    });

    test("handles signal abortion during progressive streaming", async () => {
      const controller = new AbortController();
      mockProvider.configure({
        delayMs: 20,
        fixedStreamDeltas: ["Chunk 1", "Chunk 2", "Chunk 3", "Chunk 4"],
      });

      let deltaCount = 0;
      await assert.rejects(
        async () => {
          await mockProvider.generateAnswerStream({
            systemPrompt: "sys",
            userPrompt: "usr",
            signal: controller.signal,
            onDelta: () => {
              deltaCount++;
              if (deltaCount === 2) {
                controller.abort();
              }
            },
          });
        },
        (err: unknown) =>
          err instanceof LLMTimeoutError &&
          err.statusCode === 504 &&
          err.message.includes("aborted")
      );

      assert.strictEqual(deltaCount, 2);
    });

    test("normalizes rate limit error in streaming mode", async () => {
      mockProvider.configure({ failWithRateLimit: true });

      await assert.rejects(
        async () => {
          await mockProvider.generateAnswerStream({
            systemPrompt: "sys",
            userPrompt: "usr",
          });
        },
        (err: unknown) =>
          err instanceof LLMRateLimitError &&
          err.statusCode === 429 &&
          err.retryAfterSeconds === 60
      );
    });

    test("normalizes transient error in streaming mode", async () => {
      mockProvider.configure({ failWithTransient: true });

      await assert.rejects(
        async () => {
          await mockProvider.generateAnswerStream({
            systemPrompt: "sys",
            userPrompt: "usr",
          });
        },
        (err: unknown) =>
          err instanceof LLMTransientError && err.statusCode === 503
      );
    });

    test("normalizes configuration error in streaming mode", async () => {
      mockProvider.configure({ failWithConfigError: true });

      await assert.rejects(
        async () => {
          await mockProvider.generateAnswerStream({
            systemPrompt: "sys",
            userPrompt: "usr",
          });
        },
        (err: unknown) =>
          err instanceof LLMConfigurationError && err.statusCode === 500
      );
    });

    test("normalizes malformed JSON output in streaming mode", async () => {
      mockProvider.configure({ failWithMalformedJson: true });

      await assert.rejects(
        async () => {
          await mockProvider.generateAnswerStream({
            systemPrompt: "sys",
            userPrompt: "usr",
          });
        },
        (err: unknown) =>
          err instanceof LLMOutputValidationError && err.statusCode === 502
      );
    });

    test("normalizes empty output in streaming mode", async () => {
      mockProvider.configure({ failWithEmptyOutput: true });

      await assert.rejects(
        async () => {
          await mockProvider.generateAnswerStream({
            systemPrompt: "sys",
            userPrompt: "usr",
          });
        },
        (err: unknown) =>
          err instanceof LLMOutputValidationError && err.statusCode === 502
      );
    });
  });

  describe("3. StreamingJsonAnswerExtractor State Machine", () => {
    test("extracts answer tokens across fragmented chunk boundaries", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      const chunks = [
        '{\n  "',
        'ans',
        'wer": "',
        "The ",
        "term ",
        "is ",
        '30 days.",\n  "cit',
        'ations": ["S1"],\n  "insufficientEvidence": false\n}',
      ];

      for (const chunk of chunks) {
        await extractor.feed(chunk);
      }

      assert.strictEqual(deltas.join(""), "The term is 30 days.");
      assert.strictEqual(extractor.isFinished, true);
    });

    test("correctly handles escaped characters and quotes within answer string", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      const chunks = [
        '{"answer": "Item \\"1\\"\\nItem \\"2\\"", "citations": []}',
      ];

      for (const chunk of chunks) {
        await extractor.feed(chunk);
      }

      assert.strictEqual(deltas.join(""), 'Item "1"\nItem "2"');
    });

    test("handles escaped backslashes followed by quotes and slashes", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      const chunks = [
        '{"answer": "Path: C:\\\\Users\\\\Alice\\\\\\"Report\\/v1\\"", "citations": []}',
      ];

      for (const chunk of chunks) {
        await extractor.feed(chunk);
      }

      assert.strictEqual(deltas.join(""), 'Path: C:\\Users\\Alice\\"Report/v1"');
    });

    test("handles newline, carriage return, tab, form feed, and backspace escapes", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      const chunks = [
        '{"answer": "Col1\\tCol2\\r\\nLine2\\fPage2\\b", "citations": []}',
      ];

      for (const chunk of chunks) {
        await extractor.feed(chunk);
      }

      assert.strictEqual(deltas.join(""), "Col1\tCol2\r\nLine2\fPage2\b");
    });

    test("handles standard unicode characters (e.g. \\u00A9 and \\u20AC)", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      const chunks = [
        '{"answer": "Copyright \\u00A9 2026. Price: \\u20AC100.", "citations": []}',
      ];

      for (const chunk of chunks) {
        await extractor.feed(chunk);
      }

      assert.strictEqual(deltas.join(""), "Copyright © 2026. Price: €100.");
    });

    test("handles surrogate pairs for emojis (e.g. \\uD83D\\uDE00 and \\uD83C\\uDF0D)", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      const chunks = [
        '{"answer": "Greetings \\uD83D\\uDE00 from \\uD83C\\uDF0D!", "citations": []}',
      ];

      for (const chunk of chunks) {
        await extractor.feed(chunk);
      }

      assert.strictEqual(deltas.join(""), "Greetings 😀 from 🌍!");
    });

    test("handles split escape sequence across chunk boundaries (\\ + n)", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      const chunks = [
        '{"answer": "Line 1\\',
        'nLine 2", "citations": []}',
      ];

      for (const chunk of chunks) {
        await extractor.feed(chunk);
      }

      assert.strictEqual(deltas.join(""), "Line 1\nLine 2");
    });

    test("handles unicode escape sequence split across multiple chunk boundaries (\\ + u + 00 + A9)", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      const chunks = [
        '{"answer": "Symbol: \\',
        "u",
        "00",
        'A9 verified", "citations": []}',
      ];

      for (const chunk of chunks) {
        await extractor.feed(chunk);
      }

      assert.strictEqual(deltas.join(""), "Symbol: © verified");
    });

    test("handles surrogate pair split across chunk boundaries", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      const chunks = [
        '{"answer": "Hello \\uD83D',
        '\\uDE00 World", "citations": []}',
      ];

      for (const chunk of chunks) {
        await extractor.feed(chunk);
      }

      assert.strictEqual(deltas.join(""), "Hello 😀 World");
    });

    test("terminates strictly at the closing quote and does not emit citations or subsequent keys", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      const chunks = [
        '{"answer": "This is the final answer."',
        ', "citations": [{"sourceId": "S1"}], "summary": "not part of answer"}',
      ];

      for (const chunk of chunks) {
        await extractor.feed(chunk);
      }

      assert.strictEqual(deltas.join(""), "This is the final answer.");
      assert.strictEqual(extractor.isFinished, true);
    });

    test("handles 1-byte character streaming feed without losing code points or corrupting state", async () => {
      const jsonStr =
        '{"answer": "Exact 1-byte \\"quote\\" \\\\backslash \\nnewline \\u00A9copy \\uD83D\\uDE00emoji", "citations": ["S1"]}';
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      for (let i = 0; i < jsonStr.length; i++) {
        await extractor.feed(jsonStr[i]);
      }

      assert.strictEqual(
        deltas.join(""),
        'Exact 1-byte "quote" \\backslash \nnewline ©copy 😀emoji'
      );
      assert.strictEqual(extractor.isFinished, true);
    });
  });

  describe("4. OpenAI Provider Streaming Preflight Checks", () => {
    test("rejects streaming when aborted signal is provided prior to request", async () => {
      const provider = new OpenAILLMProvider({ apiKey: "test-openai-key" });
      const controller = new AbortController();
      controller.abort();

      await assert.rejects(
        async () => {
          await provider.generateAnswerStream({
            systemPrompt: "sys",
            userPrompt: "usr",
            signal: controller.signal,
          });
        },
        (err: unknown) =>
          err instanceof LLMTimeoutError &&
          err.statusCode === 504 &&
          err.message.includes("aborted")
      );
    });
  });
});
