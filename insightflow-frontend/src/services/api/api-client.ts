import axios from 'axios';
import type { AxiosInstance, InternalAxiosRequestConfig, AxiosError, AxiosResponse } from 'axios';
import type { ApiResponse, RefreshResponse } from '@/types';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000/api/v1';

let accessToken: string | null = null;
let refreshPromise: Promise<AxiosResponse<ApiResponse<RefreshResponse>>> | null = null;
let onSessionExpiredCallback: (() => void) | null = null;

export const apiClient: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
  },
  timeout: 30000,
});

// Request interceptor: attach access token
apiClient.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    const url = config.url || '';
    if (
      accessToken &&
      !url.includes('/auth/refresh') &&
      !url.includes('/auth/login') &&
      !url.includes('/auth/register')
    ) {
      config.headers.Authorization = `Bearer ${accessToken}`;
    }
    return config;
  },
  (error) => Promise.reject(error),
);

/**
 * Centralized single-flight token refresh promise.
 * All concurrent callers await the same in-flight refresh promise.
 */
export function refreshTokens(): Promise<AxiosResponse<ApiResponse<RefreshResponse>>> {
  if (refreshPromise) {
    return refreshPromise;
  }

  refreshPromise = apiClient
    .post<ApiResponse<RefreshResponse>>('/auth/refresh', undefined, {
      _retry: true,
    } as InternalAxiosRequestConfig & { _retry: boolean })
    .then((response) => {
      const newToken = response.data?.data?.accessToken;
      if (newToken) {
        setAccessToken(newToken);
      }
      return response;
    })
    .catch((error) => {
      setAccessToken(null);
      onSessionExpiredCallback?.();
      return Promise.reject(error);
    })
    .finally(() => {
      refreshPromise = null;
    });

  return refreshPromise;
}

// Response interceptor: handle 401 and silent refresh
apiClient.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as (InternalAxiosRequestConfig & { _retry?: boolean }) | undefined;

    if (!originalRequest) {
      return Promise.reject(error);
    }

    const url = originalRequest.url || '';

    // Skip refresh for auth endpoints and already retried requests to prevent loops
    if (
      originalRequest._retry ||
      url.includes('/auth/login') ||
      url.includes('/auth/refresh') ||
      url.includes('/auth/register')
    ) {
      return Promise.reject(error);
    }

    if (error.response?.status === 401) {
      originalRequest._retry = true;

      try {
        const refreshRes = await refreshTokens();
        const newToken = refreshRes.data.data.accessToken;
        originalRequest.headers.Authorization = `Bearer ${newToken}`;
        return apiClient(originalRequest);
      } catch (refreshErr) {
        return Promise.reject(refreshErr);
      }
    }

    return Promise.reject(error);
  },
);

export function setAccessToken(token: string | null): void {
  accessToken = token;
}

export function getAccessToken(): string | null {
  return accessToken;
}

export function getRefreshPromise(): Promise<AxiosResponse<ApiResponse<RefreshResponse>>> | null {
  return refreshPromise;
}

export function resetRefreshState(): void {
  refreshPromise = null;
}

export function setOnSessionExpired(callback: () => void): void {
  onSessionExpiredCallback = callback;
}

export function getApiBaseUrl(): string {
  return API_BASE_URL;
}
