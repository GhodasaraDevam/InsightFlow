import { env } from "../../../config/env.js";
import {
  type ILLMProvider,
  type LLMGenerateAnswerInput,
  type LLMGenerateAnswerStreamInput,
  type LLMGenerationResult,
  LLMRateLimitError,
  LLMTransientError,
  LLMConfigurationError,
  LLMTimeoutError,
  LLMAbortError,
  LLMOutputValidationError,
} from "./llm.types.js";
import { StreamingJsonAnswerExtractor } from "./streaming-json-answer-extractor.js";

export interface OllamaLLMProviderOptions {
  baseURL?: string;
  model?: string;
  timeoutMs?: number;
}

export class OllamaLLMProvider implements ILLMProvider {
  public readonly providerName = "ollama";
  private readonly baseURL: string;
  private readonly defaultModel: string;
  private readonly defaultTimeoutMs: number;

  constructor(options: OllamaLLMProviderOptions = {}) {
    this.baseURL = (
      options.baseURL ??
      env.OLLAMA_BASE_URL ??
      "http://localhost:11434"
    ).replace(/\/+$/, "");

    this.defaultModel =
      options.model ??
      (env.LLM_PROVIDER === "ollama" && env.LLM_MODEL !== "gpt-4o-mini"
        ? env.LLM_MODEL
        : "gemma3:4b");

    this.defaultTimeoutMs = options.timeoutMs ?? env.LLM_TIMEOUT_MS ?? 30000;
  }

  public async generateAnswer(
    input: LLMGenerateAnswerInput
  ): Promise<LLMGenerationResult> {
    if (input.signal?.aborted) {
      throw new LLMAbortError("LLM generation request was aborted before start");
    }

    const model = input.model ?? this.defaultModel;
    const maxTokens = input.maxOutputTokens ?? env.LLM_MAX_OUTPUT_TOKENS ?? 1024;
    const temperature = input.temperature ?? 0.0;
    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;

    const isJsonFormat =
      input.systemPrompt.includes("json_object") ||
      input.systemPrompt.includes("JSON") ||
      input.systemPrompt.includes("json");

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Ollama request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      controller.abort(input.signal?.reason ?? new Error("LLM request was aborted by caller"));
    };

    if (input.signal) {
      input.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const response = await fetch(`${this.baseURL}/api/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userPrompt },
          ],
          stream: false,
          ...(isJsonFormat ? { format: "json" } : {}),
          options: {
            temperature,
            num_predict: maxTokens,
            repeat_penalty: 1.15,
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let errBody: string | undefined;
        try {
          errBody = await response.text();
        } catch {
          // ignore
        }
        this.handleHttpStatusError(response.status, response.statusText, errBody);
      }

      let responseObj: any;
      try {
        responseObj = await response.json();
      } catch (jsonErr) {
        throw new LLMOutputValidationError(
          `Failed to parse Ollama response as JSON: ${jsonErr instanceof Error ? jsonErr.message : "Malformed response"}`
        );
      }

      if (
        !responseObj ||
        typeof responseObj !== "object" ||
        !responseObj.message ||
        typeof responseObj.message !== "object"
      ) {
        throw new LLMOutputValidationError(
          "Ollama returned an empty or invalid message object"
        );
      }

      if (typeof responseObj.message.content !== "string") {
        throw new LLMOutputValidationError(
          "Ollama response missing string 'message.content'"
        );
      }

      const rawContent = responseObj.message.content.trim();
      if (!rawContent) {
        throw new LLMOutputValidationError("Ollama returned blank message content");
      }

      let parsedOutput: Record<string, unknown> | undefined;
      if (isJsonFormat) {
        try {
          parsedOutput = JSON.parse(rawContent);
        } catch (parseErr) {
          throw new LLMOutputValidationError(
            `Failed to parse model JSON output: ${parseErr instanceof Error ? parseErr.message : "Malformed JSON"}`
          );
        }
      }

      return {
        rawContent,
        parsedOutput,
        model: responseObj.model ?? model,
        usage: {
          promptTokens: responseObj.prompt_eval_count,
          completionTokens: responseObj.eval_count,
          totalTokens:
            (responseObj.prompt_eval_count ?? 0) + (responseObj.eval_count ?? 0) || undefined,
        },
      };
    } catch (err: unknown) {
      if (input.signal?.aborted) {
        throw new LLMAbortError("LLM generation request was aborted by caller");
      }
      if (timedOut) {
        throw new LLMTimeoutError(`Ollama request timed out after ${timeoutMs}ms`);
      }
      throw this.normalizeError(err);
    } finally {
      clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener("abort", onAbort);
      }
    }
  }

  public async generateAnswerStream(
    input: LLMGenerateAnswerStreamInput
  ): Promise<LLMGenerationResult> {
    if (input.signal?.aborted) {
      throw new LLMAbortError("LLM generation request was aborted before start");
    }

    const model = input.model ?? this.defaultModel;
    const maxTokens = input.maxOutputTokens ?? env.LLM_MAX_OUTPUT_TOKENS ?? 1024;
    const temperature = input.temperature ?? 0.0;
    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;

    const isJsonFormat =
      input.systemPrompt.includes("json_object") ||
      input.systemPrompt.includes("JSON") ||
      input.systemPrompt.includes("json");

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Ollama request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      controller.abort(input.signal?.reason ?? new Error("LLM request was aborted by caller"));
    };

    if (input.signal) {
      input.signal.addEventListener("abort", onAbort, { once: true });
    }

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const response = await fetch(`${this.baseURL}/api/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userPrompt },
          ],
          stream: true,
          ...(isJsonFormat ? { format: "json" } : {}),
          options: {
            temperature,
            num_predict: maxTokens,
            repeat_penalty: 1.15,
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let errBody: string | undefined;
        try {
          errBody = await response.text();
        } catch {
          // ignore
        }
        this.handleHttpStatusError(response.status, response.statusText, errBody);
      }

      reader = response.body?.getReader();
      if (!reader) {
        throw new LLMOutputValidationError("Ollama response body is empty or unreadable");
      }

      let rawContent = "";
      let modelUsed = model;
      let completionReceived = false;
      let usage:
        | { promptTokens?: number; completionTokens?: number; totalTokens?: number }
        | undefined;

      const extractor = isJsonFormat
        ? new StreamingJsonAnswerExtractor(input.onDelta)
        : null;
      const decoder = new TextDecoder("utf-8");
      let lineBuffer = "";

      while (true) {
        if (input.signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new LLMAbortError("LLM generation stream was aborted by caller");
        }
        if (timedOut) {
          await reader.cancel().catch(() => {});
          throw new LLMTimeoutError(`Ollama request timed out after ${timeoutMs}ms`);
        }

        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        if (input.signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new LLMAbortError("LLM generation stream was aborted by caller");
        }
        if (timedOut) {
          await reader.cancel().catch(() => {});
          throw new LLMTimeoutError(`Ollama request timed out after ${timeoutMs}ms`);
        }

        const textChunk = decoder.decode(value, { stream: true });
        lineBuffer += textChunk;

        // Process complete NDJSON lines
        let newlineIndex: number;
        while ((newlineIndex = lineBuffer.indexOf("\n")) !== -1) {
          const line = lineBuffer.slice(0, newlineIndex).replace(/\r$/, "");
          lineBuffer = lineBuffer.slice(newlineIndex + 1);

          await this.processNDJSONRecord(
            line,
            extractor,
            input.onDelta,
            (delta) => {
              if (completionReceived) {
                throw new LLMOutputValidationError(
                  "Content received after stream completion record in Ollama stream"
                );
              }
              rawContent += delta;
            },
            (meta) => {
              if (meta.done) {
                if (completionReceived) {
                  throw new LLMOutputValidationError(
                    "Duplicate completion record received in Ollama stream"
                  );
                }
                completionReceived = true;
              }
              if (meta.model) {
                modelUsed = meta.model;
              }
              if (meta.usage) {
                usage = meta.usage;
              }
            }
          );
        }
      }

      // Flush decoder remaining bytes
      const flushed = decoder.decode();
      if (flushed.length > 0) {
        lineBuffer += flushed;
      }

      // Process any remaining buffered line
      if (lineBuffer.trim().length > 0) {
        const finalLine = lineBuffer.replace(/\r$/, "");
        await this.processNDJSONRecord(
          finalLine,
          extractor,
          input.onDelta,
          (delta) => {
            if (completionReceived) {
              throw new LLMOutputValidationError(
                "Content received after stream completion record in Ollama stream"
              );
            }
            rawContent += delta;
          },
          (meta) => {
            if (meta.done) {
              if (completionReceived) {
                throw new LLMOutputValidationError(
                  "Duplicate completion record received in Ollama stream"
                );
              }
              completionReceived = true;
            }
            if (meta.model) {
              modelUsed = meta.model;
            }
            if (meta.usage) {
              usage = meta.usage;
            }
          }
        );
        lineBuffer = "";
      }

      if (!completionReceived) {
        throw new LLMOutputValidationError(
          "Ollama stream terminated without a valid completion record"
        );
      }

      const trimmedContent = rawContent.trim();
      if (!trimmedContent) {
        throw new LLMOutputValidationError("Ollama returned an empty completion stream");
      }

      let parsedOutput: Record<string, unknown> | undefined;
      if (isJsonFormat) {
        try {
          parsedOutput = JSON.parse(trimmedContent);
        } catch (parseErr) {
          throw new LLMOutputValidationError(
            `Failed to parse model JSON stream output: ${parseErr instanceof Error ? parseErr.message : "Malformed JSON"}`
          );
        }
      }

      return {
        rawContent: trimmedContent,
        parsedOutput,
        model: modelUsed,
        usage,
      };
    } catch (err: unknown) {
      if (input.signal?.aborted) {
        if (reader) {
          await reader.cancel().catch(() => {});
        }
        throw new LLMAbortError("LLM generation stream was aborted by caller");
      }
      if (timedOut) {
        if (reader) {
          await reader.cancel().catch(() => {});
        }
        throw new LLMTimeoutError(`Ollama request timed out after ${timeoutMs}ms`);
      }
      throw this.normalizeError(err);
    } finally {
      clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener("abort", onAbort);
      }
      if (reader) {
        reader.releaseLock();
      }
    }
  }

  private async processNDJSONRecord(
    rawLine: string,
    extractor: StreamingJsonAnswerExtractor | null,
    onDelta: ((delta: string) => void | Promise<void>) | undefined,
    appendRawContent: (delta: string) => void,
    onMetadata: (meta: {
      done?: boolean;
      model?: string;
      usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
    }) => void
  ): Promise<void> {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) {
      return;
    }

    let record: any;
    try {
      record = JSON.parse(trimmedLine);
    } catch (err) {
      throw new LLMOutputValidationError(
        `Malformed NDJSON in Ollama stream: ${err instanceof Error ? err.message : "Invalid JSON"}`
      );
    }

    if (!record || typeof record !== "object") {
      throw new LLMOutputValidationError(
        "Malformed NDJSON stream record: record is not an object"
      );
    }

    if (record.error) {
      this.normalizeError(
        new Error(typeof record.error === "string" ? record.error : "Ollama stream error")
      );
    }

    if (record.done !== undefined && typeof record.done !== "boolean") {
      throw new LLMOutputValidationError(
        "Invalid done field in Ollama stream record: must be boolean"
      );
    }

    if (record.done === true) {
      const promptTokens = record.prompt_eval_count;
      const completionTokens = record.eval_count;
      const totalTokens =
        (promptTokens ?? 0) + (completionTokens ?? 0) || undefined;

      onMetadata({
        done: true,
        model: record.model,
        usage: { promptTokens, completionTokens, totalTokens },
      });
    }

    if (record.message) {
      if (typeof record.message.content !== "string") {
        throw new LLMOutputValidationError(
          "Ollama stream record missing string 'message.content'"
        );
      }
      const content = record.message.content;
      if (content.length > 0) {
        appendRawContent(content);
        if (extractor) {
          await extractor.feed(content);
        } else if (onDelta) {
          await onDelta(content);
        }
      }
    } else if (!record.done) {
      throw new LLMOutputValidationError(
        "Ollama stream record missing message content"
      );
    }
  }

  private handleHttpStatusError(
    status: number,
    statusText: string,
    bodyText?: string
  ): never {
    let parsedMessage = bodyText?.trim();
    if (parsedMessage) {
      try {
        const json = JSON.parse(parsedMessage);
        if (typeof json.error === "string") {
          parsedMessage = json.error;
        }
      } catch {
        // use raw parsedMessage
      }
    }

    const message = parsedMessage || statusText || `HTTP ${status}`;

    if (status === 404 || status === 400) {
      throw new LLMConfigurationError(`Ollama configuration error (${status}): ${message}`);
    }

    if (status === 429) {
      throw new LLMRateLimitError(`Ollama rate limit exceeded: ${message}`);
    }

    if (status >= 500 && status < 600) {
      throw new LLMTransientError(`Ollama transient service error (${status}): ${message}`);
    }

    throw new LLMTransientError(`Ollama request failed (${status}): ${message}`);
  }

  private normalizeError(err: unknown): never {
    if (
      err instanceof LLMRateLimitError ||
      err instanceof LLMTransientError ||
      err instanceof LLMConfigurationError ||
      err instanceof LLMTimeoutError ||
      err instanceof LLMAbortError ||
      err instanceof LLMOutputValidationError
    ) {
      throw err;
    }

    const errorObj = err as any;
    const status = errorObj?.status ?? errorObj?.statusCode;
    const errorMessage =
      typeof errorObj?.message === "string" ? errorObj.message : "Ollama API error";

    if (status === 404 || status === 400) {
      throw new LLMConfigurationError(
        `Ollama configuration error (${status}): ${errorMessage}`
      );
    }

    if (status === 429) {
      throw new LLMRateLimitError(`Ollama rate limit exceeded: ${errorMessage}`);
    }

    if (
      errorObj?.name === "AbortError" ||
      errorMessage.toLowerCase().includes("aborted")
    ) {
      throw new LLMAbortError(`Ollama request was aborted: ${errorMessage}`);
    }

    if (
      status === 408 ||
      errorObj?.code === "ETIMEDOUT" ||
      errorObj?.code === "ECONNABORTED" ||
      errorMessage.toLowerCase().includes("timeout")
    ) {
      throw new LLMTimeoutError(`Ollama request timed out: ${errorMessage}`);
    }

    if (status >= 500 && status < 600) {
      throw new LLMTransientError(
        `Ollama transient service error (${status}): ${errorMessage}`
      );
    }

    const errCode = errorObj?.code;
    const causeCode = errorObj?.cause?.code;

    if (
      errCode === "ECONNREFUSED" ||
      causeCode === "ECONNREFUSED" ||
      errCode === "ECONNRESET" ||
      causeCode === "ECONNRESET" ||
      errCode === "ENOTFOUND" ||
      causeCode === "ENOTFOUND" ||
      errorMessage.includes("ECONNREFUSED") ||
      errorMessage.includes("fetch failed")
    ) {
      throw new LLMTransientError(
        `Ollama service unavailable at ${this.baseURL} (connection refused or network failure)`
      );
    }

    throw new LLMTransientError(`Ollama request failed: ${errorMessage}`);
  }
}
