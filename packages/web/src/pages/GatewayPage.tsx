import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, setToken, sortAgents } from '../api';
import type { AgentInfo, CustomGateway, GatewayInfo, GatewayTestResult, StatusInfo } from '../api';
import { Badge, Btn, Chip, CopyBtn, Field, Icon, Toggle, codeChipCls, inputCls, useToast } from '../ui';
import { Dialog, spring, transition } from '../motion';
import { AgentAddMenu } from './SyncPage';
import type { TabKey } from '../App';

// —— 聚合网关（2026-11-30 评审定稿）：
// 全量网关 /mcp（全部启用的 MCP Server）与自定义聚合网关 /gw/<slug>/mcp 并存，互不冲突；
// 每个端点用 Agent 芯片选择「配置到哪些 Agent」——同步时写入 Agent 配置文件的是端点 URL。
// 不再按 Agent 分组，也不再展示上游进程表。 —— //

export function GatewayPage({ onNavigate }: { onNavigate?: (tab: TabKey) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [editing, setEditing] = useState<CustomGateway | 'new' | null>(null);
  const [removing, setRemoving] = useState<CustomGateway | null>(null);
  const [showExample, setShowExample] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, GatewayTestResult[]>>({});
  const [testKey, setTestKey] = useState<string | null>(null);

  const status = useQuery({
    queryKey: ['status'],
    queryFn: () => api.get<StatusInfo>('/api/status'),
    refetchInterval: 10_000,
  });
  const gateway = useQuery({
    queryKey: ['gateway'],
    queryFn: () => api.get<GatewayInfo>('/api/gateway'),
    refetchInterval: 5000,
  });
  const token = useQuery({
    queryKey: ['token'],
    queryFn: () => api.get<{ token: string }>('/api/settings/token'),
    enabled: status.data?.authRequired === true,
  });
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.get<{ agents: AgentInfo[] }>('/api/agents'),
  });
  const gateways = useQuery({
    queryKey: ['gateways'],
    queryFn: () => api.get<{ gateways: CustomGateway[]; fullGatewayAgents: string[] }>('/api/gateways'),
  });
  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.get<{ servers: { id: string; name: string; enabled: boolean }[] }>('/api/servers'),
  });
  const serverNames = new Map((servers.data?.servers ?? []).map((s) => [s.id, s.name] as const));
  const serverLabel = (id: string): string => serverNames.get(id) ?? id;

  const control = useMutation({
    mutationFn: (action: 'start' | 'stop') => api.post(`/api/gateway/${action}`),
    onSuccess: () => void qc.invalidateQueries(),
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const rotate = useMutation({
    mutationFn: () => api.post<{ token: string; resyncRequired: boolean }>('/api/settings/token/rotate'),
    onSuccess: (res) => {
      // 轮换后旧令牌立即失效：先把新令牌写进本地，否则下一个请求就是 401，面板会把自己踢回令牌门
      setToken(res.token);
      void qc.invalidateQueries();
      toast.ok(res.resyncRequired ? 'token 已轮换——已分发的网关配置需要重新同步！' : 'token 已轮换');
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const authRequired = status.data?.authRequired === true;
  const toggleAuth = useMutation({
    mutationFn: (on: boolean) => api.patch('/api/settings', { authRequired: on }),
    onSuccess: async (_res, on) => {
      if (on) {
        // 把当前 token 写入本浏览器，避免开启后自锁在令牌门外
        try {
          const t = await api.get<{ token: string }>('/api/settings/token');
          setToken(t.token);
        } catch {
          /* 忽略 */
        }
      }
      void qc.invalidateQueries();
      toast.ok(on ? '访问令牌已启用——到「Agent 分发」页重新同步（分发内容将携带凭证）' : '访问令牌已关闭——到「Agent 分发」页重新同步');
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const invalidate = (): void => {
    void qc.invalidateQueries({ queryKey: ['gateways'] });
    void qc.invalidateQueries();
  };
  const bindFull = useMutation({
    mutationFn: ({ agentType, on }: { agentType: string; on: boolean }) =>
      on ? api.put(`/api/gateway/full/agents/${agentType}`) : api.del(`/api/gateway/full/agents/${agentType}`),
    onSuccess: (_res, vars) => {
      invalidate();
      toast.ok(`${vars.on ? '已配置' : '已取消配置'}全量网关到 ${vars.agentType}；同步后写入端点 URL`);
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });
  const bindCustom = useMutation({
    mutationFn: ({ id, agentType, on }: { id: string; agentType: string; on: boolean }) =>
      on ? api.put(`/api/gateways/${id}/agents/${agentType}`) : api.del(`/api/gateways/${id}/agents/${agentType}`),
    onSuccess: () => {
      invalidate();
      toast.ok('已更新；同步后写入端点 URL');
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });
  const removeGateway = useMutation({
    mutationFn: (id: string) => api.del(`/api/gateways/${id}`),
    onSuccess: () => {
      setRemoving(null);
      invalidate();
      toast.ok('自定义网关已删除；Agent 配置里的端点条目在下次同步时收敛清理');
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const runTest = useMutation({
    mutationFn: (gatewayID: string) => api.post<{ results: GatewayTestResult[] }>('/api/gateway/test', { gateway: gatewayID }),
    onSuccess: (res, gatewayID) => {
      setTestResults((m) => ({ ...m, [gatewayID]: res.results }));
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });
  const runTestFor = (key: string): void => {
    setTestKey(key);
    runTest.mutate(key);
  };

  const gw = gateway.data;
  const running = gw?.running === true;
  const port = status.data?.port ?? 6280;
  const fullURL = `http://127.0.0.1:${port}/mcp`;
  const agentList = sortAgents(agents.data?.agents ?? []);
  const serverCount = (gw?.upstreams ?? []).length;
  const fullAgents = gateways.data?.fullGatewayAgents ?? [];
  const customs = gateways.data?.gateways ?? [];

  const agentChips = (assigned: string[], onToggle: (agentType: string, on: boolean) => void) => (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {assigned.map((t) => (
        <Chip key={t} onRemove={() => onToggle(t, false)}>
          {agentList.find((a) => a.agentType === t)?.displayName ?? t}
        </Chip>
      ))}
      <AgentAddMenu
        label="＋"
        options={agentList
          .filter((a) => !assigned.includes(a.agentType))
          .map((a) => ({ value: a.agentType, label: a.displayName, hint: a.detected ? undefined : '未发现' }))}
        onPick={(agentType) => onToggle(agentType, true)}
      />
      {assigned.length === 0 && <span className="text-xs text-slate-300">未配置</span>}
    </div>
  );

  const testBlock = (key: string) => {
    const rows = testResults[key];
    return (
      <AnimatePresence>
        {rows !== undefined && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0, transition: transition.dismiss }}
            transition={spring.dialog}
            className="overflow-hidden"
          >
            <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2 text-xs">
              {rows.length === 0 ? (
                <span className="text-slate-400">该端点没有包含任何 MCP Server。</span>
              ) : (
                rows.map((r) => (
                  <div key={r.serverId} className="flex items-center gap-2 py-0.5">
                    <span className="font-medium text-slate-700">{r.serverId}</span>
                    {r.ok ? (
                      <Badge tone="green">通 · {r.toolCount} 工具</Badge>
                    ) : (
                      <span className="min-w-0 truncate text-rose-600" title={r.error}>
                        不通：{r.error}
                      </span>
                    )}
                    <span className="ml-auto tabular-nums text-slate-400">{r.durationMs}ms</span>
                  </div>
                ))
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    );
  };

  return (
    <div>
      {status.data?.resyncPending === true && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
          <Icon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            令牌已轮换，已分发的网关配置需要重新同步——到
            <button className="mx-1 underline" onClick={() => onNavigate?.('sync')}>
              「Agent 分发」页
            </button>
            操作，此提醒才会消除。
          </span>
        </div>
      )}

      {/* 访问令牌：收成一条 */}
      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-3 rounded-xl border border-slate-200/80 bg-white px-4 py-3 shadow-card">
        <h2 className="text-base font-semibold tracking-tight text-slate-900">访问令牌</h2>
        <Toggle testId="auth-toggle" checked={authRequired} onChange={(v) => toggleAuth.mutate(v)} label="启用访问令牌" />
        {authRequired && (
          <>
            <code data-testid="token-value" className={`min-w-0 flex-1 ${codeChipCls}`}>
              {token.data?.token}
            </code>
            <CopyBtn text={token.data?.token ?? ''} label="" />
            <Btn small kind="danger" onClick={() => rotate.mutate()}>
              轮换 token
            </Btn>
          </>
        )}
        {!authRequired && <span className="text-xs text-slate-400">网关与 API 只监听 127.0.0.1；本机环境不受信任时再开启。</span>}
      </div>

      {/* 聚合端点列表 */}
      <div className="overflow-hidden rounded-xl border border-slate-200/80 bg-white shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
          <h2 className="text-base font-semibold tracking-tight text-slate-900">聚合端点</h2>
          <div className="flex items-center gap-2">
            <Badge tone={running ? 'green' : 'gray'}>{running ? '网关运行中' : '网关已停止'}</Badge>
            <Btn small onClick={() => runTestFor('full')} disabled={runTest.isPending && testKey === 'full'} title="经网关完整链路逐个 MCP Server 拉起并 tools/list">
              连通性测试
            </Btn>
            <Btn small onClick={() => control.mutate(running ? 'stop' : 'start')} testId={running ? 'btn-gateway-stop' : 'btn-gateway-start'}>
              {running ? '停止网关' : '启动网关'}
            </Btn>
            <Btn small kind="primary" onClick={() => setEditing('new')} testId="btn-add-gateway">
              新建自定义网关
            </Btn>
          </div>
        </div>

        {/* 全量网关行 */}
        <div className="border-b border-slate-100 px-4 py-4">
          <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-semibold text-slate-800">全量网关</span>
                {running && <Badge tone="green">运行中</Badge>}
              </div>
              <div className="mt-1 flex items-center gap-2">
                <code data-testid="endpoint-url" className={`min-w-0 flex-1 ${codeChipCls}`}>
                  {fullURL}
                </code>
                <CopyBtn text={fullURL} label="" />
              </div>
              <button type="button" onClick={() => setShowExample((v) => !v)} className="mt-1.5 text-xs text-brand-600 hover:underline">
                {showExample ? '收起接入示例' : '接入示例'}
              </button>
            </div>
            <div className="min-w-0">
              <div className="mb-1 text-xs text-slate-400">包含 MCP Server</div>
              <Badge tone="gray">全部 {serverCount > 0 ? serverCount : '启用的'} 个</Badge>
            </div>
            <div className="min-w-0">
              <div className="mb-1 text-xs text-slate-400">配置到 Agent</div>
              {agentChips(fullAgents, (agentType, on) => bindFull.mutate({ agentType, on }))}
            </div>
            <div className="flex shrink-0 items-center gap-2 pt-4">
              <Btn small disabled={runTest.isPending && testKey === 'full'} onClick={() => runTestFor('full')}>
                测试
              </Btn>
            </div>
          </div>
          <AnimatePresence>
            {showExample && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0, transition: transition.dismiss }}
                transition={spring.dialog}
                className="overflow-hidden"
              >
                <div className="mt-3 grid gap-3 md:grid-cols-2">
                  <div>
                    <div className="mb-1 text-xs text-slate-400">JSON（Claude Code / Cursor 等）</div>
                    <pre className="overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-200 ring-1 ring-white/10">{`{
  "mcpServers": {
    "beaver": {
      "type": "http",
      "url": "${fullURL}"${authRequired ? `,
      "headers": { "Authorization": "Bearer <token>" }` : ''}
    }
  }
}`}</pre>
                  </div>
                  <div>
                    <div className="mb-1 text-xs text-slate-400">TOML（Codex CLI 经 stdio 桥）</div>
                    <pre className="overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-200 ring-1 ring-white/10">{`[mcp_servers.beaver]
command = "beaver"
args = ["bridge", "${fullURL}"${authRequired ? `, "--token=<token>"` : ''}]`}</pre>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
          {testBlock('full')}
        </div>

        {/* 自定义网关行 */}
        {customs.map((g) => {
          const url = `http://127.0.0.1:${port}/gw/${g.slug}/mcp`;
          return (
            <div key={g.id} data-testid={`gateway-row-${g.id}`} className="border-b border-slate-100 px-4 py-4 last:border-b-0">
              <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-sm font-semibold text-slate-800">{g.name}</span>
                  </div>
                  <div className="mt-1 flex items-center gap-2">
                    <code className={`min-w-0 flex-1 ${codeChipCls}`}>{url}</code>
                    <CopyBtn text={url} label="" />
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="mb-1 text-xs text-slate-400">包含 MCP Server</div>
                  <div className="flex max-w-64 flex-wrap items-center gap-1">
                    {g.serverIds.map((id) => (
                      <Chip key={id}>{serverLabel(id)}</Chip>
                    ))}
                    {g.serverIds.length === 0 && <span className="text-xs text-slate-300">空</span>}
                  </div>                </div>
                <div className="min-w-0">
                  <div className="mb-1 text-xs text-slate-400">配置到 Agent</div>
                  {agentChips(g.agentTypes, (agentType, on) => bindCustom.mutate({ id: g.id, agentType, on }))}
                </div>
                <div className="flex shrink-0 items-center gap-2 pt-4">
                  <Btn small onClick={() => setEditing(g)}>编辑</Btn>
                  <Btn small kind="danger-outline" onClick={() => setRemoving(g)}>删除</Btn>
                  <Btn
                    small
                    disabled={runTest.isPending && testKey === g.id}
                    onClick={() => runTestFor(g.id)}
                  >
                    {runTest.isPending && testKey === g.id ? '测试中…' : '测试'}
                  </Btn>
                </div>
              </div>
              {testBlock(g.id)}
            </div>
          );
        })}

        {customs.length === 0 && (
          <div className="px-4 py-8 text-center text-sm text-slate-400">
            还没有自定义网关——点「新建自定义网关」，勾选部分 MCP Server 组成一个独立端点。
          </div>
        )}
      </div>

      <GatewayEditDialog
        mode={editing}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          invalidate();
        }}
      />

      {removing !== null && (
        <Dialog
          open
          onClose={() => setRemoving(null)}
          title="删除自定义网关"
          footer={
            <>
              <Btn onClick={() => setRemoving(null)}>取消</Btn>
              <Btn kind="danger" onClick={() => removeGateway.mutate(removing.id)}>
                删除
              </Btn>
            </>
          }
        >
          <p className="text-sm leading-relaxed text-slate-600">
            确定删除「{removing.name}」？Agent 配置里的端点条目（beaver-gateway-{removing.id}）会在下次同步时自动清理。
          </p>
        </Dialog>
      )}
    </div>
  );
}

// —— 新建 / 编辑自定义网关：命名 + 勾选包含的 MCP Server ——

function GatewayEditDialog(props: {
  mode: CustomGateway | 'new' | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const open = props.mode !== null;
  const editing = props.mode !== null && props.mode !== 'new' ? props.mode : null;
  const [name, setName] = useState('');
  const [serverIds, setServerIds] = useState<Set<string>>(new Set());
  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.get<{ servers: { id: string; name: string; enabled: boolean }[] }>('/api/servers'),
    enabled: open,
  });
  const [seededFor, setSeededFor] = useState<string | null>(null);
  useEffect(() => {
    if (!open) {
      setSeededFor(null);
      return;
    }
    if (editing !== null && seededFor !== editing.id) {
      setName(editing.name);
      setServerIds(new Set(editing.serverIds));
      setSeededFor(editing.id);
    }
    if (editing === null && seededFor !== 'new') {
      setName('');
      setServerIds(new Set());
      setSeededFor('new');
    }
  }, [open, editing, seededFor]);

  const save = useMutation({
    mutationFn: (p: { id?: string; name: string; serverIds: string[] }) =>
      p.id !== undefined ? api.patch(`/api/gateways/${p.id}`, p) : api.post('/api/gateways', p),
    onSuccess: () => {
      toast.ok('自定义网关已保存；用行内的 Agent 芯片选择配置到哪些 Agent');
      void qc.invalidateQueries({ queryKey: ['gateways'] });
      props.onSaved();
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const list = servers.data?.servers ?? [];
  return (
    <Dialog
      open={open}
      onClose={props.onClose}
      title={editing !== null ? `编辑自定义网关：${editing.name}` : '新建自定义网关'}
      footer={
        <>
          <Btn onClick={props.onClose}>取消</Btn>
          <Btn
            kind="primary"
            disabled={save.isPending || name.trim() === ''}
            onClick={() => save.mutate({ id: editing?.id, name: name.trim(), serverIds: [...serverIds] })}
          >
            {save.isPending ? '保存中…' : '保存'}
          </Btn>
        </>
      }
    >
      <Field label="名称" hint="端点地址按名称生成：http://127.0.0.1:<端口>/gw/<slug>/mcp">
        <input
          data-testid="gateway-name"
          className={inputCls}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="例如：工具集"
        />
      </Field>
      <Field label={`包含的 MCP Server（${serverIds.size} 个）`} hint="勾选部分 MCP Server 组成一个独立端点，与全量网关并存。">
        <div className="max-h-64 space-y-0.5 overflow-y-auto rounded-lg border border-slate-200 p-2">
          {list.length === 0 && <p className="px-1 py-0.5 text-xs text-slate-400">注册表为空，先到「MCP 管理」添加。</p>}
          {list.map((s) => (
            <label key={s.id} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm transition-colors hover:bg-slate-50">
              <input
                type="checkbox"
                data-testid={`gateway-server-${s.id}`}
                className="h-4 w-4"
                checked={serverIds.has(s.id)}
                onChange={() => {
                  setServerIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(s.id)) next.delete(s.id);
                    else next.add(s.id);
                    return next;
                  });
                }}
              />
              <span className="font-medium text-slate-700">{s.name}</span>
              {!s.enabled && <span className="text-xs text-slate-300">已停用</span>}
            </label>
          ))}
        </div>
      </Field>
      <p className="text-xs leading-relaxed text-slate-400">
        Agent 芯片在保存后出现在端点行里；勾选的 Agent 会在下次同步时写入这条端点 URL（写入的是端点地址，不是 MCP Server 配置）。
      </p>
    </Dialog>
  );
}
