import type { Document, Types } from "mongoose";
import type { ConversationStatus } from "./conversation.constants.js";

export interface IConversationActiveTurn {
  lockedAt?: Date;
  lockedBy?: string | null;
  expiresAt?: Date | null;
}

export interface IConversation {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  title: string;
  description?: string;
  documentIds: Types.ObjectId[];
  status: ConversationStatus;
  messageCount: number;
  lastMessageAt?: Date;
  activeTurn?: IConversationActiveTurn;
  createdAt: Date;
  updatedAt: Date;
}

export interface IConversationDocument extends Omit<IConversation, "_id">, Document {}

export interface SafeConversationResponse {
  id: string;
  title: string;
  description?: string;
  documentIds: string[];
  status: ConversationStatus;
  messageCount: number;
  lastMessageAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateConversationInput {
  title: string;
  description?: string;
  documentIds?: string[];
}

export interface UpdateConversationInput {
  title?: string;
  description?: string | null;
  documentIds?: string[];
  status?: ConversationStatus;
}

export interface ListConversationsQuery {
  page: number;
  limit: number;
  status?: ConversationStatus;
}

export interface PaginatedConversationsResponse {
  conversations: SafeConversationResponse[];
  pagination: {
    page: number;
    limit: number;
    totalConversations: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPrevPage: boolean;
  };
}
