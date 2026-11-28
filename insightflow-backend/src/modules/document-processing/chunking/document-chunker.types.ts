import type { Types } from "mongoose";
import type { ChunkMetadata } from "../../document-chunks/document-chunk.types.js";

/**
 * Base error for document chunking failures.
 */
export class ChunkingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChunkingError";
  }
}

/**
 * Thrown when chunking input or configuration fails validation.
 */
export class ChunkingValidationError extends ChunkingError {
  public readonly isPermanent = true;
  constructor(message: string) {
    super(message);
    this.name = "ChunkingValidationError";
  }
}

/**
 * Thrown when the total output chunks exceed the configured maxOutputChunks ceiling.
 */
export class ChunkOutputLimitExceededError extends ChunkingValidationError {
  constructor(message: string) {
    super(message);
    this.name = "ChunkOutputLimitExceededError";
  }
}

/**
 * Represents a single extracted page input to the chunker.
 */
export interface ExtractedPageInput {
  pageNumber: number;
  text: string;
}

/**
 * Configuration options for the document chunking engine.
 */
export interface ChunkingConfig {
  /**
   * Preferred/target chunk size in Unicode code points.
   * Default: 1200
   */
  targetSizeChars: number;

  /**
   * Context overlap size in Unicode code points.
   * Must be strictly less than targetSizeChars.
   * Default: 180
   */
  overlapChars: number;

  /**
   * Hard ceiling for maximum chunk size in Unicode code points.
   * Must be greater than or equal to targetSizeChars.
   * Default: 2000
   */
  maxSizeChars: number;

  /**
   * Threshold below which a final trailing chunk will be merged into the
   * preceding chunk if the combined size does not exceed maxSizeChars.
   * Default: 100
   */
  minSizeChars: number;

  /**
   * Whether to preserve paragraph integrity where possible.
   * Default: true
   */
  preserveParagraphs?: boolean;

  /**
   * Hard ceiling for maximum output chunks generated from a document.
   * Default: 15000
   */
  maxOutputChunks?: number;
}

export const DEFAULT_CHUNKER_VERSION = "1.0.0";

export const DEFAULT_CHUNKING_CONFIG: ChunkingConfig = {
  targetSizeChars: 1200,
  overlapChars: 180,
  maxSizeChars: 2000,
  minSizeChars: 100,
  preserveParagraphs: true,
  maxOutputChunks: 15000,
};

/**
 * Precise boundary span of a chunk on a specific page.
 * Offsets are measured in Unicode code points relative to normalized page text.
 */
export interface PageSpan {
  pageNumber: number;
  startOffset: number;
  endOffset: number;
  originalStartOffset?: number;
  originalEndOffset?: number;
}

/**
 * Structured chunk output emitted by the chunking engine.
 * Fully compatible with DocumentChunk schema and Phase 4.3.1 contracts.
 */
export interface ChunkOutput {
  userId: Types.ObjectId;
  documentId: Types.ObjectId;
  extractionId: Types.ObjectId;
  extractionVersion: number;
  generationId: string;
  chunkIndex: number;
  text: string;
  content: string; // Compatibility alias for IDocumentChunk.content
  pageStart: number;
  pageEnd: number;
  startOffset: number;
  endOffset: number;
  originalStartOffset?: number;
  originalEndOffset?: number;
  chunkerVersion: string;
  characterCount: number;
  metadata: ChunkMetadata & {
    pageNumber?: number;
    pageSpans: PageSpan[];
    [key: string]: unknown;
  };
}

/**
 * Complete input payload required to execute document chunking.
 */
export interface ChunkingInput {
  userId: Types.ObjectId | string;
  documentId: Types.ObjectId | string;
  extractionId: Types.ObjectId | string;
  extractionVersion: number;
  generationId: string;
  pages: ExtractedPageInput[];
  chunkerVersion?: string;
  config?: Partial<ChunkingConfig>;
}
