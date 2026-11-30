import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import type { CallRecordDTO, GatewayInfo } from '../api';
import { Badge, Card, CopyBtn, formatLocalDateTime, formatLocalTime, rowCls, selectCls, theadCls } from '../ui';

// —— 调用日志（2026-11-30 评审定稿）：
// scope 不进表格列，只做筛选条（aggregate / single:* / agent:* / debug）；
// 按 Server 过滤同时作用于调用记录与 stderr；失败行「进程日志 ›」直达下方日志面板。 —— //

type ScopeFilter = 'all' | 'aggregate' | 'single' | 'agent' | 'debug';

const SCOPE_FILTERS: Array<{ key: ScopeFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'aggregate', label: '聚合端点' },
  { key: 'single', label: '单 Server' },
  { key: 'agent', label: '按 Agent' },
  { key: 'debug', label: '调试' },
];

export function LogsPage() {
  const [scope, setScope] = useState<ScopeFilter>('all');
  const [server, setServer] = useState('');
  const [failOnly, setFailOnly] = useState(false);
  const logPre = useRef<HTMLPreElement>(null);
  const stderrCard = useRef<HTMLDivElement>(null);

  const calls = useQuery({
    queryKey: ['calls'],
    queryFn: () => api.get<{ calls: CallRecordDTO[] }>('/api/logs/calls'),
    refetchInterval: 3000,
  });
  const gateway = useQuery({
    queryKey: ['gateway'],
    queryFn: () => api.get<GatewayInfo>('/api/gateway'),
    refetchInterval: 5000,
  });
  const upstreams = gateway.data?.upstreams ?? [];
  const current = server !== '' ? server : (upstreams[0]?.id ?? '');
  const logs = useQuery({
    queryKey: ['upstream-logs', current],
    queryFn: () => api.get<{ lines: string[] }>(`/api/servers/${current}/logs`),
    enabled: current !== '',
    refetchInterval: 3000,
  });

  // 日志追加后自动滚到底部，始终看到最新输出
  const lineCount = logs.data?.lines.length ?? 0;
  useEffect(() => {
    const el = logPre.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [lineCount, current]);

  // 后端存的是 UTC ISO 时间；这里转浏览器本地时区显示
  const all = (calls.data?.calls ?? []).slice().reverse();
  const inScope = (c: CallRecordDTO): boolean => {
    switch (scope) {
      case 'aggregate':
        return c.scope === 'aggregate';
      case 'single':
        return c.scope.startsWith('single:');
      case 'agent':
        return c.scope.startsWith('agent:');
      case 'debug':
        return c.scope === 'debug';
      default:
        return true;
    }
  };
  const list = all.filter((c) => inScope(c) && (server === '' || c.serverId === server) && (!failOnly || !c.ok));

  const jumpToLogs = (serverId: string): void => {
    setServer(serverId);
    stderrCard.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div>
      <Card
        title="网关调用日志"
        subtitle={`时间为本机时区（UTC${getTimezoneSuffix()}），每 3 秒自动刷新；最多保留最近 200 条`}
        actions={
          <div className="flex items-center gap-2">
            <select
              className={selectCls}
              value={server}
              onChange={(e) => setServer(e.target.value)}
              aria-label="按 Server 过滤"
            >
              <option value="">全部 Server</option>
              {upstreams.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.id}
                </option>
              ))}
            </select>
            <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-slate-600">
              <input
                type="checkbox"
                data-testid="logs-fail-only"
                checked={failOnly}
                onChange={(e) => setFailOnly(e.target.checked)}
                className="h-3.5 w-3.5"
              />
              只看失败
            </label>
          </div>
        }
      >
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          {SCOPE_FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              data-testid={`logs-scope-${f.key}`}
              onClick={() => setScope(f.key)}
              className={`inline-flex h-7 items-center rounded-full border px-3 text-xs font-medium transition-colors ${
                scope === f.key
                  ? 'border-brand-500 bg-brand-50 text-brand-700'
                  : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300 hover:text-slate-700'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="max-h-[46vh] overflow-y-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-white">
              <tr className={theadCls}>
                <th className="py-2">时间</th>
                <th className="py-2">Server</th>
                <th className="py-2">工具</th>
                <th className="py-2">结果</th>
                <th className="py-2">耗时</th>
                <th className="py-2">错误</th>
              </tr>
            </thead>
            <tbody>
              {list.map((c, i) => (
                <tr key={`${c.ts}-${i}`} className={rowCls}>
                  <td className="whitespace-nowrap py-2 font-mono text-xs tabular-nums text-slate-500" title={formatLocalDateTime(c.ts)}>
                    {formatLocalTime(c.ts)}
                  </td>
                  <td className="py-2">{c.serverId}</td>
                  <td className="py-2 font-medium text-slate-700">{c.tool}</td>
                  <td className="py-2">
                    {c.ok ? <Badge tone="green">ok</Badge> : <Badge tone="red">fail</Badge>}
                  </td>
                  <td className="py-2 tabular-nums text-slate-600">{c.durationMs}ms</td>
                  <td className="py-2 text-xs text-rose-600">{c.error ?? ''}</td>
                  <td className="py-2 text-right">
                    {!c.ok && (
                      <button
                        type="button"
                        onClick={() => jumpToLogs(c.serverId)}
                        className="whitespace-nowrap text-xs font-medium text-brand-600 transition-colors hover:text-brand-700"
                        title={`查看 ${c.serverId} 的进程日志`}
                      >
                        进程日志 ›
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {list.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-slate-400">
                    {failOnly ? '没有失败的调用记录。' : '暂无调用记录。'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>

      <div ref={stderrCard} className="mt-4 scroll-mt-4">
        <Card
          title="MCP Server 日志（stderr）"
          actions={
            <div className="flex items-center gap-2">
              <select className={selectCls} value={current} onChange={(e) => setServer(e.target.value)}>
                {upstreams.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.id}
                  </option>
                ))}
              </select>
              {lineCount > 0 && <CopyBtn text={(logs.data?.lines ?? []).join('\n')} />}
            </div>
          }
        >
          <pre
            ref={logPre}
            data-testid="upstream-logs"
            className="max-h-[32vh] overflow-auto rounded-xl bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-200 ring-1 ring-white/10"
          >
            {(logs.data?.lines ?? []).join('\n') || '（无输出）'}
          </pre>
        </Card>
      </div>
    </div>
  );
}

function getTimezoneSuffix(): string {
  const offset = -new Date().getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const h = Math.floor(Math.abs(offset) / 60);
  const m = Math.abs(offset) % 60;
  return `${sign}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
