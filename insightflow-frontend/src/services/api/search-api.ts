import { apiClient } from './api-client';
import type {
  ApiResponse,
  SearchRequest,
  SearchResponse,
} from '@/types';

export const searchApi = {
  search: (data: SearchRequest) =>
    apiClient.post<ApiResponse<SearchResponse>>('/search', data),
};
