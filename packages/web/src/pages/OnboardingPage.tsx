import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import type { AgentInfo, ImportGroup, SyncReport } from '../api';
import { Badge, BrandMark, Btn, Card, Chip, Field, Icon, Spinner, useToast } from '../ui';
import { ImportConfigModal } from '../components/MigrationModals';

// —— 首启向导（M4，2026-11-30 评审定稿）：
// 探测 → 导入 → 分发（第 3 步先选 Agent、选写入方式，原来只能对全部 Agent 全量同步，
// 且刚导入的 MCP Server 没有绑定任何 Agent，「立即同步」写不进任何配置——sync.go:175）；
// 立即同步 / 以后再同步都进入完成页，给出已分发结论与下一步入口。
// 「跳过，直接进面板」全程可见，不绑架老手；每步底部固定安全说明（写前自动备份、可一键恢复）。 —— //

const STEPS = ['探测', '导入', '分发'] as const;

export function OnboardingPage({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState(0);
  const [importedCount, setImportedCount] = useState<number | null>(null);
  const [done, setDone] = useState(false);
  const [migrateOpen, setMigrateOpen] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();

  const finish = useMutation({
    mutationFn: () => api.patch('/api/settings', { hasOnboarded: true }),
    onSuccess: () => {
      void qc.invalidateQueries();
      onDone();
    },
  });

  if (done) return <DonePanel onEnter={() => finish.mutate()} finishing={finish.isPending} />;

  return (
    <div className="flex min-h-screen items-start justify-center bg-slate-100 p-6">
      <div className="w-full max-w-3xl">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-b from-[#1E1E20] to-[#09090A] ring-1 ring-inset ring-white/10 shadow-md">
            <BrandMark className="h-7 w-7 text-white" />
          </div>
          <div>
            <h1 className="font-display text-lg font-medium tracking-tight text-slate-900">欢迎使用 Beaver</h1>
            <p className="text-xs text-slate-400">三步接入本机已有的 Agent 与 MCP Server</p>
          </div>
        </div>

        <ol className="mb-4 flex items-center gap-2 text-xs">
          {STEPS.map((label, i) => (
            <li key={label} className="flex items-center gap-2">
              <span
                className={`flex h-6 w-6 items-center justify-center rounded-full font-medium ${
                  i < step
                    ? 'bg-brand-500 text-white'
                    : i === step
                      ? 'bg-brand-100 font-semibold text-brand-700 ring-1 ring-brand-400'
                      : 'bg-slate-200 text-slate-400'
                }`}
              >
                {i + 1}
              </span>
              <span className={i === step ? 'font-medium text-slate-800' : 'text-slate-400'}>{label}</span>
              {i < STEPS.length - 1 && <span className="mx-1 h-px w-8 bg-slate-300" />}
            </li>
          ))}
        </ol>

        {step === 0 && (
          <>
            <Card className="mb-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-slate-900">从另一台电脑迁移配置</div>
                  <div className="mt-0.5 text-xs text-slate-500">导入 .beaver.zip 完整配置包</div>
                </div>
                <Btn
                  kind="primary"
                  testId="wizard-migrate-import"
                  className="h-9!"
                  onClick={() => setMigrateOpen(true)}
                >
                  <Icon name="upload" className="h-4 w-4" />
                  导入配置包…
                </Btn>
              </div>
            </Card>
            <StepDetect onNext={() => setStep(1)} />
          </>
        )}
        {step === 1 && (
          <StepImport
            onNext={(n) => {
              setImportedCount(n);
              setStep(2);
            }}
          />
        )}
        {step === 2 && <StepSync importedCount={importedCount} onFinish={() => setDone(true)} />}

        <ImportConfigModal
          open={migrateOpen}
          onClose={() => setMigrateOpen(false)}
          onImported={() => setDone(true)}
        />

        {!done && (
          <div className="mt-4 flex items-center justify-between">
            <p className="text-xs leading-relaxed text-slate-400">
              写入 Agent 配置前自动滚动备份；改坏了随时在「设置 → 恢复备份」一键回滚。
            </p>
            <button
              data-testid="wizard-skip"
              className="shrink-0 text-xs text-slate-400 underline-offset-2 hover:text-slate-600 hover:underline"
              onClick={() => finish.mutate()}
            >
              跳过，直接进面板
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// —— 第 1 步：探测 ——//

function StepDetect({ onNext }: { onNext: () => void }) {
  const toast = useToast();
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.get<{ agents: AgentInfo[] }>('/api/agents?refresh=1'),
  });
  const rerun = useMutation({
    mutationFn: () => agents.refetch(),
    onSuccess: (res) => {
      const list = res.data?.agents ?? [];
      toast.ok(`探测完成：${list.filter((a) => a.detected).length} 个已安装`);
    },
  });
  const list = agents.data?.agents ?? [];
  const detected = list.filter((a) => a.detected);
  return (
    <Card title="本机 Agent 探测" subtitle="候选配置文件存在即视为已安装；没有也没关系，后续可随时安装">
      {agents.isLoading ? (
        <div className="flex items-center gap-2 py-6 text-sm text-slate-500">
          <Spinner /> 探测中…
        </div>
      ) : (
        <>
          <div className="mb-3 text-sm text-slate-600">
            发现 <span className="font-semibold text-brand-600">{detected.length}</span> / {list.length} 个 Agent
            {detected.length > 0 && <>：{detected.map((a) => a.displayName).join('、')}</>}
          </div>
          <div className="grid max-h-56 grid-cols-2 gap-2 overflow-y-auto md:grid-cols-3">
            {list.map((a) => (
              <div key={a.agentType} className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-sm">
                <span className="truncate text-slate-700">{a.displayName}</span>
                {a.detected ? <Badge tone="green">已安装</Badge> : <Badge tone="gray">未发现</Badge>}
              </div>
            ))}
          </div>
          <div className="mt-4 flex justify-between">
            <Btn onClick={() => rerun.mutate()}>重新探测</Btn>
            <Btn kind="primary" testId="wizard-next-1" onClick={onNext}>
              下一步：导入现有 MCP Server
            </Btn>
          </div>
        </>
      )}
    </Card>
  );
}

// —— 第 2 步：导入 ——//

function StepImport({ onNext }: { onNext: (imported: number) => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const imports = useQuery({
    queryKey: ['import-preview'],
    queryFn: () => api.get<{ groups: ImportGroup[] }>('/api/import/preview'),
  });
  const doImport = useMutation({
    mutationFn: (fingerprints: string[]) => api.post<{ added: unknown[] }>('/api/import', { fingerprints }),
    onSuccess: (res) => {
      toast.ok(`已导入 ${res.added.length} 个 MCP Server`);
      void qc.invalidateQueries();
      onNext(res.added.length);
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });
  const pending = (imports.data?.groups ?? []).filter((g) => !g.alreadyImported);
  const checked = pending.filter((g) => selected[g.fingerprint] !== false);
  return (
    <Card title="导入现有 MCP Server" subtitle="从已检测到的 Agent 配置中读取；跨 Agent 同一 MCP Server 自动按指纹去重">
      {imports.isLoading ? (
        <div className="flex items-center gap-2 py-6 text-sm text-slate-500">
          <Spinner /> 读取中…
        </div>
      ) : pending.length === 0 ? (
        <p className="py-4 text-sm text-slate-500">
          没有发现可导入的 MCP Server。没关系，之后可在「MCP 管理 → MCP 发现」收录。
        </p>
      ) : (
        <div className="max-h-64 space-y-1.5 overflow-y-auto">
          {pending.map((g) => {
            const checkedItem = selected[g.fingerprint] !== false;
            return (
              <label
                key={g.fingerprint}
                className="flex cursor-pointer items-center gap-3 rounded-lg border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50"
              >
                <input
                  type="checkbox"
                  checked={checkedItem}
                  onChange={(e) => setSelected((m) => ({ ...m, [g.fingerprint]: e.target.checked }))}
                  className="h-4 w-4"
                />
                <span className="flex-1 truncate font-medium text-slate-700">{g.suggested.name}</span>
                <span className="text-xs text-slate-400">
                  来自 {g.candidates.map((c) => c.agentType).join('、')}（{g.candidates.length} 处）
                </span>
              </label>
            );
          })}
        </div>
      )}
      <div className="mt-4 flex justify-between">
        <Btn onClick={() => onNext(0)}>跳过导入</Btn>
        <Btn
          kind="primary"
          testId="wizard-import"
          disabled={pending.length === 0 || checked.length === 0 || doImport.isPending}
          onClick={() => doImport.mutate(checked.map((g) => g.fingerprint))}
        >
          导入选中的 {checked.length} 个
        </Btn>
      </div>
    </Card>
  );
}

// —— 第 3 步：分发（选 Agent → 选写入方式 → 预览写入数 → 同步） ——//

function StepSync({ importedCount, onFinish }: { importedCount: number | null; onFinish: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [mode, setMode] = useState<'direct' | 'gateway'>('direct');
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<SyncReport | null>(null);

  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.get<{ servers: { id: string; enabled: boolean }[] }>('/api/servers'),
  });
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.get<{ agents: AgentInfo[] }>('/api/agents'),
  });
  const serverIds = useMemo(
    () => (servers.data?.servers ?? []).filter((s) => s.enabled).map((s) => s.id),
    [servers.data],
  );
  const agentList = agents.data?.agents ?? [];
  // 默认全选已发现的 Agent
  const checkedAgents = agentList.filter((a) => a.detected && selected[a.agentType] !== false);

  const sync = useMutation({
    mutationFn: (p: { dryRun: boolean }) => api.post<{ report: SyncReport }>('/api/sync', { dryRun: p.dryRun }),
    onSuccess: (res, dryRun) => {
      if (dryRun) {
        // 预览（未落盘）：留在本步展示改动清单
        setReport(res.report);
        toast.ok('预览完成（未落盘）');
        void qc.invalidateQueries();
        return;
      }
      toast.ok('同步完成');
      void qc.invalidateQueries();
      onFinish();
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  // 应用所选：直连 = 逐对建绑定；网关 = 把全量网关端点配置到所选 Agent
  const applySelection = async (): Promise<void> => {
    setBusy(true);
    try {
      for (const a of checkedAgents) {
        if (mode === 'direct') {
          for (const id of serverIds) {
            await api.put(`/api/bindings/${a.agentType}/${id}`);
          }
        } else {
          await api.put(`/api/gateway/full/agents/${a.agentType}`);
        }
      }
      void qc.invalidateQueries();
    } catch (e) {
      toast.err(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const writeCount = checkedAgents.length * (mode === 'direct' ? serverIds.length : 1);

  return (
    <Card title="分发到各 Agent" subtitle={importedCount !== null && importedCount > 0 ? `已导入 ${importedCount} 个 MCP Server` : '注册表为空也没关系，之后可在「MCP 管理」添加'}>
      <Field label="选择 Agent" hint="勾选要写入配置的 Agent；之后随时可在「Agent 分发」页调整">
        <div className="grid max-h-48 grid-cols-2 gap-x-4 gap-y-0.5 overflow-y-auto rounded-lg border border-slate-200 p-2">
          {agentList.map((a) => (
            <label key={a.agentType} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm transition-colors hover:bg-slate-50">
              <input
                type="checkbox"
                data-testid={`wizard-agent-${a.agentType}`}
                className="h-4 w-4"
                checked={a.detected && selected[a.agentType] !== false}
                disabled={!a.detected}
                onChange={(e) => setSelected((m) => ({ ...m, [a.agentType]: e.target.checked }))}
              />
              <span className="font-medium text-slate-700">{a.displayName}</span>
              {!a.detected && <span className="text-xs text-slate-300">未发现</span>}
            </label>
          ))}
        </div>
      </Field>
      <Field label="写入方式" hint="直连 = 每个 Agent 写入完整 MCP Server 列表；网关 = Agent 只见一个聚合端点。之后可在「聚合网关」「Agent 分发」页调整">
        <div className="space-y-1.5">
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm transition-colors hover:bg-slate-50">
            <input type="radio" name="wizard-mode" checked={mode === 'direct'} onChange={() => setMode('direct')} className="h-4 w-4" />
            <span className="font-medium text-slate-700">直连</span>
            <span className="text-xs text-slate-400">每个 Agent 写入完整 MCP Server 列表</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm transition-colors hover:bg-slate-50">
            <input type="radio" name="wizard-mode" checked={mode === 'gateway'} onChange={() => setMode('gateway')} className="h-4 w-4" />
            <span className="font-medium text-slate-700">网关</span>
            <span className="text-xs text-slate-400">Agent 只见一个聚合端点</span>
          </label>
        </div>
      </Field>
      <div className="mb-4 rounded-lg bg-slate-50 p-3 text-sm">
        <div className="font-semibold text-slate-800">
          预览：{serverIds.length} 个 MCP Server × {checkedAgents.length} 个 Agent = {writeCount} 处写入
        </div>
        <div className="mt-0.5 text-xs text-slate-400">
          {checkedAgents.map((a) => `${a.displayName} +${mode === 'direct' ? serverIds.length : 1}`).join(' · ') || '未选择 Agent'}
        </div>
      </div>
      {report !== null && (
        <div className="mb-4 max-h-40 overflow-y-auto rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
          {(() => {
            const changes = report.perAgent.flatMap((a) => a.changes.filter((c) => c.action !== 'none').map((c) => `${c.action} ${c.key}`));
            if (changes.length === 0) return <p className="text-slate-400">（无待变更项）</p>;
            return changes.map((line, i) => (
              <div key={i} className="font-mono">
                {line}
              </div>
            ));
          })()}
          <p className="mt-1 text-slate-400">以上为预览（未落盘）；点「立即同步」生效。</p>
        </div>
      )}
      <div className="flex justify-between">
        <Btn testId="wizard-dry-run" disabled={busy || sync.isPending || checkedAgents.length === 0} onClick={() => void (async () => { await applySelection(); sync.mutate({ dryRun: true }); })()}>
          预览变更
        </Btn>
        <div className="flex gap-2">
          <Btn
            testId="wizard-skip"
            disabled={busy || sync.isPending}
            onClick={() => void (async () => { await applySelection(); onFinish(); })()}
          >
            以后再同步
          </Btn>
          <Btn
            kind="primary"
            testId="wizard-sync"
            disabled={busy || sync.isPending || checkedAgents.length === 0 || serverIds.length === 0}
            onClick={() => void (async () => { await applySelection(); sync.mutate({ dryRun: false }); })()}
          >
            {busy || sync.isPending ? '处理中…' : '立即同步'}
          </Btn>
        </div>
      </div>
    </Card>
  );
}

// —— 完成页：立即同步 / 以后再同步都到这里 ——

function DonePanel({ onEnter, finishing }: { onEnter: () => void; finishing: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.get<{ servers: { id: string }[] }>('/api/servers'),
  });
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.get<{ agents: AgentInfo[] }>('/api/agents'),
  });
  const serverList = servers.data?.servers ?? [];
  const serverCount = serverList.length;
  const agentList = agents.data?.agents ?? [];
  const boundAgents = agentList.filter((a) => a.boundServerIds.length > 0);
  const boundIds = new Set(boundAgents.flatMap((a) => a.boundServerIds));
  const undistributed = serverList.filter((s) => !boundIds.has(s.id)).length;
  const distributed = serverCount > 0 && boundAgents.length > 0;

  const next = [
    { label: '添加 MCP Server', desc: '九源发现 + 从 Agent 导入', tab: 'servers' as const },
    { label: '开通聚合网关', desc: '一个端点，用全部工具', tab: 'gateway' as const },
    { label: '安装 Skill', desc: 'clawhub / skills.sh / GitHub', tab: 'skills' as const },
  ];
  const jump = (tab: 'servers' | 'gateway' | 'skills'): void => {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', tab);
    window.history.replaceState(null, '', url);
    onEnter();
  };
  return (
    <div className="flex min-h-screen items-start justify-center bg-slate-100 p-6">
      <div className="w-full max-w-3xl">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-b from-[#1E1E20] to-[#09090A] ring-1 ring-inset ring-white/10 shadow-md">
            <BrandMark className="h-7 w-7 text-white" />
          </div>
          <div>
            <h1 className="font-display text-lg font-medium tracking-tight text-slate-900">接入完成</h1>
            <p className="text-xs text-slate-400">「立即同步」和「以后再同步」都会到这里</p>
          </div>
        </div>
        <div className="rounded-xl border border-slate-200/80 bg-white p-5 shadow-card">
          <table className="w-full text-sm">
            <tbody>
              <tr className="border-b border-slate-100">
                <td className="py-3 pr-3">
                  <Badge tone="green">已分发</Badge>
                </td>
                <td className="py-3 text-slate-600">
                  {serverCount} 个 MCP Server 已配置到 {boundAgents.length} 个 Agent
                </td>
                <td className="py-3 text-right text-xs text-slate-400">
                  {boundAgents.map((a) => a.displayName).join('、') || '尚未分发——到「Agent 分发」页点「同步到所有 Agent」'}
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-3">
                  <Chip>未分发</Chip>
                </td>
                <td className="py-3 text-slate-600">{undistributed} 个 MCP Server 还没分发给任何 Agent</td>
                <td className="py-3 text-right text-xs text-slate-400">到「Agent 分发」页勾选 Agent</td>
              </tr>
            </tbody>
          </table>
          <h2 className="mb-2 mt-4 text-sm font-semibold text-slate-800">接下来</h2>
          <div className="grid grid-cols-3 gap-2">
            {next.map((n) => (
              <button
                key={n.label}
                type="button"
                onClick={() => jump(n.tab)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-3 text-left transition-[transform,border-color,box-shadow] duration-200 hover:-translate-y-0.5 hover:border-brand-300 hover:shadow-card-hover"
              >
                <div className="text-sm font-semibold text-slate-800">{n.label}</div>
                <div className="mt-0.5 text-xs leading-relaxed text-slate-400">{n.desc}</div>
                <div className="mt-2 flex items-center gap-1 text-xs font-medium text-brand-600">
                  前往 <Icon name="chevronRight" className="h-3 w-3" />
                </div>
              </button>
            ))}
          </div>
          <div className="mt-4 flex justify-end">
            <Btn kind="primary" disabled={finishing} onClick={onEnter}>
              {finishing ? '进入中…' : '进入面板'}
            </Btn>
          </div>
        </div>
        <p className="mt-4 text-xs leading-relaxed text-slate-400">
          写入 Agent 配置前自动滚动备份；改坏了随时在「设置 → 恢复备份」一键回滚。
        </p>
      </div>
    </div>
  );
}
