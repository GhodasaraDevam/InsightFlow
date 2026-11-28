import OpenAI from "openai";
import { env } from "../../../config/env.js";
import {
  type IEmbeddingProvider,
  type EmbeddingInputParams,
  type EmbeddingResult,
  type EmbeddingVectorResult,
  EmbeddingRateLimitError,
  EmbeddingTransientError,
  EmbeddingConfigurationError,
  EmbeddingOutputValidationError,
} from "../embedding.types.js";

export interface OpenAIEmbeddingProviderOptions {
  apiKey?: string;
  baseURL?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

export class OpenAIEmbeddingProvider implements IEmbeddingProvider {
  public readonly providerName = "openai";
  private client: OpenAI;

  constructor(options: OpenAIEmbeddingProviderOptions = {}) {
    const apiKey =
      options.apiKey ??
      env.OPENAI_API_KEY ??
      (process.env.NODE_ENV === "test" ? "mock-openai-key" : undefined);
    if (!apiKey) {
      throw new EmbeddingConfigurationError(
        "OpenAI API key is missing. Set OPENAI_API_KEY in the environment or configuration."
      );
    }

    this.client = new OpenAI({
      apiKey,
      baseURL: options.baseURL ?? env.OPENAI_BASE_URL,
      timeout: options.timeoutMs ?? env.EMBEDDING_TIMEOUT_MS,
      maxRetries: 0, // We handle retry policy at the pipeline level with bounded jitter
    });
  }

  public async embed(
    params: EmbeddingInputParams,
    signal?: AbortSignal
  ): Promise<EmbeddingResult> {
    if (signal?.aborted) {
      throw new Error("Embedding request was aborted before start");
    }

    if (!params.texts || params.texts.length === 0) {
      throw new EmbeddingConfigurationError("Cannot request embeddings for an empty text array");
    }

    const expectedCount = params.texts.length;
    const expectedDimensions = params.dimensions;

    let response: OpenAI.Embeddings.CreateEmbeddingResponse;

    try {
      const requestPayload: OpenAI.Embeddings.EmbeddingCreateParams = {
        model: params.model,
        input: params.texts,
        encoding_format: "float",
      };

      if (expectedDimensions !== undefined && expectedDimensions > 0) {
        requestPayload.dimensions = expectedDimensions;
      }

      if (params.user) {
        requestPayload.user = params.user;
      }

      response = await this.client.embeddings.create(requestPayload, {
        signal,
      });
    } catch (err: unknown) {
      if (err instanceof OpenAI.RateLimitError) {
        // HTTP 429
        throw new EmbeddingRateLimitError(
          `OpenAI Rate Limit Exceeded (HTTP 429): ${err.message}`
        );
      }

      if (
        err instanceof OpenAI.InternalServerError ||
        err instanceof OpenAI.APIConnectionError ||
        err instanceof OpenAI.APIConnectionTimeoutError
      ) {
        // Transient 5xx or network errors
        throw new EmbeddingTransientError(
          `OpenAI Transient Error: ${err.message}`
        );
      }

      if (
        err instanceof OpenAI.AuthenticationError ||
        err instanceof OpenAI.PermissionDeniedError ||
        err instanceof OpenAI.NotFoundError
      ) {
        // Permanent credential or model availability errors
        throw new EmbeddingConfigurationError(
          `OpenAI Configuration Error (${err.status ?? "unknown"}): ${err.message}`
        );
      }

      if (err instanceof OpenAI.BadRequestError) {
        // Permanent bad input or parameter error
        throw new EmbeddingConfigurationError(
          `OpenAI Bad Request (HTTP 400): ${err.message}`
        );
      }

      // Check for AbortError
      if ((err as Error)?.name === "AbortError" || signal?.aborted) {
        throw new Error("Embedding request was aborted");
      }

      // Default fallback
      throw new EmbeddingTransientError(
        `OpenAI Request Failed: ${(err as Error)?.message ?? "Unknown error"}`
      );
    }

    // Output Validation
    if (!response || !Array.isArray(response.data)) {
      throw new EmbeddingOutputValidationError(
        "OpenAI response data is malformed: missing or non-array 'data' field"
      );
    }

    if (response.data.length !== expectedCount) {
      throw new EmbeddingOutputValidationError(
        `OpenAI returned ${response.data.length} vectors, expected exactly ${expectedCount}`
      );
    }

    // Verify ordering and completeness
    const sortedData = [...response.data].sort((a, b) => a.index - b.index);

    const vectors: EmbeddingVectorResult[] = [];

    for (let i = 0; i < expectedCount; i++) {
      const item = sortedData[i];
      if (!item) {
        throw new EmbeddingOutputValidationError(
          `OpenAI response is missing vector at position ${i}`
        );
      }

      if (item.index !== i) {
        throw new EmbeddingOutputValidationError(
          `OpenAI response index mismatch: expected index ${i}, received index ${item.index}`
        );
      }

      const vec = item.embedding;
      if (!Array.isArray(vec)) {
        throw new EmbeddingOutputValidationError(
          `OpenAI vector at index ${i} is not an array`
        );
      }

      if (expectedDimensions !== undefined && vec.length !== expectedDimensions) {
        throw new EmbeddingOutputValidationError(
          `OpenAI vector at index ${i} has ${vec.length} dimensions, expected ${expectedDimensions}`
        );
      }

      // Validate all values are finite numbers
      for (let d = 0; d < vec.length; d++) {
        const val = vec[d];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new EmbeddingOutputValidationError(
            `OpenAI vector at index ${i} contains non-finite or invalid number at dimension ${d}: ${val}`
          );
        }
      }

      vectors.push({
        index: i,
        embedding: vec,
      });
    }

    return {
      vectors,
      model: response.model,
      usage: response.usage
        ? {
            promptTokens: response.usage.prompt_tokens,
            totalTokens: response.usage.total_tokens,
          }
        : undefined,
    };
  }
}
