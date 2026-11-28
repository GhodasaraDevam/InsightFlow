import OpenAI from "openai";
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
  LLMOutputValidationError,
} from "./llm.types.js";
import { StreamingJsonAnswerExtractor } from "./streaming-json-answer-extractor.js";
export { StreamingJsonAnswerExtractor } from "./streaming-json-answer-extractor.js";

export interface OpenAILLMProviderOptions {
  apiKey?: string;
  baseURL?: string;
  timeoutMs?: number;
  model?: string;
}

export class OpenAILLMProvider implements ILLMProvider {
  public readonly providerName = "openai";
  private client: OpenAI;
  private defaultModel: string;
  private defaultTimeoutMs: number;

  constructor(options: OpenAILLMProviderOptions = {}) {
    const apiKey =
      options.apiKey ??
      env.OPENAI_API_KEY ??
      (process.env.NODE_ENV === "test" ? "mock-openai-key" : undefined);

    if (!apiKey) {
      throw new LLMConfigurationError(
        "OpenAI API key is missing. Set OPENAI_API_KEY in the environment or configuration."
      );
    }

    this.defaultModel = options.model ?? env.LLM_MODEL ?? "gpt-4o-mini";
    this.defaultTimeoutMs = options.timeoutMs ?? env.LLM_TIMEOUT_MS ?? 30000;

    this.client = new OpenAI({
      apiKey,
      baseURL: options.baseURL ?? env.OPENAI_BASE_URL,
      timeout: this.defaultTimeoutMs,
      maxRetries: 0, // Controlled retry handling at caller level
    });
  }

  public async generateAnswer(
    input: LLMGenerateAnswerInput
  ): Promise<LLMGenerationResult> {
    if (input.signal?.aborted) {
      throw new LLMTimeoutError("LLM generation request was aborted before start");
    }

    const model = input.model ?? this.defaultModel;
    const maxTokens = input.maxOutputTokens ?? env.LLM_MAX_OUTPUT_TOKENS ?? 1024;
    const temperature = input.temperature ?? 0.0; // Deterministic zero-temperature for grounding

    try {
      const response = await this.client.chat.completions.create(
        {
          model,
          messages: [
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userPrompt },
          ],
          max_tokens: maxTokens,
          temperature,
          response_format: { type: "json_object" },
        },
        {
          signal: input.signal,
          timeout: input.timeoutMs ?? this.defaultTimeoutMs,
        }
      );

      const choice = response.choices?.[0];
      if (!choice || !choice.message || choice.message.content === null || choice.message.content === undefined) {
        throw new LLMOutputValidationError("OpenAI returned an empty completion response");
      }

      const rawContent = choice.message.content.trim();
      if (!rawContent) {
        throw new LLMOutputValidationError("OpenAI returned blank message content");
      }

      let parsedOutput: Record<string, unknown> | undefined;
      try {
        parsedOutput = JSON.parse(rawContent);
      } catch (parseErr) {
        throw new LLMOutputValidationError(
          `Failed to parse model JSON output: ${parseErr instanceof Error ? parseErr.message : "Malformed JSON"}`
        );
      }

      return {
        rawContent,
        parsedOutput,
        model: response.model ?? model,
        usage: {
          promptTokens: response.usage?.prompt_tokens,
          completionTokens: response.usage?.completion_tokens,
          totalTokens: response.usage?.total_tokens,
        },
      };
    } catch (err: unknown) {
      this.normalizeError(err);
    }
  }

  public async generateAnswerStream(
    input: LLMGenerateAnswerStreamInput
  ): Promise<LLMGenerationResult> {
    if (input.signal?.aborted) {
      throw new LLMTimeoutError("LLM generation request was aborted before start");
    }

    const model = input.model ?? this.defaultModel;
    const maxTokens = input.maxOutputTokens ?? env.LLM_MAX_OUTPUT_TOKENS ?? 1024;
    const temperature = input.temperature ?? 0.0;

    const isJsonFormat =
      input.systemPrompt.includes("json_object") ||
      input.systemPrompt.includes("JSON") ||
      input.systemPrompt.includes("json");

    try {
      const stream = await this.client.chat.completions.create(
        {
          model,
          messages: [
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userPrompt },
          ],
          max_tokens: maxTokens,
          temperature,
          ...(isJsonFormat ? { response_format: { type: "json_object" } } : {}),
          stream: true,
          stream_options: { include_usage: true },
        },
        {
          signal: input.signal,
          timeout: input.timeoutMs ?? this.defaultTimeoutMs,
        }
      );

      let rawContent = "";
      let modelUsed = model;
      let usage:
        | { promptTokens?: number; completionTokens?: number; totalTokens?: number }
        | undefined;

      const extractor = isJsonFormat
        ? new StreamingJsonAnswerExtractor(input.onDelta)
        : null;

      for await (const chunk of stream) {
        if (input.signal?.aborted) {
          throw new LLMTimeoutError("LLM generation stream was aborted");
        }

        if (chunk.model) {
          modelUsed = chunk.model;
        }

        if (chunk.usage) {
          usage = {
            promptTokens: chunk.usage.prompt_tokens,
            completionTokens: chunk.usage.completion_tokens,
            totalTokens: chunk.usage.total_tokens,
          };
        }

        const deltaText = chunk.choices?.[0]?.delta?.content;
        if (deltaText) {
          rawContent += deltaText;
          if (extractor) {
            await extractor.feed(deltaText);
          } else if (input.onDelta) {
            await input.onDelta(deltaText);
          }
        }
      }

      const trimmedContent = rawContent.trim();
      if (!trimmedContent) {
        throw new LLMOutputValidationError("OpenAI returned an empty completion stream");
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
      this.normalizeError(err);
    }
  }

  private normalizeError(err: unknown): never {
    if (
      err instanceof LLMRateLimitError ||
      err instanceof LLMTransientError ||
      err instanceof LLMConfigurationError ||
      err instanceof LLMTimeoutError ||
      err instanceof LLMOutputValidationError
    ) {
      throw err;
    }

    const errorObj = err as any;
    const status = errorObj?.status ?? errorObj?.statusCode;
    const errorMessage =
      typeof errorObj?.message === "string" ? errorObj.message : "OpenAI API error";

    // Rate limit
    if (status === 429) {
      const retryAfter = errorObj?.headers?.["retry-after"]
        ? Number.parseInt(errorObj.headers["retry-after"], 10)
        : undefined;
      throw new LLMRateLimitError(
        `OpenAI rate limit exceeded: ${errorMessage}`,
        Number.isNaN(retryAfter) ? undefined : retryAfter
      );
    }

    // Timeout / Abort
    if (
      status === 408 ||
      errorObj?.code === "ETIMEDOUT" ||
      errorObj?.code === "ECONNABORTED" ||
      errorObj?.name === "AbortError" ||
      errorMessage.toLowerCase().includes("timeout") ||
      errorMessage.toLowerCase().includes("aborted")
    ) {
      throw new LLMTimeoutError(`OpenAI request timed out: ${errorMessage}`);
    }

    // Authentication / Configuration
    if (status === 401 || status === 403) {
      throw new LLMConfigurationError(
        `OpenAI authentication or permission error: ${errorMessage}`
      );
    }

    // Transient server errors (500, 502, 503, 504)
    if (status >= 500 && status < 600) {
      throw new LLMTransientError(
        `OpenAI transient service error (${status}): ${errorMessage}`
      );
    }

    // Generic connection/network failures
    if (
      errorObj?.code === "ECONNRESET" ||
      errorObj?.code === "ENOTFOUND" ||
      errorObj?.code === "ECONNREFUSED"
    ) {
      throw new LLMTransientError(`OpenAI network connection failure (${errorObj.code})`);
    }

    throw new LLMTransientError(`OpenAI request failed: ${errorMessage}`);
  }
}
