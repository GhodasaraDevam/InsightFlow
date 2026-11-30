import { apiClient, refreshTokens } from './api-client';
import type {
  ApiResponse,
  LoginRequest,
  LoginResponse,
  RegisterRequest,
  RegisterResponse,
  RefreshResponse,
} from '@/types';

export const authApi = {
  login: (data: LoginRequest) =>
    apiClient.post<ApiResponse<LoginResponse>>('/auth/login', data),

  register: (data: RegisterRequest) =>
    apiClient.post<ApiResponse<RegisterResponse>>('/auth/register', data),

  refresh: () => refreshTokens(),

  logout: () =>
    apiClient.post<ApiResponse<null>>('/auth/logout'),

  logoutAll: () =>
    apiClient.post<ApiResponse<null>>('/auth/logout-all'),
};
