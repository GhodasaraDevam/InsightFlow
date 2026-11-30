import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AxiosError, type InternalAxiosRequestConfig, type AxiosResponse } from 'axios';
import {
  apiClient,
  setAccessToken,
  getAccessToken,
  getRefreshPromise,
  resetRefreshState,
  refreshTokens,
} from '@/services/api/api-client';
import { authApi } from '@/services/api/auth-api';
import { useAuthStore } from '@/stores/auth-store';

function createMockResponse(status: number, data: any, config: InternalAxiosRequestConfig): AxiosResponse {
  return {
    status,
    statusText: status === 200 ? 'OK' : 'Created',
    headers: {},
    config,
    data,
  };
}

function createMockError(status: number, message: string, config: InternalAxiosRequestConfig): AxiosError {
  const error = new AxiosError(message, AxiosError.ERR_BAD_REQUEST, config, null, {
    status,
    statusText: status === 401 ? 'Unauthorized' : 'Error',
    headers: {},
    config,
    data: {
      success: false,
      message,
    },
  });
  return error;
}

describe('Frontend Authentication Single-Flight Refresh & Recovery', () => {
  let originalAdapter: any;

  beforeEach(() => {
    originalAdapter = apiClient.defaults.adapter;
    resetRefreshState();
    useAuthStore.getState().clearAuth();
    useAuthStore.setState({ isInitialized: false });
    vi.restoreAllMocks();
  });

  afterEach(() => {
    apiClient.defaults.adapter = originalAdapter;
    resetRefreshState();
    useAuthStore.getState().clearAuth();
  });

  // --------------------------------------------------------------------------
  // Requirement 1: Multiple simultaneous startup refresh requests result in exactly one HTTP request
  // --------------------------------------------------------------------------
  it('ensures multiple simultaneous startup refresh requests result in exactly one HTTP request', async () => {
    let refreshPostCount = 0;
    let getProfileCount = 0;

    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url || '';

      if (url.includes('/auth/refresh')) {
        refreshPostCount++;
        // Small delay to simulate realistic network latency
        await new Promise((r) => setTimeout(r, 20));
        return createMockResponse(
          200,
          {
            success: true,
            data: { accessToken: 'startup-new-token' },
          },
          config
        );
      }

      if (url.includes('/users/me')) {
        getProfileCount++;
        return createMockResponse(
          200,
          {
            success: true,
            data: { id: 'user-1', email: 'test@example.com', fullName: 'Test User' },
          },
          config
        );
      }

      return createMockResponse(200, { success: true }, config);
    };

    // Simulate React StrictMode mounting App twice simultaneously
    const [init1, init2] = await Promise.all([
      useAuthStore.getState().initialize(),
      useAuthStore.getState().initialize(),
    ]);

    // Exactly one /auth/refresh HTTP request must be sent
    expect(refreshPostCount).toBe(1);
    // Exactly one /users/me HTTP request must be sent
    expect(getProfileCount).toBe(1);

    expect(getAccessToken()).toBe('startup-new-token');
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().user?.email).toBe('test@example.com');
    expect(useAuthStore.getState().isInitialized).toBe(true);

    // Also verify direct concurrent calls to authApi.refresh() share one flight
    let directRefreshPostCount = 0;
    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/auth/refresh')) {
        directRefreshPostCount++;
        await new Promise((r) => setTimeout(r, 20));
        return createMockResponse(
          200,
          {
            success: true,
            data: { accessToken: 'direct-shared-token' },
          },
          config
        );
      }
      return createMockResponse(200, {}, config);
    };

    const [res1, res2, res3] = await Promise.all([
      authApi.refresh(),
      authApi.refresh(),
      authApi.refresh(),
    ]);

    expect(directRefreshPostCount).toBe(1);
    expect(res1.data.data.accessToken).toBe('direct-shared-token');
    expect(res2.data.data.accessToken).toBe('direct-shared-token');
    expect(res3.data.data.accessToken).toBe('direct-shared-token');
  });

  // --------------------------------------------------------------------------
  // Requirement 2: Multiple simultaneous Axios 401 responses share one refresh request
  // --------------------------------------------------------------------------
  it('ensures multiple simultaneous Axios 401 responses share one refresh request', async () => {
    let refreshPostCount = 0;
    let documentsCalls = 0;
    let conversationsCalls = 0;

    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url || '';

      if (url.includes('/auth/refresh')) {
        refreshPostCount++;
        await new Promise((r) => setTimeout(r, 25));
        return createMockResponse(
          200,
          {
            success: true,
            data: { accessToken: 'shared-refreshed-token' },
          },
          config
        );
      }

      if (url.includes('/documents')) {
        documentsCalls++;
        // First attempt fails with 401, retry succeeds
        if (documentsCalls === 1) {
          throw createMockError(401, 'Unauthorized', config);
        }
        return createMockResponse(200, { success: true, data: { docs: [] } }, config);
      }

      if (url.includes('/conversations')) {
        conversationsCalls++;
        // First attempt fails with 401, retry succeeds
        if (conversationsCalls === 1) {
          throw createMockError(401, 'Unauthorized', config);
        }
        return createMockResponse(200, { success: true, data: { convs: [] } }, config);
      }

      return createMockResponse(200, {}, config);
    };

    setAccessToken('expired-token');

    // Trigger two requests simultaneously (e.g. Dashboard mounting)
    const [docsRes, convsRes] = await Promise.all([
      apiClient.get('/documents'),
      apiClient.get('/conversations'),
    ]);

    // Exactly one refresh was sent to the backend
    expect(refreshPostCount).toBe(1);
    // Both original requests were retried
    expect(documentsCalls).toBe(2);
    expect(conversationsCalls).toBe(2);
    // Both callers succeeded
    expect(docsRes.data.success).toBe(true);
    expect(convsRes.data.success).toBe(true);
    // Token is updated
    expect(getAccessToken()).toBe('shared-refreshed-token');
  });

  // --------------------------------------------------------------------------
  // Requirement 3: Successful refresh retries eligible original requests correctly
  // --------------------------------------------------------------------------
  it('correctly retries eligible original request with new access token after successful refresh', async () => {
    let attempt = 0;
    let retriedAuthHeader: string | undefined;

    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url || '';

      if (url.includes('/auth/refresh')) {
        return createMockResponse(
          200,
          {
            success: true,
            data: { accessToken: 'fresh-valid-token' },
          },
          config
        );
      }

      if (url.includes('/documents/123')) {
        attempt++;
        if (attempt === 1) {
          // Token expired, return 401
          throw createMockError(401, 'Token expired', config);
        }
        retriedAuthHeader = config.headers.Authorization as string;
        return createMockResponse(200, { success: true, data: { id: '123' } }, config);
      }

      return createMockResponse(200, {}, config);
    };

    setAccessToken('old-stale-token');

    const res = await apiClient.get('/documents/123');

    expect(attempt).toBe(2);
    expect(retriedAuthHeader).toBe('Bearer fresh-valid-token');
    expect(res.data.data.id).toBe('123');
  });

  // --------------------------------------------------------------------------
  // Requirement 4: Failed refresh clears authentication state
  // --------------------------------------------------------------------------
  it('clears authentication state when refresh fails', async () => {
    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url || '';

      if (url.includes('/auth/refresh')) {
        throw createMockError(401, 'Concurrent refresh collision or token reuse detected. Session revoked.', config);
      }

      if (url.includes('/documents')) {
        throw createMockError(401, 'Unauthorized', config);
      }

      return createMockResponse(200, {}, config);
    };

    setAccessToken('initial-token');
    useAuthStore.setState({
      isAuthenticated: true,
      user: { id: 'u1', email: 'test@example.com', fullName: 'User', role: 'user', accountStatus: 'active', isEmailVerified: true, preferences: {}, createdAt: '' },
    });

    await expect(apiClient.get('/documents')).rejects.toThrow();

    // Access token must be cleared
    expect(getAccessToken()).toBeNull();
    // Auth store must be cleared
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().user).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Requirement 5: Failed refresh does not cause infinite retry loops
  // --------------------------------------------------------------------------
  it('does not cause infinite retry loops on failed refresh or failed retries', async () => {
    let documentsCallCount = 0;
    let refreshCallCount = 0;

    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url || '';

      if (url.includes('/auth/refresh')) {
        refreshCallCount++;
        throw createMockError(401, 'Session revoked', config);
      }

      if (url.includes('/documents')) {
        documentsCallCount++;
        throw createMockError(401, 'Unauthorized', config);
      }

      return createMockResponse(200, {}, config);
    };

    await expect(apiClient.get('/documents')).rejects.toThrow();

    // The request was NOT retried blindly after refresh failed
    expect(documentsCallCount).toBe(1);
    // Refresh was attempted once
    expect(refreshCallCount).toBe(1);

    // Also verify: if retry fails with 401 again, it retries at most once
    let retryAttemptCount = 0;
    let secondRefreshCount = 0;

    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url || '';

      if (url.includes('/auth/refresh')) {
        secondRefreshCount++;
        return createMockResponse(200, { success: true, data: { accessToken: 'bad-token' } }, config);
      }

      if (url.includes('/protected-resource')) {
        retryAttemptCount++;
        // Always 401
        throw createMockError(401, 'Still unauthorized', config);
      }

      return createMockResponse(200, {}, config);
    };

    await expect(apiClient.get('/protected-resource')).rejects.toThrow('Still unauthorized');

    // Original request + exactly 1 retry = 2 attempts total (no infinite loop)
    expect(retryAttemptCount).toBe(2);
    expect(secondRefreshCount).toBe(1);

    // Also verify: auth endpoints (/auth/login, /auth/refresh, /auth/register) never trigger refresh on 401
    let authEndpointRefreshCount = 0;
    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url || '';
      if (url.includes('/auth/refresh')) {
        authEndpointRefreshCount++;
        return createMockResponse(200, { success: true, data: { accessToken: 'dummy' } }, config);
      }
      if (url.includes('/auth/login')) {
        throw createMockError(401, 'Invalid credentials', config);
      }
      return createMockResponse(200, {}, config);
    };

    await expect(authApi.login({ email: 'a@b.com', password: 'bad' })).rejects.toThrow('Invalid credentials');
    expect(authEndpointRefreshCount).toBe(0);
  });

  // --------------------------------------------------------------------------
  // Requirement 6: The refresh promise is cleared after both success and failure, allowing later legitimate refresh
  // --------------------------------------------------------------------------
  it('clears the refresh promise after both success and failure, allowing later legitimate refresh', async () => {
    let refreshCalls = 0;

    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/auth/refresh')) {
        refreshCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return createMockResponse(
          200,
          { success: true, data: { accessToken: `token-${refreshCalls}` } },
          config
        );
      }
      return createMockResponse(200, {}, config);
    };

    // Subtest A: Success
    expect(getRefreshPromise()).toBeNull();
    const refreshOp1 = refreshTokens();
    expect(getRefreshPromise()).not.toBeNull();

    const res1 = await refreshOp1;
    expect(res1.data.data.accessToken).toBe('token-1');
    expect(getRefreshPromise()).toBeNull();

    // Subsequent refresh after success creates a new promise and executes again
    const refreshOp2 = refreshTokens();
    expect(getRefreshPromise()).not.toBeNull();
    const res2 = await refreshOp2;
    expect(res2.data.data.accessToken).toBe('token-2');
    expect(getRefreshPromise()).toBeNull();
    expect(refreshCalls).toBe(2);

    // Subtest B: Failure
    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/auth/refresh')) {
        refreshCalls++;
        await new Promise((r) => setTimeout(r, 20));
        throw createMockError(401, 'Temporary failure', config);
      }
      return createMockResponse(200, {}, config);
    };

    const failOp = refreshTokens();
    expect(getRefreshPromise()).not.toBeNull();
    await expect(failOp).rejects.toThrow('Temporary failure');
    expect(getRefreshPromise()).toBeNull();

    // Subsequent refresh after failure is allowed and works cleanly
    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/auth/refresh')) {
        return createMockResponse(200, { success: true, data: { accessToken: 'recovered-token' } }, config);
      }
      return createMockResponse(200, {}, config);
    };

    const recoveredOp = refreshTokens();
    const resRecovered = await recoveredOp;
    expect(resRecovered.data.data.accessToken).toBe('recovered-token');
    expect(getRefreshPromise()).toBeNull();
  });
});
