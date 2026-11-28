/**
 * Cross-Encoder Reranker Types & Error Hierarchy
 *
 * Defines candidate and request/response models for cross-encoder reranking,
 * independent of any specific model or cloud vendor.
 */

import { AppError } from "../../../utils/app-error.util.js";

export interface RerankCandidate {
  id: string;
  text: string;
}

export interface RerankRequest {
  query: string;
  candidates: RerankCandidate[];
  topK?: number;
  model?: string;
}

export interface RerankResultItem {
  id: string;
  /**
   * Provider relevance score normalized to [0.0, 1.0].
   *
   * Model Generation Semantics:
   * - Rerank 5 (rerank-v5.0-pro, rerank-v5.0-fast): Cohere documents these scores as
   *   calibrated across queries and domains, enabling consistent global thresholding.
   * - Previous generations (rerank-v4.0, rerank-v3.5, v3.0): Scores are relative ranking
   *   signals within a batch, not calibrated probabilities or globally comparable values.
   * - Across all models, threshold selection for InsightFlow context assembly must still be
   *   empirically validated against InsightFlow's domain-specific retrieval evaluations.
   */
  score: number;
  rank: number;
}

export interface RerankResponse {
  results: RerankResultItem[];
  model: string;
  provider: string;
  latencyMs?: number;
}

export type RerankerFailurePolicy = "fail" | "fallback";

export interface RerankerConfig {
  enabled: boolean;
  provider: "cohere" | "mock";
  model: string;
  candidateLimit: number;
  timeoutMs: number;
  failurePolicy: RerankerFailurePolicy;
  apiKey?: string;
  baseUrl?: string;
}

// Dedicated Reranker Error Classes
export class RerankerError extends AppError {
  constructor(message: string, statusCode = 500) {
    super(message, statusCode);
    this.name = this.constructor.name;
  }
}

export class RerankerTimeoutError extends RerankerError {
  constructor(message = "Reranker provider request timed out") {
    super(message, 504);
  }
}

export class RerankerAbortError extends RerankerError {
  constructor(message = "Reranker provider request was aborted by caller") {
    super(message, 499);
  }
}

export class RerankerRateLimitError extends RerankerError {
  public readonly retryAfterSeconds?: number;

  constructor(message = "Reranker provider rate limit exceeded", retryAfterSeconds?: number) {
    super(message, 429);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class RerankerAuthenticationError extends RerankerError {
  constructor(message = "Reranker provider authentication failed or missing credentials") {
    super(message, 401);
  }
}

export class RerankerUnavailableError extends RerankerError {
  constructor(message = "Reranker provider service is temporarily unavailable") {
    super(message, 503);
  }
}

export class RerankerValidationError extends RerankerError {
  constructor(message = "Reranker provider returned invalid, partial, or malformed results") {
    super(message, 502);
  }
}

export class RerankerConfigurationError extends RerankerError {
  constructor(message = "Reranker provider configuration is invalid or unsupported") {
    super(message, 500);
  }
}
