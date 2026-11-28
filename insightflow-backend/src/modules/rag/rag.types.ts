import { AppError } from "../../utils/app-error.util.js";
import type { RetrievalMode } from "../search/search.types.js";

export class RAGError extends AppError {
  constructor(message: string, statusCode = 500) {
    super(message, statusCode);
    this.name = "RAGError";
  }
}

export class CitationValidationError extends RAGError {
  constructor(message = "Citation validation failed") {
    super(message, 422);
    this.name = "CitationValidationError";
  }
}

export interface SourceRegistryEntry {
  sourceId: string; // e.g. "S1"
  chunkId: string;
  documentId: string;
  documentName: string;
  chunkIndex: number;
  pageStart?: number;
  pageEnd?: number;
  section?: string;
  heading?: string;
  text: string;
  score: number;
}

export interface AssembledContext {
  contextText: string;
  sourceRegistry: Map<string, SourceRegistryEntry>;
  includedChunkIds: string[];
  excludedChunkIds: string[];
  exclusionReasons: Record<string, string>;
  totalEstimatedTokens: number;
  usableSourceCount: number;
}

export interface ValidatedCitation {
  sourceId: string;
  documentId: string;
  documentName: string;
  chunkId: string;
  pageStart?: number;
  pageEnd?: number;
  section?: string;
  heading?: string;
  snippet: string;
}

export interface GenerateAnswerRequest {
  query: string;
  documentIds?: string[];
  topK?: number;
  minScore?: number;
  minRerankScore?: number;
  profileId?: string | null;
  mode?: RetrievalMode;
  rerank?: boolean;
}

export interface GenerateAnswerResponseData {
  answer: string;
  insufficientEvidence: boolean;
  citations: ValidatedCitation[];
  retrieval: {
    retrievedChunks: number;
    usedChunks: number;
  };
  model?: string;
  tokenUsage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}
