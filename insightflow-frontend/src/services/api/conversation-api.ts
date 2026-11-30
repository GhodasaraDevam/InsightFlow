import { apiClient } from './api-client';
import type {
  ApiResponse,
  ConversationListResponse,
  Conversation,
  ConversationCreateRequest,
  ConversationUpdateRequest,
  MessageListResponse,
  MessagePostRequest,
  MessagePostResponse,
} from '@/types';

export const conversationApi = {
  create: (data: ConversationCreateRequest) =>
    apiClient.post<ApiResponse<{ conversation: Conversation }>>('/conversations', data),

  list: (params?: { page?: number; limit?: number; status?: 'active' | 'archived' }) =>
    apiClient.get<ApiResponse<ConversationListResponse>>('/conversations', { params }),

  getById: (id: string) =>
    apiClient.get<ApiResponse<{ conversation: Conversation }>>(`/conversations/${id}`),

  update: (id: string, data: ConversationUpdateRequest) =>
    apiClient.patch<ApiResponse<{ conversation: Conversation }>>(`/conversations/${id}`, data),

  delete: (id: string) =>
    apiClient.delete<ApiResponse<{ id: string; status: string }>>(`/conversations/${id}`),

  listMessages: (conversationId: string, params?: { page?: number; limit?: number; sortOrder?: 'asc' | 'desc' }) =>
    apiClient.get<ApiResponse<MessageListResponse>>(`/conversations/${conversationId}/messages`, { params }),

  postMessage: (conversationId: string, data: MessagePostRequest) =>
    apiClient.post<ApiResponse<MessagePostResponse>>(`/conversations/${conversationId}/messages`, data),
};
