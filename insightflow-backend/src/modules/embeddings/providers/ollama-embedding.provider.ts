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

export const NOMIC_DOCUMENT_PREFIX = "search_document: ";
export const NOMIC_QUERY_PREFIX = "search_query: ";

/**
 * Prepares input text by applying the task-specific Nomic prefix deterministically.
 * - Document input must have exactly the `search_document: ` prefix.
 * - Query input must have exactly the `search_query: ` prefix.
 * - If the input already has the expected prefix, it is not duplicated.
 * - If the input has the opposite prefix, it is normalized to the expected prefix.
 * - Preserves the rest of the text content accurately without stripping middle substrings.
 */
export function applyNomicPrefix(
  text: string,
  inputType: "document" | "query" = "document"
): string {
  const targetPrefix = inputType === "query" ? NOMIC_QUERY_PREFIX : NOMIC_DOCUMENT_PREFIX;
  const oppositePrefix = inputType === "query" ? NOMIC_DOCUMENT_PREFIX : NOMIC_QUERY_PREFIX;

  if (text.startsWith(targetPrefix)) {
    return text;
  }

  if (text.startsWith(oppositePrefix)) {
    const strippedContent = text.slice(oppositePrefix.length);
    return `${targetPrefix}${strippedContent}`;
  }

  return `${targetPrefix}${text}`;
}

export interface OllamaEmbeddingProviderOptions {
  baseURL?: string;
  defaultModel?: string;
  timeoutMs?: number;
  expectedDimensions?: number;
}

export class OllamaEmbeddingProvider implements IEmbeddingProvider {
  public readonly providerName = "ollama";
  private readonly baseURL: string;
  private readonly defaultModel: string;
  private readonly timeoutMs: number;
  private readonly defaultDimensions: number;

  constructor(options: OllamaEmbeddingProviderOptions = {}) {
    this.baseURL = (options.baseURL ?? env.OLLAMA_BASE_URL ?? "http://localhost:11434").replace(/\/+$/, "");
    this.defaultModel =
      options.defaultModel ??
      (env.EMBEDDING_PROVIDER === "ollama" ? env.EMBEDDING_MODEL : "nomic-embed-text");
    this.timeoutMs = options.timeoutMs ?? env.EMBEDDING_TIMEOUT_MS ?? 30000;
    this.defaultDimensions = options.expectedDimensions ?? 768;
  }

  public async embed(
    params: EmbeddingInputParams,
    signal?: AbortSignal
  ): Promise<EmbeddingResult> {
    if (signal?.aborted) {
      throw new Error("Embedding request was aborted before start");
    }

    if (!params.texts || !Array.isArray(params.texts) || params.texts.length === 0) {
      throw new EmbeddingConfigurationError("Cannot request embeddings for an empty text array");
    }

    const expectedCount = params.texts.length;
    const modelToUse = params.model || this.defaultModel;

    // Apply task-specific prefix for nomic-embed-text models
    const isNomicModel = modelToUse.toLowerCase().includes("nomic");
    const processedTexts = params.texts.map((t) => {
      if (typeof t !== "string") {
        throw new EmbeddingConfigurationError("All embedding input items must be valid strings");
      }
      return isNomicModel ? applyNomicPrefix(t, params.inputType) : t;
    });

    const expectedDimensions =
      params.dimensions && params.dimensions > 0
        ? params.dimensions
        : (isNomicModel ? 768 : this.defaultDimensions);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Ollama embedding request timed out after ${this.timeoutMs}ms`));
    }, this.timeoutMs);

    const onAbort = () => {
      controller.abort(signal?.reason ?? new Error("Embedding request was aborted"));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseURL}/api/embed`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: modelToUse,
          input: processedTexts,
          truncate: false,
        }),
        signal: controller.signal,
      });
    } catch (err: unknown) {
      if (signal?.aborted) {
        throw new Error("Embedding request was aborted");
      }

      if (timedOut) {
        throw new EmbeddingTransientError(
          `Ollama request timed out after ${this.timeoutMs}ms`
        );
      }

      const errMsg = (err as Error)?.message ?? "Unknown network error";
      const errCode = (err as { code?: string })?.code;
      const causeCode = ((err as { cause?: { code?: string } })?.cause)?.code;

      if (
        errCode === "ECONNREFUSED" ||
        causeCode === "ECONNREFUSED" ||
        errCode === "ECONNRESET" ||
        causeCode === "ECONNRESET" ||
        errMsg.includes("ECONNREFUSED") ||
        errMsg.includes("fetch failed")
      ) {
        throw new EmbeddingTransientError(
          `Ollama service unavailable at ${this.baseURL} (connection refused or network failure)`
        );
      }

      throw new EmbeddingTransientError(`Ollama request failed: ${errMsg}`);
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    }

    // Handle HTTP status codes
    if (!response.ok) {
      let errDetail = "";
      try {
        const errJson = (await response.json()) as any;
        errDetail = typeof errJson?.error === "string" ? errJson.error : JSON.stringify(errJson);
      } catch {
        try {
          errDetail = (await response.text()).slice(0, 300);
        } catch {
          errDetail = response.statusText;
        }
      }

      if (response.status === 404) {
        throw new EmbeddingConfigurationError(
          `Ollama model '${modelToUse}' not found or endpoint missing (HTTP 404): ${errDetail}`
        );
      }

      if (response.status === 400) {
        throw new EmbeddingConfigurationError(
          `Ollama bad request (HTTP 400): ${errDetail}`
        );
      }

      if (response.status === 429) {
        throw new EmbeddingRateLimitError(
          `Ollama rate limit exceeded (HTTP 429): ${errDetail}`
        );
      }

      if (response.status >= 500) {
        throw new EmbeddingTransientError(
          `Ollama internal server error (HTTP ${response.status}): ${errDetail}`
        );
      }

      throw new EmbeddingTransientError(
        `Ollama request failed with status ${response.status}: ${errDetail}`
      );
    }

    // Parse JSON response safely
    let data: any;
    try {
      data = await response.json();
    } catch (parseErr) {
      throw new EmbeddingOutputValidationError(
        `Ollama returned invalid JSON response: ${parseErr instanceof Error ? parseErr.message : "Malformed JSON"}`
      );
    }

    if (!data || typeof data !== "object") {
      throw new EmbeddingOutputValidationError("Ollama response body is malformed: expected JSON object");
    }

    if (!Array.isArray(data.embeddings)) {
      throw new EmbeddingOutputValidationError(
        "Ollama response data is malformed: missing or non-array 'embeddings' field"
      );
    }

    if (data.embeddings.length !== expectedCount) {
      throw new EmbeddingOutputValidationError(
        `Ollama returned ${data.embeddings.length} vectors, expected exactly ${expectedCount}`
      );
    }

    // Validate ordering, non-empty numeric arrays, dimensions, and finite numbers
    const vectors: EmbeddingVectorResult[] = [];

    for (let i = 0; i < expectedCount; i++) {
      const vec = data.embeddings[i];

      if (!Array.isArray(vec)) {
        throw new EmbeddingOutputValidationError(`Ollama vector at index ${i} is not an array`);
      }

      if (vec.length === 0) {
        throw new EmbeddingOutputValidationError(`Ollama vector at index ${i} is empty`);
      }

      if (vec.length !== expectedDimensions) {
        throw new EmbeddingOutputValidationError(
          `Ollama vector at index ${i} has ${vec.length} dimensions, expected ${expectedDimensions}`
        );
      }

      for (let d = 0; d < vec.length; d++) {
        const val = vec[d];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new EmbeddingOutputValidationError(
            `Ollama vector at index ${i} contains non-finite or invalid number at dimension ${d}`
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
      model: typeof data.model === "string" ? data.model : modelToUse,
      usage:
        typeof data.prompt_eval_count === "number"
          ? {
              promptTokens: data.prompt_eval_count,
              totalTokens: data.prompt_eval_count,
            }
          : undefined,
    };
  }
}
