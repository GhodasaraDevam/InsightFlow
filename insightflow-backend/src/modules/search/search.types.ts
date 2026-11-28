import type { Types } from "mongoose";
import { AppError } from "../../utils/app-error.util.js";

export type RetrievalMode = "vector" | "hybrid";

export interface SemanticSearchParams {
  query: string;
  documentIds?: string[];
  topK?: number;
  /**
   * Minimum cosine similarity score threshold [0.0, 1.0].
   * Supported exclusively in vector retrieval (mode='vector').
   * Must NOT be supplied when mode='hybrid' (RRF operates on fused ranks, not cosine similarity).
   */
  minScore?: number;
  profileId?: string;
  mode?: RetrievalMode;
  /**
   * Whether to apply cross-encoder reranking to retrieved candidates before returning (Phase 4.10).
   * Optional, defaults to false.
   */
  rerank?: boolean;
  /**
   * Optional model override for cross-encoder reranking.
   */
  rerankerModel?: string;
}

export interface SearchResultItem {
  chunkId: string;
  documentId: string;
  documentName: string;
  chunkIndex: number;
  text: string;
  pageStart?: number;
  pageEnd?: number;
  section?: string;
  heading?: string;
  /**
   * Ranked relevance score:
   * - In vector retrieval (mode='vector'): Normalized cosine similarity in range [0.0, 1.0].
   * - In hybrid retrieval (mode='hybrid'): Reciprocal Rank Fusion (RRF) fused score (sum of 1 / (k + rank)).
   *
   * Note: Vector similarity scores and RRF fused scores operate on fundamentally different
   * mathematical scales and must NOT be compared directly across retrieval modes.
   */
  score: number;
  chunkGenerationId: string;
  embeddingGenerationId: string;
  embeddingProfileId: string;
  /**
   * Additive cross-encoder rerank score [0.0, 1.0].
   * Present only when cross-encoder reranking is applied (Phase 4.10).
   */
  rerankScore?: number;
  /**
   * Additive 1-based rank assigned by the cross-encoder reranker.
   * Present only when cross-encoder reranking is applied.
   */
  rerankRank?: number;
  /**
   * Primary ranking method applied to the final result:
   * - 'vector': Ranked by cosine similarity.
   * - 'rrf': Ranked by Reciprocal Rank Fusion.
   * - 'rerank': Re-ordered by cross-encoder reranking.
   */
  rankingMethod?: "vector" | "rrf" | "rerank";
  /**
   * Additive original vector cosine similarity score [0.0, 1.0] before RRF fusion.
   * Present in hybrid retrieval for candidates retrieved by the vector channel.
   */
  vectorScore?: number;
  /**
   * Additive original BM25 lexical score before RRF fusion.
   * Present in hybrid retrieval for candidates retrieved by the lexical channel.
   */
  lexicalScore?: number;
  /**
   * 1-based rank in vector retrieval before RRF fusion.
   */
  vectorRank?: number;
  /**
   * 1-based rank in lexical retrieval before RRF fusion.
   */
  lexicalRank?: number;
}

export interface SemanticSearchResponse {
  query: string;
  results: SearchResultItem[];
  total: number;
}

export interface ResolvedActiveGeneration {
  documentId: Types.ObjectId;
  documentName: string;
  chunkGenerationId: string;
  embeddingGenerationId: string;
  embeddingProfileId: string;
  dimensions: number;
}

export interface ResolvedGenerationsResult {
  generations: ResolvedActiveGeneration[];
  activeEmbeddingGenerationIds: string[];
  documentIds: Types.ObjectId[];
  documentMap: Map<string, { id: string; name: string }>;
}

export interface VectorSearchFilter {
  userId: Types.ObjectId;
  embeddingProfileId: string;
  embeddingGenerationId?: string | { $in: string[] };
  documentId?: Types.ObjectId | { $in: Types.ObjectId[] };
  chunkGenerationId?: string | { $in: string[] };
}

export interface VectorSearchPipelineOptions {
  indexName: string;
  queryVector: number[];
  topK: number;
  numCandidates: number;
  filter: VectorSearchFilter;
  minScore?: number;
}

export interface RawVectorSearchResult {
  _id: Types.ObjectId;
  documentId: Types.ObjectId;
  chunkId: Types.ObjectId;
  chunkIndex: number;
  chunkGenerationId: string;
  embeddingGenerationId: string;
  embeddingProfileId: string;
  score: number;
  chunkDoc?: {
    content: string;
    pageStart?: number;
    pageEnd?: number;
    pageNumber?: number;
    metadata?: {
      section?: string;
      heading?: string;
      [key: string]: unknown;
    };
  };
  doc?: {
    displayName?: string;
    originalName?: string;
    isDeleted?: boolean;
  };
}

export interface RawLexicalSearchResult {
  _id: Types.ObjectId;
  documentId: Types.ObjectId;
  generationId: string;
  chunkIndex: number;
  content: string;
  score: number;
  pageStart?: number;
  pageEnd?: number;
  pageNumber?: number;
  metadata?: {
    section?: string;
    heading?: string;
    [key: string]: unknown;
  };
  doc?: {
    displayName?: string;
    originalName?: string;
    isDeleted?: boolean;
  };
}

export interface LexicalSearchFilter {
  userId: Types.ObjectId;
  documentId?: Types.ObjectId | { $in: Types.ObjectId[] };
  generationId?: string | { $in: string[] };
}

export interface LexicalSearchPipelineOptions {
  indexName: string;
  query: string;
  limit: number;
  filter: LexicalSearchFilter;
}

export interface RetrievalDiagnostics {
  mode: RetrievalMode;
  vectorCandidateCount?: number;
  lexicalCandidateCount?: number;
  deduplicatedCandidateCount?: number;
  rerankCandidateCount?: number;
  rerankApplied?: boolean;
  finalResultCount: number;
  vectorLatencyMs?: number;
  lexicalLatencyMs?: number;
  rerankLatencyMs?: number;
  totalLatencyMs: number;
}

// Dedicated Domain Errors
export class SearchError extends AppError {
  constructor(message: string, statusCode = 500) {
    super(message, statusCode);
    this.name = "SearchError";
  }
}

export class QueryEmbeddingError extends SearchError {
  constructor(message: string, statusCode = 502) {
    super(message, statusCode);
    this.name = "QueryEmbeddingError";
  }
}

export class ActiveGenerationResolutionError extends SearchError {
  constructor(message: string, statusCode = 422) {
    super(message, statusCode);
    this.name = "ActiveGenerationResolutionError";
  }
}

export class VectorSearchError extends SearchError {
  constructor(message: string, statusCode = 500) {
    super(message, statusCode);
    this.name = "VectorSearchError";
  }
}

export class VectorIndexNotFoundError extends VectorSearchError {
  constructor(indexName: string) {
    super(
      `Atlas vector search index '${indexName}' is not available or not yet initialized. Please create or verify the vector search index in MongoDB Atlas.`,
      503
    );
    this.name = "VectorIndexNotFoundError";
  }
}

export class VectorSearchUnavailableError extends VectorSearchError {
  constructor(message?: string) {
    super(
      message ??
        "MongoDB Atlas Vector Search is not available on this database cluster ($vectorSearch stage unrecognized).",
      503
    );
    this.name = "VectorSearchUnavailableError";
  }
}

export class VectorSearchExecutionError extends VectorSearchError {
  constructor(message: string) {
    super(`Atlas vector search aggregation failed: ${message}`, 500);
    this.name = "VectorSearchExecutionError";
  }
}

export class AtlasSearchError extends SearchError {
  constructor(message: string, statusCode = 500) {
    super(message, statusCode);
    this.name = "AtlasSearchError";
  }
}

export class AtlasSearchIndexNotFoundError extends AtlasSearchError {
  constructor(indexName: string) {
    super(
      `Atlas search index '${indexName}' is not available or not yet initialized. Please create or verify the search index in MongoDB Atlas.`,
      503
    );
    this.name = "AtlasSearchIndexNotFoundError";
  }
}

export class AtlasSearchUnavailableError extends AtlasSearchError {
  constructor(message?: string) {
    super(
      message ??
        "MongoDB Atlas Search is not available on this database cluster ($search stage unrecognized).",
      503
    );
    this.name = "AtlasSearchUnavailableError";
  }
}

export class AtlasSearchExecutionError extends AtlasSearchError {
  constructor(message: string) {
    super(`Atlas search aggregation failed: ${message}`, 500);
    this.name = "AtlasSearchExecutionError";
  }
}

export class HybridSearchError extends SearchError {
  constructor(message: string, statusCode = 500) {
    super(message, statusCode);
    this.name = "HybridSearchError";
  }
}

export class LocalVectorSearchError extends SearchError {
  constructor(message: string, statusCode = 500) {
    super(message, statusCode);
    this.name = "LocalVectorSearchError";
  }
}

export class LocalBM25SearchError extends SearchError {
  constructor(message: string, statusCode = 500) {
    super(message, statusCode);
    this.name = "LocalBM25SearchError";
  }
}

export interface LocalVectorSearchOptions {
  queryVector: number[];
  topK: number;
  filter: VectorSearchFilter;
  minScore?: number;
  candidateLimit?: number;
  expectedDimensions?: number;
}

export interface LocalBM25SearchOptions {
  query: string;
  limit: number;
  filter: LexicalSearchFilter;
  candidateLimit?: number;
  k1?: number;
  b?: number;
  removeStopWords?: boolean;
}
