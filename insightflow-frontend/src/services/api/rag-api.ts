import { apiClient } from './api-client';
import type { ApiResponse, AnswerRequest, AnswerResponse } from '@/types';

export const ragApi = {
  generateAnswer: (data: AnswerRequest) =>
    apiClient.post<ApiResponse<AnswerResponse>>('/answers', data),
};
