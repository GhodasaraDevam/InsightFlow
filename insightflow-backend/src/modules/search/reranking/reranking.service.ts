/**
 * Cross-Encoder Reranking Service
 *
 * Coordinates candidate selection, provider invocation, output validation,
 * deterministic tie-breaking, and metadata preservation for search results.
 */

import { env } from "../../../config/env.js";
import type { SearchResultItem } from "../search.types.js";
import type { IRerankerProvider } from "./reranker-provider.interface.js";
import { getRerankerProvider } from "./reranker-provider.factory.js";
import {
  type RerankerFailurePolicy,
  type RerankCandidate,
  type RerankResponse,
  RerankerValidationError,
} from "./reranker.types.js";

export interface RerankingServiceOptions {
  provider?: IRerankerProvider;
  candidateLimit?: number;
  defaultTopK?: number;
  failurePolicy?: RerankerFailurePolicy;
}

export interface RerankExecutionOptions {
  topK?: number;
  model?: string;
  failurePolicy?: RerankerFailurePolicy;
  signal?: AbortSignal;
}

export interface RerankExecutionDiagnostics {
  candidateCount: number;
  outputCount: number;
  provider: string;
  model: string;
  latencyMs: number;
  fallbackUsed: boolean;
  error?: string;
}

export interface RerankExecutionResult {
  results: SearchResultItem[];
  rerankApplied: boolean;
  diagnostics: RerankExecutionDiagnostics;
}

export class RerankingService {
  private readonly explicitProvider?: IRerankerProvider;
  private readonly candidateLimit: number;
  private readonly defaultTopK: number;
  private readonly defaultFailurePolicy: RerankerFailurePolicy;

  constructor(options: RerankingServiceOptions = {}) {
    this.explicitProvider = options.provider;
    this.candidateLimit = options.candidateLimit ?? env.RERANKER_CANDIDATE_LIMIT ?? 20;
    this.defaultTopK = options.defaultTopK ?? env.RETRIEVAL_DEFAULT_TOP_K ?? 5;
    this.defaultFailurePolicy =
      options.failurePolicy ?? env.RERANKER_FAILURE_POLICY ?? "fail";
  }

  public getProvider(): IRerankerProvider {
    return this.explicitProvider ?? getRerankerProvider();
  }

  /**
   * Reranks an array of retrieved candidates using a cross-encoder model.
   *
   * Invariants:
   * 1. Preserves original retrieval scores (item.score remains cosine similarity or RRF score).
   * 2. Sets additive fields: rerankScore, rerankRank, rankingMethod="rerank".
   * 3. Completely preserves all citation, document lineage, and chunk metadata.
   * 4. Enforces bounded candidate limits.
   * 5. Applies deterministic tie-breaking.
   * 6. Strictly validates provider output.
   */
  public async rerankSearchResults(
    query: string,
    candidates: SearchResultItem[],
    options: RerankExecutionOptions = {}
  ): Promise<RerankExecutionResult> {
    const startTime = Date.now();
    const provider = this.getProvider();
    const effectiveTopK = options.topK ?? this.defaultTopK;
    const failurePolicy = options.failurePolicy ?? this.defaultFailurePolicy;

    // Fast path: Empty candidate list
    if (candidates.length === 0) {
      return {
        results: [],
        rerankApplied: true,
        diagnostics: {
          candidateCount: 0,
          outputCount: 0,
          provider: provider.providerName,
          model: options.model ?? "default",
          latencyMs: 0,
          fallbackUsed: false,
        },
      };
    }

    // 1. Bound candidate list to protect memory, token budgets, and provider rate limits
    const boundedCandidates = candidates.slice(0, this.candidateLimit);
    const candidateMap = new Map<string, { item: SearchResultItem; originalIndex: number }>();
    boundedCandidates.forEach((item, index) => {
      candidateMap.set(item.chunkId, { item, originalIndex: index });
    });

    // 2. Prepare lightweight inputs for the provider
    const rerankInputs: RerankCandidate[] = boundedCandidates.map((c) => ({
      id: c.chunkId,
      text: c.text,
    }));

    // 3. Invoke provider
    let response: RerankResponse;
    try {
      response = await provider.rerank(
        {
          query,
          candidates: rerankInputs,
          topK: effectiveTopK,
          model: options.model,
        },
        options.signal
      );
    } catch (err: unknown) {
      if (failurePolicy === "fallback") {
        // Fallback policy: Return original un-reranked candidates sliced to topK
        const fallbackResults = boundedCandidates.slice(0, effectiveTopK);
        return {
          results: fallbackResults,
          rerankApplied: false,
          diagnostics: {
            candidateCount: boundedCandidates.length,
            outputCount: fallbackResults.length,
            provider: provider.providerName,
            model: options.model ?? "default",
            latencyMs: Date.now() - startTime,
            fallbackUsed: true,
            error: err instanceof Error ? err.message : "Reranker provider failure",
          },
        };
      }
      // Default: propagate sanitized error
      throw err;
    }

    // 4. Validate provider response strictly
    if (!response || !Array.isArray(response.results)) {
      throw new RerankerValidationError("Reranker provider returned malformed response without results array");
    }

    const seenIds = new Set<string>();
    const rerankedItems: Array<{
      item: SearchResultItem;
      rerankScore: number;
      originalIndex: number;
    }> = [];

    for (const res of response.results) {
      if (!res.id || typeof res.id !== "string") {
        throw new RerankerValidationError("Reranker result item is missing candidate id");
      }

      if (seenIds.has(res.id)) {
        throw new RerankerValidationError(`Reranker returned duplicate candidate id: '${res.id}'`);
      }
      seenIds.add(res.id);

      const entry = candidateMap.get(res.id);
      if (!entry) {
        throw new RerankerValidationError(
          `Reranker returned unrecognized candidate id '${res.id}' not present in candidate set`
        );
      }

      if (typeof res.score !== "number" || !Number.isFinite(res.score)) {
        throw new RerankerValidationError(
          `Reranker returned non-finite score for candidate id '${res.id}'`
        );
      }

      rerankedItems.push({
        item: entry.item,
        rerankScore: res.score,
        originalIndex: entry.originalIndex,
      });
    }

    // Include any candidates that the provider might have omitted (e.g. if top_n was applied server-side),
    // placing them after the scored results in original retrieval order with a default baseline score
    for (const [id, entry] of candidateMap.entries()) {
      if (!seenIds.has(id)) {
        rerankedItems.push({
          item: entry.item,
          rerankScore: -1.0, // Sentinel score indicating unranked by provider
          originalIndex: entry.originalIndex,
        });
      }
    }

    // 5. Deterministic sorting:
    // Primary: rerankScore descending
    // Secondary: original retrieval rank (originalIndex ascending)
    // Tertiary: documentId ascending
    // Quaternary: chunkIndex ascending
    // Quinary: chunkId ascending
    rerankedItems.sort((a, b) => {
      if (b.rerankScore !== a.rerankScore) {
        return b.rerankScore - a.rerankScore;
      }
      if (a.originalIndex !== b.originalIndex) {
        return a.originalIndex - b.originalIndex;
      }
      const docCmp = a.item.documentId.localeCompare(b.item.documentId);
      if (docCmp !== 0) return docCmp;
      if (a.item.chunkIndex !== b.item.chunkIndex) {
        return a.item.chunkIndex - b.item.chunkIndex;
      }
      return a.item.chunkId.localeCompare(b.item.chunkId);
    });

    // 6. Slice to final topK and assemble SearchResultItem objects
    const finalSlice = rerankedItems.slice(0, effectiveTopK);

    const results: SearchResultItem[] = finalSlice.map((entry, index) => {
      const orig = entry.item;
      const rerankScore =
        entry.rerankScore >= 0
          ? Math.round(entry.rerankScore * 1_000_000) / 1_000_000
          : undefined;

      return {
        ...orig,
        // Preserve original score (cosine similarity or RRF score)
        score: orig.score,
        rerankScore,
        rerankRank: index + 1,
        rankingMethod: "rerank",
      };
    });

    const latencyMs = Date.now() - startTime;

    return {
      results,
      rerankApplied: true,
      diagnostics: {
        candidateCount: boundedCandidates.length,
        outputCount: results.length,
        provider: response.provider,
        model: response.model,
        latencyMs,
        fallbackUsed: false,
      },
    };
  }
}

export const rerankingService = new RerankingService();
