import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, sortAgents } from '../api';
import type {
  AgentInfo,
  GatewayInfo,
  ImportGroup,
  RegistrySearchResult,
  RegistrySuggestion,
  RuntimeTool,
  ServerDefDTO,
  ToolInfo,
} from '../api';
import { Badge, Btn, Chip, ConfirmDialog, CopyBtn, ErrorBanner, Field, Icon, Pager, Spinner, Toggle, inputCls, useToast } from '../ui';
import { Dialog, Sheet, spring, transition } from '../motion';
import type { TabKey } from '../App';

// —— MCP 管理（2026-11-30 评审定稿）：列表 + 状态筛选 + 详情抽屉；
// 「＋」菜单收拢三种来源：手动添加、MCP 发现（弹窗）、从 Agent 导入（弹窗）。
// MCP 不再区分网关 / 直连模式：分发 = 直连写配置（Agent 分发页），进网关 = 网关使用（聚合网关页）。

/** 新增弹窗的内置样例：常见 MCP server 的推荐启动配置（选中即填充表单，可再手改） */
interface ServerTemplate {
  key: string;
  name: string;
  desc: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string;
  url?: string;
  /** 套用后提醒用户还需补充的内容 */
  note?: string;
}

const TEMPLATES: ServerTemplate[] = [
  { key: 'context7', name: 'Context7', desc: '查库/框架的最新版文档', transport: 'stdio', command: 'npx', args: '-y @upstash/context7-mcp' },
  { key: 'filesystem', name: 'Filesystem', desc: '读写指定目录的本地文件', transport: 'stdio', command: 'npx', args: '-y @modelcontextprotocol/server-filesystem <你的目录>', note: '把最后一个参数 <你的目录> 改成实际路径' },
  { key: 'fetch', name: 'Fetch', desc: '抓取网页并转为 markdown', transport: 'stdio', command: 'uvx', args: 'mcp-server-fetch' },
  { key: 'memory', name: 'Memory', desc: '跨会话长期记忆（知识图谱）', transport: 'stdio', command: 'npx', args: '-y @modelcontextprotocol/server-memory' },
  { key: 'sequential-thinking', name: 'Sequential Thinking', desc: '分步推理与任务规划', transport: 'stdio', command: 'npx', args: '-y @modelcontextprotocol/server-sequential-thinking' },
  { key: 'git', name: 'Git', desc: '读取 / 检索本地 Git 仓库', transport: 'stdio', command: 'uvx', args: 'mcp-server-git' },
  { key: 'everything', name: 'Everything', desc: '官方演示 MCP Server，验证链路用', transport: 'stdio', command: 'npx', args: '-y @modelcontextprotocol/server-everything' },
  { key: 'deepwiki', name: 'DeepWiki', desc: '开源仓库结构化问答（远程）', transport: 'http', url: 'https://mcp.deepwiki.com/mcp' },
];

/** 按空格拆分参数；支持单/双引号包裹含空格的片段（如 "D:\my dir"），也兼容每行一个参数 */
function splitArgs(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const piece = m[1] ?? m[2] ?? m[3] ?? '';
      if (piece !== '') out.push(piece);
    }
  }
  return out;
}

/** 回填表单时把含空格的参数包上引号，保证 splitArgs 能还原 */
function quoteArg(a: string): string {
  return /\s/.test(a) ? `"${a}"` : a;
}

interface FormState {
  id?: string;
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command: string;
  args: string;
  env: string;
  url: string;
  enabled: boolean;
  concurrency: string;
}

const EMPTY: FormState = {
  name: '',
  transport: 'stdio',
  command: '',
  args: '',
  env: '',
  url: '',
  enabled: true,
  concurrency: '1',
};

/** stdio 命令首词 → 依赖的运行时（缺环境时给警告） */
const COMMAND_RUNTIME: Record<string, string> = {
  node: 'node',
  npx: 'npx',
  uvx: 'uvx',
  docker: 'docker',
};

function toForm(s: ServerDefDTO): FormState {
  return {
    id: s.id,
    name: s.name,
    transport: s.transport,
    command: s.command ?? '',
    args: (s.args ?? []).map(quoteArg).join(' '),
    env: Object.entries(s.env ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join('\n'),
    url: s.url ?? '',
    enabled: s.enabled,
    concurrency: String(s.concurrency ?? 1),
  };
}

// —— 发现页数据源（原 MCP 发现页移植） ——

/** 搜索/浏览的数据源，按国内/国际分组；npm 仅在有关键词时可用（npm 没有可浏览目录） */
const SOURCE_GROUPS = [
  {
    region: '国内',
    sources: [
      { key: 'modelscope', label: '魔搭 ModelScope', title: '魔搭 MCP 广场（阿里）：1.2万+，中文描述 + 完整安装配置' },
      { key: 'baidu', label: '百度 MCP World', title: '百度 MCP World：6万+ 收录，仅浏览发现，不支持自动添加' },
    ],
  },
  {
    region: '国际',
    sources: [
      { key: 'official', label: '官方 Registry', title: '官方 MCP Registry：规范源头，约 1.7 万条' },
      { key: 'github', label: 'GitHub', title: 'GitHub MCP Registry：官方同构镜像，附完整 README' },
      { key: 'smithery', label: 'Smithery', title: 'Smithery：大而全的第三方注册表；连接托管端点需自备 API key' },
      { key: 'cline', label: 'Cline 市场', title: 'Cline 市场：人工精选约 150 个，含安装模板' },
      { key: 'docker', label: 'Docker 目录', title: 'Docker MCP 目录：安全审核约 270 个，需本机安装 Docker' },
      { key: 'mcpm', label: 'mcpm', title: 'mcpm.sh 聚合注册表：约 390 个 npm/uvx 安装模板' },
      { key: 'npm', label: 'npm', title: 'npm 搜索：需关键词，按周下载量排序；上游不可达时的兜底' },
    ],
  },
] as const;

type SourceKey = (typeof SOURCE_GROUPS)[number]['sources'][number]['key'];

const SOURCE_KEYS = SOURCE_GROUPS.flatMap((g) => g.sources.map((s) => s.key)) as readonly SourceKey[];

/** 结果实际来源 → 展示名（回退时可能与所选源不同） */
const SOURCE_LABEL: Record<SourceKey, string> = Object.fromEntries(
  SOURCE_GROUPS.flatMap((g) => g.sources.map((s) => [s.key, s.label])),
) as Record<SourceKey, string>;

/** 结果实际来源 → 结果区副标题（安装注意事项） */
const SOURCE_NOTE: Record<SourceKey, string> = {
  official: '来源：官方 MCP Registry',
  github: '来源：GitHub MCP Registry（官方同构镜像）',
  smithery: '来源：Smithery Registry——添加后需在编辑中配置 Smithery API key（Authorization 头）',
  npm: '来源：npm 搜索回退（上游 registry 不可达），按周下载量排序',
  modelscope: '来源：魔搭 ModelScope MCP 广场——中文描述，优先本地 stdio 配置；托管端点可能需 ModelScope token',
  baidu: '来源：百度 MCP World——仅浏览发现（无安装配置），可按名称到其他源搜索后添加',
  cline: '来源：Cline 市场（人工精选）——从官方安装模板解析出可执行配置',
  docker: '来源：Docker MCP 目录（安全审核）——需本机安装 Docker，以 docker run 运行',
  mcpm: '来源：mcpm.sh 聚合注册表——npm/uvx 安装模板',
};

/** 热度数字格式化：≥1万 → x.x万，其余千分位 */
function formatCount(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, '')}万`;
  return n.toLocaleString('en-US');
}

/** 热度徽章文案：npm=周下载量，Smithery/mcpm=使用次数，魔搭=调用量，百度=star */
function heatLabel(r: RegistrySuggestion): string | null {
  if (r.useCount === undefined) return null;
  if (r.source === 'npm') return `周下载 ${formatCount(r.useCount)}`;
  if (r.source === 'modelscope') return `${formatCount(r.useCount)} 次调用`;
  if (r.source === 'baidu') return `${formatCount(r.useCount)} Star`;
  return `${formatCount(r.useCount)} 次使用`;
}

type FilterKey = 'all' | 'undistributed' | 'problem';

const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'undistributed', label: '未分发' },
  { key: 'problem', label: '有问题' },
];

export function ServersPage({ onNavigate }: { onNavigate?: (tab: TabKey) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [filter, setFilter] = useState<FilterKey>('all');
  const [search, setSearch] = useState('');
  const [form, setForm] = useState<FormState | null>(null);
  const [detailFor, setDetailFor] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [removing, setRemoving] = useState<ServerDefDTO | null>(null);

  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.get<{ servers: ServerDefDTO[] }>('/api/servers'),
  });
  // 运行态与配置态分开：「启用」只是开关，是否真的连得上看这里的快照
  const gateway = useQuery({
    queryKey: ['gateway'],
    queryFn: () => api.get<GatewayInfo>('/api/gateway'),
    refetchInterval: 5000,
  });
  const environment = useQuery({
    queryKey: ['environment'],
    queryFn: () => api.get<{ tools: RuntimeTool[] }>('/api/environment'),
  });
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.get<{ agents: AgentInfo[] }>('/api/agents'),
  });

  const missingRuntimes = new Set((environment.data?.tools ?? []).filter((t) => !t.found).map((t) => t.name));

  const runtimeWarning = (s: ServerDefDTO): string | null => {
    if (s.transport !== 'stdio' || s.command === undefined) return null;
    const base = s.command.split(/[\\/]/).at(-1)?.toLowerCase() ?? s.command;
    const need = COMMAND_RUNTIME[base];
    if (need !== undefined && missingRuntimes.has(need)) return `缺少运行时 ${need}`;
    return null;
  };

  const save = useMutation({
    mutationFn: (f: FormState) => {
      const body: Record<string, unknown> = {
        ...(f.id !== undefined ? { id: f.id } : {}),
        name: f.name,
        transport: f.transport,
        enabled: f.enabled,
      };
      if (f.transport === 'stdio') {
        body['command'] = f.command;
        body['args'] = splitArgs(f.args);
        const env: Record<string, string> = {};
        for (const line of f.env.split('\n')) {
          const idx = line.indexOf('=');
          if (idx > 0) env[line.slice(0, idx).trim()] = line.slice(idx + 1);
        }
        if (Object.keys(env).length > 0) body['env'] = env;
        const concurrency = Number(f.concurrency);
        if (Number.isInteger(concurrency) && concurrency >= 1) body['concurrency'] = concurrency;
      } else {
        body['url'] = f.url;
      }
      // gatewayMode 不再由表单提供：新建默认 false（分发即直连），编辑保留原值（PATCH 缺省字段不覆盖）
      return f.id !== undefined
        ? api.patch<{ server: ServerDefDTO }>(`/api/servers/${f.id}`, body)
        : api.post<{ server: ServerDefDTO }>('/api/servers', body);
    },
    onSuccess: () => {
      toast.ok('已保存');
      setForm(null);
      void qc.invalidateQueries();
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/api/servers/${id}`),
    onSuccess: (_res, id) => {
      setRemoving(null);
      setDetailFor(null);
      toast.ok(`已删除 ${id}（Agent 配置片段会在下次分发时清理）`);
      void qc.invalidateQueries();
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const quickToggle = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api.patch(`/api/servers/${id}`, body),
    onSuccess: () => void qc.invalidateQueries(),
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const list = servers.data?.servers ?? [];
  const agentList = sortAgents(agents.data?.agents ?? []);
  const agentTotal = Math.max(agentList.filter((a) => a.detected).length, 1);
  const boundCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of agentList) for (const id of a.boundServerIds) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [agentList]);
  const upstreamBy = useMemo(() => {
    const m = new Map<string, GatewayInfo['upstreams'][number]>();
    for (const u of gateway.data?.upstreams ?? []) m.set(u.id, u);
    return m;
  }, [gateway.data]);
  const hasProblem = (s: ServerDefDTO): boolean => {
    if (runtimeWarning(s) !== null) return true;
    const u = upstreamBy.get(s.id);
    return u !== undefined && (u.status === 'error' || u.status === 'backoff');
  };
  const detail = detailFor !== null ? (list.find((s) => s.id === detailFor) ?? null) : null;

  const kw = search.trim().toLowerCase();
  const shown = list.filter((s) => {
    if (kw !== '' && !`${s.name} ${s.id} ${s.command ?? ''} ${(s.args ?? []).join(' ')} ${s.url ?? ''}`.toLowerCase().includes(kw)) return false;
    if (filter === 'undistributed') return (boundCount.get(s.id) ?? 0) === 0;
    if (filter === 'problem') return hasProblem(s);
    return true;
  });
  const counts = {
    all: list.length,
    undistributed: list.filter((s) => (boundCount.get(s.id) ?? 0) === 0).length,
    problem: list.filter(hasProblem).length,
  };

  const removingServer = removing !== null && detailFor !== null && removing.id === detailFor ? detail : removing;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            data-testid={`server-filter-${f.key}`}
            onClick={() => setFilter(f.key)}
            className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors ${
              filter === f.key
                ? 'border-brand-500 bg-brand-50 text-brand-700'
                : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300 hover:text-slate-700'
            }`}
          >
            {f.label}
            <span className="tabular-nums opacity-70">{counts[f.key]}</span>
          </button>
        ))}
        <div className="ml-auto flex items-center gap-2">
          <input
            data-search-input
            className="h-9 w-52 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 shadow-sm transition placeholder:text-slate-400 hover:border-slate-400 focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-500/10"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="筛选名称 / 命令…"
          />
          <PlusMenu
            onManualAdd={() => setForm({ ...EMPTY })}
            onFind={() => setFindOpen(true)}
            onImport={() => setImportOpen(true)}
          />
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200/80 bg-white shadow-card">
        {list.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
            <Icon name="servers" className="h-8 w-8 text-slate-300" />
            <p className="text-sm text-slate-400">还没有 MCP Server。</p>
            <div className="flex gap-2">
              <Btn small kind="primary" onClick={() => setFindOpen(true)}>
                添加 MCP Server
              </Btn>
              <Btn small onClick={() => setImportOpen(true)}>
                从 Agent 导入
              </Btn>
            </div>
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-xs font-medium text-slate-400">
                <th className="px-4 py-2.5 font-medium">名称 / 启动命令</th>
                <th className="w-24 px-3 py-2.5 font-medium">运行</th>
                <th className="w-28 px-3 py-2.5 font-medium">分发</th>
                <th className="w-20 px-3 py-2.5 font-medium">工具</th>
                <th className="w-8 px-2 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => {
                const warn = runtimeWarning(s);
                const u = upstreamBy.get(s.id);
                const bound = boundCount.get(s.id) ?? 0;
                return (
                  <tr
                    key={s.id}
                    data-testid={`server-row-${s.id}`}
                    onClick={() => setDetailFor(s.id)}
                    className="cursor-pointer border-b border-slate-100 transition-colors last:border-b-0 hover:bg-slate-50/60"
                  >
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-semibold text-slate-800" title={s.id}>
                          {s.name}
                        </span>
                        {!s.enabled && <Badge tone="red">停用</Badge>}
                        {warn !== null && (
                          <Badge tone="amber">
                            <Icon name="alert" className="h-3 w-3" />
                            {warn}
                          </Badge>
                        )}
                        {u !== undefined && (u.status === 'error' || u.status === 'backoff') && (
                          <Badge tone="red">{u.status === 'backoff' ? '重连中' : '出错'}</Badge>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-xs text-slate-400" title={displayTarget(s)}>
                        {displayTarget(s)}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      {u !== undefined ? <RuntimeBadge status={u.status} /> : <span className="text-xs text-slate-300">—</span>}
                    </td>
                    <td className="px-3 py-2.5">
                      {bound === 0 ? (
                        <Chip tone="blue">
                          <span className="text-brand-600">未分发</span>
                        </Chip>
                      ) : (
                        <span className="tabular-nums text-slate-600">
                          {bound} / {agentTotal}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 tabular-nums text-slate-600">{u !== undefined ? u.toolCount : '—'}</td>
                    <td className="px-2 py-2.5 text-slate-300">
                      <Icon name="chevronRight" className="h-4 w-4" />
                    </td>
                  </tr>
                );
              })}
              {shown.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-sm text-slate-400">
                    {kw !== '' ? `没有匹配「${search}」的 MCP Server。` : '这一筛选下没有 MCP Server。'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      {form !== null && (
        <ServerFormDialog
          form={form}
          setForm={setForm}
          onClose={() => setForm(null)}
          saving={save.isPending}
          canSave={form.name.trim() !== '' && (form.transport === 'stdio' ? form.command.trim() !== '' : form.url.trim() !== '')}
          onSave={() => save.mutate(form)}
        />
      )}
      {removingServer !== null && (
        <ConfirmDialog
          title="删除 Server"
          message={`确定删除「${removingServer.name}」（${removingServer.id}）？已分发到 Agent 的配置片段会在下次分发时自动清理。`}
          onConfirm={() => remove.mutate(removingServer.id)}
          onCancel={() => setRemoving(null)}
        />
      )}

      <ServerDetailDrawer
        server={detail}
        onClose={() => setDetailFor(null)}
        onEdit={(s) => setForm(toForm(s))}
        onToggleEnabled={(s) => quickToggle.mutate({ id: s.id, body: { enabled: !s.enabled } })}
        onRemove={(s) => setRemoving(s)}
        onNavigate={onNavigate}
      />

      <FindModal open={findOpen} onClose={() => setFindOpen(false)} onNavigate={onNavigate} />
      <ImportModal open={importOpen} onClose={() => setImportOpen(false)} />
    </div>
  );
}

/** 「＋」来源菜单：手动添加 / MCP 发现 / 从 Agent 导入 */
function PlusMenu(props: { onManualAdd: () => void; onFind: () => void; onImport: () => void }) {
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
  const items: Array<{ label: string; icon: string; run: () => void }> = [
    { label: '手动添加…', icon: 'copy', run: props.onManualAdd },
    { label: 'MCP 发现…', icon: 'discovery', run: props.onFind },
    { label: '从 Agent 导入…', icon: 'status', run: props.onImport },
  ];
  return (
    <div ref={root} className="relative">
      <button
        data-testid="btn-add-server"
        title="添加 MCP Server"
        aria-label="添加 MCP Server"
        onClick={() => setOpen((v) => !v)}
        className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-500 text-white shadow-sm shadow-brand-500/25 transition-[color,background-color,transform] duration-150 hover:bg-brand-600 active:scale-[0.97]"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-4.5 w-4.5" aria-hidden>
          <path d="M12 5v14M5 12h14" />
        </svg>
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, scale: 0.92 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95, transition: transition.menu }}
            transition={spring.pop}
            style={{ transformOrigin: 'top right' }}
            className="absolute right-0 top-full z-30 mt-1.5 flex w-52 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white py-1 shadow-pop"
          >
            {items.map((it) => (
              <button
                key={it.label}
                onClick={() => {
                  it.run();
                  setOpen(false);
                }}
                className="flex items-center gap-2.5 px-3 py-2 text-left text-sm text-slate-700 transition-colors hover:bg-brand-50 hover:text-brand-700"
              >
                <Icon name={it.icon} className="h-4 w-4 shrink-0 text-slate-400" />
                {it.label}
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function RuntimeBadge({ status }: { status: string }) {
  if (status === 'ready') return <Badge tone="green">运行中</Badge>;
  if (status === 'starting') return <Badge tone="blue">启动中</Badge>;
  if (status === 'backoff') return <Badge tone="amber">重连中</Badge>;
  if (status === 'error') return <Badge tone="red">出错</Badge>;
  return <Badge tone="gray">未运行</Badge>;
}

// —— Server 详情抽屉：工具 / 调试 / 分发 / 日志 四段 ——

const DETAIL_TABS = [
  { key: 'tools', label: '工具' },
  { key: 'debug', label: '调试' },
  { key: 'dispatch', label: '分发' },
  { key: 'logs', label: '日志' },
] as const;

type DetailTab = (typeof DETAIL_TABS)[number]['key'];

function ServerDetailDrawer(props: {
  server: ServerDefDTO | null;
  onClose: () => void;
  onEdit: (s: ServerDefDTO) => void;
  onToggleEnabled: (s: ServerDefDTO) => void;
  onRemove: (s: ServerDefDTO) => void;
  onNavigate?: (tab: TabKey) => void;
}) {
  const { server } = props;
  const qc = useQueryClient();
  const toast = useToast();
  const [tab, setTab] = useState<DetailTab>('tools');
  const [refresh, setRefresh] = useState(0);
  const [debugTool, setDebugTool] = useState<string | null>(null);
  const [argsText, setArgsText] = useState('{}');
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const logPre = useRef<HTMLPreElement>(null);

  useEffect(() => {
    setTab('tools');
    setDebugTool(null);
    setResult(null);
    setError(null);
  }, [server?.id]);

  const gateway = useQuery({
    queryKey: ['gateway'],
    queryFn: () => api.get<GatewayInfo>('/api/gateway'),
    enabled: server !== null,
    refetchInterval: 5000,
  });
  const upstream = server !== null ? (gateway.data?.upstreams.find((u) => u.id === server.id) ?? null) : null;

  const tools = useQuery({
    queryKey: ['tools', server?.id, refresh],
    queryFn: () => api.get<{ tools: ToolInfo[] }>(`/api/servers/${server?.id}/tools${refresh > 0 ? '?refresh=1' : ''}`),
    enabled: server !== null,
    retry: false,
    staleTime: refresh > 0 ? 0 : 60_000,
  });
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.get<{ agents: AgentInfo[] }>('/api/agents'),
    enabled: server !== null,
  });
  const logs = useQuery({
    queryKey: ['upstream-logs', server?.id],
    queryFn: () => api.get<{ lines: string[] }>(`/api/servers/${server?.id}/logs`),
    enabled: server !== null && tab === 'logs',
    refetchInterval: 3000,
  });

  useEffect(() => {
    const el = logPre.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [logs.data?.lines.length, tab]);

  const toggleTool = useMutation({
    mutationFn: (toolOverrides: Record<string, { enabled: boolean }>) =>
      api.patch(`/api/servers/${server?.id}`, { toolOverrides }),
    onSuccess: () => void qc.invalidateQueries(),
    onError: (e) => setError(String((e as Error).message)),
  });
  const invoke = useMutation({
    mutationFn: async ({ tool, args }: { tool: string; args: Record<string, unknown> }) =>
      api.post<{ result: unknown }>(`/api/servers/${server?.id}/invoke`, { tool, arguments: args }),
    onSuccess: (res) => {
      setResult(JSON.stringify(res.result, null, 2));
      setError(null);
    },
    onError: (e) => {
      setResult(null);
      setError(`调用失败：${String((e as Error).message)}`);
    },
  });
  const bind = useMutation({
    mutationFn: ({ agentType, on }: { agentType: string; on: boolean }) =>
      on ? api.put(`/api/bindings/${agentType}/${server?.id}`) : api.del(`/api/bindings/${agentType}/${server?.id}`),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries();
      toast.ok(`${vars.on ? '已加入' : '已移除'}分发；到「Agent 分发」页同步后写入 Agent 配置`);
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const runDebug = (): void => {
    if (debugTool === null || server === null) return;
    let args: Record<string, unknown> = {};
    try {
      args = argsText.trim() === '' ? {} : (JSON.parse(argsText) as Record<string, unknown>);
    } catch {
      setError('参数不是合法 JSON');
      return;
    }
    invoke.mutate({ tool: debugTool, args });
  };

  const overrides = server?.toolOverrides ?? {};
  const lineCount = logs.data?.lines.length ?? 0;

  return (
    <Sheet
      open={server !== null}
      onClose={props.onClose}
      title={server?.name ?? ''}
      subtitle={
        server === null ? undefined : (
          <span className="font-mono">{displayTarget(server)}</span>
        )
      }
      footer={
        server !== null && (
          <>
            <button
              onClick={() => props.onRemove(server)}
              className="text-sm font-medium text-rose-600 transition-colors hover:text-rose-700"
            >
              删除
            </button>
            <div className="flex items-center gap-2">
              <Btn small onClick={() => props.onToggleEnabled(server)}>
                {server.enabled ? '停用' : '启用'}
              </Btn>
              <Btn small onClick={() => props.onEdit(server)}>
                编辑配置
              </Btn>
              <Btn small kind="primary" onClick={() => props.onNavigate?.('sync')}>
                去分发
              </Btn>
            </div>
          </>
        )
      }
    >
      {server === null ? null : (
        <>
          <div className="mb-1 flex flex-wrap items-center gap-1.5">
            {server.enabled ? <Badge tone="green">启用</Badge> : <Badge tone="red">停用</Badge>}
            {upstream !== null && <RuntimeBadge status={upstream.status} />}
            {upstream !== null && upstream.lastError !== null && upstream.lastError !== '' && (
              <span className="truncate text-xs text-rose-600" title={upstream.lastError}>
                {upstream.status === 'backoff' ? '重连中：' : '连接失败：'}
                {upstream.lastError}
              </span>
            )}
          </div>
          <div className="mb-4 flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md bg-slate-950 px-2.5 py-1.5 font-mono text-xs leading-relaxed text-slate-100 ring-1 ring-white/10">
              {displayTarget(server)}
            </code>
            <CopyBtn
              text={server.transport === 'stdio' ? `${server.command ?? ''} ${(server.args ?? []).join(' ')}` : (server.url ?? '')}
              label=""
            />
          </div>

          <div className="mb-4 flex gap-1 rounded-lg bg-slate-100 p-1">
            {DETAIL_TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                onClick={() => setTab(t.key)}
                className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                  tab === t.key ? 'bg-white text-brand-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <ErrorBanner message={error} />

          {tab === 'tools' && (
            <>
              <div className="mb-3 flex items-center justify-between gap-2">
                <p className="text-xs text-slate-400">
                  {tools.isPending
                    ? '正在获取工具列表；首次可能较慢（npx 需先下载包）。'
                    : `共 ${tools.data?.tools.length ?? 0} 个工具；开关决定网关暴露哪些工具。`}
                </p>
                <Btn small disabled={tools.isPending} onClick={() => setRefresh((n) => n + 1)} title="忽略缓存，重新抓取">
                  刷新
                </Btn>
              </div>
              {tools.isError ? (
                <p className="text-sm text-amber-600">
                  无法获取工具列表（{String((tools.error as Error).message)}）。网关需要能连接 MCP Server 后才能列出工具。
                </p>
              ) : tools.isPending ? (
                <div className="flex items-center justify-center gap-2 py-8 text-sm text-slate-400">
                  <Spinner className="h-4 w-4 text-brand-600" /> 加载中…
                </div>
              ) : (
                <table className="w-full text-sm">
                  <tbody>
                    {(tools.data?.tools ?? []).map((t) => (
                      <tr key={t.name} className="border-b border-slate-100 transition-colors last:border-b-0 hover:bg-slate-50/60">
                        <td className="py-2.5">
                          <div className="font-medium text-slate-800">{t.name}</div>
                          {t.description !== undefined && (
                            <div className="mt-0.5 text-xs leading-relaxed text-slate-400">{t.description}</div>
                          )}
                        </td>
                        <td className="w-20 py-2.5 text-right">
                          <Btn
                            small
                            onClick={() => {
                              setDebugTool(t.name);
                              setResult(null);
                              setError(null);
                              setArgsText('{}');
                              setTab('debug');
                            }}
                          >
                            调试
                          </Btn>
                        </td>
                        <td className="w-24 py-2.5 text-right">
                          <label className="inline-flex cursor-pointer items-center gap-2">
                            <input
                              type="checkbox"
                              className="h-4 w-4"
                              checked={t.enabled}
                              onChange={(e) => toggleTool.mutate({ ...overrides, [t.name]: { enabled: e.target.checked } })}
                            />
                            <span className="text-xs text-slate-500">{t.enabled ? '启用' : '停用'}</span>
                          </label>
                        </td>
                      </tr>
                    ))}
                    {(tools.data?.tools ?? []).length === 0 && (
                      <tr>
                        <td className="py-6 text-center text-slate-400" colSpan={3}>
                          该 MCP Server 没有暴露任何工具。
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}
            </>
          )}

          {tab === 'debug' && (
            <div data-testid="debug-panel">
              <p className="mb-2 text-xs leading-relaxed text-slate-400">
                {debugTool === null
                  ? '在「工具」页选一个工具，或在下拉里选择。'
                  : `调试 ${debugTool}：参数为 JSON；按 inputSchema 生成表单需要后端支持。`}
              </p>
              <select
                className="mb-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 shadow-sm"
                value={debugTool ?? ''}
                onChange={(e) => {
                  setDebugTool(e.target.value === '' ? null : e.target.value);
                  setResult(null);
                  setError(null);
                }}
              >
                <option value="">选择工具…</option>
                {(tools.data?.tools ?? []).map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.name}
                  </option>
                ))}
              </select>
              <textarea
                data-testid="debug-args"
                className={`${inputCls} h-24 font-mono`}
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                placeholder='{"message": "hello"}'
              />
              <div className="mt-2 flex items-center gap-2">
                <Btn small kind="primary" disabled={debugTool === null || invoke.isPending} onClick={runDebug}>
                  {invoke.isPending ? (
                    <>
                      <Spinner className="h-3.5 w-3.5" /> 调用中…
                    </>
                  ) : (
                    '运行'
                  )}
                </Btn>
              </div>
              {result !== null && (
                <pre
                  data-testid="debug-result"
                  className="mt-3 max-h-64 overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-200 ring-1 ring-white/10"
                >
                  {result}
                </pre>
              )}
            </div>
          )}

          {tab === 'dispatch' && (
            <>
              <p className="mb-3 text-xs leading-relaxed text-slate-400">
                勾选 = 该 Agent 的有效分发包含这个 MCP Server；到「Agent 分发」页同步才写入 Agent 配置文件。
              </p>
              <div className="space-y-0.5">
                {(agents.data?.agents ?? []).map((a) => {
                  const on = a.boundServerIds.includes(server.id);
                  return (
                    <label
                      key={a.agentType}
                      className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-sm transition-colors hover:bg-slate-50"
                    >
                      <input
                        type="checkbox"
                        data-testid={`detail-bind-${a.agentType}`}
                        className="h-4 w-4"
                        checked={on}
                        onChange={(e) => bind.mutate({ agentType: a.agentType, on: e.target.checked })}
                      />
                      <span className="font-medium text-slate-700">{a.displayName}</span>
                      {!a.detected && <span className="text-xs text-slate-300">未发现</span>}
                      <span className="ml-auto font-mono text-xs text-slate-300">{a.configPaths[0]}</span>
                    </label>
                  );
                })}
              </div>
            </>
          )}

          {tab === 'logs' && (
            <>
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="text-xs text-slate-400">MCP Server stderr，每 3 秒刷新。</p>
                {lineCount > 0 && <CopyBtn text={(logs.data?.lines ?? []).join('\n')} />}
              </div>
              <pre
                ref={logPre}
                data-testid="upstream-logs"
                className="max-h-[50vh] overflow-auto rounded-xl bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-200 ring-1 ring-white/10"
              >
                {(logs.data?.lines ?? []).join('\n') || '（无输出）'}
              </pre>
            </>
          )}
        </>
      )}
    </Sheet>
  );
}

// —— 详情抽屉 —— //

/** URL / 命令的展示形态：userToken、api_key 等敏感查询参数打码（复制仍是原文） */
function maskSecrets(text: string): string {
  return text.replace(/((?:token|key|secret|password)[^=&]*)=([^&]+)/gi, (_m, name: string, value: string) => `${name}=${value.slice(0, 4)}••••`);
}

/** server 的启动命令 / URL 展示文本（敏感参数打码后） */
function displayTarget(s: ServerDefDTO): string {
  const raw = s.transport === 'stdio' ? `${s.command ?? ''} ${(s.args ?? []).join(' ')}` : (s.url ?? '');
  return s.transport === 'stdio' ? raw : maskSecrets(raw);
}

// —— MCP 发现弹窗（原发现页收进弹窗） ——

const FIND_PAGE_SIZE = 12;

function FindModal(props: { open: boolean; onClose: () => void; onNavigate?: (tab: TabKey) => void }) {
  const { open } = props;
  const qc = useQueryClient();
  const toast = useToast();
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [source, setSource] = useState<SourceKey>('official');
  const [page, setPage] = useState(0);

  useEffect(() => {
    if (open) return;
    setInput('');
    setQuery('');
    setPage(0);
    setSource('official');
  }, [open]);

  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.get<{ servers: ServerDefDTO[] }>('/api/servers'),
    enabled: open,
  });
  const results = useQuery({
    queryKey: ['registry', query, source, page],
    queryFn: () =>
      api.get<RegistrySearchResult>(
        `/api/registry/search?q=${encodeURIComponent(query)}&limit=${FIND_PAGE_SIZE}&offset=${page * FIND_PAGE_SIZE}&source=${source}`,
      ),
    enabled: open,
    placeholderData: keepPreviousData,
    retry: false,
  });

  const add = useMutation({
    mutationFn: (s: RegistrySuggestion) => api.post<{ server: { id: string } }>('/api/servers', s.suggestion),
    onSuccess: (res) => {
      toast.ok(`已添加 ${res.server.id}——在列表里点它可分发到 Agent`);
      void qc.invalidateQueries();
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const list = results.data?.servers ?? [];
  const served = results.data?.source;
  const browsAll = query === '';
  const addedIds = new Set((servers.data?.servers ?? []).map((s) => s.id));
  const pagerTotal = results.data?.totalPages ?? (results.data?.hasMore === true ? page + 2 : page + 1);

  return (
    <Dialog open={open} onClose={props.onClose} wide title="MCP 发现">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(input.trim());
          setPage(0);
        }}
      >
        <input
          data-testid="registry-query"
          className={`${inputCls} flex-1`}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="搜索 MCP Server，例如：context7、filesystem、高德、notion…（留空 = 浏览全部）"
        />
        <Btn kind="primary" disabled={results.isFetching} onClick={() => { setQuery(input.trim()); setPage(0); }}>
          {results.isFetching ? '查询中…' : '搜索'}
        </Btn>
      </form>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        {SOURCE_GROUPS.map((g) => (
          <div key={g.region} className="flex items-center gap-2">
            <span className="text-xs text-slate-400">{g.region}</span>
            <div className="flex gap-1">
              {g.sources.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  data-testid={`source-${s.key}`}
                  disabled={browsAll && s.key === 'npm'}
                  title={browsAll && s.key === 'npm' ? 'npm 源需要搜索关键词' : s.title}
                  onClick={() => {
                    setSource(s.key);
                    setPage(0);
                  }}
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                    source === s.key
                      ? 'border-brand-500 bg-brand-50 text-brand-700'
                      : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300 hover:text-slate-700'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="mb-3 mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
        <div className="min-w-0">
          <span className="text-sm font-semibold text-slate-800">{browsAll ? '浏览全部 MCP Server' : `搜索“${query}”`}</span>
          {served !== undefined && <span className="ml-2 text-xs text-slate-400">{SOURCE_NOTE[served]}</span>}
        </div>
        <div className="flex items-center gap-2">
          {!browsAll && (
            <Btn small onClick={() => { setInput(''); setQuery(''); setPage(0); }}>
              清空搜索
            </Btn>
          )}
        </div>
      </div>

      {results.isPending ? (
        <div className="flex items-center justify-center gap-2 py-10 text-sm text-slate-400">
          <Spinner className="h-4 w-4 text-brand-600" /> 正在加载…
        </div>
      ) : results.isError ? (
        <p className="py-4 text-sm text-amber-600">{String((results.error as Error).message)}</p>
      ) : list.length === 0 ? (
        <p className="py-10 text-center text-sm text-slate-400">
          {browsAll ? '没有收录的 MCP Server。' : '没有匹配的 MCP Server——可换一个数据源试试。'}
        </p>
      ) : (
        <div className="space-y-1">
          {list.map((r) => {
            const isAdded = addedIds.has(r.suggestion?.name ?? r.name);
            return (
              <div
                key={`${r.source ?? served}-${r.name}`}
                data-testid={`registry-${r.name}`}
                className={`flex items-start gap-3 rounded-xl border p-3 transition-colors ${
                  isAdded ? 'border-emerald-200 bg-emerald-50/40' : 'border-slate-200 bg-white hover:border-slate-300'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-semibold text-slate-800" title={r.name}>
                      {r.name}
                    </span>
                    {r.suggestion !== null && (
                      <>
                        <Badge tone={r.source === 'smithery' ? 'amber' : r.source === 'npm' ? 'gray' : 'blue'}>
                          {SOURCE_LABEL[r.source ?? served ?? 'official'] ?? r.source}
                        </Badge>
                        <Badge tone="blue">{r.suggestion.transport}</Badge>
                      </>
                    )}
                    {heatLabel(r) !== null && <Badge tone="gray">{heatLabel(r)}</Badge>}
                    {isAdded && (
                      <Badge tone="green">
                        <Icon name="checkPlain" className="h-3 w-3" />
                        已添加
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500" title={r.description}>
                    {r.description}
                  </p>
                </div>
                <div className="shrink-0 pt-1">
                  {r.suggestion === null ? (
                      <Badge tone="gray">不支持自动添加</Badge>
                  ) : isAdded ? (
                    <Btn
                      small
                      onClick={() => {
                        props.onClose();
                        props.onNavigate?.('sync');
                      }}
                    >
                      去分发
                    </Btn>
                  ) : (
                    <Btn small kind="primary" disabled={add.isPending} onClick={() => add.mutate(r)}>
                      添加
                    </Btn>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-4 flex justify-center border-t border-slate-100 pt-3">
        <Pager page={page} totalPages={pagerTotal} onPage={setPage} />
      </div>
    </Dialog>
  );
}

// —— 从 Agent 导入弹窗 ——

function ImportModal(props: { open: boolean; onClose: () => void }) {
  const { open } = props;
  const qc = useQueryClient();
  const toast = useToast();
  const [selected, setSelected] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!open) setSelected({});
  }, [open]);

  const imports = useQuery({
    queryKey: ['import-preview'],
    queryFn: () => api.get<{ groups: ImportGroup[] }>('/api/import/preview'),
    enabled: open,
  });
  const doImport = useMutation({
    mutationFn: (fingerprints: string[]) => api.post<{ added: unknown[] }>('/api/import', { fingerprints }),
    onSuccess: (res) => {
      toast.ok(`已导入 ${res.added.length} 个 MCP Server`);
      props.onClose();
      void qc.invalidateQueries();
    },
    onError: (e) => toast.err(String((e as Error).message)),
  });

  const pending = (imports.data?.groups ?? []).filter((g) => !g.alreadyImported);
  const checked = pending.filter((g) => selected[g.fingerprint] !== false);

  return (
    <Dialog
      open={open}
      onClose={props.onClose}
      wide
      title="从 Agent 导入"
      footer={
        <>
          <Btn onClick={props.onClose}>取消</Btn>
          <Btn
            kind="primary"
            disabled={pending.length === 0 || checked.length === 0 || doImport.isPending}
            onClick={() => doImport.mutate(checked.map((g) => g.fingerprint))}
          >
            导入选中（{checked.length}）
          </Btn>
        </>
      }
    >
      <p className="mb-3 text-xs leading-relaxed text-slate-400">
        从已发现的 Agent 配置读取尚未收录的 MCP Server；跨 Agent 同一 MCP Server 自动按指纹去重。
      </p>
      {imports.isPending ? (
        <div className="flex items-center justify-center gap-2 py-8 text-sm text-slate-400">
          <Spinner className="h-4 w-4 text-brand-600" /> 读取中…
        </div>
      ) : pending.length === 0 ? (
        <p className="py-8 text-center text-sm text-slate-400">没有发现可导入的新 MCP Server 配置。</p>
      ) : (
        <div className="space-y-1">
          {pending.map((g) => {
            const on = selected[g.fingerprint] !== false;
            return (
              <label
                key={g.fingerprint}
                data-testid={`import-${g.suggested.name}`}
                className="flex cursor-pointer items-center gap-3 rounded-lg border border-slate-200 px-3 py-2 text-sm transition-colors hover:bg-slate-50"
              >
                <input
                  type="checkbox"
                  className="h-4 w-4"
                  checked={on}
                  onChange={(e) => setSelected((m) => ({ ...m, [g.fingerprint]: e.target.checked }))}
                />
                <span className="min-w-0 flex-1 truncate font-medium text-slate-700">{g.suggested.name}</span>
                <span className="shrink-0 text-xs text-slate-400">{g.suggested.transport}</span>
                <span className="shrink-0 text-xs text-slate-400">
                  来自 {g.candidates.map((c) => c.agentType).join('、')}
                </span>
              </label>
            );
          })}
        </div>
      )}
    </Dialog>
  );
}

// —— 新增 / 编辑弹窗（表单沿用，模式选择已按新语义移除） ——

function ServerFormDialog(props: {
  form: FormState;
  setForm: (f: FormState) => void;
  onClose: () => void;
  saving: boolean;
  canSave: boolean;
  onSave: () => void;
}) {
  const f = props.form;
  const [appliedTpl, setAppliedTpl] = useState<string | null>(null);
  const set = (patch: Partial<FormState>): void => props.setForm({ ...f, ...patch });
  const applyTemplate = (t: ServerTemplate): void => {
    setAppliedTpl(t.key);
    props.setForm({
      ...f,
      name: t.name,
      transport: t.transport,
      command: t.command ?? '',
      args: t.args ?? '',
      url: t.url ?? '',
    });
  };
  return (
    <Dialog
      open
      onClose={props.onClose}
      title={f.id !== undefined ? `编辑：${f.name || f.id}` : '添加 Server'}
      wide
      footer={
        <>
          <Btn onClick={props.onClose}>取消</Btn>
          <Btn
            kind="primary"
            testId="form-save"
            disabled={props.saving || !props.canSave}
            title={props.canSave ? undefined : '请先填写名称，以及启动入口（命令或 URL）'}
            onClick={props.onSave}
          >
            {props.saving ? '保存中…' : '保存'}
          </Btn>
        </>
      }
    >
      {f.id === undefined && <TemplateGrid appliedKey={appliedTpl} onPick={applyTemplate} />}
      <div className="grid grid-cols-1 gap-x-6 md:grid-cols-2">
        <div>
          <Field label="名称" hint="保存时自动按名称生成 ID（即 Agent 配置里的 MCP Server 键名）">
            <input data-testid="form-name" className={inputCls} value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="如：context7" />
          </Field>
          <Field label="传输类型">
            <select
              data-testid="form-transport"
              className={inputCls}
              value={f.transport}
              onChange={(e) => set({ transport: e.target.value as 'stdio' | 'http' | 'sse' })}
            >
              <option value="stdio">stdio（本机进程）</option>
              <option value="http">http（远程 streamable）</option>
              <option value="sse">sse（远程，旧协议）</option>
            </select>
          </Field>
          {f.transport === 'stdio' ? (
            <>
              <Field label="命令">
                <input data-testid="form-command" className={inputCls} value={f.command} onChange={(e) => set({ command: e.target.value })} placeholder="npx / uvx / node…" />
              </Field>
              <Field label="参数（空格分隔）" hint="含空格的路径用引号包裹，如 -y server-filesystem &quot;D:\my dir&quot;">
                <input data-testid="form-args" className={inputCls} value={f.args} onChange={(e) => set({ args: e.target.value })} placeholder="-y @upstash/context7-mcp" />
              </Field>
              <Field label="环境变量（每行 KEY=value）" hint="保存后静态加密（Windows DPAPI）；经网关使用时不写入 Agent 配置。例：API_KEY=sk-xxx">
                <textarea data-testid="form-env" className={`${inputCls} h-24 font-mono`} value={f.env} onChange={(e) => set({ env: e.target.value })} placeholder={'API_KEY=sk-xxx\nBASE_URL=https://…'} />
              </Field>
            </>
          ) : (
            <Field label="URL" hint="streamable HTTP 端点一般以 /mcp 结尾；sse 仅在 MCP Server 只支持旧协议时使用。">
              <input data-testid="form-url" className={inputCls} value={f.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://example.com/mcp" />
            </Field>
          )}
        </div>
        <div>
          <Field label="启用" hint="关闭 = 临时下线：不分发进 Agent、不出现在网关端点；配置保留，随时可再打开。">
            <Toggle testId="form-enabled" checked={f.enabled} onChange={(v) => set({ enabled: v })} label="分发到各 Agent，并在网关端点中提供" />
          </Field>
          {f.transport === 'stdio' && (
            <Field label="并发度（1-16）" hint="经网关调用时，此 MCP Server 同时处理的工具调用数，1 最安全。">
              <input
                data-testid="form-concurrency"
                type="number"
                min={1}
                max={16}
                className={inputCls}
                value={f.concurrency}
                onChange={(e) => set({ concurrency: e.target.value })}
              />
            </Field>
          )}
        </div>
      </div>
    </Dialog>
  );
}

/** 新增时的样例区：点一张卡即填充下方表单；编辑已有 server 时不显示 */
function TemplateGrid({ appliedKey, onPick }: { appliedKey: string | null; onPick: (t: ServerTemplate) => void }) {
  const applied = TEMPLATES.find((t) => t.key === appliedKey);
  return (
    <div className="mb-4 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
      <p className="mb-2 text-xs font-medium text-slate-500">从样例开始——点一张卡片自动填充下方表单，再按需微调：</p>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        {TEMPLATES.map((t) => (
          <button
            key={t.key}
            type="button"
            data-testid={`tpl-${t.key}`}
            title={t.desc}
            onClick={() => onPick(t)}
            className={`rounded-lg border px-2.5 py-1.5 text-left transition ${
              appliedKey === t.key
                ? 'border-brand-500 bg-brand-50 ring-1 ring-brand-500'
                : 'border-slate-200 bg-white hover:border-brand-400 hover:shadow-card-hover'
            }`}
          >
            <span className="flex items-center gap-1 text-xs font-semibold text-slate-700">
              <span className="truncate">{t.name}</span>
              {t.transport === 'http' && <Badge tone="blue">远程</Badge>}
            </span>
            <span className="mt-0.5 block truncate text-[11px] leading-tight text-slate-400">{t.desc}</span>
          </button>
        ))}
      </div>
      {applied?.note !== undefined && <p className="mt-2 text-xs text-amber-600">已套用 {applied.name}：{applied.note}</p>}
    </div>
  );
}
