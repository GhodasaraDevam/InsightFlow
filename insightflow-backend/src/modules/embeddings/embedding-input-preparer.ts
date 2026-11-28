import crypto from "node:crypto";
import {
  type PreparedChunkInput,
  EmbeddingOutputValidationError,
} from "./embedding.types.js";

export interface PrepareChunkInputParams {
  chunkIndex: number;
  chunkId: string;
  content: string;
  profileId: string;
  maxInputTokens?: number;
}

/**
 * Deterministically computes the SHA-256 payload hash of the prepared embedding text
 * combined with the immutable profile ID.
 */
export function computeEmbeddingInputHash(text: string, profileId: string): string {
  return crypto
    .createHash("sha256")
    .update(`${text}:${profileId}`, "utf8")
    .digest("hex");
}

/**
 * Estimates token count for text using standard rule of thumb (~4 characters per token).
 * Accurately handles UTF-8 / Unicode code points.
 */
export function estimateTokenCount(text: string): number {
  const codePoints = Array.from(text).length;
  return Math.max(1, Math.ceil(codePoints / 4));
}

/**
 * Prepares and validates a single persisted chunk for vector embedding generation.
 * - Enforces exact chunk text preservation.
 * - Safely rejects empty or whitespace-only chunks.
 * - Enforces input token / size boundaries.
 * - Emits a deterministic input hash.
 */
export function prepareChunkForEmbedding(
  params: PrepareChunkInputParams
): PreparedChunkInput {
  const { chunkIndex, chunkId, content, profileId, maxInputTokens = 8191 } = params;

  if (content === undefined || content === null) {
    throw new EmbeddingOutputValidationError(
      `Chunk index ${chunkIndex} (id: ${chunkId}) has undefined or null content`
    );
  }

  // Chunks should have meaningful text
  if (content.trim().length === 0) {
    throw new EmbeddingOutputValidationError(
      `Chunk index ${chunkIndex} (id: ${chunkId}) contains only whitespace or is empty`
    );
  }

  const estimatedTokens = estimateTokenCount(content);
  if (estimatedTokens > maxInputTokens) {
    throw new EmbeddingOutputValidationError(
      `Chunk index ${chunkIndex} (id: ${chunkId}) estimated tokens (${estimatedTokens}) exceeds maximum allowed (${maxInputTokens})`
    );
  }

  const inputHash = computeEmbeddingInputHash(content, profileId);

  return {
    chunkIndex,
    chunkId,
    text: content,
    inputHash,
    tokenCountEstimated: estimatedTokens,
  };
}

/**
 * Bounded batch partitioner that splits an array of items into chunks of at most batchSize.
 */
export function partitionIntoBatches<T>(items: T[], batchSize: number): T[][] {
  if (batchSize <= 0) {
    throw new Error(`batchSize must be greater than 0, received: ${batchSize}`);
  }

  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }
  return batches;
}
