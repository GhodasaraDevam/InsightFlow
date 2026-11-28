/**
 * Cross-Encoder Reranker Provider Interface
 *
 * Pluggable provider abstraction for cross-encoder rerankers (e.g., Cohere, Mock, BGE-reranker).
 */

import type { RerankRequest, RerankResponse } from "./reranker.types.js";

export interface IRerankerProvider {
  readonly providerName: string;

  /**
   * Evaluates query-candidate pairs using cross-attention and returns relevance scores.
   *
   * Invariants:
   * 1. Returns a score for each submitted candidate.
   * 2. Preserves candidate IDs exactly.
   * 3. Respects abort signals and timeouts.
   * 4. Does not leak credentials or sensitive raw request payloads in errors.
   */
  rerank(request: RerankRequest, signal?: AbortSignal): Promise<RerankResponse>;
}
