import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import type {
  LocalSkillScanItem,
  LocalSkillScanResult,
  SkillAdoptReport,
  SkillCollectionReport,
  SkillRepoGroup,
  SkillSearchResult,
  SkillUpdateReport,
  SkillWithStatus,
} from '../api';
import { Badge, Btn, Card, ConfirmDialog, Field, Icon, Modal, Spinner } from '../ui';
import { Dialog, spring, transition } from '../motion';
import { inputCls, useToast } from '../ui';

/** skill 投影支持的 Agent 展示名（与 core SKILL_AGENT_DIRS 对应；未知类型回退原值） */
const SKILL_AGENT_LABEL: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex CLI',
  'gemini-cli': 'Gemini CLI',
  opencode: 'OpenCode',
  zcode: 'ZCode',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
  trae: 'Trae',
};
const SKILL_AGENT_TYPES = Object.keys(SKILL_AGENT_LABEL);

/** 已安装列表的行内过滤：名称 / 描述 / 仓库坐标 */
function matchesInstalled(s: SkillWithStatus, kw: string): boolean {
  if (kw === '') return true;
  const hay = `${s.name} ${s.description ?? ''} ${s.repoOwner ?? ''}/${s.repoName ?? ''} ${s.directory}`.toLowerCase();
  return hay.includes(kw);
}

function groupLabel(g: SkillRepoGroup): string {
  return g.repo === '' ? '本地 / 其他' : g.repo;
}

function groupTestId(g: SkillRepoGroup): string {
  return `skill-group-${g.repo === '' ? 'local' : g.repo}`;
}

type PlusAction = 'create' | 'local' | 'search' | 'adopt';

const PLUS_ITEMS: Array<{ key: PlusAction; title: string; desc: string }> = [
  { key: 'create', title: '手动创建', desc: '从空白 SKILL.md 开始写。' },
  { key: 'local', title: '从本地导入', desc: '选择 .zip / .skill 压缩包导入。' },
  { key: 'search', title: '搜索 Skill', desc: '在 clawhub、skills.sh、GitHub 搜索安装。' },
  { key: 'adopt', title: '从 Agent 导入', desc: '把本机 Agent 已装好的 Skill 纳入管理。' },
];

export function SkillsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const [kw, setKw] = useState('');
  const [filter, setFilter] = useState('');
  const [updateReport, setUpdateReport] = useState<SkillUpdateReport | null>(null);
  const [removing, setRemoving] = useState<SkillWithStatus | null>(null);
  const [repoRemoving, setRepoRemoving] = useState<SkillRepoGroup | null>(null);
  const zipRef = useRef<HTMLInputElement>(null);
  const [enableOnInstall, setEnableOnInstall] = useState(true);
  const [plusOpen, setPlusOpen] = useState(false);
  const plusRoot = useRef<HTMLDivElement>(null);
  // 打开瞬间记录按钮视口坐标：菜单用 fixed 定位，窗口再矮也只在自己内部滚动
  const [plusAnchor, setPlusAnchor] = useState<{ top: number; right: number; maxHeight: number }>({ top: 0, right: 0, maxHeight: 320 });
  // 单活动弹窗：同一时间只允许一个（修复「从 Agent 导入」的异步扫描弹窗叠在搜索弹窗上、
  // 关闭后残留看不见的遮罩导致另一个弹窗关不掉的问题）
  const [activeModal, setActiveModal] = useState<'none' | 'search' | 'create' | 'scan'>('none');
  const activeModalRef = useRef(activeModal);
  activeModalRef.current = activeModal;
  const openModal = (m: 'search' | 'create' | 'scan'): void => {
    setActiveModal(m);
    setPlusOpen(false);
  };

  const skills = useQuery({
    queryKey: ['skills'],
    queryFn: () => api.get<{ groups: SkillRepoGroup[]; ssotDir: string }>('/api/skills/grouped'),
  });
  const groups = skills.data?.groups ?? [];
  const installed = useMemo(() => groups.flatMap((g) => g.skills), [groups]);

  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (e: MouseEvent): void => {
      if (plusRoot.current !== null && !plusRoot.current.contains(e.target as Node)) setPlusOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setPlusOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [plusOpen]);

  const invalidate = (): void => {
    void qc.invalidateQueries({ queryKey: ['skills'] });
  };
  const fail = (e: Error): void => {
    toast.err(String(e.message));
  };

  // 安装（单技能，来自搜索弹窗）；installingKey = 正在安装的行，按钮转圈提示
  const install = useMutation({
    mutationFn: (p: { repo: string; skill?: string }) =>
      api.post<{ skill: SkillWithStatus }>('/api/skills/install', {
        repo: p.repo,
        skill: p.skill,
        enableFor: enableOnInstall ? SKILL_AGENT_TYPES : [],
      }),
    onMutate: (p) => setInstallingKey(`${p.repo}#${p.skill ?? p.repo}`),
    onSettled: () => setInstallingKey(null),
    onSuccess: (res) => {
      toast.ok(`已安装 ${res.skill.name}（${enableOnInstall ? '并启用到全部支持 Agent' : '未启用'}）`);
      invalidate();
    },
    onError: fail,
  });

  // 整仓安装（GitHub 搜索结果 / 仓库坐标）
  const installCollection = useMutation({
    mutationFn: (repo: string) =>
      api.post<SkillCollectionReport>('/api/skills/install-collection', {
        repo,
        enableFor: enableOnInstall ? SKILL_AGENT_TYPES : [],
      }),
    onMutate: (repo) => setInstallingKey(repo),
    onSettled: () => setInstallingKey(null),
    onSuccess: (res, repo) => {
      const n = res.installed.length;
      toast.ok(
        n === 0
          ? `「${repo}」没有可安装的技能（${res.failed.map((x) => x.reason).join('；')}）`
          : `已安装 ${repo} 的 ${n} 个技能${res.failed.length > 0 ? `，跳过 ${res.failed.length} 个（${res.failed.map((x) => x.directory).join('、')}）` : ''}`,
      );
      invalidate();
    },
    onError: fail,
  });

  const installZip = useMutation({
    mutationFn: (contentBase64: string) =>
      api.post<{ skill?: SkillWithStatus; report?: SkillCollectionReport }>('/api/skills/install-zip', {
        contentBase64,
        collection: true,
        enableFor: enableOnInstall ? SKILL_AGENT_TYPES : [],
      }),
    onSuccess: (res) => {
      if (res.report !== undefined) {
        const n = res.report.installed.length;
        const f = res.report.failed.length;
        toast.ok(`已从 ZIP 安装 ${n} 个技能${f > 0 ? `，跳过 ${f} 个（${res.report.failed.map((x) => x.directory).join('、')}）` : ''}`);
      } else if (res.skill !== undefined) {
        toast.ok(`已从 ZIP 安装 ${res.skill.name}`);
      }
      invalidate();
    },
    onError: fail,
  });

  const create = useMutation({
    mutationFn: (p: { name: string; description: string }) =>
      api.post<{ skill: SkillWithStatus }>('/api/skills/create', {
        name: p.name,
        description: p.description,
        enableFor: enableOnInstall ? SKILL_AGENT_TYPES : [],
      }),
    onSuccess: (res) => {
      toast.ok(`已创建 ${res.skill.name}（${enableOnInstall ? '并启用到全部支持 Agent' : '未启用'}）`);
      setActiveModal('none');
      invalidate();
    },
    onError: fail,
  });

  // clawhub 安装：slug + ownerHandle，经 clawhub 下载端点取 zip 后收编；enableFor=[] 保留现有启用状态（更新复用）
  const installClawHub = useMutation({
    mutationFn: (p: { slug: string; owner: string; key: string; enableFor: string[] }) =>
      api.post<{ skill: SkillWithStatus }>('/api/skills/install-clawhub', {
        slug: p.slug,
        ownerHandle: p.owner,
        enableFor: p.enableFor,
      }),
    onMutate: (p) => setInstallingKey(p.key),
    onSettled: () => setInstallingKey(null),
    onSuccess: (res) => {
      toast.ok(`已安装 ${res.skill.name}（${enableOnInstall ? '并启用到全部支持 Agent' : '未启用'}）`);
      invalidate();
    },
    onError: fail,
  });
  const [installingKey, setInstallingKey] = useState<string | null>(null);

  // 本机 Skill 扫描与纳管
  // 本机 Skill 扫描与纳管
  const [scanResult, setScanResult] = useState<LocalSkillScanResult | null>(null);
  const [selectedScan, setSelectedScan] = useState<Set<string>>(new Set());

  const scanLocal = useMutation({
    mutationFn: () => api.get<LocalSkillScanResult>('/api/skills/scan-local'),
    onSuccess: (res) => {
      setScanResult(res);
      setSelectedScan(new Set());
      // 仅当用户仍在等扫描结果（没有转去其他弹窗）时才弹出
      if (activeModalRef.current === 'scan') setActiveModal('scan');
      else
        toast.ok(
          `扫描完成：发现 ${res.items.length} 个本机 Skill，从「＋ → 从 Agent 导入」可查看纳管`,
        );
    },
    onError: fail,
  });

  const adopt = useMutation({
    mutationFn: (items: LocalSkillScanItem[]) =>
      api.post<SkillAdoptReport>('/api/skills/adopt', {
        items: items.map((it) => ({ agent: it.agent, name: it.name, path: it.path })),
      }),
    onSuccess: (res) => {
      const n = res.installed.length;
      toast.ok(
        `已纳管 ${n} 个本机 Skill${res.failed.length > 0 ? `，跳过 ${res.failed.length} 个（${res.failed.map((x) => x.directory).join('、')}）` : ''}`,
      );
      setActiveModal('none');
      setScanResult(null);
      setSelectedScan(new Set());
      invalidate();
    },
    onError: fail,
  });

  const toggleScanItem = (key: string): void => {
    setSelectedScan((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const adoptSelected = (): void => {
    const items = (scanResult?.items ?? []).filter((it) => !it.adopted && selectedScan.has(`${it.agent}|${it.path}`));
    if (items.length === 0) return;
    adopt.mutate(items);
  };

  const toggle = useMutation({
    mutationFn: (p: { id: string; agentType: string; enabled: boolean }) =>
      api.post<{ preserved?: string }>(`/api/skills/${p.id}/toggle`, p),
    onSuccess: (res) => {
      if (res.preserved) {
        toast.err(`目标目录已被修改，为保护用户内容未删除：${res.preserved}`);
      }
      invalidate();
    },
    onError: fail,
  });

  // 卡片级批量分发：只对与目标状态不一致的 agent 逐个 toggle（服务端幂等，重复点安全）
  const toggleAll = useMutation({
    mutationFn: async (p: { id: string; enabled: boolean; agentTypes: string[] }) => {
      const preserved: string[] = [];
      for (const agentType of p.agentTypes) {
        const res = await api.post<{ preserved?: string }>(`/api/skills/${p.id}/toggle`, {
          agentType,
          enabled: p.enabled,
        });
        if (res.preserved) preserved.push(`${res.preserved}（${agentType}）`);
      }
      return { changed: p.agentTypes.length, preserved };
    },
    onSuccess: (res) => {
      if (res.changed > 0 && res.preserved.length > 0) {
        toast.err(`这些目标目录被修改过，为保护用户内容未删除：${res.preserved.join('、')}`);
      }
      invalidate();
    },
    onError: fail,
  });

  const update = useMutation({
    mutationFn: (id: string) => api.post<{ skill: SkillWithStatus }>(`/api/skills/${id}/update`),
    onSuccess: (res) => {
      toast.ok(`已更新 ${res.skill.name} 并重新分发`);
      invalidate();
    },
    onError: fail,
  });

  // 统一更新入口：GitHub / skills.sh 来源走内容刷新接口；clawhub 来源按同源重新下载
  const updateSkill = (s: SkillWithStatus): void => {
    if (s.clawHubSlug !== undefined) {
      installClawHub.mutate({
        slug: s.clawHubSlug,
        owner: s.clawHubOwner ?? '',
        key: `skill-row-${s.id}`,
        enableFor: [], // 更新保留现有启用状态
      });
      return;
    }
    update.mutate(s.id);
  };

  // 一键更新报告里的全部候选：逐个顺序更新，单个失败不中断，最后汇总
  const [bulkUpdating, setBulkUpdating] = useState(false);
  const updateAllReported = async (): Promise<void> => {
    if (!updateReport || updateReport.updates.length === 0) return;
    setBulkUpdating(true);
    let ok = 0;
    const failed: string[] = [];
    try {
      for (const u of updateReport.updates) {
        try {
          await api.post(`/api/skills/${u.skillId}/update`);
          ok++;
        } catch {
          failed.push(u.directory);
        }
      }
      if (failed.length === 0) toast.ok(`一键更新完成：${ok} 个技能已更新`);
      else toast.err(`一键更新完成：成功 ${ok} 个，失败 ${failed.length} 个（${failed.join('、')}）`);
      invalidate();
      setUpdateReport(null);
    } finally {
      setBulkUpdating(false);
    }
  };

  const checkUpdates = useMutation({
    mutationFn: () => api.get<SkillUpdateReport>('/api/skills/updates'),
    onSuccess: (res) => {
      setUpdateReport(res);
      invalidate();
    },
    onError: fail,
  });

  const uninstall = useMutation({
    mutationFn: (id: string) => api.del<{ preserved: string[]; backup: string | null }>(`/api/skills/${id}`),
    onSuccess: (res) => {
      toast.ok(`已卸载（备份：${res.backup ?? '无'}）${res.preserved.length > 0 ? `；保留的用户目录：${res.preserved.join('、')}` : ''}`);
      setRemoving(null);
      setRepoRemoving(null);
      invalidate();
    },
    onError: fail,
  });

  // 整仓操作：对仓库内全部技能逐个调用（服务端幂等）
  const [repoBusy, setRepoBusy] = useState(false);
  const updateRepo = async (g: SkillRepoGroup): Promise<void> => {
    setRepoBusy(true);
    try {
      let n = 0;
      for (const s of g.skills) {
        if (s.repoOwner === undefined) continue;
        await api.post(`/api/skills/${s.id}/update`);
        n++;
      }
      toast.ok(`已更新 ${g.repo} 的 ${n} 个技能`);
      invalidate();
    } catch (e) {
      toast.err(String((e as Error).message));
    } finally {
      setRepoBusy(false);
    }
  };

  // 仓库级分发：把每个 Agent 的目标启用状态应用到整仓全部技能（只动与现状不一致的投影）
  const applyRepoDist = async (g: SkillRepoGroup, targets: Array<{ agentType: string; enabled: boolean }>): Promise<void> => {
    setRepoBusy(true);
    let on = 0;
    let off = 0;
    const preserved: string[] = [];
    try {
      for (const s of g.skills) {
        for (const t of targets) {
          const cur = s.targets.find((x) => x.agentType === t.agentType);
          if (!cur || cur.enabled === t.enabled) continue;
          const res = await api.post<{ preserved?: string }>(`/api/skills/${s.id}/toggle`, { agentType: t.agentType, enabled: t.enabled });
          if (res.preserved) preserved.push(`${res.preserved}（${s.name} · ${SKILL_AGENT_LABEL[t.agentType] ?? t.agentType}）`);
          if (t.enabled) on++;
          else off++;
        }
      }
      if (on + off === 0) toast.ok('整仓分发状态已与所选一致，无需变更');
      else toast.ok(`已按仓库应用分发：启用 ${on} 项、停用 ${off} 项`);
      if (preserved.length > 0) toast.err(`这些目标目录被修改过，为保护用户内容未删除：${preserved.join('、')}`);
      invalidate();
    } catch (e) {
      toast.err(String((e as Error).message));
    } finally {
      setRepoBusy(false);
    }
  };
  const uninstallRepo = async (g: SkillRepoGroup): Promise<void> => {
    setRepoBusy(true);
    try {
      let n = 0;
      for (const s of g.skills) {
        await api.del(`/api/skills/${s.id}`);
        n++;
      }
      toast.ok(`已卸载 ${g.repo} 的 ${n} 个技能（各自有备份）`);
      setRepoRemoving(null);
      invalidate();
    } catch (e) {
      toast.err(String((e as Error).message));
    } finally {
      setRepoBusy(false);
    }
  };

  const onZipPicked = (file: File | undefined): void => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (): void => {
      const dataUrl = String(reader.result ?? '');
      const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      installZip.mutate(base64);
    };
    reader.readAsDataURL(file);
  };

  const plusRun = (key: PlusAction): void => {
    setPlusOpen(false);
    if (key === 'create') setActiveModal('create');
    else if (key === 'local') zipRef.current?.click();
    else if (key === 'search') setActiveModal('search');
    else {
      // 从 Agent 导入：扫描完成后打开弹窗；若用户已转去别的弹窗则只 toast 提示，不抢屏
      setActiveModal('scan');
      scanLocal.mutate();
    }
  };

  const filterKw = filter.trim().toLowerCase();
  const visibleGroups = groups
    .map((g) => ({ ...g, skills: g.skills.filter((s) => matchesInstalled(s, filterKw)) }))
    .filter((g) => matchesGroup(g, filterKw));

  function matchesGroup(g: SkillRepoGroup, kw: string): boolean {
    if (kw === '') return true;
    return g.repo.toLowerCase().includes(kw) || g.skills.some((s) => matchesInstalled(s, kw));
  }

  return (
    <div>
      {/* 更新报告（检查更新后出现） */}
      {updateReport && (
        <Card className="p-4">
          <div data-testid="skills-updates-report" className="mb-2 flex flex-wrap items-center gap-2 text-sm font-medium text-slate-700">
            <span>更新检查完成 · {updateReport.updates.length} 个可更新 · {updateReport.failures.length} 个来源失败</span>
            {updateReport.updates.length > 0 && (
              <Btn small kind="primary" testId="btn-skills-update-all" disabled={bulkUpdating} onClick={() => void updateAllReported()}>
                {bulkUpdating ? '更新中…' : `一键更新（${updateReport.updates.length}）`}
              </Btn>
            )}
          </div>
          {updateReport.updates.length === 0 && updateReport.failures.length === 0 && (
            <div className="text-xs text-slate-400">全部 Skill 均为最新。</div>
          )}
          <ul className="space-y-1 text-xs">
            {updateReport.updates.map((u) => (
              <li key={u.skillId} data-testid={`skill-update-candidate-${u.skillId}`} className="flex items-center gap-2 text-slate-600">
                <span className="font-medium text-slate-800">{u.directory}</span>
                <span className="text-slate-400">{u.missing ? '本地缺失（需重装）' : '有新版本'}</span>
                <span className="text-slate-400">{u.repo}</span>
              </li>
            ))}
            {updateReport.failures.map((f) => (
              <li key={f.repo} className="text-amber-600">
                {f.repo}：{f.reason}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/* 已安装：默认视图，搜索只过滤本地已安装 */}
      <div className="overflow-hidden rounded-xl border border-slate-200/80 bg-white shadow-card">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3">
          <h2 className="text-base font-semibold tracking-tight text-slate-900">已安装 {installed.length > 0 ? installed.length : ''}</h2>
          <input
            data-search-input
            data-testid="skill-installed-filter"
            className="h-8 w-64 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 shadow-sm transition placeholder:text-slate-400 hover:border-slate-400 focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-500/10"
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            placeholder="搜索已安装的 Skill…"
          />
          <div className="ml-auto flex items-center gap-2">
            <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-slate-500">
              <input
                type="checkbox"
                data-testid="skill-enable-on-install"
                checked={enableOnInstall}
                onChange={(e) => setEnableOnInstall(e.target.checked)}
                className="h-3.5 w-3.5"
              />
              安装后同时启用到全部支持 Agent
            </label>
            <Btn small testId="btn-skills-updates" disabled={checkUpdates.isPending} onClick={() => checkUpdates.mutate()}>
              {checkUpdates.isPending ? '检查中…' : '检查更新'}
            </Btn>
            <div ref={plusRoot} className="relative">
              <button
                type="button"
                data-testid="btn-skills-add"
                aria-label="新增 Skill"
                onClick={() => {
                  // fixed 定位 + 按钮实测坐标：菜单不再被父容器裁剪，窗口矮时收进自身滚动
                  if (!plusOpen && plusRoot.current) {
                    const r = plusRoot.current.getBoundingClientRect();
                    setPlusAnchor({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right), maxHeight: Math.max(160, window.innerHeight - r.bottom - 12) });
                  }
                  setPlusOpen((v) => !v);
                }}
                className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-500 text-white shadow-sm shadow-brand-500/25 transition-[color,background-color,transform] duration-150 hover:bg-brand-600 active:scale-[0.97]"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-4 w-4" aria-hidden>
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
              <AnimatePresence>
                {plusOpen && (
                  <motion.div
                    initial={{ opacity: 0, scale: 0.92 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.95, transition: transition.menu }}
                    transition={spring.pop}
                    style={{ transformOrigin: 'top right', top: plusAnchor.top, right: plusAnchor.right, maxHeight: plusAnchor.maxHeight }}
                    className="fixed z-30 flex w-72 flex-col overflow-y-auto rounded-xl border border-slate-200 bg-white py-1 shadow-pop"
                  >
                    {PLUS_ITEMS.map((it) => (
                      <button
                        key={it.key}
                        type="button"
                        onClick={() => plusRun(it.key)}
                        className="flex flex-col gap-0.5 px-3 py-2 text-left transition-colors hover:bg-brand-50"
                      >
                        <span className="text-sm font-semibold text-slate-800">{it.title}</span>
                        <span className="text-xs leading-relaxed text-slate-400">{it.desc}</span>
                      </button>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </div>
        </div>

        {skills.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-slate-400">
            <Spinner className="h-4 w-4 text-brand-600" /> 加载中…
          </div>
        ) : visibleGroups.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
            <Icon name="skills" className="h-8 w-8 text-slate-300" />
            <p className="text-sm text-slate-400">
              {filterKw !== '' ? `没有匹配「${filter}」的已安装 Skill。` : '还没有安装任何 Skill——用右上角「＋」开始。'}
            </p>
          </div>
        ) : (
          <div className="px-4 py-3">
            {visibleGroups.map((g) => (
              <RepoGroupSection
                key={g.repo === '' ? 'local' : g.repo}
                group={g}
                busy={repoBusy}
                togglePending={toggle.isPending}
                toggleAllPending={toggleAll.isPending}
                updatePending={update.isPending}
                clawhubBusy={installClawHub.isPending}
                onUpdateAll={(gg) => void updateRepo(gg)}
                onApplyDist={(gg, targets) => void applyRepoDist(gg, targets)}
                onUninstallAll={(gg) => setRepoRemoving(gg)}
                onToggle={(id, agentType, enabled) => toggle.mutate({ id, agentType, enabled })}
                onToggleAll={(id, enabled, agentTypes) => toggleAll.mutate({ id, enabled, agentTypes })}
                onUpdate={(s) => updateSkill(s)}
                onClawhubUpdate={(s) =>
                  installClawHub.mutate({
                    slug: s.clawHubSlug ?? '',
                    owner: s.clawHubOwner ?? '',
                    key: `skill-row-${s.id}`,
                    enableFor: [],
                  })
                }
                onRemove={(s) => setRemoving(s)}
              />
            ))}
          </div>
        )}
      </div>

      <input
        ref={zipRef}
        type="file"
        accept=".zip,.skill"
        className="hidden"
        data-testid="skill-zip-input"
        onChange={(e) => {
          onZipPicked(e.target.files?.[0]);
          e.target.value = '';
        }}
      />

      <LocalScanModal
        open={activeModal === 'scan'}
        onClose={() => setActiveModal('none')}
        result={scanResult}
        scanning={scanLocal.isPending}
        selected={selectedScan}
        adopting={adopt.isPending}
        onToggle={toggleScanItem}
        onAdopt={adoptSelected}
      />

      <SearchSkillModal
        open={activeModal === 'search'}
        onClose={() => setActiveModal('none')}
        installed={installed}
        installingKey={installingKey}
        onInstall={(repo, skillId) => install.mutate({ repo, skill: skillId })}
        onInstallRepo={(repo) => installCollection.mutate(repo)}
        onInstallClawhub={(slug, owner, key) =>
          installClawHub.mutate({ slug, owner, key, enableFor: enableOnInstall ? SKILL_AGENT_TYPES : [] })
        }
      />

      <CreateSkillDialog
        open={activeModal === 'create'}
        busy={create.isPending}
        onClose={() => setActiveModal('none')}
        onCreate={(name, description) => create.mutate({ name, description })}
      />

      {removing && (
        <ConfirmDialog
          title="卸载 Skill"
          message={`将备份并删除「${removing.name}」的 SSOT 目录与全部投影（用户改过的目录会保留）。确认卸载？`}
          confirmText="卸载"
          onCancel={() => setRemoving(null)}
          onConfirm={() => uninstall.mutate(removing.id)}
        />
      )}
      {repoRemoving && (
        <ConfirmDialog
          title="卸载整仓"
          message={`将逐个卸载「${repoRemoving.repo || '本地 / 其他'}」的 ${repoRemoving.skillCount} 个技能（各自有备份，用户改过的目录保留）。确认？`}
          confirmText="卸载整仓"
          onCancel={() => setRepoRemoving(null)}
          onConfirm={() => void uninstallRepo(repoRemoving)}
        />
      )}
      {repoBusy && (
        <div className="pointer-events-none fixed bottom-6 left-1/2 z-40 -translate-x-1/2 rounded-full bg-slate-900/90 px-4 py-2 text-xs text-white shadow-pop">
          <Spinner className="mr-1.5 inline h-3.5 w-3.5" /> 整仓操作进行中…
        </div>
      )}
    </div>
  );
}

function matchesGroup(g: SkillRepoGroup, kw: string): boolean {
  if (kw === '') return true;
  return g.repo.toLowerCase().includes(kw) || g.skills.some((s) => matchesInstalled(s, kw));
}

// —— 仓库分组区块：组头（名称 / 分支 / 汇总 / 整仓操作） + 技能行 ——

function RepoGroupSection(props: {
  group: SkillRepoGroup;
  busy: boolean;
  togglePending: boolean;
  toggleAllPending: boolean;
  updatePending: boolean;
  clawhubBusy: boolean;
  onUpdateAll: (g: SkillRepoGroup) => void;
  onApplyDist: (g: SkillRepoGroup, targets: Array<{ agentType: string; enabled: boolean }>) => void;
  onUninstallAll: (g: SkillRepoGroup) => void;
  onToggle: (id: string, agentType: string, enabled: boolean) => void;
  onToggleAll: (id: string, enabled: boolean, agentTypes: string[]) => void;
  onUpdate: (s: SkillWithStatus) => void;
  onClawhubUpdate: (s: SkillWithStatus) => void;
  onRemove: (s: SkillWithStatus) => void;
}) {
  const { group } = props;
  // 整仓（仓库来源）分组默认收起；本地 / 其他默认展开
  const [expanded, setExpanded] = useState(group.repo === '');
  const [distOpen, setDistOpen] = useState(false);
  const enabledCount = group.skills.filter((s) => s.targets.some((t) => t.enabled)).length;
  const updatable = group.skills.filter((s) => s.repoOwner !== undefined || s.clawHubSlug !== undefined).length;
  const testId = groupTestId(group);
  return (
    <div className="mb-4 last:mb-0">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid={`${testId}-toggle`}
          title="展开 / 收起"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
        >
          <Icon name="chevronRight" className={`h-3.5 w-3.5 transition-transform ${expanded ? 'rotate-90' : ''}`} />
        </button>
        <span className="min-w-0 truncate text-sm font-semibold text-slate-800" title={groupLabel(group)}>
          {groupLabel(group)}
        </span>
        {group.repo !== '' && group.branch && <Badge tone="gray">{group.branch}</Badge>}
        <Badge tone="blue">{group.skillCount} 个技能</Badge>
        <span className="text-xs tabular-nums text-slate-400">
          已分发 {enabledCount}/{group.skillCount}
        </span>
        <div className="ml-auto flex items-center gap-3">
          <button
            type="button"
            data-testid={`${testId}-dist`}
            disabled={props.busy}
            title="勾选 Agent，整仓统一应用分发"
            onClick={() => setDistOpen(true)}
            className="text-xs font-medium text-slate-500 transition-colors hover:text-brand-600 disabled:pointer-events-none disabled:opacity-40"
          >
            分发
          </button>
          {group.repo !== '' && updatable > 0 && (
            <button
              type="button"
              disabled={props.busy || props.updatePending}
              onClick={() => props.onUpdateAll(group)}
              className="text-xs font-medium text-slate-500 transition-colors hover:text-brand-600 disabled:pointer-events-none disabled:opacity-40"
            >
              更新全部
            </button>
          )}
          {group.repo !== '' && (
            <button
              type="button"
              disabled={props.busy}
              onClick={() => props.onUninstallAll(group)}
              className="text-xs font-medium text-slate-500 transition-colors hover:text-rose-600 disabled:pointer-events-none disabled:opacity-40"
            >
              卸载整仓
            </button>
          )}
        </div>
      </div>
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0, transition: transition.dismiss }}
            transition={spring.dialog}
            className="overflow-hidden"
          >
            <table className="mt-2 w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs font-medium text-slate-400">
                  <th className="w-48 px-2 py-2 font-medium">技能</th>
                  <th className="px-3 py-2 font-medium">说明</th>
                  <th className="w-[30%] px-3 py-2 font-medium">分发到 Agent（点 × 移除）</th>
                  <th className="w-44 px-3 py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {group.skills.map((s) => (
                  <SkillRow
                    key={s.id}
                    s={s}
                    togglePending={props.togglePending}
                    toggleAllPending={props.toggleAllPending}
                    updatePending={props.updatePending}
                    clawhubBusy={props.clawhubBusy}
                    onToggle={props.onToggle}
                    onToggleAll={props.onToggleAll}
                    onUpdate={props.onUpdate}
                    onClawhubUpdate={props.onClawhubUpdate}
                    onRemove={props.onRemove}
                  />
                ))}
              </tbody>
            </table>
          </motion.div>
        )}
      </AnimatePresence>
      {distOpen && (
        <RepoDistDialog
          group={group}
          busy={props.busy}
          onClose={() => setDistOpen(false)}
          onApply={(targets) => {
            setDistOpen(false);
            props.onApplyDist(group, targets);
          }}
        />
      )}
    </div>
  );
}

// —— 仓库级分发弹窗：勾选 Agent，确认后整仓每个技能按所选应用 ——

function RepoDistDialog(props: {
  group: SkillRepoGroup;
  busy: boolean;
  onClose: () => void;
  onApply: (targets: Array<{ agentType: string; enabled: boolean }>) => void;
}) {
  const { group } = props;
  const agentTypes = [...new Set(group.skills.flatMap((s) => s.targets.map((t) => t.agentType)))];
  // 勾选初值：该 Agent 在整仓全部技能上都已启用才算勾上；部分启用不勾（应用后会被补齐/停用到一致）
  const [checked, setChecked] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const at of agentTypes) {
      const support = group.skills.filter((s) => s.targets.some((t) => t.agentType === at));
      init[at] = support.length > 0 && support.every((s) => s.targets.find((t) => t.agentType === at)?.enabled === true);
    }
    return init;
  });
  return (
    <Modal
      title={`分发「${groupLabel(group)}」到 Agent`}
      onClose={props.onClose}
      footer={
        <>
          <Btn onClick={props.onClose}>取消</Btn>
          <Btn
            kind="primary"
            testId="repo-dist-apply"
            disabled={props.busy}
            onClick={() => props.onApply(agentTypes.map((at) => ({ agentType: at, enabled: checked[at] === true })))}
          >
            应用到整仓（{group.skillCount} 个技能）
          </Btn>
        </>
      }
    >
      <p className="mb-2 text-xs text-slate-400">勾选 = 整仓每个技能都分发到该 Agent；取消勾选 = 整仓停用。</p>
      <div className="flex flex-col gap-0.5">
        {agentTypes.map((at) => {
          const support = group.skills.filter((s) => s.targets.some((t) => t.agentType === at));
          const enabled = support.filter((s) => s.targets.find((t) => t.agentType === at)?.enabled === true).length;
          const partial = enabled > 0 && enabled < support.length;
          return (
            <label key={at} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 text-sm transition-colors hover:bg-slate-50">
              <input
                type="checkbox"
                className="h-4 w-4"
                data-testid={`repo-dist-${at}`}
                checked={checked[at] === true}
                onChange={(e) => setChecked((p) => ({ ...p, [at]: e.target.checked }))}
              />
              <span className="text-slate-700">{SKILL_AGENT_LABEL[at] ?? at}</span>
              {partial && <Badge tone="amber">部分</Badge>}
              <span className="ml-auto text-xs tabular-nums text-slate-400">
                {enabled}/{support.length}
              </span>
            </label>
          );
        })}
      </div>
    </Modal>
  );
}

function SkillRow(props: {
  s: SkillWithStatus;
  togglePending: boolean;
  toggleAllPending: boolean;
  updatePending: boolean;
  clawhubBusy: boolean;
  onToggle: (id: string, agentType: string, enabled: boolean) => void;
  onToggleAll: (id: string, enabled: boolean, agentTypes: string[]) => void;
  onUpdate: (s: SkillWithStatus) => void;
  onClawhubUpdate: (s: SkillWithStatus) => void;
  onRemove: (s: SkillWithStatus) => void;
}) {
  const { s } = props;
  const [expanded, setExpanded] = useState(false);
  const enabledCount = s.targets.filter((t) => t.enabled).length;
  return (
    <tr data-testid={`skill-row-${s.id}`} className="border-b border-slate-100 align-top transition-colors last:border-b-0 hover:bg-slate-50/60">
      <td className="px-2 py-2.5">
        <div className="font-semibold text-slate-800">{s.name}</div>
        <div className="mt-0.5 truncate font-mono text-xs text-slate-400" title={s.repoOwner ? `${s.repoOwner}/${s.repoName}@${s.branch}` : s.directory}>
          {s.repoOwner ? `${s.repoOwner}/${s.repoName}` : s.directory}
        </div>
      </td>
      <td className="px-3 py-2.5 text-xs leading-relaxed text-slate-500">
        <span className="line-clamp-2" title={s.description ?? ''}>
          {s.description ?? '—'}
        </span>
      </td>
      <td className="px-3 py-2.5" data-testid={`skill-targets-${s.id}`}>
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid={`skill-targets-toggle-${s.id}`}
            title="展开 / 收起各 Agent 的分发开关"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-xs font-medium text-slate-500 transition-colors hover:border-slate-300 hover:text-slate-700"
          >
            {enabledCount}/{s.targets.length}
            <Icon name="chevronRight" className={`h-3 w-3 transition-transform ${expanded ? 'rotate-90' : ''}`} />
          </button>
          <AnimatePresence initial={false}>
            {expanded && (
              <motion.div
                initial={{ opacity: 0, width: 0 }}
                animate={{ opacity: 1, width: 'auto' }}
                exit={{ opacity: 0, width: 0, transition: transition.dismiss }}
                transition={spring.pop}
                className="flex min-w-0 flex-wrap items-center gap-1 overflow-hidden"
              >
                {s.targets.map((t) => {
                  const label = SKILL_AGENT_LABEL[t.agentType] ?? t.agentType;
                  return (
                    <button
                      key={t.agentType}
                      type="button"
                      data-testid={`skill-toggle-${s.id}-${t.agentType}`}
                      disabled={props.togglePending}
                      title={`${label}：${t.enabled ? '已启用，点击停用' : '未启用，点击启用'}`}
                      onClick={() => props.onToggle(s.id, t.agentType, !t.enabled)}
                      className={`inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs font-medium transition-[color,background-color,border-color,transform] duration-150 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 ${
                        t.enabled ? 'border-brand-200 bg-brand-50 text-brand-700' : 'border-slate-200 bg-white text-slate-400 hover:border-slate-300 hover:text-slate-600'
                      }`}
                    >
                      {t.enabled && <Icon name="checkPlain" className="h-3 w-3" />}
                      <span className="max-w-24 truncate">{label}</span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  data-testid={`skill-all-${s.id}`}
                  disabled={props.toggleAllPending || enabledCount === s.targets.length}
                  title="分发到全部支持 Agent"
                  onClick={() => props.onToggleAll(s.id, true, s.targets.filter((t) => t.enabled !== true).map((t) => t.agentType))}
                  className="text-xs text-slate-400 transition-colors hover:text-brand-600 disabled:pointer-events-none disabled:opacity-40"
                >
                  全选
                </button>
                <button
                  type="button"
                  data-testid={`skill-none-${s.id}`}
                  disabled={props.toggleAllPending || enabledCount === 0}
                  title="停用全部分发（我们自己的投影会删除，用户改过的目录保留）"
                  onClick={() => props.onToggleAll(s.id, false, s.targets.filter((t) => t.enabled).map((t) => t.agentType))}
                  className="text-xs text-slate-400 transition-colors hover:text-slate-600 disabled:pointer-events-none disabled:opacity-40"
                >
                  清空
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </td>
      <td className="px-3 py-2.5 text-right">
        <div className="flex items-center justify-end gap-2">
          {s.readmeUrl !== undefined && (
            <a
              href={s.readmeUrl}
              target="_blank"
              rel="noreferrer"
              className="text-xs font-medium text-slate-500 transition-colors hover:text-brand-600"
            >
              README
            </a>
          )}
          {s.repoOwner !== undefined && (
            <Btn small testId={`skill-update-${s.id}`} disabled={props.updatePending} onClick={() => props.onUpdate(s)}>
              更新
            </Btn>
          )}
          {s.clawHubSlug !== undefined && (
            <Btn
              small
              testId={`skill-update-${s.id}`}
              disabled={props.clawhubBusy}
              title="按 clawhub 同源重新下载最新版本"
              onClick={() => props.onClawhubUpdate(s)}
            >
              更新
            </Btn>
          )}
          <Btn small kind="danger-outline" testId={`skill-uninstall-${s.id}`} onClick={() => props.onRemove(s)}>
            卸载
          </Btn>
        </div>
      </td>
    </tr>
  );
}

// —— 搜索 Skill 弹窗：clawhub / skills.sh / GitHub 三源切换 ——

type SearchSource = 'clawhub' | 'skillssh' | 'github';

const SOURCE_META: Record<SearchSource, { label: string; note: string }> = {
  clawhub: { label: 'clawhub', note: 'clawhub.ai 收录的 Skill；按下载量排序。' },
  skillssh: { label: 'skills.sh', note: 'skills.sh 收录，来源必须是合法 GitHub 仓库坐标。' },
  github: { label: 'GitHub', note: '搜索 GitHub 仓库（按 star 排序），安装为整仓。' },
};

function formatCount(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, '')}万`;
  return n.toLocaleString('en-US');
}

function SearchSkillModal(props: {
  open: boolean;
  onClose: () => void;
  installed: SkillWithStatus[];
  installingKey: string | null;
  onInstall: (repo: string, skillId: string) => void;
  onInstallRepo: (repo: string) => void;
  onInstallClawhub: (slug: string, owner: string, key: string) => void;
}) {
  const { open } = props;
  const [source, setSource] = useState<SearchSource>('clawhub');
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SkillSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setInput('');
      setQuery('');
      setResult(null);
      setError(null);
      setSource('clawhub');
    }
  }, [open]);

  const doSearch = async (): Promise<void> => {
    const kw = input.trim();
    if (kw === '') return;
    setSearching(true);
    setError(null);
    try {
      const res = await api.get<SkillSearchResult>(
        `/api/skills/search?q=${encodeURIComponent(kw)}&limit=12&source=${source === 'skillssh' ? '' : source}`,
      );
      setResult(res);
      setQuery(kw);
    } catch (e) {
      setResult(null);
      setError(String((e as Error).message));
    } finally {
      setSearching(false);
    }
  };

  const installedKeys = new Set(props.installed.map((s) => `${s.repoOwner ?? ''}/${s.repoName ?? ''}#${s.skillId ?? s.directory}`));
  // 整仓级判定：该仓库装过任意技能即算已安装（GitHub 行装的是整仓，技能行各自有自己的目录名）
  const repoInstalled = (repo: string): boolean => props.installed.some((s) => `${s.repoOwner ?? ''}/${s.repoName ?? ''}` === repo);
  const isInstalled = (repo: string, skillId: string | null): boolean => {
    if (skillId === null) return repoInstalled(repo);
    return installedKeys.has(`${repo}#${skillId}`) || props.installed.some((s) => s.directory === skillId);
  };

  return (
    <Dialog open={open} onClose={props.onClose} wide title="搜索 Skill">
      {props.installingKey !== null && (
        <div className="pointer-events-none fixed bottom-8 left-1/2 z-50 -translate-x-1/2 rounded-full bg-slate-900/90 px-4 py-2 text-xs text-white shadow-pop">
          <Spinner className="mr-1.5 inline h-3.5 w-3.5" /> 正在下载并安装 Skill…
        </div>
      )}
      <div className="mb-3 flex items-center gap-1.5">
        {(['clawhub', 'skillssh', 'github'] as const).map((s) => (
          <button
            key={s}
            type="button"
            data-testid={`skill-search-source-${s}`}
            onClick={() => {
              setSource(s);
              setResult(null);
              setError(null);
            }}
            className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
              source === s
                ? 'border-brand-500 bg-brand-50 text-brand-700'
                : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300 hover:text-slate-700'
            }`}
          >
            {SOURCE_META[s].label}
          </button>
        ))}
        <span className="ml-1 text-xs text-slate-400">{SOURCE_META[source].note}</span>
      </div>
      <div className="flex gap-2">
        <input
          data-testid="skill-search-input"
          className={`${inputCls} flex-1`}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void doSearch();
          }}
          placeholder="搜索 Skill，例如：commit、pdf、review…"
        />
        <Btn kind="primary" disabled={searching || input.trim() === ''} onClick={() => void doSearch()}>
          {searching ? '搜索中…' : '搜索'}
        </Btn>
      </div>

      {error !== null && <p className="mt-3 text-sm text-amber-600">{error}</p>}

      {query !== '' && result !== null && (
        <div className="mt-4">
          <div className="mb-2 flex items-center gap-2 text-xs text-slate-400">
            <span>
              「{query}」的搜索结果 · {result.count} 条
            </span>
          </div>
          {result.skills.length === 0 ? (
            <p data-testid="skill-search-empty" className="py-8 text-center text-sm text-slate-400">
              没有匹配的 Skill。
            </p>
          ) : (
            <div className="space-y-1">
              {result.skills.map((s) => {
                // GitHub 行是整仓安装：该仓库装过任意技能即算已安装
                const added = isInstalled(s.repo, source === 'github' ? null : s.skillId);
                return (
                  <div
                    key={`${s.repo}#${s.skillId}`}
                    data-testid={`skill-search-row-${s.skillId}`}
                    className={`flex items-start gap-3 rounded-xl border p-3 transition-colors ${
                      added ? 'border-emerald-200 bg-emerald-50/40' : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-semibold text-slate-800">{s.name}</span>
                        {added && (
                          <Badge tone="green">
                            <Icon name="checkPlain" className="h-3 w-3" />
                            已安装
                          </Badge>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-xs text-slate-400" title={`${s.repo}@${s.branch}`}>
                        {s.repo}
                        {s.branch ? `@${s.branch}` : ''}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 pt-1">
                      <span className="tabular-nums text-xs text-slate-400">{formatCount(s.installs)} 次安装</span>
                      {added ? null : (() => {
                        const key = source === 'github' ? s.repo : `${s.repo}#${s.skillId}`;
                        const busy = props.installingKey === key;
                        const anyBusy = props.installingKey !== null;
                        const label = source === 'github' ? '安装整仓' : '安装';
                        const testId = source === 'github' ? `skill-install-collection-${s.repo}` : `skill-install-${source}-${s.skillId}`;
                        return (
                          <Btn
                            small
                            testId={testId}
                            disabled={anyBusy && !busy}
                            title={
                              busy
                                ? '下载与收编进行中，视网络可能需要十几秒'
                                : source === 'github'
                                  ? `下载 ${s.repo} 归档，安装其中全部技能`
                                  : undefined
                            }
                            onClick={() =>
                              source === 'github'
                                ? props.onInstallRepo(key)
                                : source === 'clawhub'
                                  ? props.onInstallClawhub(s.skillId, s.owner ?? '', key)
                                  : props.onInstall(s.repo, s.skillId)
                            }
                          >
                            {busy ? (
                              <>
                                <Spinner className="h-3.5 w-3.5" /> 安装中…
                              </>
                            ) : (
                              label
                            )}
                          </Btn>
                        );
                      })()}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}

// —— 手动创建弹窗 ——

function CreateSkillDialog(props: {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  onCreate: (name: string, description: string) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  useEffect(() => {
    if (!props.open) {
      setName('');
      setDescription('');
    }
  }, [props.open]);
  const valid = name.trim().length >= 2;
  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title="手动创建 Skill"
      footer={
        <>
          <Btn onClick={props.onClose}>取消</Btn>
          <Btn
            kind="primary"
            disabled={props.busy || !valid}
            title={valid ? undefined : '名称至少 2 个字符（字母、数字、连字符、下划线）'}
            onClick={() => props.onCreate(name.trim(), description.trim())}
          >
            {props.busy ? '创建中…' : '创建'}
          </Btn>
        </>
      }
    >
      <Field label="名称" hint="即 SSOT 目录名（字母、数字、连字符、下划线）">
        <input data-testid="skill-create-name" className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：my-workflow" />
      </Field>
      <Field label="描述" hint="写入 SKILL.md 的 frontmatter，供 Agent 判断何时使用">
        <input
          data-testid="skill-create-description"
          className={inputCls}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="这个 Skill 做什么、什么时候用"
        />
      </Field>
      <p className="text-xs leading-relaxed text-slate-400">
        创建后 SSOT 目录里会有一份空白 SKILL.md，直接编辑它即可；启用状态按上方勾选应用到各 Agent。
      </p>
    </Dialog>
  );
}

// —— 本机 Skill 扫描弹窗：勾选未纳管项纳管进 SSOT（扫描只读，纳管只写 SSOT） ——

function LocalScanModal(props: {
  open: boolean;
  result: LocalSkillScanResult | null;
  scanning: boolean;
  selected: Set<string>;
  adopting: boolean;
  onToggle: (key: string) => void;
  onAdopt: () => void;
  onClose: () => void;
}) {
  const { result, scanning, selected, adopting } = props;
  const items = result?.items ?? [];
  if (!props.open) return null;
  const selectedCount = items.filter((it) => !it.adopted && selected.has(`${it.agent}|${it.path}`)).length;
  return (
    <Modal
      title="扫描本机 Skill"
      onClose={props.onClose}
      wide
      footer={
        <>
          <Btn onClick={props.onClose}>关闭</Btn>
          <Btn kind="primary" testId="skill-adopt-btn" disabled={adopting || selectedCount === 0} onClick={props.onAdopt}>
            {adopting ? <Spinner className="h-4 w-4" /> : `纳管所选（${selectedCount}）`}
          </Btn>
        </>
      }
    >
      <p className="mb-3 text-xs leading-relaxed text-slate-500">
        扫描各 Agent 本机 Skills 目录（严格只读）。纳管只写入 Beaver 的 SSOT，不会修改你的 Agent 目录；已纳管项不可重复纳管。
      </p>
      {scanning ? (
        <div className="flex items-center justify-center gap-2 py-6 text-sm text-slate-400">
          <Spinner className="h-4 w-4 text-brand-600" /> 正在扫描…
        </div>
      ) : items.length === 0 ? (
        <div className="py-6 text-center text-xs text-slate-400">未在本机 Agent 目录发现 Skill。</div>
      ) : (
        <div className="max-h-96 space-y-1.5 overflow-y-auto">
          {items.map((it) => {
            const key = `${it.agent}|${it.path}`;
            const checked = selected.has(key);
            return (
              <label
                key={key}
                data-testid={`skill-scan-item-${it.agent}-${it.name}`}
                className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 text-sm transition-colors ${
                  it.adopted ? 'border-slate-100 bg-slate-50/60' : checked ? 'border-brand-300 bg-brand-50/50' : 'border-slate-200 hover:bg-slate-50'
                }`}
              >
                <input
                  type="checkbox"
                  data-testid={`skill-scan-check-${it.agent}-${it.name}`}
                  checked={checked}
                  disabled={it.adopted}
                  onChange={() => props.onToggle(key)}
                  className="h-4 w-4"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate font-medium text-slate-800">{it.name}</span>
                    <Badge tone="gray">{SKILL_AGENT_LABEL[it.agent] ?? it.agent}</Badge>
                    {it.adopted && <Badge tone="green">已纳管</Badge>}
                  </span>
                  {it.description && <span className="block truncate text-xs text-slate-400">{it.description}</span>}
                  <span className="block truncate font-mono text-[11px] text-slate-400" title={it.path}>
                    {it.path}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      )}
      {result && result.errors.length > 0 && (
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
          {result.errors.map((e) => (
            <div key={e.agent}>
              {SKILL_AGENT_LABEL[e.agent] ?? e.agent}：{e.reason}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
