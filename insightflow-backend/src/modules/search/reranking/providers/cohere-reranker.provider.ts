/**
 * Production Cohere Cross-Encoder Reranker Provider
 *
 * Implements direct HTTP integration with Cohere's Rerank API (v2)
 * using Node's native fetch. Requires no external SDK dependencies.
 *
 * API Contract:
 * - Endpoint: POST https://api.cohere.com/v2/rerank
 * - Supported models:
 *   - Current (Rerank 5, announced Oct 21, 2026): rerank-v5.0-pro, rerank-v5.0-fast
 *   - Previous generations: rerank-v4.0-pro, rerank-v4.0-fast
 *   - Stable production default: rerank-v3.5
 *   - Legacy: rerank-english-v3.0, rerank-multilingual-v3.0
 * - Score semantics:
 *   - Rerank 5 (rerank-v5.0-pro, rerank-v5.0-fast): Relevance scores are calibrated across queries
 *     and domains, enabling consistent global thresholding as documented by Cohere.
 *   - Previous generations (rerank-v4.0, rerank-v3.5, v3.0): Relevance scores are normalized to [0.0, 1.0]
 *     but are batch-relative and uncalibrated across domains. Not interchangeable across generations.
 *   - For InsightFlow context assembly, all thresholds must still be validated on domain data.
 * - Limits, Context Length & Document Handling:
 *   - Native Model Context Windows (shared between query and document):
 *     - rerank-v5.0-pro: 32,768 (32k) tokens.
 *     - rerank-v5.0-fast: 32,768 (32k) tokens.
 *     - rerank-v4.0-pro, rerank-v4.0-fast: 32,768 (32k) tokens.
 *     - rerank-v3.5, rerank-english-v3.0, rerank-multilingual-v3.0: 4,096 (4k) tokens.
 *     - Note: Both Rerank 5 variants produce calibrated relevance scores; calibration is distinct from context length.
 *   - Document Truncation vs. Automatic Chunking & Parameter Discrepancy:
 *     - Rerank 5: Document evaluation length is governed by `max_tokens_per_doc` (defaults to 4,096 tokens).
 *       Documents exceeding this limit are truncated by default (maximum configurable value is undocumented).
 *       This provider intentionally omits `max_tokens_per_doc` to allow Cohere's 4,096 default to apply.
 *     - Earlier Models (v4, v3.5, v3.0): Automatically chunk oversized documents into segments (up to 32,764 tokens
 *       on v4 [32k minus 4 reserved tokens]; up to 4,093 tokens on v3.5/v3.0 [4k minus 3 reserved tokens], further shared
 *       with query tokens) with max score aggregation.
 *     - Parameter Discrepancy: Best Practices guide mentions `max_chunks_per_doc = 1` and `len(docs) * max_chunks <= 10,000`
 *       for earlier models, while the v2 API Reference omits the parameter and release notes state it was replaced by
 *       `max_tokens_per_doc`. This caller-facing parameter behavior is treated as unresolved vendor-side.
 *       Historical v1 default was 10. The chunk constraint does not apply to Rerank 5.
 *   - Request Document Limits:
 *     - Rerank 5: API ceiling of 10,000 documents per request, but Cohere explicitly recommends <= 1,000 documents
 *       for optimal latency and relevance performance.
 *     - Earlier Models (v4, v3.5, v3.0): Vendor documentation is ambiguous between treating 1,000 documents as an
 *       operational best-practice recommendation or an API ceiling.
 *     - Application Guardrail: This provider enforces a 1,000-document ceiling per request, aligning with Cohere's
 *       best practice recommendation across all models and preventing latency degradation.
 *     - Candidate Passages: In InsightFlow, candidate text is bounded at 4,000 characters (~1,000 tokens), well within
 *       the 4,096-token default of Rerank 5 / Rerank 3.5.
 *   - Billing & Cost Metering:
 *     - Cohere's public pricing describes Search Units (e.g. 1 unit per 100 docs, where docs > 500 tokens count as
 *       multiple 500-token chunks), while modern models (v5) and cloud marketplace deployments (Bedrock, Azure, Vertex)
 *       often use input-token or custom metering. No universal billing formula exists across all deployments.
 *     - RERANKER_CANDIDATE_LIMIT=20 is solely an application latency/resource guardrail, not a billing guarantee.
 * - Security: API key is injected via Authorization header and never logged or leaked.
 */

import type { IRerankerProvider } from "../reranker-provider.interface.js";
import {
  type RerankRequest,
  type RerankResponse,
  type RerankResultItem,
  RerankerAuthenticationError,
  RerankerRateLimitError,
  RerankerTimeoutError,
  RerankerAbortError,
  RerankerUnavailableError,
  RerankerValidationError,
  RerankerConfigurationError,
} from "../reranker.types.js";

export const COHERE_SUPPORTED_MODELS = [
  "rerank-v5.0-pro",
  "rerank-v5.0-fast",
  "rerank-v4.0-pro",
  "rerank-v4.0-fast",
  "rerank-v3.5",
  "rerank-english-v3.0",
  "rerank-multilingual-v3.0",
] as const;

export const MAX_CANDIDATE_TEXT_CHARS = 4000;

export interface CohereRerankerOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
  timeoutMs?: number;
}

interface CohereApiResultItem {
  index: number;
  relevance_score: number;
}

interface CohereApiResponse {
  id?: string;
  results?: CohereApiResultItem[];
  meta?: {
    api_version?: { version?: string };
    billed_units?: { search_units?: number };
  };
  message?: string;
}

export class CohereRerankerProvider implements IRerankerProvider {
  public readonly providerName = "cohere";
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly timeoutMs: number;

  constructor(options: CohereRerankerOptions = {}) {
    this.apiKey = options.apiKey?.trim();
    this.baseUrl = (options.baseUrl ?? "https://api.cohere.com/v2/rerank").trim();
    this.defaultModel = options.defaultModel ?? "rerank-v3.5";
    this.timeoutMs = options.timeoutMs ?? 10000;
  }

  public async rerank(
    request: RerankRequest,
    callerSignal?: AbortSignal
  ): Promise<RerankResponse> {
    const startTime = Date.now();

    if (!this.apiKey) {
      throw new RerankerAuthenticationError(
        "COHERE_API_KEY is not configured. Please supply a valid Cohere API key to use the Cohere reranker provider."
      );
    }

    if (!request.query || request.query.trim().length === 0) {
      throw new RerankerValidationError("Reranker query cannot be empty");
    }

    if (request.candidates.length === 0) {
      return {
        results: [],
        model: request.model ?? this.defaultModel,
        provider: this.providerName,
        latencyMs: 0,
      };
    }

    // Application guardrail: 1000 documents matches Cohere's recommended request limit
    // for optimal latency and relevance on Rerank 5, and the hard ceiling on Rerank 4/3.5/3.0.
    if (request.candidates.length > 1000) {
      throw new RerankerValidationError(
        `Candidate count (${request.candidates.length}) exceeds Cohere limit of 1000 documents per request`
      );
    }

    const model = request.model ?? this.defaultModel;
    if (!COHERE_SUPPORTED_MODELS.includes(model as typeof COHERE_SUPPORTED_MODELS[number])) {
      throw new RerankerValidationError(
        `Unsupported Cohere model: '${model}'. Supported models: ${COHERE_SUPPORTED_MODELS.join(", ")}`
      );
    }

    const documents = request.candidates.map((c) =>
      c.text.length > MAX_CANDIDATE_TEXT_CHARS
        ? c.text.slice(0, MAX_CANDIDATE_TEXT_CHARS)
        : c.text
    );
    const topN = request.topK ?? request.candidates.length;

    // Explicit AbortController to cleanly govern timeout and caller cancellation without timer leaks
    const controller = new AbortController();
    let isTimeout = false;

    const timeoutTimer = setTimeout(() => {
      isTimeout = true;
      controller.abort(new DOMException(`Cohere reranker request timed out after ${this.timeoutMs}ms`, "TimeoutError"));
    }, this.timeoutMs);

    if (typeof timeoutTimer.unref === "function") {
      timeoutTimer.unref();
    }

    let removeCallerListener: (() => void) | undefined;
    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timeoutTimer);
        const detail =
          callerSignal.reason instanceof Error
            ? `: ${callerSignal.reason.message}`
            : "";
        throw new RerankerAbortError(`Cohere reranker request was aborted by caller${detail}`);
      }
      const onCallerAbort = () => {
        controller.abort(callerSignal.reason);
      };
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      removeCallerListener = () => {
        callerSignal.removeEventListener("abort", onCallerAbort);
      };
    }

    let response: Response;
    try {
      response = await fetch(this.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          "Request-Source": "insightflow-backend",
        },
        body: JSON.stringify({
          model,
          query: request.query.trim(),
          documents,
          top_n: topN,
        }),
        signal: controller.signal,
      });
    } catch (err: unknown) {
      if (callerSignal?.aborted) {
        const detail =
          callerSignal.reason instanceof Error
            ? `: ${callerSignal.reason.message}`
            : "";
        throw new RerankerAbortError(`Cohere reranker request was aborted by caller${detail}`);
      }
      if (
        isTimeout ||
        controller.signal.aborted ||
        (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"))
      ) {
        throw new RerankerTimeoutError(
          `Cohere reranker request timed out after ${this.timeoutMs}ms`
        );
      }
      throw new RerankerUnavailableError(
        `Failed to reach Cohere reranker service: ${err instanceof Error ? err.message : "Network error"}`
      );
    } finally {
      clearTimeout(timeoutTimer);
      removeCallerListener?.();
    }

    if (!response.ok) {
      await this.handleHttpError(response);
    }

    let json: CohereApiResponse;
    try {
      json = (await response.json()) as CohereApiResponse;
    } catch {
      throw new RerankerValidationError(
        "Failed to parse Cohere reranker response as valid JSON"
      );
    }

    if (!json || !Array.isArray(json.results)) {
      throw new RerankerValidationError(
        "Malformed response from Cohere reranker: missing 'results' array"
      );
    }

    // Map Cohere results (which reference candidates by array index) back to candidate IDs
    const results: RerankResultItem[] = [];
    const seenIndices = new Set<number>();

    for (let rank = 0; rank < json.results.length; rank++) {
      const item = json.results[rank];
      if (
        typeof item.index !== "number" ||
        item.index < 0 ||
        item.index >= request.candidates.length
      ) {
        throw new RerankerValidationError(
          `Cohere returned out-of-bounds candidate index ${item.index}`
        );
      }

      if (seenIndices.has(item.index)) {
        throw new RerankerValidationError(
          `Cohere returned duplicate candidate index ${item.index}`
        );
      }
      seenIndices.add(item.index);

      if (typeof item.relevance_score !== "number" || !Number.isFinite(item.relevance_score)) {
        throw new RerankerValidationError(
          `Cohere returned non-finite relevance score for index ${item.index}`
        );
      }

      const candidate = request.candidates[item.index];
      results.push({
        id: candidate.id,
        score: Math.round(item.relevance_score * 1000000) / 1000000,
        rank: rank + 1,
      });
    }

    return {
      results,
      model,
      provider: this.providerName,
      latencyMs: Date.now() - startTime,
    };
  }

  private async handleHttpError(response: Response): Promise<never> {
    const status = response.status;
    let errorMessage = `HTTP ${status}`;
    try {
      const errorJson = (await response.json()) as { message?: string; error?: string };
      if (errorJson?.message) {
        errorMessage = errorJson.message;
      } else if (errorJson?.error) {
        errorMessage = errorJson.error;
      }
    } catch {
      // Fall back to status text
      errorMessage = response.statusText || errorMessage;
    }

    // Clean error message to avoid any chance of leaking credentials
    let sanitizedMessage = errorMessage.replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, "[REDACTED]");
    if (this.apiKey) {
      sanitizedMessage = sanitizedMessage.replaceAll(this.apiKey, "[REDACTED]");
    }

    if (status === 401 || status === 403) {
      throw new RerankerAuthenticationError(
        `Cohere authentication failed (${status}): ${sanitizedMessage}`
      );
    }

    if (status === 429) {
      const retryAfterHeader = response.headers.get("Retry-After");
      const retryAfter = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : undefined;
      throw new RerankerRateLimitError(
        `Cohere rate limit exceeded: ${sanitizedMessage}`,
        Number.isFinite(retryAfter) ? retryAfter : undefined
      );
    }

    if (status === 400 || status === 422) {
      throw new RerankerValidationError(
        `Cohere rejected rerank request (${status}): ${sanitizedMessage}`
      );
    }

    if (status >= 500) {
      throw new RerankerUnavailableError(
        `Cohere service error (${status}): ${sanitizedMessage}`
      );
    }

    throw new RerankerConfigurationError(
      `Unexpected response from Cohere (${status}): ${sanitizedMessage}`
    );
  }
}
