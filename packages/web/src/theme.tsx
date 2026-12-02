import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from './api';

export type ThemeId = 'orange' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'beaver_theme';
export const GITHUB_REPO_URL = 'https://github.com/hxgh776/beaver';

export interface ThemeMeta {
  id: ThemeId;
  label: string;
  tag: string;
  canvas: string;
  sidebar: string;
  card: string;
  accent: string;
}

export const THEMES: ThemeMeta[] = [
  {
    id: 'orange',
    label: '浅橙',
    tag: 'Claude Code',
    canvas: '#FAF9F5',
    sidebar: '#F2ECDF',
    card: '#FFFFFF',
    accent: '#CC785C',
  },
  {
    id: 'light',
    label: '白色',
    tag: '纯净浅色',
    canvas: '#FFFFFF',
    sidebar: '#F6F7F9',
    card: '#FFFFFF',
    accent: '#18181B',
  },
  {
    id: 'dark',
    label: '黑色',
    tag: '深色模式',
    canvas: '#141413',
    sidebar: '#1C1B19',
    card: '#22211E',
    accent: '#D88E6D',
  },
];

export function isThemeId(v: unknown): v is ThemeId {
  return v === 'orange' || v === 'light' || v === 'dark';
}

function readStoredTheme(): ThemeId {
  const raw = localStorage.getItem(THEME_STORAGE_KEY);
  return isThemeId(raw) ? raw : 'orange';
}

function applyThemeToDOM(theme: ThemeId): void {
  const root = document.documentElement;
  if (root.dataset.theme === theme) return;
  root.classList.add('theme-switching');
  root.dataset.theme = theme;
  // 强制同步样式重算，确保所有 CSS 变量驱动的节点在同一帧原子更新
  void window.getComputedStyle(root).backgroundColor;
  window.requestAnimationFrame(() => {
    root.classList.remove('theme-switching');
  });
}

/** 外部链接跳转：优先交由 daemon 用系统默认浏览器打开（WebView2 桌面窗内不开子 WebView），失败回退 window.open */
export async function openExternalUrl(url: string): Promise<void> {
  try {
    await api.post('/api/settings/open-url', { url });
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

interface ThemeContextValue {
  theme: ThemeId;
  /** 立即切换主题并持久化到 localStorage 与后端 config.json */
  setTheme: (next: ThemeId) => void;
  /** 从后端配置同步（仅更新前端态，不再反向 PATCH） */
  syncThemeFromServer: (next: ThemeId) => void;
}

const ThemeCtx = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeId>(readStoredTheme);

  useEffect(() => {
    applyThemeToDOM(theme);
  }, [theme]);

  const setTheme = useCallback((next: ThemeId) => {
    setThemeState(next);
    applyThemeToDOM(next);
    localStorage.setItem(THEME_STORAGE_KEY, next);
    void api.patch('/api/settings', { theme: next }).catch(() => {
      // 未鉴权或 daemon 暂不可达时仍保留本地即时生效
    });
  }, []);

  const syncThemeFromServer = useCallback((next: ThemeId) => {
    setThemeState((prev) => {
      if (prev === next) return prev;
      applyThemeToDOM(next);
      localStorage.setItem(THEME_STORAGE_KEY, next);
      return next;
    });
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ theme, setTheme, syncThemeFromServer }),
    [theme, setTheme, syncThemeFromServer],
  );

  return <ThemeCtx.Provider value={value}>{children}</ThemeCtx.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeCtx);
  if (ctx === null) throw new Error('useTheme 必须在 <ThemeProvider> 内使用');
  return ctx;
}
