import type { Document, Types } from "mongoose";
import type { MessageRole, MessageStatus } from "./message.constants.js";

export interface Citation {
  documentId: Types.ObjectId;
  chunkId: Types.ObjectId;
  content: string;
  sourceId?: string;
  documentName?: string;
  snippet?: string;
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  section?: string;
  heading?: string;
  relevanceScore?: number;
}

export interface Attachment {
  documentId: Types.ObjectId;
  fileName: string;
  mimeType: string;
}

export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface IMessage {
  _id: Types.ObjectId;
  conversationId: Types.ObjectId;
  userId: Types.ObjectId;
  role: MessageRole;
  content: string;
  sequence: number;
  requestId?: string;
  citations: Citation[];
  attachments: Attachment[];
  model?: string;
  tokenUsage?: TokenUsage;
  processingTime?: number;
  metadata?: Record<string, unknown>;
  status: MessageStatus;
  createdAt: Date;
  updatedAt: Date;
}

/** Schema-level interface omits `model` to avoid conflict with Document.model() method */
export interface IMessageSchemaFields extends Omit<IMessage, "_id" | "model"> {
  model?: string;
}

export interface IMessageDocument extends Omit<IMessage, "_id" | "model">, Document {}

export interface SafeCitationResponse {
  documentId: string;
  chunkId: string;
  content: string;
  sourceId?: string;
  documentName?: string;
  snippet?: string;
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  section?: string;
  heading?: string;
  relevanceScore?: number;
}

export interface SafeMessageResponse {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  sequence: number;
  requestId?: string;
  citations: SafeCitationResponse[];
  attachments: {
    documentId: string;
    fileName: string;
    mimeType: string;
  }[];
  model?: string;
  tokenUsage?: TokenUsage;
  processingTime?: number;
  metadata?: Record<string, unknown>;
  status: MessageStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface ListMessagesQuery {
  page: number;
  limit: number;
  sortOrder: "asc" | "desc";
}

export interface PaginatedMessagesResponse {
  messages: SafeMessageResponse[];
  pagination: {
    page: number;
    limit: number;
    totalMessages: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPrevPage: boolean;
  };
}
