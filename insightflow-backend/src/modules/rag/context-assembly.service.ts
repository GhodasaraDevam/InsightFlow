import crypto from "node:crypto";
import { env } from "../../config/env.js";
import type { SearchResultItem } from "../search/search.types.js";
import type { AssembledContext, SourceRegistryEntry } from "./rag.types.js";

export interface ContextAssemblyOptions {
  maxContextChunks?: number;
  maxContextTokens?: number;
  minScore?: number;
  minRerankScore?: number;
  minRrfScore?: number;
}

/**
 * Estimates token count conservatively without external tokenizer dependencies.
 * Rule of thumb: ~3.5 characters per token for English text and code, providing a safe upper bound.
 */
export function estimateTokens(text: string): number {
  if (!text || text.length === 0) return 0;
  return Math.ceil(text.length / 3.5);
}

/**
 * Computes a fast cryptographic hash of text for exact duplicate detection.
 */
function hashContent(text: string): string {
  return crypto.createHash("sha256").update(text.trim()).digest("hex");
}

export class ContextAssemblyService {
  private readonly defaultMaxChunks: number;
  private readonly defaultMaxTokens: number;
  private readonly defaultMinScore: number;
  private readonly defaultMinRerankScore?: number;
  private readonly defaultMinRrfScore?: number;

  constructor(options: ContextAssemblyOptions = {}) {
    this.defaultMaxChunks = options.maxContextChunks ?? env.RAG_MAX_CONTEXT_CHUNKS ?? 10;
    this.defaultMaxTokens = options.maxContextTokens ?? env.RAG_MAX_CONTEXT_TOKENS ?? 3000;
    // Cosine similarity default (0.65) is uncalibrated until validated against labeled domain data
    this.defaultMinScore = options.minScore ?? env.RAG_MIN_RELEVANCE_SCORE ?? 0.65;
    this.defaultMinRerankScore = options.minRerankScore ?? env.RAG_MIN_RERANK_SCORE;
    this.defaultMinRrfScore = options.minRrfScore;
  }

  /**
   * Assembles a structured, bounded, and groundable context from retrieved document chunks.
   *
   * Invariants:
   * 1. Preserves relevance ordering (highest score first).
   * 2. Eliminates duplicate chunks and redundant exact content.
   * 3. Enforces bounded chunk-count and token budgets strictly.
   * 4. Builds stable sequential source identifiers: [S1], [S2], [S3]...
   * 5. Encapsulates evidence inside explicit boundaries to defend against embedded prompt injections.
   */
  public assembleContext(
    retrievedChunks: SearchResultItem[],
    options: ContextAssemblyOptions = {}
  ): AssembledContext {
    const maxChunks = options.maxContextChunks ?? this.defaultMaxChunks;
    const maxTokens = options.maxContextTokens ?? this.defaultMaxTokens;
    const minScore = options.minScore ?? this.defaultMinScore;

    const sourceRegistry = new Map<string, SourceRegistryEntry>();
    const includedChunkIds: string[] = [];
    const excludedChunkIds: string[] = [];
    const exclusionReasons: Record<string, string> = {};

    const seenChunkIds = new Set<string>();
    const seenContentHashes = new Set<string>();

    const formattedSources: string[] = [];
    let accumulatedTokens = 0;
    let sourceIndex = 1;

    for (const chunk of retrievedChunks) {
      const chunkId = chunk.chunkId;

      // Filter 1: Mode-aware relevance score threshold
      // Invariant: Vector cosine thresholds never apply to RRF scores, RRF thresholds never apply to cosine scores,
      // and rerank thresholds never apply to un-reranked vector/RRF scores.
      if (chunk.rankingMethod === "rerank") {
        if (typeof chunk.rerankScore !== "number" || !Number.isFinite(chunk.rerankScore)) {
          // Missing or non-finite rerank score on a candidate marked as reranked must not bypass filtering
          excludedChunkIds.push(chunkId);
          exclusionReasons[chunkId] = "missing_rerank_score";
          continue;
        }

        const effectiveMinRerank = options.minRerankScore ?? this.defaultMinRerankScore;
        if (effectiveMinRerank !== undefined && chunk.rerankScore < effectiveMinRerank) {
          excludedChunkIds.push(chunkId);
          exclusionReasons[chunkId] = `score_below_threshold (${chunk.rerankScore} < ${effectiveMinRerank})`;
          continue;
        }
      } else if (chunk.rankingMethod === "rrf") {
        const effectiveMinRrf = options.minRrfScore ?? this.defaultMinRrfScore;
        if (effectiveMinRrf !== undefined && chunk.score < effectiveMinRrf) {
          excludedChunkIds.push(chunkId);
          exclusionReasons[chunkId] = `score_below_threshold (${chunk.score} < ${effectiveMinRrf})`;
          continue;
        }
      } else {
        // Pure vector or unranked fallback: cosine similarity threshold
        if (chunk.score < minScore) {
          excludedChunkIds.push(chunkId);
          exclusionReasons[chunkId] = `score_below_threshold (${chunk.score} < ${minScore})`;
          continue;
        }
      }

      // Filter 2: Duplicate chunk ID
      if (seenChunkIds.has(chunkId)) {
        excludedChunkIds.push(chunkId);
        exclusionReasons[chunkId] = "duplicate_chunk_id";
        continue;
      }

      // Filter 3: Exact duplicate content hash
      const contentHash = hashContent(chunk.text);
      if (seenContentHashes.has(contentHash)) {
        excludedChunkIds.push(chunkId);
        exclusionReasons[chunkId] = "duplicate_content";
        continue;
      }

      // Filter 4: Maximum chunk count budget
      if (includedChunkIds.length >= maxChunks) {
        excludedChunkIds.push(chunkId);
        exclusionReasons[chunkId] = `chunk_count_exceeded (limit: ${maxChunks})`;
        continue;
      }

      // Build source identifier and format source text block
      const sourceId = `S${sourceIndex}`;
      const pageInfo =
        chunk.pageStart !== undefined
          ? chunk.pageEnd !== undefined && chunk.pageEnd !== chunk.pageStart
            ? `Pages ${chunk.pageStart}-${chunk.pageEnd}`
            : `Page ${chunk.pageStart}`
          : "Page N/A";

      const sectionInfo = [chunk.section, chunk.heading].filter(Boolean).join(" - ") || "General";

      const formattedBlock = [
        `--- BEGIN SOURCE [${sourceId}] ---`,
        `Document: ${chunk.documentName}`,
        `Location: ${pageInfo} | Section: ${sectionInfo}`,
        `Content:`,
        chunk.text.trim(),
        `--- END SOURCE [${sourceId}] ---`,
      ].join("\n");

      const blockTokens = estimateTokens(formattedBlock);

      // Filter 5: Token budget check
      if (accumulatedTokens + blockTokens > maxTokens) {
        // If this is the very first chunk and it alone exceeds maxTokens, we still want to truncate or reject safely
        if (includedChunkIds.length === 0) {
          // Truncate text to fit into token budget safely
          const budgetChars = Math.max(200, Math.floor(maxTokens * 3));
          const truncatedText = chunk.text.slice(0, budgetChars).trim() + " ... [TRUNCATED DUE TO CONTEXT BUDGET]";
          const truncatedBlock = [
            `--- BEGIN SOURCE [${sourceId}] ---`,
            `Document: ${chunk.documentName}`,
            `Location: ${pageInfo} | Section: ${sectionInfo}`,
            `Content:`,
            truncatedText,
            `--- END SOURCE [${sourceId}] ---`,
          ].join("\n");

          const truncatedTokens = estimateTokens(truncatedBlock);
          accumulatedTokens += truncatedTokens;

          sourceRegistry.set(sourceId, {
            sourceId,
            chunkId,
            documentId: chunk.documentId,
            documentName: chunk.documentName,
            chunkIndex: chunk.chunkIndex,
            pageStart: chunk.pageStart,
            pageEnd: chunk.pageEnd,
            section: chunk.section,
            heading: chunk.heading,
            text: truncatedText,
            score: chunk.score,
          });

          seenChunkIds.add(chunkId);
          seenContentHashes.add(contentHash);
          includedChunkIds.push(chunkId);
          formattedSources.push(truncatedBlock);
          sourceIndex++;
          break;
        }

        excludedChunkIds.push(chunkId);
        exclusionReasons[chunkId] = `token_budget_exceeded (${accumulatedTokens} + ${blockTokens} > ${maxTokens})`;
        continue;
      }

      // Add to included sources
      sourceRegistry.set(sourceId, {
        sourceId,
        chunkId,
        documentId: chunk.documentId,
        documentName: chunk.documentName,
        chunkIndex: chunk.chunkIndex,
        pageStart: chunk.pageStart,
        pageEnd: chunk.pageEnd,
        section: chunk.section,
        heading: chunk.heading,
        text: chunk.text,
        score: chunk.score,
      });

      seenChunkIds.add(chunkId);
      seenContentHashes.add(contentHash);
      includedChunkIds.push(chunkId);
      formattedSources.push(formattedBlock);
      accumulatedTokens += blockTokens;
      sourceIndex++;
    }

    const contextText = formattedSources.join("\n\n");

    return {
      contextText,
      sourceRegistry,
      includedChunkIds,
      excludedChunkIds,
      exclusionReasons,
      totalEstimatedTokens: accumulatedTokens,
      usableSourceCount: sourceRegistry.size,
    };
  }
}

export const contextAssemblyService = new ContextAssemblyService();
