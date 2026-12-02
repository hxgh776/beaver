import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'motion/react';
import { ApiError, api, getToken, setToken } from './api';
import type { SettingsInfo, StatusInfo, UpdateCheckInfo } from './api';
import { BrandMark, GitHubIcon, Icon, Spinner, ToastProvider, useToast } from './ui';
import { MotionProvider, spring, transition } from './motion';
import { GITHUB_REPO_URL, isThemeId, openExternalUrl, ThemeProvider, THEMES, useTheme } from './theme';
import { UpdateModal } from './components/UpdateModal';
import { StatusPage } from './pages/StatusPage';
import { ServersPage } from './pages/ServersPage';
import { SyncPage } from './pages/SyncPage';
import { GatewayPage } from './pages/GatewayPage';
import { LogsPage } from './pages/LogsPage';
import { SkillsPage } from './pages/SkillsPage';
import { SettingsPage } from './pages/SettingsPage';
import { OnboardingPage } from './pages/OnboardingPage';

// 七个目的地（2026-11-30 评审定稿）：MCP 发现并入 MCP 管理的「＋」，调用日志排在 Skill 之后
const TABS = [
  { key: 'status', label: '概览', icon: 'status', desc: '守护进程状态、运行环境与本机 Agent' },
  { key: 'servers', label: 'MCP 管理', icon: 'servers', desc: '所有 MCP Server 的统一管理：注册、启停与工具开关' },
  { key: 'sync', label: 'Agent 分发', icon: 'sync', desc: '分组管理，一次配置同步到 Claude Code、Cursor 等 Agent' },
  { key: 'gateway', label: '聚合网关', icon: 'gateway', desc: '多个 MCP Server 聚合为一个端点与访问令牌' },
  { key: 'skills', label: 'Skill 管理', icon: 'skills', desc: '安装 / 启停 / 更新 SKILL.md 技能，分发到 8 个 Agent' },
  { key: 'logs', label: '调用日志', icon: 'logs', desc: '网关调用记录与 MCP Server 输出' },
  { key: 'settings', label: '设置', icon: 'settings', desc: '主题、端口、配置迁移、备份与版本更新' },
] as const;

export type TabKey = (typeof TABS)[number]['key'];

function initialTab(): TabKey {
  const t = new URLSearchParams(window.location.search).get('tab') as TabKey | null;
  return t !== null && TABS.some((x) => x.key === t) ? t : 'status';
}

export default function App() {
  return (
    <MotionProvider>
      <ThemeProvider>
        <ToastProvider>
          <AppShell />
        </ToastProvider>
      </ThemeProvider>
    </MotionProvider>
  );
}

function AppShell() {
  const [authed, setAuthed] = useState(getToken() !== '');
  const [tab, setTab] = useState<TabKey>(initialTab);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const queryClient = useQueryClient();
  const toast = useToast();
  const { syncThemeFromServer } = useTheme();

  // 键盘直达：Alt+数字切页；/ 聚焦当前页搜索框（输入控件聚焦时不劫持）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement | null;
      if (t !== null && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) {
        return;
      }
      if (e.key === '/') {
        const search = document.querySelector<HTMLElement>('[data-search-input]');
        if (search !== null) {
          e.preventDefault();
          search.focus();
        }
        return;
      }
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const target = TABS[Number(e.key) - 1];
      if (target !== undefined) {
        e.preventDefault();
        setTab(target.key);
        const url = new URL(window.location.href);
        url.searchParams.set('tab', target.key);
        window.history.replaceState(null, '', url);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 先探测令牌开关——默认关闭时直接进入，不显示令牌门
  const authInfo = useQuery({
    queryKey: ['auth-info'],
    queryFn: () => api.get<{ authRequired: boolean }>('/api/auth/info'),
    retry: false,
    staleTime: Infinity,
  });
  const authRequired = authInfo.data?.authRequired === true;

  const status = useQuery({
    queryKey: ['status'],
    queryFn: () => api.get<StatusInfo>('/api/status'),
    retry: false,
    enabled: authed || !authRequired,
    refetchInterval: 10_000,
  });

  const unauthorized = status.error instanceof ApiError && status.error.status === 401;
  const needsGate = authRequired && (!authed || unauthorized);

  // M4 首启向导：settings.hasOnboarded 缺失且注册表为空 → 全新用户见向导
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.get<SettingsInfo>('/api/settings'),
    enabled: authed || !authRequired,
  });

  // 首次加载后端配置时同步持久化的主题（例如刚从另一台电脑迁移配置后）
  const syncedServerTheme = useRef(false);
  useEffect(() => {
    const serverTheme = settings.data?.theme;
    if (!syncedServerTheme.current && isThemeId(serverTheme)) {
      syncedServerTheme.current = true;
      syncThemeFromServer(serverTheme);
    }
  }, [settings.data?.theme, syncThemeFromServer]);

  const autoCheckUpdate = settings.data?.autoCheckUpdate !== false;
  const updateCheck = useQuery({
    queryKey: ['update-check'],
    queryFn: () => api.get<UpdateCheckInfo>('/api/update/check'),
    enabled: (authed || !authRequired) && status.isSuccess && autoCheckUpdate,
    retry: false,
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
  });

  const manualCheckUpdate = useMutation({
    mutationFn: () => api.get<UpdateCheckInfo>('/api/update/check?force=1'),
    onSuccess: (res) => {
      queryClient.setQueryData(['update-check'], res);
      if (res.hasUpdate) {
        setUpdateModalOpen(true);
      } else if (res.noReleaseYet) {
        toast.ok('GitHub Releases 尚无正式发布');
      } else {
        toast.ok(`当前 v${res.currentVersion} 已是最新版本`);
      }
    },
    onError: (e) => toast.err(`检查更新失败：${String(e)}`),
  });

  const toggleAutoCheck = useMutation({
    mutationFn: (v: boolean) => api.patch('/api/settings', { autoCheckUpdate: v }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['settings'] }),
    onError: (e) => toast.err(`保存失败：${String(e)}`),
  });

  const needsOnboarding =
    (authed || !authRequired) &&
    status.data !== undefined &&
    settings.data !== undefined &&
    settings.data.hasOnboarded !== true &&
    status.data.serverCount + status.data.bindingCount === 0;

  const switchTab = (key: TabKey): void => {
    setTab(key);
    const url = new URL(window.location.href);
    url.searchParams.set('tab', key);
    window.history.replaceState(null, '', url);
  };

  if (authInfo.isLoading || status.isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center gap-3 text-sm text-slate-500">
        <Spinner className="h-5 w-5 text-brand-600" />
        连接 daemon…
      </div>
    );
  }
  if (needsGate) {
    return (
      <TokenGate
        onOk={() => {
          setAuthed(true);
          void queryClient.invalidateQueries();
        }}
      />
    );
  }

  if (needsOnboarding) {
    return (
      <OnboardingPage
        onDone={() => {
          void queryClient.invalidateQueries();
        }}
      />
    );
  }

  if (status.isError) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        <div className="flex max-w-md items-start gap-3 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm leading-relaxed text-rose-700">
          <Icon name="alert" className="mt-0.5 h-5 w-5 shrink-0" />
          <div>
            无法连接 daemon（{String((status.error as Error).message)}）。请确认已运行{' '}
            <code className="rounded bg-rose-100 px-1 py-0.5 font-mono text-xs">beaver start</code>。
          </div>
        </div>
      </div>
    );
  }

  const gwRunning = status.data?.gateway.running === true;
  const current = TABS.find((t) => t.key === tab) ?? TABS[0];
  const hasUpdate = updateCheck.data?.hasUpdate === true;

  return (
    <div className="flex h-screen overflow-hidden">
      <aside className="flex w-56 shrink-0 flex-col border-r border-slate-200/80 bg-slate-100">
        <div className="flex h-16 shrink-0 items-center gap-3 border-b border-slate-200 px-5">
          <div className="flex h-9 w-9 items-center justify-center rounded-[10px] bg-gradient-to-b from-[#1E1E20] to-[#09090A] ring-1 ring-inset ring-white/10 shadow-sm">
            <BrandMark className="h-6.5 w-6.5 text-white" />
          </div>
          <div className="leading-tight">
            <div className="text-sm font-semibold text-slate-900">Beaver</div>
            <div className="mt-0.5 text-xs tabular-nums text-slate-500">
              v{status.data?.version} · 端口 {status.data?.port}
            </div>
          </div>
        </div>
        <nav data-testid="sidebar" className="flex-1 space-y-1 overflow-y-auto p-3">
          {TABS.map((t, i) => {
            const active = tab === t.key;
            return (
              <button
                key={t.key}
                data-testid={`tab-${t.key}`}
                onClick={() => switchTab(t.key)}
                title={`${t.desc}（快捷键 Alt+${i + 1}）`}
                className={`group flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors duration-150 ${
                  active ? 'bg-slate-200 text-slate-900' : 'text-slate-500 hover:bg-slate-200/60 hover:text-slate-800'
                }`}
              >
                <Icon
                  name={t.icon}
                  className={`h-4.5 w-4.5 shrink-0 transition-colors ${
                    active ? 'text-brand-600' : 'text-slate-400 group-hover:text-slate-600'
                  }`}
                />
                {t.label}
                {active && <span className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-brand-500" />}
              </button>
            );
          })}
        </nav>

        <div className="shrink-0 space-y-2 border-t border-slate-200 p-3">
          <div className="flex items-center gap-2 rounded-lg bg-slate-200/70 px-3 py-2 text-xs text-slate-600">
            <span className="relative flex h-2 w-2 shrink-0">
              {gwRunning && (
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
              )}
              <span className={`relative inline-flex h-2 w-2 rounded-full ${gwRunning ? 'bg-emerald-500' : 'bg-slate-400'}`} />
            </span>
            网关{gwRunning ? '运行中' : '已停止'}
          </div>

          {hasUpdate && updateCheck.data && (
            <button
              type="button"
              data-testid="sidebar-update-pill"
              onClick={() => setUpdateModalOpen(true)}
              className="flex w-full items-center justify-between rounded-lg border border-brand-200 bg-brand-50 px-3 py-1.5 text-xs font-medium text-brand-700 transition-colors hover:bg-brand-100"
            >
              <span className="flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-brand-500" />
                新版本 v{updateCheck.data.latestVersion}
              </span>
              <span aria-hidden>›</span>
            </button>
          )}

          {/* 底栏快捷工具行：主题切换 + GitHub 仓库图标 */}
          <div className="flex items-center justify-between gap-2">
            <ThemeQuickMenu />
            <button
              type="button"
              data-testid="sidebar-github"
              onClick={() => void openExternalUrl(GITHUB_REPO_URL)}
              title="访问 Beaver GitHub 仓库"
              aria-label="访问 Beaver GitHub 仓库"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 shadow-sm transition-colors hover:border-slate-300 hover:text-slate-900"
            >
              <GitHubIcon className="h-4 w-4" />
            </button>
          </div>

          <div className="px-1 text-[11px] leading-relaxed text-slate-400">
            <kbd className="rounded border border-slate-300/80 bg-white px-1 py-0.5 font-mono text-slate-500">Alt+1-7</kbd> 切页 ·{' '}
            <kbd className="rounded border border-slate-300/80 bg-white px-1 py-0.5 font-mono text-slate-500">/</kbd> 搜索
          </div>
        </div>
      </aside>

      <main className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-7xl px-6 py-5">
          <header className="mb-4 flex flex-wrap items-baseline gap-x-3">
            <h1 className="font-display text-xl font-medium tracking-tight text-slate-900">{current.label}</h1>
            <p className="text-xs text-slate-500">{current.desc}</p>
          </header>
          {tab === 'status' && <StatusPage onNavigate={switchTab} />}
          {tab === 'servers' && <ServersPage onNavigate={switchTab} />}
          {tab === 'sync' && <SyncPage />}
          {tab === 'gateway' && <GatewayPage onNavigate={switchTab} />}
          {tab === 'skills' && <SkillsPage />}
          {tab === 'logs' && <LogsPage />}
          {tab === 'settings' && (
            <SettingsPage
              updateCheck={updateCheck.data}
              checkingUpdate={manualCheckUpdate.isPending}
              onCheckUpdate={() => manualCheckUpdate.mutate()}
              onOpenUpdateModal={() => setUpdateModalOpen(true)}
            />
          )}
        </div>
      </main>

      <UpdateModal
        open={updateModalOpen}
        onClose={() => setUpdateModalOpen(false)}
        checkData={updateCheck.data}
        autoCheckUpdate={autoCheckUpdate}
        onToggleAutoCheck={(v) => toggleAutoCheck.mutate(v)}
        onRecheck={() => manualCheckUpdate.mutate()}
        checking={manualCheckUpdate.isPending}
      />
    </div>
  );
}

/** 侧栏左下角快捷主题切换器：点击向上展开 浅橙 / 白色 / 黑色 3 选 1 菜单 */
function ThemeQuickMenu() {
  const { theme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (root.current !== null && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const current = THEMES.find((t) => t.id === theme) ?? THEMES[0];

  return (
    <div ref={root} className="relative min-w-0 flex-1">
      <button
        type="button"
        data-testid="sidebar-theme-btn"
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 shadow-sm transition-colors hover:border-slate-300 hover:text-slate-900"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            className="h-3 w-3 shrink-0 rounded-full border border-black/15"
            style={{ background: current.id === 'orange' ? current.accent : current.canvas }}
          />
          <span className="truncate">{current.label}</span>
        </span>
        <span className="text-[11px] text-slate-400" aria-hidden>
          ▾
        </span>
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            data-testid="sidebar-theme-menu"
            initial={{ opacity: 0, scale: 0.94, y: 4 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 2, transition: transition.menu }}
            transition={spring.pop}
            style={{ transformOrigin: 'bottom left' }}
            className="absolute bottom-full left-0 z-30 mb-1.5 w-48 overflow-hidden rounded-xl border border-slate-200 bg-white p-1 shadow-pop"
          >
            <div className="px-2.5 py-1.5 text-[11px] font-medium text-slate-400">页面主题</div>
            {THEMES.map((t) => {
              const active = t.id === theme;
              return (
                <button
                  key={t.id}
                  type="button"
                  data-testid={`theme-menu-${t.id}`}
                  onClick={() => {
                    setTheme(t.id);
                    setOpen(false);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                    active ? 'bg-brand-50 font-medium text-brand-700' : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <span
                      className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-black/15"
                      style={{ background: t.canvas }}
                    >
                      <span className="h-1.5 w-1.5 rounded-full" style={{ background: t.accent }} />
                    </span>
                    <span>{t.label}</span>
                    <span className="text-[11px] text-slate-400">{t.tag}</span>
                  </span>
                  {active && <Icon name="checkPlain" className="h-3.5 w-3.5 text-brand-600" />}
                </button>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function TokenGate({ onOk }: { onOk: () => void }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const tryAuth = async (): Promise<void> => {
    setToken(value.trim());
    try {
      await api.get('/api/status');
      onOk();
    } catch (err) {
      setError(`token 无效或 daemon 未运行（${String((err as Error).message)}）`);
    }
  };
  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-100">
      <div className="w-96 animate-scale-in rounded-2xl bg-white p-8 shadow-pop">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-b from-[#1E1E20] to-[#09090A] ring-1 ring-inset ring-white/10 shadow-sm">
            <BrandMark className="h-7 w-7 text-white" />
          </div>
          <div>
            <h1 className="font-display text-lg font-medium tracking-tight text-slate-900">Beaver</h1>
            <p className="text-xs text-slate-400">本机守护进程访问</p>
          </div>
        </div>
        <p className="mb-4 text-xs leading-relaxed text-slate-500">
          输入访问令牌（见 <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px]">~/.beaver/config.json</code>{' '}
          的 settings.token，或 <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px]">beaver status</code>）
        </p>
        <input
          data-testid="token-input"
          className="mb-3 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 shadow-sm transition placeholder:text-slate-400 hover:border-slate-400 focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-500/10"
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void tryAuth();
          }}
          placeholder="daemon access token"
        />
        {error !== '' && (
          <div className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-sm leading-relaxed text-rose-700">{error}</div>
        )}
        <button
          data-testid="token-submit"
          className="h-10 w-full rounded-lg bg-brand-500 text-sm font-medium text-white shadow-sm shadow-brand-500/25 transition-[color,background-color,transform] duration-150 hover:bg-brand-600 active:bg-brand-700 active:scale-[0.98]"
          onClick={() => void tryAuth()}
        >
          进入
        </button>
      </div>
    </div>
  );
}
