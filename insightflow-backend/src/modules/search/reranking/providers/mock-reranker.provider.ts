/**
 * Deterministic Mock Reranker Provider
 *
 * Used for zero-cost local development, unit testing, CI, and reproducible benchmark evaluation.
 * Computes deterministic relevance scores based on query-candidate lexical overlap, bigram co-occurrence,
 * and key phrase matching, with test hooks for simulating timeouts, rate limits, and malformed outputs.
 *
 * NOTE: This is a lightweight, predictable heuristic mock scoring implementation.
 * It is NOT a neural cross-encoder or machine-learning reranker.
 */

import type { IRerankerProvider } from "../reranker-provider.interface.js";
import { DEFAULT_STOP_WORDS } from "../../bm25.util.js";
import {
  type RerankRequest,
  type RerankResponse,
  type RerankResultItem,
  type RerankCandidate,
  RerankerTimeoutError,
  RerankerValidationError,
} from "../reranker.types.js";

export type CustomScorerFn = (query: string, candidate: RerankCandidate) => number;

export interface MockRerankerOptions {
  modelName?: string;
  defaultLatencyMs?: number;
  customScorer?: CustomScorerFn;
}

export class MockRerankerProvider implements IRerankerProvider {
  public readonly providerName = "mock";
  private modelName: string;
  private defaultLatencyMs: number;
  private customScorer?: CustomScorerFn;
  private candidateScoreOverrides = new Map<string, number>();
  private simulatedError: Error | null = null;
  private simulatedDelayMs = 0;
  private simulatedInvalidOutputMode:
    | "none"
    | "missing_id"
    | "unknown_id"
    | "duplicate_id"
    | "non_finite_score"
    | "empty" = "none";

  constructor(options: MockRerankerOptions = {}) {
    this.modelName = options.modelName ?? "mock-cross-encoder-v1";
    this.defaultLatencyMs = options.defaultLatencyMs ?? 0;
    this.simulatedDelayMs = this.defaultLatencyMs;
    this.customScorer = options.customScorer;
  }

  public setCustomScorer(scorer?: CustomScorerFn): void {
    this.customScorer = scorer;
  }

  public setScoreOverride(candidateId: string, score: number): void {
    this.candidateScoreOverrides.set(candidateId, score);
  }

  public clearScoreOverrides(): void {
    this.candidateScoreOverrides.clear();
  }

  public simulateError(error: Error | null): void {
    this.simulatedError = error;
  }

  public simulateDelay(delayMs: number): void {
    this.simulatedDelayMs = delayMs;
  }

  public simulateInvalidOutput(
    mode: "none" | "missing_id" | "unknown_id" | "duplicate_id" | "non_finite_score" | "empty"
  ): void {
    this.simulatedInvalidOutputMode = mode;
  }

  public reset(): void {
    this.customScorer = undefined;
    this.candidateScoreOverrides.clear();
    this.simulatedError = null;
    this.simulatedDelayMs = this.defaultLatencyMs;
    this.simulatedInvalidOutputMode = "none";
  }

  public async rerank(
    request: RerankRequest,
    signal?: AbortSignal
  ): Promise<RerankResponse> {
    const startTime = Date.now();

    if (signal?.aborted) {
      throw new RerankerTimeoutError("Reranker request aborted by client signal");
    }

    if (this.simulatedDelayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (signal?.aborted) {
            reject(new RerankerTimeoutError("Reranker request timed out during simulated delay"));
          } else {
            resolve();
          }
        }, this.simulatedDelayMs);

        if (signal) {
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new RerankerTimeoutError("Reranker request aborted by client signal"));
          });
        }
      });
    }

    if (this.simulatedError) {
      throw this.simulatedError;
    }

    if (!request.query || request.query.trim().length === 0) {
      throw new RerankerValidationError("Query cannot be empty for reranking");
    }

    if (request.candidates.length === 0) {
      return {
        results: [],
        model: request.model ?? this.modelName,
        provider: this.providerName,
        latencyMs: Date.now() - startTime,
      };
    }

    // Handle invalid output simulation modes for test verification
    if (this.simulatedInvalidOutputMode === "empty") {
      return {
        results: [],
        model: request.model ?? this.modelName,
        provider: this.providerName,
        latencyMs: Date.now() - startTime,
      };
    }

    if (this.simulatedInvalidOutputMode === "missing_id") {
      // Omit the first candidate's ID
      const results: RerankResultItem[] = request.candidates.slice(1).map((c, i) => ({
        id: c.id,
        score: 0.8,
        rank: i + 1,
      }));
      return {
        results,
        model: request.model ?? this.modelName,
        provider: this.providerName,
        latencyMs: Date.now() - startTime,
      };
    }

    if (this.simulatedInvalidOutputMode === "unknown_id") {
      const results: RerankResultItem[] = [
        ...request.candidates.map((c, i) => ({ id: c.id, score: 0.8, rank: i + 1 })),
        { id: "unknown-phantom-chunk-id", score: 0.99, rank: 0 },
      ];
      return {
        results,
        model: request.model ?? this.modelName,
        provider: this.providerName,
        latencyMs: Date.now() - startTime,
      };
    }

    if (this.simulatedInvalidOutputMode === "duplicate_id" && request.candidates.length > 0) {
      const dupId = request.candidates[0].id;
      const results: RerankResultItem[] = [
        { id: dupId, score: 0.95, rank: 1 },
        { id: dupId, score: 0.85, rank: 2 },
      ];
      return {
        results,
        model: request.model ?? this.modelName,
        provider: this.providerName,
        latencyMs: Date.now() - startTime,
      };
    }

    if (this.simulatedInvalidOutputMode === "non_finite_score" && request.candidates.length > 0) {
      const results: RerankResultItem[] = request.candidates.map((c, i) => ({
        id: c.id,
        score: i === 0 ? Number.NaN : 0.75,
        rank: i + 1,
      }));
      return {
        results,
        model: request.model ?? this.modelName,
        provider: this.providerName,
        latencyMs: Date.now() - startTime,
      };
    }

    // Normal deterministic scoring
    const scored: Array<{ id: string; score: number }> = [];

    for (const candidate of request.candidates) {
      let score: number;
      if (this.candidateScoreOverrides.has(candidate.id)) {
        score = this.candidateScoreOverrides.get(candidate.id)!;
      } else if (this.customScorer) {
        score = this.customScorer(request.query, candidate);
      } else {
        score = this.computeDeterministicCrossEncoderScore(request.query, candidate.text);
      }

      scored.push({
        id: candidate.id,
        score: Math.round(score * 10000) / 10000,
      });
    }

    // Sort descending by score, tie-breaking by candidate ID for determinism
    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.id.localeCompare(b.id);
    });

    const results: RerankResultItem[] = scored.map((item, index) => ({
      id: item.id,
      score: item.score,
      rank: index + 1,
    }));

    return {
      results,
      model: request.model ?? this.modelName,
      provider: this.providerName,
      latencyMs: Date.now() - startTime,
    };
  }

  /**
   * Computes a deterministic heuristic relevance score in range [0.0, 1.0].
   * Evaluates query-candidate lexical and phrase overlap:
   * 1. Exact unigram token overlap and normalized query coverage
   * 2. Bigram co-occurrence overlap for adjacent phrase structure
   * 3. Exact full query substring matching
   *
   * NOTE: This is a deterministic heuristic scorer, not a neural model.
   */
  private computeDeterministicCrossEncoderScore(query: string, text: string): number {
    const qTokens = this.tokenize(query);
    const docTokens = this.tokenize(text);

    if (qTokens.length === 0 || docTokens.length === 0) {
      return 0.05;
    }

    const docTokenSet = new Set(docTokens);
    let matchedTokens = 0;
    for (const q of qTokens) {
      if (docTokenSet.has(q)) {
        matchedTokens++;
      }
    }

    const tokenCoverage = matchedTokens / qTokens.length;

    // Bigram overlap for adjacent phrase structure
    let bigramCoverage = 0;
    if (qTokens.length > 1 && docTokens.length > 1) {
      const docBigrams = new Set<string>();
      for (let i = 0; i < docTokens.length - 1; i++) {
        docBigrams.add(`${docTokens[i]} ${docTokens[i + 1]}`);
      }
      let matchedBigrams = 0;
      for (let i = 0; i < qTokens.length - 1; i++) {
        if (docBigrams.has(`${qTokens[i]} ${qTokens[i + 1]}`)) {
          matchedBigrams++;
        }
      }
      bigramCoverage = matchedBigrams / (qTokens.length - 1);
    }

    // Check for exact phrase or substring match
    const normQ = query.toLowerCase().trim();
    const normDoc = text.toLowerCase().trim();
    const hasSubstring = normDoc.includes(normQ);

    // Compute deterministic heuristic score (not a neural model)
    let baseScore = 0.1 + tokenCoverage * 0.5 + bigramCoverage * 0.2;
    if (hasSubstring) {
      baseScore = Math.min(0.99, baseScore + 0.15);
    }

    // Sigmoid compression to [0.05, 0.98]
    return Math.min(0.98, Math.max(0.05, baseScore));
  }

  private tokenize(text: string): string[] {
    const raw = text
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 1);

    const filtered = raw.filter((t) => !DEFAULT_STOP_WORDS.has(t));
    return filtered.length > 0 ? filtered : raw;
  }
}
