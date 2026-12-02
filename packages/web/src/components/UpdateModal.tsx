import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import type { UpdateCheckInfo, UpdateProgress } from '../api';
import { Dialog } from '../motion';
import { GITHUB_REPO_URL, openExternalUrl } from '../theme';
import { Badge, Btn, ErrorBanner, Icon, Spinner, Toggle, useToast } from '../ui';

function formatBytes(n: number): string {
  if (n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 10);
}

export function UpdateModal(props: {
  open: boolean;
  onClose: () => void;
  checkData?: UpdateCheckInfo;
  autoCheckUpdate: boolean;
  onToggleAutoCheck: (v: boolean) => void;
  onRecheck: () => void;
  checking: boolean;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [restarting, setRestarting] = useState(false);

  const progress = useQuery({
    queryKey: ['update-status'],
    queryFn: () => api.get<UpdateProgress>('/api/update/status'),
    enabled: props.open,
    refetchInterval: (q) => {
      const p = q.state.data?.phase;
      return p === 'downloading' || p === 'verifying' || p === 'applying' ? 400 : false;
    },
  });

  const startDownload = useMutation({
    mutationFn: () => api.post<UpdateProgress>('/api/update/download'),
    onSuccess: (data) => {
      qc.setQueryData(['update-status'], data);
    },
    onError: (e) => toast.err(`启动下载失败：${String(e)}`),
  });

  const cancelDownload = useMutation({
    mutationFn: () => api.post<UpdateProgress>('/api/update/cancel'),
    onSuccess: (data) => {
      qc.setQueryData(['update-status'], data);
    },
  });

  const applyUpdate = useMutation({
    mutationFn: () => api.post<{ ok: boolean }>('/api/update/apply'),
    onSuccess: () => {
      setRestarting(true);
      toast.ok('正在重启并应用新版本…');
    },
    onError: (e) => toast.err(`应用更新失败：${String(e)}`),
  });

  // 重启期间轮询 /api/status，待新 daemon 上线后自动刷新界面
  useEffect(() => {
    if (!restarting) return;
    let alive = true;
    const timer = window.setInterval(async () => {
      try {
        await api.get('/api/status');
        if (alive) {
          window.clearInterval(timer);
          window.location.reload();
        }
      } catch {
        // 重启中连接短暂中断属于正常现象
      }
    }, 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [restarting]);

  const st = progress.data;
  const phase = restarting ? 'applying' : (st?.phase ?? 'idle');
  const chk = props.checkData;
  const releaseUrl = st?.releaseUrl || chk?.releaseUrl || `${GITHUB_REPO_URL}/releases`;

  const inProgress = phase === 'downloading' || phase === 'verifying';
  const isReady = phase === 'ready';
  const isError = phase === 'error';
  const isApplying = phase === 'applying';

  const title = isApplying
    ? '正在重启 Beaver'
    : inProgress || isReady || isError
      ? '更新 Beaver'
      : chk?.hasUpdate
        ? '发现新版本'
        : '检查更新';

  const footer = (() => {
    if (isApplying) {
      return (
        <div className="flex items-center gap-2 text-xs text-slate-500">
          <Spinner className="h-3.5 w-3.5 text-brand-500" />
          等待新版本服务就绪…
        </div>
      );
    }
    if (inProgress) {
      return (
        <Btn onClick={() => cancelDownload.mutate()} disabled={cancelDownload.isPending}>
          取消下载
        </Btn>
      );
    }
    if (isReady) {
      return (
        <>
          <Btn onClick={props.onClose}>稍后重启</Btn>
          <Btn kind="primary" testId="btn-update-apply" onClick={() => applyUpdate.mutate()} disabled={applyUpdate.isPending}>
            立即重启应用
          </Btn>
        </>
      );
    }
    if (isError) {
      return (
        <>
          <Btn onClick={() => void openExternalUrl(releaseUrl)}>
            手动下载
            <Icon name="externalLink" className="h-3.5 w-3.5" />
          </Btn>
          <Btn kind="primary" onClick={() => startDownload.mutate()} disabled={startDownload.isPending}>
            重试
          </Btn>
        </>
      );
    }
    if (chk?.hasUpdate) {
      return (
        <div className="flex w-full items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => void openExternalUrl(releaseUrl)}
            className="inline-flex items-center gap-1 text-xs font-medium text-brand-600 hover:underline"
          >
            手动下载
            <Icon name="externalLink" className="h-3.5 w-3.5" />
          </button>
          <div className="flex items-center gap-2">
            <Btn onClick={props.onClose}>稍后再说</Btn>
            <Btn
              kind="primary"
              testId="btn-update-download"
              onClick={() => startDownload.mutate()}
              disabled={startDownload.isPending}
            >
              立即更新
            </Btn>
          </div>
        </div>
      );
    }
    return (
      <>
        <Btn onClick={props.onRecheck} disabled={props.checking}>
          {props.checking ? '检查中…' : '重新检查'}
        </Btn>
        <Btn kind="primary" onClick={props.onClose}>
          关闭
        </Btn>
      </>
    );
  })();

  return (
    <Dialog open={props.open} onClose={isApplying ? () => {} : props.onClose} title={title} footer={footer}>
      {isApplying ? (
        <div className="flex flex-col items-center gap-3 py-6 text-center">
          <Spinner className="h-6 w-6 text-brand-500" />
          <div className="text-sm font-medium text-slate-900">新版本已写入，正在重启 daemon…</div>
          <div className="text-xs text-slate-500">配置与数据已自动保留，重启完成后页面自动刷新。</div>
        </div>
      ) : inProgress || isReady || isError ? (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
              <span>v{chk?.currentVersion ?? '—'}</span>
              <span className="text-slate-400">→</span>
              <Badge tone="blue">v{st?.targetVersion || chk?.latestVersion}</Badge>
            </div>
            {st?.assetName && <span className="truncate font-mono text-xs text-slate-500">{st.assetName}</span>}
          </div>

          {/* 三步状态指示 */}
          <div className="flex items-center gap-2 text-xs">
            <StepPill active={phase === 'downloading'} done={phase === 'verifying' || isReady} label="1 下载" />
            <StepPill active={phase === 'verifying'} done={isReady} label="2 校验 SHA256" />
            <StepPill active={isReady} done={false} label="3 重启应用" />
          </div>

          {inProgress && (
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                <div
                  className="h-full rounded-full bg-brand-500 transition-[width] duration-200"
                  style={{ width: `${Math.max(4, st?.percent ?? 0)}%` }}
                />
              </div>
              <div className="mt-2.5 flex items-center justify-between text-xs tabular-nums">
                <span className="font-medium text-slate-800">
                  {phase === 'verifying'
                    ? '正在校验 SHA256 与解包…'
                    : `${st?.percent ?? 0}% · ${formatBytes(st?.downloadedBytes ?? 0)} / ${formatBytes(st?.totalBytes ?? 0)}`}
                </span>
                {phase === 'downloading' && (st?.speedBps ?? 0) > 0 && (
                  <span className="text-slate-500">{formatBytes(st?.speedBps ?? 0)}/s</span>
                )}
              </div>
            </div>
          )}

          {isReady && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4">
              <div className="flex items-center gap-2">
                <Badge tone="green">{st?.sha256Verified ? 'SHA256 校验通过' : '已就绪'}</Badge>
                <span className="text-sm font-medium text-slate-900">v{st?.targetVersion} 已准备就绪</span>
              </div>
              {st?.sha256 && (
                <div className="mt-2 truncate font-mono text-xs text-slate-500" title={st.sha256}>
                  SHA256: {st.sha256.slice(0, 24)}…
                </div>
              )}
            </div>
          )}

          {isError && <ErrorBanner message={st?.error || '下载更新包失败'} />}
        </div>
      ) : chk?.hasUpdate ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Badge tone="gray">v{chk.currentVersion}</Badge>
              <span className="text-xs text-slate-400">→</span>
              <Badge tone="blue">v{chk.latestVersion}</Badge>
              {chk.publishedAt && <span className="text-xs text-slate-500">{formatDate(chk.publishedAt)}</span>}
            </div>
            <button
              type="button"
              onClick={() => void openExternalUrl(releaseUrl)}
              className="inline-flex items-center gap-1 text-xs font-medium text-brand-600 hover:underline"
            >
              GitHub Release
              <Icon name="externalLink" className="h-3.5 w-3.5" />
            </button>
          </div>

          <div>
            <div className="mb-2 text-xs font-medium text-slate-500">更新内容</div>
            <div className="max-h-52 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-sm leading-relaxed whitespace-pre-wrap text-slate-700">
              {chk.releaseNotes || '请前往 GitHub Release 页面查看完整更新说明。'}
            </div>
          </div>

          <div className="flex items-center justify-between pt-1">
            <span className="text-sm text-slate-700">启动时自动检查更新</span>
            <Toggle checked={props.autoCheckUpdate} onChange={props.onToggleAutoCheck} />
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 p-4">
            <div>
              <div className="text-sm font-medium text-slate-900">
                {chk?.noReleaseYet ? 'GitHub Releases 尚无正式发布' : '当前已是最新版本'}
              </div>
              <div className="mt-1 text-xs text-slate-500">当前版本 v{chk?.currentVersion ?? '—'}</div>
            </div>
            <Badge tone="green">最新</Badge>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm text-slate-700">启动时自动检查更新</span>
            <Toggle checked={props.autoCheckUpdate} onChange={props.onToggleAutoCheck} />
          </div>
        </div>
      )}
    </Dialog>
  );
}

function StepPill({ active, done, label }: { active: boolean; done: boolean; label: string }) {
  const cls = done
    ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
    : active
      ? 'border-brand-300 bg-brand-50 text-brand-700 font-medium'
      : 'border-slate-200 bg-white text-slate-400';
  return <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 ${cls}`}>{label}</span>;
}
