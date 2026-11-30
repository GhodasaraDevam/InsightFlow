import { describe, it, expect, beforeEach } from 'vitest';
import { useAuthStore } from '@/stores/auth-store';
import { getAccessToken, setAccessToken } from '@/services/api/api-client';

describe('Auth Store & Token Management', () => {
  beforeEach(() => {
    useAuthStore.getState().clearAuth();
  });

  it('initializes with unauthenticated state', () => {
    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(false);
    expect(state.user).toBeNull();
    expect(getAccessToken()).toBeNull();
  });

  it('sets and clears in-memory access token without localStorage leakage', () => {
    setAccessToken('jwt-access-token-123');
    expect(getAccessToken()).toBe('jwt-access-token-123');

    // Verify token is NOT persisted in localStorage
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(localStorage.getItem('token')).toBeNull();

    useAuthStore.getState().clearAuth();
    expect(getAccessToken()).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });
});
