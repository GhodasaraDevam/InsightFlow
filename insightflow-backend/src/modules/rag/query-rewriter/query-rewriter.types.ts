export interface ConversationTurn {
  role: "user" | "assistant";
  content: string;
  sequence?: number;
}

export interface QueryRewriteInput {
  query: string;
  history: ConversationTurn[];
  signal?: AbortSignal;
}

export interface QueryRewriteResult {
  originalQuery: string;
  rewrittenQuery: string;
  rewriteApplied: boolean;
  metadata?: {
    reason?: string;
    historyTurnsUsed?: number;
    latencyMs?: number;
    fallback?: boolean;
    error?: string;
  };
}
