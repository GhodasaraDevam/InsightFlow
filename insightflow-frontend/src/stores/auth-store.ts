import { create } from 'zustand';
import type { User } from '@/types';
import { authApi, userApi, setAccessToken, setOnSessionExpired } from '@/services/api';

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  isInitialized: boolean;

  login: (email: string, password: string) => Promise<void>;
  register: (fullName: string, email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  logoutAll: () => Promise<void>;
  refreshSession: () => Promise<void>;
  fetchUser: () => Promise<void>;
  initialize: () => Promise<void>;
  clearAuth: () => void;
}

let initPromise: Promise<void> | null = null;

export const useAuthStore = create<AuthState>((set, get) => {
  // Set up session expired callback
  setOnSessionExpired(() => {
    get().clearAuth();
  });

  return {
    user: null,
    isAuthenticated: false,
    isLoading: false,
    isInitialized: false,

    login: async (email, password) => {
      set({ isLoading: true });
      try {
        const res = await authApi.login({ email, password });
        const { user, accessToken } = res.data.data;
        setAccessToken(accessToken);
        set({ user, isAuthenticated: true, isLoading: false, isInitialized: true });
      } catch (error) {
        set({ isLoading: false });
        throw error;
      }
    },

    register: async (fullName, email, password) => {
      set({ isLoading: true });
      try {
        await authApi.register({ fullName, email, password });
        set({ isLoading: false });
      } catch (error) {
        set({ isLoading: false });
        throw error;
      }
    },

    logout: async () => {
      try {
        await authApi.logout();
      } catch {
        // Continue cleanup even if request fails
      } finally {
        get().clearAuth();
      }
    },

    logoutAll: async () => {
      try {
        await authApi.logoutAll();
      } catch {
        // Continue cleanup even if request fails
      } finally {
        get().clearAuth();
      }
    },

    refreshSession: async () => {
      try {
        const res = await authApi.refresh();
        const { accessToken } = res.data.data;
        setAccessToken(accessToken);
        set({ isAuthenticated: true });
      } catch {
        get().clearAuth();
      }
    },

    fetchUser: async () => {
      try {
        const res = await userApi.getProfile();
        set({ user: res.data.data });
      } catch {
        // If we can't get the user, auth is invalid
        get().clearAuth();
      }
    },

    initialize: async () => {
      if (get().isInitialized) {
        return;
      }
      if (initPromise) {
        return initPromise;
      }

      initPromise = (async () => {
        try {
          // Attempt silent refresh on app load
          const res = await authApi.refresh();
          const { accessToken } = res.data.data;
          setAccessToken(accessToken);

          // Fetch user profile
          const userRes = await userApi.getProfile();
          set({
            user: userRes.data.data,
            isAuthenticated: true,
            isInitialized: true,
          });
        } catch {
          // No valid session
          setAccessToken(null);
          set({
            user: null,
            isAuthenticated: false,
            isInitialized: true,
          });
        } finally {
          initPromise = null;
        }
      })();

      return initPromise;
    },

    clearAuth: () => {
      initPromise = null;
      setAccessToken(null);
      set({
        user: null,
        isAuthenticated: false,
      });
    },
  };
});
