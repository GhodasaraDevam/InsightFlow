// ─── API Response Envelope ───────────────────────────────────────────────────

export interface ApiResponse<T = unknown> {
  success: boolean;
  message: string;
  data: T;
}

export interface ApiErrorResponse {
  success: false;
  message: string;
  errors?: Array<{ field: string; message: string }>;
}

// ─── Pagination ──────────────────────────────────────────────────────────────

export interface Pagination {
  page: number;
  limit: number;
  totalDocuments?: number;
  totalConversations?: number;
  totalMessages?: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

// ─── User ────────────────────────────────────────────────────────────────────

export interface User {
  id: string;
  fullName: string;
  email: string;
  role: string;
  accountStatus: string;
  isEmailVerified: boolean;
  preferences: UserPreferences;
  createdAt: string;
  lastLoginAt?: string;
}

export interface UserPreferences {
  theme?: 'light' | 'dark' | 'system';
  language?: string;
  notificationsEnabled?: boolean;
}

// ─── Auth ────────────────────────────────────────────────────────────────────

export interface LoginRequest {
  email: string;
  password: string;
}

export interface RegisterRequest {
  fullName: string;
  email: string;
  password: string;
}

export interface LoginResponse {
  user: User;
  accessToken: string;
}

export interface RegisterResponse {
  user: User;
}

export interface RefreshResponse {
  accessToken: string;
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

// ─── Documents ───────────────────────────────────────────────────────────────

export type DocumentStatus =
  | 'uploaded'
  | 'queued'
  | 'processing'
  | 'extracting'
  | 'chunking'
  | 'embedding'
  | 'completed'
  | 'failed';

export interface Document {
  id: string;
  originalName: string;
  displayName: string;
  mimeType: string;
  extension: string;
  fileSize: number;
  storageProvider: string;
  checksum: string;
  processingStatus: DocumentStatus;
  processingError?: string;
  pageCount?: number;
  wordCount?: number;
  characterCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentListResponse {
  documents: Document[];
  pagination: Pagination;
}

export interface DocumentUploadResponse {
  document: Document;
}

export interface DocumentDetailResponse {
  document: Document;
}

export interface DocumentDeleteResponse {
  id: string;
  isDeleted: boolean;
}

export interface DocumentDownloadUrlResponse {
  downloadUrl: string;
  expiresAt: string;
  expiresInSeconds: number;
}

export interface DocumentListParams {
  page?: number;
  limit?: number;
  status?: DocumentStatus;
  sortBy?: 'createdAt' | 'updatedAt' | 'originalName' | 'fileSize';
  sortOrder?: 'asc' | 'desc';
}

// ─── Search ──────────────────────────────────────────────────────────────────

export interface SearchRequest {
  query: string;
  documentIds?: string[];
  topK?: number;
  mode?: 'vector' | 'hybrid';
  rerank?: boolean;
  minScore?: number;
}

export interface SearchResult {
  chunkId: string;
  documentId: string;
  documentName: string;
  chunkIndex: number;
  text: string;
  pageStart?: number;
  pageEnd?: number;
  section?: string;
  heading?: string;
  score: number;
  rerankScore?: number;
  rerankRank?: number;
  rankingMethod?: string;
}

export interface SearchResponse {
  query: string;
  results: SearchResult[];
  total: number;
}

// ─── RAG / Answers ───────────────────────────────────────────────────────────

export interface Citation {
  sourceId: string;
  documentId: string;
  documentName: string;
  chunkId: string;
  snippet: string;
  pageStart?: number;
  pageEnd?: number;
  section?: string;
  heading?: string;
}

export interface AnswerRequest {
  query: string;
  documentIds?: string[];
  topK?: number;
  mode?: 'vector' | 'hybrid';
  rerank?: boolean;
}

export interface AnswerResponse {
  answer: string;
  insufficientEvidence: boolean;
  citations: Citation[];
  retrieval: {
    retrievedChunks: number;
    usedChunks: number;
  };
  model: string;
  tokenUsage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

// ─── Conversations ───────────────────────────────────────────────────────────

export interface Conversation {
  id: string;
  title: string;
  description?: string;
  documentIds?: string[];
  status: 'active' | 'archived';
  messageCount: number;
  lastMessageAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationListResponse {
  conversations: Conversation[];
  pagination: Pagination;
}

export interface ConversationCreateRequest {
  title?: string;
  description?: string;
  documentIds?: string[];
}

export interface ConversationUpdateRequest {
  title?: string;
  status?: 'active' | 'archived';
  documentIds?: string[];
}

// ─── Messages ────────────────────────────────────────────────────────────────

export interface Message {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  sequence: number;
  citations?: Citation[];
  model?: string;
  status: 'pending' | 'streaming' | 'completed' | 'failed';
  createdAt: string;
}

export interface MessageListResponse {
  messages: Message[];
  pagination: Pagination;
}

export interface MessagePostRequest {
  content: string;
  documentIds?: string[];
  requestId?: string;
}

export interface MessagePostResponse {
  userMessage: Message;
  assistantMessage: Message;
  answer: string;
  citations: Citation[];
  insufficientEvidence: boolean;
  rewrittenQuery?: string;
  rewriteApplied?: boolean;
  retrieval?: {
    retrievedChunks: number;
    usedChunks: number;
  };
}

// ─── SSE Event Payloads ──────────────────────────────────────────────────────

export interface SSEStartPayload {
  conversationId: string;
  userMessageId: string;
  assistantMessageId?: string;
  requestId?: string;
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
  citation: Citation;
}

export interface SSECompletedPayload {
  assistantMessageId: string;
  content: string;
  citations: Citation[];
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

// ─── Health ──────────────────────────────────────────────────────────────────

export interface HealthResponse {
  application: string;
  status: string;
  database?: string;
}
