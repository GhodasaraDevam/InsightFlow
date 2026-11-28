process.env.NODE_ENV = process.env.NODE_ENV || "test";

import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  OllamaLLMProvider,
} from "../src/modules/rag/llm/ollama-llm.provider.js";
import { OpenAILLMProvider } from "../src/modules/rag/llm/openai-llm.provider.js";
import { MockLLMProvider } from "../src/modules/rag/llm/mock-llm.provider.js";
import {
  getLLMProvider,
  getMockLLMProvider,
  getOllamaLLMProvider,
  registerLLMProvider,
  resetLLMProviders,
} from "../src/modules/rag/llm/llm-provider.factory.js";
import {
  LLMRateLimitError,
  LLMTransientError,
  LLMConfigurationError,
  LLMTimeoutError,
  LLMAbortError,
  LLMOutputValidationError,
} from "../src/modules/rag/llm/llm.types.js";
import {
  GroundedAnswerService,
  GROUNDED_ANSWER_SYSTEM_PROMPT,
} from "../src/modules/rag/grounded-answer.service.js";
import { QueryRewriterService } from "../src/modules/rag/query-rewriter/query-rewriter.service.js";
import { StreamingJsonAnswerExtractor } from "../src/modules/rag/llm/streaming-json-answer-extractor.js";
import { CitationValidationError } from "../src/modules/rag/rag.types.js";

function createMockStream(
  chunks: (string | Uint8Array)[],
  options: { delayMs?: number; onCancel?: () => void } = {}
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (options.delayMs) {
          await new Promise((r) => setTimeout(r, options.delayMs));
        }
        if (typeof chunk === "string") {
          controller.enqueue(encoder.encode(chunk));
        } else {
          controller.enqueue(chunk);
        }
      }
      controller.close();
    },
    cancel(_reason) {
      if (options.onCancel) {
        options.onCancel();
      }
    },
  });
}

describe("Phase 5.0.3: Ollama LLM Provider, Gemma 3 Integration & Streaming Unit Tests", () => {
  let originalFetch: typeof globalThis.fetch;
  let lastRequestUrl: string | null = null;
  let lastRequestBody: any = null;
  let mockFetchHandler: (url: string, init?: RequestInit) => Promise<Response>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    lastRequestUrl = null;
    lastRequestBody = null;
    resetLLMProviders();

    mockFetchHandler = async (url: string, init?: RequestInit) => {
      lastRequestUrl = url;
      if (init?.body) {
        lastRequestBody = JSON.parse(init.body as string);
      }

      const defaultContent = JSON.stringify({
        answer: "Gemma 3 grounded answer based on Source 1.",
        citations: ["S1"],
        insufficientEvidence: false,
      });

      return new Response(
        JSON.stringify({
          model: lastRequestBody?.model ?? "gemma3:4b",
          created_at: new Date().toISOString(),
          message: {
            role: "assistant",
            content: defaultContent,
          },
          done: true,
          prompt_eval_count: 45,
          eval_count: 22,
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
    resetLLMProviders();
  });

  describe("A. Non-Streaming Tests", () => {
    test("1. Successful Gemma JSON answer generation with structured output", async () => {
      const provider = new OllamaLLMProvider();
      const result = await provider.generateAnswer({
        systemPrompt: GROUNDED_ANSWER_SYSTEM_PROMPT,
        userPrompt: "<CONTEXT>\n--- BEGIN SOURCE [S1] ---\nInsightFlow provides intelligent search.\n--- END SOURCE [S1] ---\n</CONTEXT>\n\nUSER QUESTION:\nWhat does InsightFlow provide?",
      });

      assert.strictEqual(result.model, "gemma3:4b");
      assert.ok(result.parsedOutput);
      assert.strictEqual(
        result.parsedOutput.answer,
        "Gemma 3 grounded answer based on Source 1."
      );
      assert.deepStrictEqual(result.parsedOutput.citations, ["S1"]);
      assert.strictEqual(result.parsedOutput.insufficientEvidence, false);
      assert.strictEqual(result.usage?.promptTokens, 45);
      assert.strictEqual(result.usage?.completionTokens, 22);
      assert.strictEqual(result.usage?.totalTokens, 67);
    });

    test("2. Correct /api/chat endpoint called", async () => {
      const provider = new OllamaLLMProvider({ baseURL: "http://127.0.0.1:11434" });
      await provider.generateAnswer({
        systemPrompt: "system prompt",
        userPrompt: "user prompt",
      });

      assert.strictEqual(lastRequestUrl, "http://127.0.0.1:11434/api/chat");
    });

    test("3. Correct configured model is sent and defaults to gemma3:4b", async () => {
      const provider = new OllamaLLMProvider();
      await provider.generateAnswer({
        systemPrompt: "system",
        userPrompt: "user",
      });

      assert.strictEqual(lastRequestBody.model, "gemma3:4b");

      // Custom model override via constructor
      const customProvider = new OllamaLLMProvider({ model: "gemma3:12b" });
      await customProvider.generateAnswer({
        systemPrompt: "system",
        userPrompt: "user",
      });
      assert.strictEqual(lastRequestBody.model, "gemma3:12b");

      // Custom model override via call input
      await customProvider.generateAnswer({
        systemPrompt: "system",
        userPrompt: "user",
        model: "gemma3:27b",
      });
      assert.strictEqual(lastRequestBody.model, "gemma3:27b");
    });

    test("4. Correct messages payload sent (system and user messages)", async () => {
      const provider = new OllamaLLMProvider();
      await provider.generateAnswer({
        systemPrompt: "Verify system message",
        userPrompt: "Verify user message",
      });

      assert.deepStrictEqual(lastRequestBody.messages, [
        { role: "system", content: "Verify system message" },
        { role: "user", content: "Verify user message" },
      ]);
    });

    test("5. stream: false is explicitly set in non-streaming request", async () => {
      const provider = new OllamaLLMProvider();
      await provider.generateAnswer({
        systemPrompt: "sys",
        userPrompt: "usr",
      });

      assert.strictEqual(lastRequestBody.stream, false);
    });

    test("6. format: 'json' is included for structured JSON output", async () => {
      const provider = new OllamaLLMProvider();
      await provider.generateAnswer({
        systemPrompt: GROUNDED_ANSWER_SYSTEM_PROMPT,
        userPrompt: "user",
      });

      assert.strictEqual(lastRequestBody.format, "json");
    });

    test("7. Valid structured response parsed into parsedOutput", async () => {
      const provider = new OllamaLLMProvider();
      const result = await provider.generateAnswer({
        systemPrompt: "json structured prompt",
        userPrompt: "test",
      });

      assert.strictEqual(typeof result.rawContent, "string");
      assert.strictEqual(typeof result.parsedOutput, "object");
      assert.strictEqual(result.parsedOutput?.insufficientEvidence, false);
    });

    test("8. Missing message object throws LLMOutputValidationError", async () => {
      mockFetchHandler = async () => {
        return new Response(JSON.stringify({ done: true, model: "gemma3:4b" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () => provider.generateAnswer({ systemPrompt: "sys", userPrompt: "usr" }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("empty or invalid message object")
      );
    });

    test("9. Missing or non-string message.content throws LLMOutputValidationError", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            done: true,
            model: "gemma3:4b",
            message: { role: "assistant", content: 12345 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () => provider.generateAnswer({ systemPrompt: "sys", userPrompt: "usr" }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("missing string 'message.content'")
      );
    });

    test("10. Malformed JSON output throws LLMOutputValidationError", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            done: true,
            model: "gemma3:4b",
            message: {
              role: "assistant",
              content: "{ not valid json at all ...",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () =>
          provider.generateAnswer({
            systemPrompt: "json prompt",
            userPrompt: "usr",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("Failed to parse model JSON output")
      );
    });

    test("11. Blank message content throws LLMOutputValidationError", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            done: true,
            model: "gemma3:4b",
            message: {
              role: "assistant",
              content: "    ",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () =>
          provider.generateAnswer({
            systemPrompt: "sys",
            userPrompt: "usr",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("blank message content")
      );
    });

    test("12. HTTP 400 and 404 model/configuration errors throw LLMConfigurationError", async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({ error: "model 'gemma3:4b' not found, try pulling it first" }),
          { status: 404, statusText: "Not Found" }
        );
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () => provider.generateAnswer({ systemPrompt: "sys", userPrompt: "usr" }),
        (err: unknown) =>
          err instanceof LLMConfigurationError &&
          err.statusCode === 500 &&
          err.message.includes("gemma3:4b")
      );
    });

    test("13. HTTP 429 rate limiting throws LLMRateLimitError", async () => {
      mockFetchHandler = async () => {
        return new Response(JSON.stringify({ error: "too many requests" }), {
          status: 429,
          statusText: "Too Many Requests",
        });
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () => provider.generateAnswer({ systemPrompt: "sys", userPrompt: "usr" }),
        (err: unknown) =>
          err instanceof LLMRateLimitError &&
          err.statusCode === 429 &&
          err.message.includes("rate limit exceeded")
      );
    });

    test("14. HTTP 5xx transient failures throw LLMTransientError", async () => {
      mockFetchHandler = async () => {
        return new Response(JSON.stringify({ error: "internal server error" }), {
          status: 503,
          statusText: "Service Unavailable",
        });
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () => provider.generateAnswer({ systemPrompt: "sys", userPrompt: "usr" }),
        (err: unknown) =>
          err instanceof LLMTransientError &&
          err.statusCode === 503 &&
          err.message.includes("Ollama transient service error (503)")
      );
    });

    test("15. Connection failure (ECONNREFUSED / fetch failed) throws LLMTransientError", async () => {
      mockFetchHandler = async () => {
        const error = new TypeError("fetch failed");
        (error as any).cause = { code: "ECONNREFUSED" };
        throw error;
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () => provider.generateAnswer({ systemPrompt: "sys", userPrompt: "usr" }),
        (err: unknown) =>
          err instanceof LLMTransientError &&
          err.statusCode === 503 &&
          err.message.includes("Ollama service unavailable")
      );
    });

    test("16. Timeout throws LLMTimeoutError and distinguishes from abort", async () => {
      mockFetchHandler = async () => {
        await new Promise((r) => setTimeout(r, 100));
        return new Response("{}", { status: 200 });
      };

      const provider = new OllamaLLMProvider({ timeoutMs: 20 });
      await assert.rejects(
        () => provider.generateAnswer({ systemPrompt: "sys", userPrompt: "usr" }),
        (err: unknown) =>
          err instanceof LLMTimeoutError &&
          !(err instanceof LLMAbortError) &&
          err.statusCode === 504 &&
          err.message.includes("timed out after 20ms")
      );
    });

    test("17. AbortSignal cancellation throws distinct LLMAbortError (status 499)", async () => {
      const controller = new AbortController();
      controller.abort();

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () =>
          provider.generateAnswer({
            systemPrompt: "sys",
            userPrompt: "usr",
            signal: controller.signal,
          }),
        (err: unknown) =>
          err instanceof LLMAbortError &&
          err.statusCode === 499 &&
          err.message.includes("aborted")
      );
    });
  });

  describe("B. Streaming Tests & Additional Acceptance Criteria", () => {
    test("1. Successful streaming response reconstitutes full answer and triggers onDelta", async () => {
      const ndjsonChunks = [
        JSON.stringify({
          model: "gemma3:4b",
          message: { role: "assistant", content: '{"answer": "Gemma 3' },
          done: false,
        }) + "\n",
        JSON.stringify({
          model: "gemma3:4b",
          message: { role: "assistant", content: ' is fast", "citations": ["S1"], "insufficientEvidence": false}' },
          done: false,
        }) + "\n",
        JSON.stringify({
          model: "gemma3:4b",
          done: true,
          prompt_eval_count: 50,
          eval_count: 25,
        }) + "\n",
      ];

      mockFetchHandler = async () => {
        return new Response(createMockStream(ndjsonChunks), {
          status: 200,
          headers: { "Content-Type": "application/x-ndjson" },
        });
      };

      const deltas: string[] = [];
      const provider = new OllamaLLMProvider();
      const result = await provider.generateAnswerStream({
        systemPrompt: GROUNDED_ANSWER_SYSTEM_PROMPT,
        userPrompt: "test",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.strictEqual(deltas.join(""), "Gemma 3 is fast");
      assert.strictEqual(result.parsedOutput?.answer, "Gemma 3 is fast");
      assert.deepStrictEqual(result.parsedOutput?.citations, ["S1"]);
      assert.strictEqual(result.parsedOutput?.insufficientEvidence, false);
      assert.strictEqual(result.usage?.promptTokens, 50);
      assert.strictEqual(result.usage?.completionTokens, 25);
    });

    test("2. Multiple NDJSON records processed sequentially", async () => {
      const records = [
        JSON.stringify({ message: { content: '{"answer": "Part 1 ' }, done: false }) + "\n",
        JSON.stringify({ message: { content: 'Part 2 ' }, done: false }) + "\n",
        JSON.stringify({ message: { content: 'Part 3", "citations": []}' }, done: false }) + "\n",
        JSON.stringify({ done: true }) + "\n",
      ];

      mockFetchHandler = async () => {
        return new Response(createMockStream(records), { status: 200 });
      };

      const deltas: string[] = [];
      const provider = new OllamaLLMProvider();
      await provider.generateAnswerStream({
        systemPrompt: "json",
        userPrompt: "test",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.deepStrictEqual(deltas, ["Part 1 ", "Part 2 ", "Part 3"]);
    });

    test("3. A record split across network chunks", async () => {
      const record =
        JSON.stringify({
          model: "gemma3:4b",
          message: { content: '{"answer": "Split record", "citations": []}' },
          done: false,
        }) + "\n";
      const splitPoint = 35;
      const part1 = record.slice(0, splitPoint);
      const part2 = record.slice(splitPoint) + JSON.stringify({ done: true }) + "\n";

      mockFetchHandler = async () => {
        return new Response(createMockStream([part1, part2]), { status: 200 });
      };

      const deltas: string[] = [];
      const provider = new OllamaLLMProvider();
      const result = await provider.generateAnswerStream({
        systemPrompt: "json",
        userPrompt: "test",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.strictEqual(deltas.join(""), "Split record");
      assert.strictEqual(result.parsedOutput?.answer, "Split record");
    });

    test("4. Multiple records packed into one network chunk", async () => {
      const combinedChunk = [
        JSON.stringify({ message: { content: '{"answer": "Rec1 ' }, done: false }),
        JSON.stringify({ message: { content: 'Rec2", "citations": []}' }, done: false }),
        JSON.stringify({ done: true }),
      ].join("\n") + "\n";

      mockFetchHandler = async () => {
        return new Response(createMockStream([combinedChunk]), { status: 200 });
      };

      const deltas: string[] = [];
      const provider = new OllamaLLMProvider();
      await provider.generateAnswerStream({
        systemPrompt: "json",
        userPrompt: "test",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.strictEqual(deltas.join(""), "Rec1 Rec2");
    });

    test("5. UTF-8 multibyte characters split across byte chunks", async () => {
      // 🌟 is 4 bytes in UTF-8: 0xF0 0x9F 0x8C 0x9F
      const encoder = new TextEncoder();
      const fullText = JSON.stringify({
        message: { content: '{"answer": "Star: 🌟", "citations": []}' },
        done: false,
      }) + '\n{"done": true}\n';

      const fullBytes = encoder.encode(fullText);
      const starIndex = fullBytes.indexOf(0xf0);
      assert.ok(starIndex !== -1, "Must find star byte");

      // Split in the middle of the 4-byte UTF-8 sequence (after 2 bytes)
      const chunk1 = fullBytes.slice(0, starIndex + 2);
      const chunk2 = fullBytes.slice(starIndex + 2);

      mockFetchHandler = async () => {
        return new Response(createMockStream([chunk1, chunk2]), { status: 200 });
      };

      const deltas: string[] = [];
      const provider = new OllamaLLMProvider();
      const result = await provider.generateAnswerStream({
        systemPrompt: "json",
        userPrompt: "test",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.strictEqual(deltas.join(""), "Star: 🌟");
      assert.strictEqual(result.parsedOutput?.answer, "Star: 🌟");
    });

    test("6. CRLF line endings (\\r\\n) are parsed cleanly", async () => {
      const crlfStream = [
        JSON.stringify({ message: { content: '{"answer": "CRLF ' }, done: false }) + "\r\n",
        JSON.stringify({ message: { content: 'working", "citations": []}' }, done: false }) + "\r\n",
        JSON.stringify({ done: true }) + "\r\n",
      ];

      mockFetchHandler = async () => {
        return new Response(createMockStream(crlfStream), { status: 200 });
      };

      const deltas: string[] = [];
      const provider = new OllamaLLMProvider();
      const result = await provider.generateAnswerStream({
        systemPrompt: "json",
        userPrompt: "test",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.strictEqual(deltas.join(""), "CRLF working");
      assert.strictEqual(result.parsedOutput?.answer, "CRLF working");
    });

    test("7. Empty lines between records are ignored cleanly", async () => {
      const chunk =
        "\n\n" +
        JSON.stringify({ message: { content: '{"answer": "Clean' }, done: false }) +
        "\n\n\n" +
        JSON.stringify({ message: { content: ' text", "citations": []}' }, done: false }) +
        "\n\n" +
        JSON.stringify({ done: true }) +
        "\n\n";

      mockFetchHandler = async () => {
        return new Response(createMockStream([chunk]), { status: 200 });
      };

      const deltas: string[] = [];
      const provider = new OllamaLLMProvider();
      await provider.generateAnswerStream({
        systemPrompt: "json",
        userPrompt: "test",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.strictEqual(deltas.join(""), "Clean text");
    });

    test("8. Final buffered record without trailing newline is processed", async () => {
      const chunk1 = JSON.stringify({ message: { content: '{"answer": "No trailing newline", "citations": []}' }, done: false }) + "\n";
      const chunk2 = JSON.stringify({ done: true }); // No trailing \n

      mockFetchHandler = async () => {
        return new Response(createMockStream([chunk1, chunk2]), { status: 200 });
      };

      const deltas: string[] = [];
      const provider = new OllamaLLMProvider();
      const result = await provider.generateAnswerStream({
        systemPrompt: "json",
        userPrompt: "test",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.strictEqual(deltas.join(""), "No trailing newline");
      assert.strictEqual(result.parsedOutput?.answer, "No trailing newline");
    });

    test("9. Malformed NDJSON in the middle of stream throws LLMOutputValidationError", async () => {
      const chunks = [
        JSON.stringify({ message: { content: '{"answer": "Start' }, done: false }) + "\n",
        "{invalid json in middle of stream\n",
        JSON.stringify({ done: true }) + "\n",
      ];

      mockFetchHandler = async () => {
        return new Response(createMockStream(chunks), { status: 200 });
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () =>
          provider.generateAnswerStream({
            systemPrompt: "json",
            userPrompt: "usr",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("Malformed NDJSON")
      );
    });

    test("10. Missing message content in non-final record throws LLMOutputValidationError", async () => {
      const chunks = [
        JSON.stringify({ unexpectedField: "missing message", done: false }) + "\n",
      ];

      mockFetchHandler = async () => {
        return new Response(createMockStream(chunks), { status: 200 });
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () =>
          provider.generateAnswerStream({
            systemPrompt: "sys",
            userPrompt: "usr",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("missing message content")
      );
    });

    test("11. Invalid done field type throws LLMOutputValidationError", async () => {
      const chunks = [
        JSON.stringify({ message: { content: '{"answer": "Test"}' }, done: "true" }) + "\n",
      ];

      mockFetchHandler = async () => {
        return new Response(createMockStream(chunks), { status: 200 });
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () =>
          provider.generateAnswerStream({
            systemPrompt: "json",
            userPrompt: "usr",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("Invalid done field")
      );
    });

    test("12. Clean stream close without done: true completion record throws LLMOutputValidationError", async () => {
      const chunks = [
        JSON.stringify({ message: { content: '{"answer": "Incomplete answer", "citations": []}' }, done: false }) + "\n",
        // Closes without done: true record
      ];

      mockFetchHandler = async () => {
        return new Response(createMockStream(chunks), { status: 200 });
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () =>
          provider.generateAnswerStream({
            systemPrompt: "json",
            userPrompt: "usr",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("terminated without a valid completion record")
      );
    });

    test("13. Duplicate completion records reject with LLMOutputValidationError", async () => {
      const chunks = [
        JSON.stringify({ message: { content: '{"answer": "Answer", "citations": []}' }, done: false }) + "\n",
        JSON.stringify({ done: true }) + "\n",
        JSON.stringify({ done: true }) + "\n", // Duplicate completion
      ];

      mockFetchHandler = async () => {
        return new Response(createMockStream(chunks), { status: 200 });
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () =>
          provider.generateAnswerStream({
            systemPrompt: "json",
            userPrompt: "usr",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("Duplicate completion record")
      );
    });

    test("14. Content received after final completion record rejects with LLMOutputValidationError", async () => {
      const chunks = [
        JSON.stringify({ message: { content: '{"answer": "Done", "citations": []}' }, done: false }) + "\n",
        JSON.stringify({ done: true }) + "\n",
        JSON.stringify({ message: { content: "trailing illegal content" }, done: false }) + "\n",
      ];

      mockFetchHandler = async () => {
        return new Response(createMockStream(chunks), { status: 200 });
      };

      const provider = new OllamaLLMProvider();
      await assert.rejects(
        () =>
          provider.generateAnswerStream({
            systemPrompt: "json",
            userPrompt: "usr",
          }),
        (err: unknown) =>
          err instanceof LLMOutputValidationError &&
          err.statusCode === 502 &&
          err.message.includes("Content received after stream completion")
      );
    });

    test("15. Abort while waiting for next chunk cancels reader and throws LLMAbortError", async () => {
      const controller = new AbortController();
      let streamCancelled = false;

      const chunks = [
        JSON.stringify({ message: { content: '{"answer": "First ' }, done: false }) + "\n",
        JSON.stringify({ message: { content: 'Second"}' }, done: false }) + "\n",
        JSON.stringify({ done: true }) + "\n",
      ];

      mockFetchHandler = async () => {
        return new Response(
          createMockStream(chunks, {
            delayMs: 30,
            onCancel: () => {
              streamCancelled = true;
            },
          }),
          { status: 200 }
        );
      };

      const provider = new OllamaLLMProvider();
      let deltaCount = 0;

      await assert.rejects(
        () =>
          provider.generateAnswerStream({
            systemPrompt: "json",
            userPrompt: "test",
            signal: controller.signal,
            onDelta: () => {
              deltaCount++;
              if (deltaCount === 1) {
                controller.abort();
              }
            },
          }),
        (err: unknown) =>
          err instanceof LLMAbortError &&
          err.statusCode === 499 &&
          err.message.includes("aborted")
      );

      assert.strictEqual(deltaCount, 1);
      assert.strictEqual(streamCancelled, true);
    });

    test("16. Timeout while waiting for next chunk cancels reader and throws LLMTimeoutError", async () => {
      let streamCancelled = false;
      const chunks = [
        JSON.stringify({ message: { content: '{"answer": "Chunk 1 ' }, done: false }) + "\n",
        JSON.stringify({ message: { content: 'never arrives"}' }, done: false }) + "\n",
      ];

      mockFetchHandler = async () => {
        return new Response(
          createMockStream(chunks, {
            delayMs: 80,
            onCancel: () => {
              streamCancelled = true;
            },
          }),
          { status: 200 }
        );
      };

      const provider = new OllamaLLMProvider({ timeoutMs: 30 });
      await assert.rejects(
        () =>
          provider.generateAnswerStream({
            systemPrompt: "json",
            userPrompt: "test",
          }),
        (err: unknown) =>
          err instanceof LLMTimeoutError &&
          !(err instanceof LLMAbortError) &&
          err.statusCode === 504 &&
          err.message.includes("timed out after 30ms")
      );
      assert.strictEqual(streamCancelled, true);
    });

    test("17. Partial JSON answer extraction emits safe deltas and ignores citations", async () => {
      const chunks = [
        JSON.stringify({ message: { content: '{"answer": "Safe answer text", ' }, done: false }) + "\n",
        JSON.stringify({ message: { content: '"citations": ["S1", "S2"], ' }, done: false }) + "\n",
        JSON.stringify({ message: { content: '"insufficientEvidence": false}' }, done: false }) + "\n",
        JSON.stringify({ done: true }) + "\n",
      ];

      mockFetchHandler = async () => {
        return new Response(createMockStream(chunks), { status: 200 });
      };

      const deltas: string[] = [];
      const provider = new OllamaLLMProvider();
      const result = await provider.generateAnswerStream({
        systemPrompt: GROUNDED_ANSWER_SYSTEM_PROMPT,
        userPrompt: "test",
        onDelta: (d) => {
          deltas.push(d);
        },
      });

      assert.strictEqual(deltas.join(""), "Safe answer text");
      assert.deepStrictEqual(result.parsedOutput?.citations, ["S1", "S2"]);
    });

    test("18. Final structured answer validation via GroundedAnswerService", async () => {
      mockFetchHandler = async () => {
        const content = JSON.stringify({
          answer: "Grounded answer from Ollama Gemma 3",
          citations: ["S1"],
          insufficientEvidence: false,
        });

        const chunks = [
          JSON.stringify({ message: { content }, done: false }) + "\n",
          JSON.stringify({ done: true }) + "\n",
        ];
        return new Response(createMockStream(chunks), { status: 200 });
      };

      const provider = new OllamaLLMProvider();
      const answerService = new GroundedAnswerService({
        llmProvider: provider,
        retrieval: {
          search: async () => ({
            results: [
              {
                chunkId: "c1",
                documentId: "d1",
                documentName: "doc1.pdf",
                text: "InsightFlow text source content.",
                score: 0.95,
                pageStart: 1,
                pageEnd: 1,
              } as any,
            ],
            totalCandidates: 1,
            retrievalTimeMs: 5,
            executionMode: "vector",
          }),
        } as any,
      });

      const deltas: string[] = [];
      const answerResult = await answerService.generateAnswerStream(
        "507f1f77bcf86cd799439011",
        { query: "What is InsightFlow?" },
        {
          onDelta: (d) => {
            deltas.push(d);
          },
        }
      );

      assert.strictEqual(answerResult.answer, "Grounded answer from Ollama Gemma 3");
      assert.strictEqual(answerResult.citations.length, 1);
      assert.strictEqual(answerResult.citations[0].sourceId, "S1");
      assert.strictEqual(answerResult.citations[0].documentName, "doc1.pdf");
      assert.strictEqual(deltas.join(""), "Grounded answer from Ollama Gemma 3");
    });

    test("19. Citation validation rejects hallucinated citation source ID", async () => {
      mockFetchHandler = async () => {
        const content = JSON.stringify({
          answer: "Grounded answer citing nonexistent S99",
          citations: ["S99"],
          insufficientEvidence: false,
        });

        const chunks = [
          JSON.stringify({ message: { content }, done: false }) + "\n",
          JSON.stringify({ done: true }) + "\n",
        ];
        return new Response(createMockStream(chunks), { status: 200 });
      };

      const provider = new OllamaLLMProvider();
      const answerService = new GroundedAnswerService({
        llmProvider: provider,
        retrieval: {
          search: async () => ({
            results: [
              {
                chunkId: "c1",
                documentId: "d1",
                documentName: "doc1.pdf",
                text: "Valid chunk.",
                score: 0.9,
              } as any,
            ],
            totalCandidates: 1,
            retrievalTimeMs: 5,
            executionMode: "vector",
          }),
        } as any,
      });

      await assert.rejects(
        () =>
          answerService.generateAnswerStream(
            "507f1f77bcf86cd799439011",
            { query: "Query" }
          ),
        (err: unknown) =>
          err instanceof CitationValidationError &&
          err.statusCode === 422 &&
          err.message.includes("S99")
      );
    });

    test("20. QueryRewriterService compatibility with Ollama provider", async () => {
      mockFetchHandler = async () => {
        const content = JSON.stringify({
          rewrittenQuery: "termination agreement notice period clause",
          rewriteApplied: true,
        });
        return new Response(
          JSON.stringify({
            model: "gemma3:4b",
            message: { role: "assistant", content },
            done: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const provider = new OllamaLLMProvider();
      const rewriter = new QueryRewriterService({ llmProvider: provider });
      const rewriteResult = await rewriter.rewriteQuery({
        query: "What is that clause?",
        history: [
          { role: "user", content: "Tell me about the termination agreement.", sequence: 1 },
          { role: "assistant", content: "The agreement has a 30-day notice period.", sequence: 2 },
        ],
      });

      assert.strictEqual(rewriteResult.rewriteApplied, true);
      assert.strictEqual(
        rewriteResult.rewrittenQuery,
        "termination agreement notice period clause"
      );
    });

    test("21. Shared StreamingJsonAnswerExtractor regression: quote, escape and unicode parity", async () => {
      const deltas: string[] = [];
      const extractor = new StreamingJsonAnswerExtractor((d) => {
        deltas.push(d);
      });

      // Stream JSON with escaped quotes, backslashes, newlines, tabs, and unicode
      await extractor.feed('{"answer": "Quote: \\"Hello\\", Backslash: \\\\, ');
      await extractor.feed('Tab: \\t, Newline: \\n, Unicode: \\u00A9, Emoji: \\uD83C\\uDF0D", ');
      await extractor.feed('"citations": ["S1"]}');

      assert.strictEqual(
        deltas.join(""),
        'Quote: "Hello", Backslash: \\, Tab: \t, Newline: \n, Unicode: ©, Emoji: 🌍'
      );
      assert.strictEqual(extractor.isFinished, true);
    });
  });

  describe("C. Factory and Regression Tests", () => {
    test("1. Factory selects Ollama when configured or passed explicitly", () => {
      const provider = getLLMProvider("ollama");
      assert.strictEqual(provider.providerName, "ollama");
      assert.ok(provider instanceof OllamaLLMProvider);

      const direct = getOllamaLLMProvider();
      assert.strictEqual(direct, provider, "Should return cached singleton instance");
    });

    test("2. Factory still selects OpenAI when configured", () => {
      const provider = getLLMProvider("openai");
      assert.strictEqual(provider.providerName, "openai");
      assert.ok(provider instanceof OpenAILLMProvider);
    });

    test("3. Factory still selects mock when configured", () => {
      const provider = getLLMProvider("mock");
      assert.strictEqual(provider.providerName, "mock");
      assert.ok(provider instanceof MockLLMProvider);

      const directMock = getMockLLMProvider();
      assert.strictEqual(directMock, provider);
    });

    test("4. Existing custom registration works alongside Ollama", () => {
      const customMock = new MockLLMProvider({ model: "custom-ollama-test" });
      registerLLMProvider("ollama-custom", customMock);

      const resolved = getLLMProvider("ollama-custom");
      assert.strictEqual(resolved, customMock);
    });

    test("5. Reset clears cached providers including Ollama", () => {
      const p1 = getLLMProvider("ollama");
      resetLLMProviders();
      const p2 = getLLMProvider("ollama");
      assert.notStrictEqual(p1, p2, "Reset should yield new cached singleton");
    });

    test("6. Unsupported provider name throws LLMConfigurationError", () => {
      assert.throws(
        () => getLLMProvider("unknown_provider_name"),
        (err: unknown) =>
          err instanceof LLMConfigurationError &&
          err.statusCode === 500 &&
          err.message.includes("Supported providers: 'openai', 'mock', 'ollama'")
      );
    });
  });
});
