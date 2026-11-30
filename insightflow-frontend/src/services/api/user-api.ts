import { apiClient } from './api-client';
import type {
  ApiResponse,
  User,
  ChangePasswordRequest,
  UserPreferences,
} from '@/types';

export const userApi = {
  getProfile: () =>
    apiClient.get<ApiResponse<User>>('/users/me'),

  updateProfile: (data: { fullName?: string; preferences?: Partial<UserPreferences> }) =>
    apiClient.patch<ApiResponse<User>>('/users/me', data),

  changePassword: (data: ChangePasswordRequest) =>
    apiClient.post<ApiResponse<null>>('/users/change-password', data),
};
