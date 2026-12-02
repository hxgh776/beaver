import { useMutation, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { motion } from 'motion/react';
import { api, sortAgents } from '../api';
import type { AgentInfo, RuntimeTool, StatusInfo } from '../api';
import { Badge, Btn, Icon, useToast } from '../ui';
import { ease, spring } from '../motion';
import type { TabKey } from '../App';

/** 探测结果徽章：候选配置文件存在 →「已安装」；否则「未发现」 */
function DetectBadge({ agent }: { agent: AgentInfo }) {
  if (agent.detected) {
    return (
      <span title={`检测到配置文件：${agent.configPaths[0]}`}>
        <Badge tone="green">已安装</Badge>
      </span>
    );
  }
  return (
    <span title="未发现配置文件">
      <Badge tone="gray">未发现</Badge>
    </span>
  );
}

export function StatusPage({ onNavigate }: { onNavigate?: (tab: TabKey) => void }) {
  const toast = useToast();

  const status = useQuery({ queryKey: ['status'], queryFn: () => api.get<StatusInfo>('/api/status') });
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.get<{ agents: AgentInfo[] }>('/api/agents?refresh=1'),
  });
  const environment = useQuery({
    queryKey: ['environment'],
    queryFn: () => api.get<{ tools: RuntimeTool[] }>('/api/environment'),
  });

  const rerunDetect = useMutation({
    mutationFn: () => agents.refetch(),
    onSuccess: (res) => {
      const list = res.data?.agents ?? [];
      const installed = list.filter((a) => a.detected).length;
      toast.ok(`探测完成：${installed} 个已安装，${list.length - installed} 个未发现`);
    },
    onError: (e) => toast.err(`探测失败：${String((e as Error).message)}`),
  });

  const agentList = sortAgents(agents.data?.agents ?? []);
  const detectedCount = agentList.filter((a) => a.detected).length;

  return (
    <div>
      {/* 顶部一行指标：1024px+（含 1264px 桌面默认窗）单行 5 列对齐原型 */}
      <div className="mb-4 grid grid-cols-2 gap-2.5 lg:grid-cols-5">
        <Kpi label="已运行">{formatUptime(status.data?.uptimeSec ?? 0)}</Kpi>
        <Kpi label="端口">{status.data?.port}</Kpi>
        <Kpi label="MCP Server · 分组 · 绑定">
          {status.data?.serverCount} / {status.data?.groupCount ?? 0} / {status.data?.bindingCount}
        </Kpi>
        <Kpi label="已安装 Agent">
          {detectedCount} / {agentList.length}
        </Kpi>
        <Kpi label="数据目录">
          <span className="block truncate font-mono text-xs leading-5" title={status.data?.homeDir}>
            {status.data?.homeDir}
          </span>
        </Kpi>
      </div>

      {/* 运行环境一行：紧凑芯片，用途与版本收进 hover 提示 */}
      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200/80 bg-white px-4 py-2.5 shadow-card">
        <span className="mr-1 shrink-0 text-xs text-slate-400">运行环境</span>
        {(environment.data?.tools ?? []).map((t) => (
          <span
            key={t.name}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs ${
              t.found
                ? 'border-slate-200 bg-slate-50/70 text-slate-700'
                : 'border-rose-200 bg-rose-50/60 text-rose-700'
            }`}
            title={`${t.role}${t.version !== undefined ? ` · ${t.version}` : ''}`}
          >
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${t.found ? 'bg-emerald-500' : 'bg-rose-500'}`} />
            <span className="font-medium">{t.name}</span>
            {!t.found && <span className="text-rose-500">· 缺失</span>}
          </span>
        ))}
      </div>

      {/* Agent 卡片：全量铺开，不分页 */}
      <section className="rounded-xl border border-slate-200/80 bg-white p-4 shadow-card">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold tracking-tight text-slate-900">Agent</h2>
          <Btn small disabled={agents.isFetching} onClick={() => void rerunDetect.mutate()} testId="redetect">
            {agents.isFetching ? '探测中…' : '重新探测'}
          </Btn>
        </div>
        {agents.isFetching && agents.data === undefined ? (
          <p data-testid="detect-progress" className="text-sm text-slate-400">
            正在扫描本机 Agent 配置文件…
          </p>
        ) : agentList.length === 0 ? (
          <p className="text-sm text-slate-400">没有扫描到任何 Agent。</p>
        ) : (
          <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
            {agentList.map((a) => (
              <motion.button
                key={a.agentType}
                data-testid={`agent-card-${a.agentType}`}
                onClick={() => onNavigate?.('sync')}
                whileTap={{ scale: 0.985 }}
                transition={spring.press}
                className="group flex min-w-0 flex-col rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-left shadow-card transition-[border-color,box-shadow] duration-200 hover:border-brand-300 hover:shadow-card-hover"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate text-sm font-semibold text-slate-800" title={a.displayName}>
                    {a.displayName}
                  </span>
                  <DetectBadge agent={a} />
                </div>
                <div className="mt-0.5 flex items-center gap-1 text-xs text-slate-400">
                  <Icon name="chevronRight" className="h-3 w-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-60" />
                  <span className="truncate font-mono" title={a.configPaths[0]}>
                    {a.configPaths[0]}
                  </span>
                </div>
                <div className="mt-1 text-xs text-slate-500">
                  分发 <span className="font-semibold tabular-nums text-slate-700">{a.boundServerIds.length}</span> 个 MCP Server
                </div>
              </motion.button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/** 运行时长人性化：小时以上不显示秒，避免出现「1323 分 44 秒」这类难读数值 */
function formatUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h} 时 ${m} 分`;
  if (m > 0) return `${m} 分 ${Math.floor(sec % 60)} 秒`;
  return `${Math.floor(sec)} 秒`;
}

function Kpi({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 rounded-xl border border-slate-200/80 bg-white px-4 py-3 shadow-card">
      <div className="text-xs text-slate-400">{label}</div>
      <motion.div
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.25, ease: ease.out }}
        className="mt-1 truncate text-sm font-semibold tabular-nums text-slate-900"
      >
        {children}
      </motion.div>
    </div>
  );
}
