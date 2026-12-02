import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, sortAgents } from '../api';
import type { AgentInfo, GroupInfo, ServerDefDTO, SyncReport } from '../api';
import { Badge, Btn, Chip, ConfirmDialog, Field, Icon, Pager, inputCls, selectCls, useToast } from '../ui';
import { Dialog, Sheet, spring, transition } from '../motion';

/** 冲突处置的本地持久化键：离开页面再回来还在，同步成功后才清空 */
const RESOLUTIONS_KEY = 'beaver.sync.resolutions';

function loadResolutions(): Record<string, 'override' | 'skip'> {
  try {
    const raw = localStorage.getItem(RESOLUTIONS_KEY);
    return raw !== null ? (JSON.parse(raw) as Record<string, 'override' | 'skip'>) : {};
  } catch {
    return {};
  }
}

export function SyncPage() {
  const qc = useQueryClient();
  const toast = useToast();
  // 冲突处置：resolutionKey → override | skip（localStorage 持久化）
  const [resolutions, setResolutions] = useState<Record<string, 'override' | 'skip'>>(loadResolutions);
  const [report, setReport] = useState<{ report: SyncReport; dryRun: boolean } | null>(null);
  const [editing, setEditing] = useState<GroupInfo | 'new' | null>(null);
  const [removing, setRemoving] = useState<GroupInfo | null>(null);
  const [view, setView] = useState<'agent' | 'server'>('agent');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batch, setBatch] = useState<'mcp' | 'group' | 'unbind' | null>(null);
  const [page, setPage] = useState(0);
  const PAGE_SIZE = 12;

  useEffect(() => {
    try {
      localStorage.setItem(RESOLUTIONS_KEY, JSON.stringify(resolutions));
    } catch {
      /* 存不进去就留在内存 */
    }
  }, [resolutions]);

  const status = useQuery({
    queryKey: ['status'],
    queryFn: () => api.get<{ resyncPending: boolean }>('/api/status'),
    refetchInterval: 10_000,
  });
  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.get<{ servers: ServerDefDTO[] }>('/api/servers'),
  });
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.get<{ agents: AgentInfo[] }>('/api/agents'),
  });
  const groups = useQuery({
    queryKey: ['groups'],
    queryFn: () => api.get<{ groups: GroupInfo[] }>('/api/groups'),
  });

  const serverList = servers.data?.servers ?? [];
  const agentList = sortAgents(agents.data?.agents ?? []);
  const groupList = groups.data?.groups ?? [];
  const serverName = (id: string): string => serverList.find((s) => s.id === id)?.name ?? id;
  const groupName = (id: string): string => groupList.find((g) => g.id === id)?.name ?? id;
  const agentName = (type: string): string => agentList.find((a) => a.agentType === type)?.displayName ?? type;

  const invalidate = (): void => {
    void qc.invalidateQueries();
  };
  const wrap = (p: { onSuccess?: () => void } = {}) => ({
    onSuccess: (): void => {
      p.onSuccess?.();
      invalidate();
    },
    onError: (e: Error): void => toast.err(String(e.message)),
  });

  // —— 预览 / 同步：结果都在右侧抽屉里看 ——
  const sync = useMutation({
    mutationFn: (dryRun: boolean) => api.post<{ report: SyncReport }>('/api/sync', { dryRun, resolutions }),
    onSuccess: (res, dryRun) => {
      setReport({ report: res.report, dryRun });
      toast.ok(dryRun ? '预览完成（未落盘）' : '同步完成');
      if (!dryRun) {
        setResolutions({});
        void qc.invalidateQueries();
      }
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const saveGroup = useMutation({
    mutationFn: (g: { id?: string; name: string; serverIds: string[]; agentTypes: string[] }) =>
      g.id !== undefined ? api.patch(`/api/groups/${g.id}`, g) : api.post('/api/groups', g),
    onSuccess: () => {
      setEditing(null);
      toast.ok('分组已保存（点「同步到所有 Agent」落盘）');
      invalidate();
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });
  const deleteGroupMut = useMutation({
    mutationFn: (id: string) => api.del(`/api/groups/${id}`),
    onSuccess: () => {
      setRemoving(null);
      setEditing(null);
      toast.ok('分组已删除（各 Agent 在下次同步时收敛）');
      invalidate();
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });
  const groupServer = useMutation({
    mutationFn: ({ groupId, serverId, on }: { groupId: string; serverId: string; on: boolean }) =>
      on ? api.put(`/api/groups/${groupId}/servers/${serverId}`) : api.del(`/api/groups/${groupId}/servers/${serverId}`),
    ...wrap(),
  });
  const groupAgent = useMutation({
    mutationFn: ({ groupId, agentType, on }: { groupId: string; agentType: string; on: boolean }) =>
      on ? api.put(`/api/groups/${groupId}/agents/${agentType}`) : api.del(`/api/groups/${groupId}/agents/${agentType}`),
    ...wrap(),
  });
  const bind = useMutation({
    mutationFn: ({ agentType, serverId, on }: { agentType: string; serverId: string; on: boolean }) =>
      on ? api.put(`/api/bindings/${agentType}/${serverId}`) : api.del(`/api/bindings/${agentType}/${serverId}`),
    ...wrap(),
  });

  // —— 批量操作：对所选 agent 逐个调用（服务端幂等，重复安全） ——
  const [batchBusy, setBatchBusy] = useState(false);
  const runBatch = async (kind: 'mcp' | 'group' | 'unbind', targets: string[]): Promise<void> => {
    setBatchBusy(true);
    try {
      let n = 0;
      for (const agentType of selected) {
        if (kind === 'mcp') {
          for (const id of targets) {
            await api.put(`/api/bindings/${agentType}/${id}`);
            n++;
          }
        } else if (kind === 'group') {
          for (const gid of targets) {
            await api.put(`/api/groups/${gid}/agents/${agentType}`);
            n++;
          }
        } else {
          const a = agentList.find((x) => x.agentType === agentType);
          if (a === undefined) continue;
          for (const sid of a.directServerIds) {
            await api.del(`/api/bindings/${agentType}/${sid}`);
            n++;
          }
          for (const gid of a.groupIds) {
            await api.del(`/api/groups/${gid}/agents/${agentType}`);
            n++;
          }
        }
      }
      toast.ok(kind === 'unbind' ? `已清空 ${selected.size} 个 Agent 的分发（${n} 处）` : `已批量添加 ${n} 处分发`);
      setBatch(null);
      setSelected(new Set());
      invalidate();
    } catch (e) {
      toast.err(String((e as Error).message));
    } finally {
      setBatchBusy(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(agentList.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageAgents = agentList.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const selectedAgents = [...selected];
  const toggleSelect = (t: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });
  };

  return (
    <div>
      {/* 页头操作 + 待同步横幅 */}
      <div className="mb-4 flex justify-end gap-2">
        <Btn small testId="btn-dry-run" onClick={() => sync.mutate(true)}>
          {sync.isPending ? '处理中…' : '预览变更'}
        </Btn>
        <Btn small kind="primary" testId="btn-sync" disabled={sync.isPending} onClick={() => sync.mutate(false)}>
          同步到所有 Agent
        </Btn>
      </div>
      {status.data?.resyncPending === true && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
          <Icon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
          <span>令牌或访问设置已变更，已分发的网关配置需要重新同步——点上方「同步到所有 Agent」落盘。</span>
        </div>
      )}

      {/* 分组：一行芯片，点芯片进编辑弹窗 */}
      <div className="mb-4 rounded-xl border border-slate-200/80 bg-white p-4 shadow-card">
        <div className="flex flex-wrap items-center gap-1.5">
          <h2 className="mr-1 text-base font-semibold tracking-tight text-slate-900">分组</h2>
          {groupList.map((g) => (
            <button
              key={g.id}
              type="button"
              data-testid={`group-card-${g.id}`}
              onClick={() => setEditing(g)}
              className="inline-flex h-7 items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-600 transition-colors hover:border-brand-300 hover:text-brand-700"
            >
              {g.name}
              <span className="tabular-nums opacity-60">
                {g.serverIds.length} MCP Server · {g.agentTypes.length} Agent
              </span>
            </button>
          ))}
          <button
            type="button"
            data-testid="btn-add-group"
            onClick={() => setEditing('new')}
            className="inline-flex h-7 items-center gap-1 rounded-full border border-dashed border-slate-300 px-3 text-xs font-medium text-slate-500 transition-colors hover:border-brand-400 hover:text-brand-600"
          >
            ＋ 新建分组
          </button>
          {groupList.length === 0 && <span className="text-xs text-slate-400">还没有分组——分组就是一批 MCP Server 的标签，方便整组配到 Agent。</span>}
        </div>
      </div>

      {/* 分发明细：页面主体 */}
      <div className="overflow-hidden rounded-xl border border-slate-200/80 bg-white shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
          <div className="flex items-center gap-3">
            <h2 className="text-base font-semibold tracking-tight text-slate-900">分发明细</h2>
            <div className="flex gap-1 rounded-lg bg-slate-100 p-1">
              {(['agent', 'server'] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  data-testid={`sync-view-${v}`}
                  onClick={() => {
                    setView(v);
                    setSelected(new Set());
                  }}
                  className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                    view === v ? 'bg-white text-brand-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  {v === 'agent' ? '按 Agent' : '按 Server'}
                </button>
              ))}
            </div>
          </div>
          <span className="text-xs text-slate-400">有效分发 = 所属分组的 MCP Server + 直连添加的 MCP Server</span>
        </div>

        {view === 'agent' && selected.size > 0 && (
          <div className="flex flex-wrap items-center gap-3 border-b border-slate-100 bg-brand-50/60 px-4 py-2.5 text-sm">
            <span className="font-semibold text-brand-800">已选 {selected.size} 个 Agent</span>
            <button type="button" onClick={() => setBatch('mcp')} className="text-xs font-medium text-brand-700 hover:underline">
              添加 MCP Server
            </button>
            <button type="button" onClick={() => setBatch('group')} className="text-xs font-medium text-brand-700 hover:underline">
              加入分组
            </button>
            <button type="button" onClick={() => setBatch('unbind')} className="text-xs font-medium text-rose-600 hover:underline">
              取消分发
            </button>
            <button type="button" onClick={() => setSelected(new Set())} className="ml-auto text-xs text-slate-400 hover:text-slate-600">
              取消
            </button>
          </div>
        )}

        {view === 'agent' ? (
          <>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs font-medium text-slate-400">
                  <th className="w-10 px-4 py-2.5" />
                  <th className="px-2 py-2.5 font-medium">Agent</th>
                  <th className="w-[28%] px-3 py-2.5 font-medium">分组</th>
                  <th className="px-3 py-2.5 font-medium">直连（点 × 移除）</th>
                  <th className="w-20 px-3 py-2.5 font-medium">共</th>
                </tr>
              </thead>
              <tbody>
                {pageAgents.map((a) => (
                  <tr key={a.agentType} data-testid={`sync-agent-${a.agentType}`} className="border-b border-slate-100 transition-colors last:border-b-0 hover:bg-slate-50/60">
                    <td className="px-4 py-3">
                      <input type="checkbox" className="h-4 w-4" checked={selected.has(a.agentType)} onChange={() => toggleSelect(a.agentType)} />
                    </td>
                    <td className="whitespace-nowrap px-2 py-3">
                      <span className="font-medium text-slate-700">{a.displayName}</span>
                      {!a.detected && (
                        <span title="未发现配置文件" className="ml-1.5">
                          <Badge tone="gray">未发现</Badge>
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-3">
                      <ChipRow>
                        {a.groupIds.map((gid) => (
                          <Chip key={gid} tone="blue" onRemove={() => groupAgent.mutate({ groupId: gid, agentType: a.agentType, on: false })}>
                            {groupName(gid)}
                          </Chip>
                        ))}
                        {a.groupIds.length === 0 && <Muted>无</Muted>}
                      </ChipRow>
                    </td>
                    <td className="px-3 py-3">
                      <ChipRow>
                        {a.directServerIds.map((sid) => (
                          <Chip key={sid} onRemove={() => bind.mutate({ agentType: a.agentType, serverId: sid, on: false })}>
                            {serverName(sid)}
                          </Chip>
                        ))}
                        {serverList.length > 0 && (
                          <AgentAddMenu
                            label="＋"
                            options={serverList
                              .filter((s) => !a.directServerIds.includes(s.id))
                              .map((s) => ({ value: s.id, label: s.name, hint: s.transport }))}
                            onPick={(sid) => bind.mutate({ agentType: a.agentType, serverId: sid, on: true })}
                          />
                        )}
                        {a.directServerIds.length === 0 && serverList.length === 0 && <Muted>无</Muted>}
                      </ChipRow>
                    </td>
                    <td className="px-3 py-3 tabular-nums text-slate-600">共 {a.boundServerIds.length} 个</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex justify-end border-t border-slate-100 px-4 py-2.5">
              <Pager page={safePage} totalPages={totalPages} onPage={setPage} />
            </div>
          </>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-xs font-medium text-slate-400">
                <th className="px-4 py-2.5 font-medium">Server</th>
                <th className="px-3 py-2.5 font-medium">分发到 Agent（点 × 移除）</th>
                <th className="w-20 px-3 py-2.5 font-medium">共</th>
              </tr>
            </thead>
            <tbody>
              {serverList.map((s) => {
                const bound = agentList.filter((a) => a.boundServerIds.includes(s.id));
                return (
                  <tr key={s.id} className="border-b border-slate-100 transition-colors last:border-b-0 hover:bg-slate-50/60">
                    <td className="px-4 py-3 font-medium text-slate-700">{s.name}</td>
                    <td className="px-3 py-3">
                      <ChipRow>
                        {bound.map((a) => (
                          <Chip key={a.agentType} onRemove={() => bind.mutate({ agentType: a.agentType, serverId: s.id, on: false })}>
                            {a.displayName}
                          </Chip>
                        ))}
                        <AgentAddMenu
                          label="＋"
                          options={agentList
                            .filter((a) => !a.boundServerIds.includes(s.id))
                            .map((a) => ({ value: a.agentType, label: a.displayName, hint: a.detected ? undefined : '未发现' }))}
                          onPick={(agentType) => bind.mutate({ agentType, serverId: s.id, on: true })}
                        />
                        {bound.length === 0 && <Muted>未分发</Muted>}
                      </ChipRow>
                    </td>
                    <td className="px-3 py-3 tabular-nums text-slate-600">共 {bound.length} 个</td>
                  </tr>
                );
              })}
              {serverList.length === 0 && (
                <tr>
                  <td colSpan={3} className="px-4 py-8 text-center text-sm text-slate-400">
                    还没有 MCP Server——到「MCP 管理」添加。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      {editing !== null && (
        <GroupEditDialog
          group={editing === 'new' ? null : editing}
          saving={saveGroup.isPending}
          servers={serverList}
          agents={agentList}
          onSave={(g) => saveGroup.mutate(g)}
          onDelete={(g) => setRemoving(g)}
          onClose={() => setEditing(null)}
        />
      )}
      {removing !== null && (
        <ConfirmDialog
          title="删除分组"
          message={`确定删除分组「${removing.name}」？组内 ${removing.serverIds.length} 个 MCP 不会被删除；已写入 agent 的配置会在下次同步时收敛清理。`}
          onConfirm={() => deleteGroupMut.mutate(removing.id)}
          onCancel={() => setRemoving(null)}
        />
      )}

      {/* 批量操作弹窗 */}
      {(batch === 'mcp' || batch === 'group') && (
        <BatchDialog
          kind={batch}
          busy={batchBusy}
          servers={serverList}
          groups={groupList}
          onClose={() => setBatch(null)}
          onConfirm={(targets) => void runBatch(batch, targets)}
        />
      )}
      {batch === 'unbind' && (
        <ConfirmDialog
          title="取消分发"
          message={`将移除所选 ${selected.size} 个 Agent 的全部分发（直连 MCP Server 与分组关联）。确认？`}
          confirmText="取消分发"
          onConfirm={() => {
            setBatch(null);
            void runBatch('unbind', []);
          }}
          onCancel={() => setBatch(null)}
        />
      )}

      {/* 预览 / 同步结果抽屉 */}
      <ReportSheet
        data={report}
        resolutions={resolutions}
        onResolve={(k, v) => setResolutions((m) => ({ ...m, [k]: v }))}
        syncing={sync.isPending}
        onApply={() => sync.mutate(false)}
        onClose={() => setReport(null)}
        agentName={agentName}
        serverName={serverName}
      />
    </div>
  );
}

function ChipRow({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-wrap items-center gap-1">{children}</div>;
}

function Muted({ children }: { children: ReactNode }) {
  return <span className="text-xs text-slate-300">{children}</span>;
}

/** 行内「＋」弹出选择器（向下弹，复用 ui 的交互形态） */
export function AgentAddMenu(props: {
  label: string;
  options: Array<{ value: string; label: string; hint?: string }>;
  onPick: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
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
  const kw = q.trim().toLowerCase();
  const filtered = kw === '' ? props.options : props.options.filter((o) => o.label.toLowerCase().includes(kw));
  return (
    <div ref={root} className="relative">
      <button
        type="button"
        onClick={() => {
          setOpen((v) => !v);
          setQ('');
        }}
        className="inline-flex h-6 items-center rounded-full border border-dashed border-slate-300 px-2 text-xs text-slate-400 transition-colors hover:border-brand-400 hover:text-brand-600"
        aria-label={props.label}
      >
        ＋
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, scale: 0.92 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95, transition: transition.menu }}
            transition={spring.pop}
            style={{ transformOrigin: 'top left' }}
            className="absolute left-0 top-full z-30 mt-1 flex w-56 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-pop"
          >
            <input
              autoFocus
              className="w-full border-b border-slate-100 px-3 py-2 text-sm text-slate-800 outline-none placeholder:text-slate-400"
              placeholder="输入筛选…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            <div className="max-h-56 overflow-y-auto py-1">
              {filtered.length === 0 ? (
                <p className="px-3 py-2 text-xs text-slate-400">没有匹配项</p>
              ) : (
                filtered.map((o) => (
                  <button
                    key={o.value}
                    onClick={() => {
                      props.onPick(o.value);
                      setOpen(false);
                    }}
                    className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm text-slate-700 transition-colors hover:bg-brand-50 hover:text-brand-700"
                  >
                    <span className="min-w-0 truncate">{o.label}</span>
                    {o.hint !== undefined && <span className="shrink-0 text-xs text-slate-400">{o.hint}</span>}
                  </button>
                ))
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// —— 分组编辑弹窗（新建共用，空白开始） ——

function GroupEditDialog(props: {
  group: GroupInfo | null;
  saving: boolean;
  servers: ServerDefDTO[];
  agents: AgentInfo[];
  onSave: (g: { id?: string; name: string; serverIds: string[]; agentTypes: string[] }) => void;
  onDelete: (g: GroupInfo) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(props.group?.name ?? '');
  const [serverIds, setServerIds] = useState<string[]>(props.group?.serverIds ?? []);
  const [agentTypes, setAgentTypes] = useState<string[]>(props.group?.agentTypes ?? []);
  const toggle = (list: string[], v: string, set: (l: string[]) => void): void => {
    set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  };
  return (
    <Dialog
      open
      onClose={props.onClose}
      wide
      title={props.group !== null ? `编辑分组：${props.group.name}` : '新建分组'}
      footer={
        <>
          {props.group !== null ? (
            <button
              type="button"
              onClick={() => props.onDelete(props.group!)}
              className="text-sm font-medium text-rose-600 transition-colors hover:text-rose-700"
            >
              删除分组
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Btn onClick={props.onClose}>取消</Btn>
            <Btn
              kind="primary"
              testId="group-save"
              disabled={props.saving || name.trim() === ''}
              onClick={() => props.onSave({ id: props.group?.id, name: name.trim(), serverIds, agentTypes })}
            >
              保存
            </Btn>
          </div>
        </>
      }
    >
      <Field label="分组名">
        <input data-testid="group-name" className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：常用工具" />
      </Field>
      <Field label={`包含的 MCP（${serverIds.length} 个）`}>
        <div className="max-h-48 space-y-0.5 overflow-y-auto rounded-lg border border-slate-200 p-2">
          {props.servers.length === 0 && <p className="px-1 py-0.5 text-xs text-slate-400">注册表为空，先到「MCP 管理」添加。</p>}
          {props.servers.map((s) => (
            <label key={s.id} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm transition-colors hover:bg-slate-50">
              <input
                type="checkbox"
                className="h-4 w-4"
                data-testid={`group-server-${s.id}`}
                checked={serverIds.includes(s.id)}
                onChange={() => toggle(serverIds, s.id, setServerIds)}
              />
              <span className="font-medium text-slate-700">{s.name}</span>
              <span className="font-mono text-xs text-slate-400">{s.id}</span>
            </label>
          ))}
        </div>
      </Field>
      <Field label={`关联的 agent（${agentTypes.length} 个）`} hint="关联后该 Agent 即分发组内全部 MCP Server">
        <div className="grid max-h-48 grid-cols-2 gap-x-4 space-y-0.5 overflow-y-auto rounded-lg border border-slate-200 p-2">
          {props.agents.map((a) => (
            <label key={a.agentType} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm transition-colors hover:bg-slate-50">
              <input
                type="checkbox"
                className="h-4 w-4"
                data-testid={`group-agent-${a.agentType}`}
                checked={agentTypes.includes(a.agentType)}
                onChange={() => toggle(agentTypes, a.agentType, setAgentTypes)}
              />
              <span className="font-medium text-slate-700">{a.displayName}</span>
              {!a.detected && <span className="text-xs text-slate-300">未发现</span>}
            </label>
          ))}
        </div>
      </Field>
    </Dialog>
  );
}

// —— 批量操作弹窗：勾选 MCP 或分组，应用到所选 agent ——

function BatchDialog(props: {
  kind: 'mcp' | 'group';
  busy: boolean;
  servers: ServerDefDTO[];
  groups: GroupInfo[];
  onClose: () => void;
  onConfirm: (targets: string[]) => void;
}) {
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const items = props.kind === 'mcp' ? props.servers.map((s) => ({ id: s.id, label: s.name, hint: s.transport })) : props.groups.map((g) => ({ id: g.id, label: g.name, hint: `${g.serverIds.length} MCP` }));
  const toggle = (id: string): void => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  return (
    <Dialog
      open
      onClose={props.onClose}
      title={props.kind === 'mcp' ? '给所选 Agent 添加 MCP Server' : '把所选 Agent 加入分组'}
      footer={
        <>
          <Btn onClick={props.onClose}>取消</Btn>
          <Btn kind="primary" disabled={props.busy || checked.size === 0} onClick={() => props.onConfirm([...checked])}>
            {props.busy ? '处理中…' : `应用（${checked.size}）`}
          </Btn>
        </>
      }
    >
      <div className="space-y-0.5">
        {items.map((it) => (
          <label key={it.id} className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-sm transition-colors hover:bg-slate-50">
            <input type="checkbox" className="h-4 w-4" checked={checked.has(it.id)} onChange={() => toggle(it.id)} />
            <span className="font-medium text-slate-700">{it.label}</span>
            <span className="ml-auto text-xs text-slate-400">{it.hint}</span>
          </label>
        ))}
        {items.length === 0 && (
            <p className="py-6 text-center text-sm text-slate-400">{props.kind === 'mcp' ? '还没有 MCP Server。' : '还没有分组——先在上面新建一个。'}</p>
        )}
      </div>
    </Dialog>
  );
}

// —— 变更预览 / 同步结果抽屉 ——

function ReportSheet(props: {
  data: { report: SyncReport; dryRun: boolean } | null;
  resolutions: Record<string, 'override' | 'skip'>;
  onResolve: (key: string, v: 'override' | 'skip') => void;
  syncing: boolean;
  onApply: () => void;
  onClose: () => void;
  agentName: (type: string) => string;
  serverName: (id: string) => string;
}) {
  const { data } = props;
  return (
    <Sheet
      open={data !== null}
      onClose={props.onClose}
      title={data?.dryRun === true ? '变更预览' : '同步结果'}
      subtitle={data?.dryRun === true ? '未落盘——下面是正式同步会发生的改动' : undefined}
      footer={
        <>
          <span />
          <div className="flex gap-2">
            <Btn onClick={props.onClose}>关闭</Btn>
            {data?.dryRun === true && (
              <Btn kind="primary" testId="report-apply" disabled={props.syncing} onClick={props.onApply}>
                {props.syncing ? '同步中…' : '应用并同步'}
              </Btn>
            )}
          </div>
        </>
      }
    >
      {data === null
        ? null
        : data.report.perAgent.map((a) => {
            const changes = a.changes.filter((c) => c.action !== 'none');
            if (changes.length === 0 && a.conflicts.length === 0 && a.unsupported.length === 0) return null;
            return (
              <div key={a.agentType} data-testid={`report-${a.agentType}`} className="mb-5 last:mb-0">
                <h3 className="mb-1.5 text-sm font-semibold text-slate-800">
                  {props.agentName(a.agentType)}
                  <span className="ml-1.5 font-mono text-xs font-normal text-slate-400">{a.agentType}</span>
                </h3>
                <ul className="space-y-1.5 text-sm">
                  {changes.map((c) => (
                    <li key={c.key} className="flex items-center gap-1.5 text-slate-600">
                      <Badge tone={c.action === 'remove' ? 'red' : 'green'}>{c.action}</Badge>
                      <span className="font-mono text-xs">{c.key}</span>
                    </li>
                  ))}
                  {a.unsupported.map((u) => (
                    <li key={u.serverId} className="flex items-start gap-1.5 text-amber-600">
                      <Icon name="alert" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        {props.serverName(u.serverId)}: {u.reason}
                      </span>
                    </li>
                  ))}
                  {a.conflicts.map((c) => (
                    <li key={c.resolutionKey} data-testid={`conflict-${c.key}`} className="flex flex-wrap items-center gap-2 text-rose-600">
                      <Icon name="alert" className="h-3.5 w-3.5 shrink-0" />
                      冲突 {props.serverName(c.serverId ?? c.key)}（检测到手工修改）
                      <select
                        className={selectCls}
                        value={props.resolutions[c.resolutionKey] ?? 'skip'}
                        onChange={(e) => props.onResolve(c.resolutionKey, e.target.value as 'override' | 'skip')}
                      >
                        <option value="skip">保留我的修改（跳过）</option>
                        <option value="override">用注册表覆盖</option>
                      </select>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
    </Sheet>
  );
}
