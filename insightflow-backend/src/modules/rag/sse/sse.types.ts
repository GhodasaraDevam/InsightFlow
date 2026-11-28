import type { ValidatedCitation } from "../rag.types.js";

export type SSEEventType =
  | "start"
  | "metadata"
  | "delta"
  | "citation"
  | "completed"
  | "error"
  | "heartbeat";

export interface SSEStartPayload {
  requestId?: string;
  conversationId: string;
  userMessageId: string;
  assistantMessageId?: string;
}

export interface SSEMetadataPayload {
  rewrittenQuery: string;
  rewriteApplied: boolean;
  insufficientEvidence: boolean;
  retrieval: {
    retrievedChunks: number;
    usedChunks: number;
  };
}

export interface SSEDeltaPayload {
  delta: string;
}

export interface SSECitationPayload {
  citation: ValidatedCitation;
}

export interface SSECompletedPayload {
  assistantMessageId: string;
  content: string;
  citations: ValidatedCitation[];
  insufficientEvidence: boolean;
  model?: string;
  tokenUsage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  processingTime?: number;
}

export interface SSEErrorPayload {
  code: string;
  message: string;
  retryable: boolean;
}

export interface SSEHeartbeatPayload {
  timestamp: number;
}
