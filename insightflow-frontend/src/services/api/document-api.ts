import { apiClient } from './api-client';
import type {
  ApiResponse,
  DocumentListResponse,
  DocumentUploadResponse,
  DocumentDetailResponse,
  DocumentDeleteResponse,
  DocumentDownloadUrlResponse,
  DocumentListParams,
} from '@/types';

export type DocumentDownloadPayload =
  | Blob
  | ApiResponse<DocumentDownloadUrlResponse>;

export const documentApi = {
  upload: (file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return apiClient.post<ApiResponse<DocumentUploadResponse>>('/documents/upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 120000,
    });
  },

  list: (params?: DocumentListParams) =>
    apiClient.get<ApiResponse<DocumentListResponse>>('/documents', { params }),

  getById: (id: string) =>
    apiClient.get<ApiResponse<DocumentDetailResponse>>(`/documents/${id}`),

  download: async (id: string) => {
    const response = await apiClient.get<Blob>(`/documents/${id}/download`, {
      responseType: 'blob',
    });

    const contentType =
      typeof response.headers?.['content-type'] === 'string'
        ? response.headers['content-type']
        : '';
    const isJsonBlob =
      response.data instanceof Blob &&
      (response.data.type.includes('application/json') ||
        contentType.includes('application/json'));

    if (isJsonBlob) {
      const text = await response.data.text();
      const parsed = JSON.parse(text) as ApiResponse<DocumentDownloadUrlResponse>;
      return {
        ...response,
        data: parsed as DocumentDownloadPayload,
      };
    }

    return {
      ...response,
      data: response.data as DocumentDownloadPayload,
    };
  },

  delete: (id: string) =>
    apiClient.delete<ApiResponse<DocumentDeleteResponse>>(`/documents/${id}`),
};
