import { create } from 'zustand';

export type ThemeMode = 'light' | 'dark';

interface ThemeState {
  mode: ThemeMode;
  resolved: ThemeMode;
  setMode: (mode: ThemeMode) => void;
  toggleMode: () => void;
  initialize: () => void;
}

function applyTheme(mode: ThemeMode) {
  const root = document.documentElement;
  if (mode === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }
  root.style.colorScheme = mode;
}

const STORAGE_KEY = 'insightflow-theme';

function getStoredMode(): ThemeMode {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') {
      return stored;
    }
  } catch {
    // localStorage not available
  }
  return 'dark';
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  mode: getStoredMode(),
  resolved: getStoredMode(),

  setMode: (mode) => {
    try {
      localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // ignore
    }
    applyTheme(mode);
    set({ mode, resolved: mode });
  },

  toggleMode: () => {
    const nextMode: ThemeMode = get().mode === 'dark' ? 'light' : 'dark';
    get().setMode(nextMode);
  },

  initialize: () => {
    const mode = getStoredMode();
    applyTheme(mode);
    set({ mode, resolved: mode });
  },
}));
