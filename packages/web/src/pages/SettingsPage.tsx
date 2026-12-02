import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import type { AutostartInfo, BackupGroups, SettingsInfo, StatusInfo, UpdateCheckInfo } from '../api';
import { ExportConfigModal, ImportConfigModal } from '../components/MigrationModals';
import { GITHUB_REPO_URL, openExternalUrl, THEMES, useTheme } from '../theme';
import { Badge, Btn, Card, ErrorBanner, GitHubIcon, Icon, OkBanner, Toggle, useToast } from '../ui';

// 统一控件尺码：所有输入框 / 下拉框 / 操作按钮均 h-9（36px），字段标签统一 text-xs font-medium，
// 保证设置页 4 张卡片上下左右网格严丝合缝对齐。
const fieldLabelCls = 'mb-1.5 flex h-5 items-center text-xs font-medium text-slate-600';
const ctrlInputCls =
  'h-9 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 shadow-sm transition placeholder:text-slate-400 hover:border-slate-400 focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-500/10';
const ctrlSelectCls =
  'h-9 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-700 shadow-sm transition hover:border-slate-400 focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-500/10';

export function SettingsPage(props: {
  updateCheck?: UpdateCheckInfo;
  checkingUpdate?: boolean;
  onCheckUpdate?: () => void;
  onOpenUpdateModal?: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { theme, setTheme } = useTheme();
  const [activeModal, setActiveModal] = useState<'none' | 'export' | 'import'>('none');

  const status = useQuery({
    queryKey: ['status'],
    queryFn: () => api.get<StatusInfo>('/api/status'),
    refetchInterval: 10_000,
  });
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.get<SettingsInfo>('/api/settings'),
  });
  const autostart = useQuery({
    queryKey: ['autostart'],
    queryFn: () => api.get<AutostartInfo>('/api/autostart'),
  });
  const backups = useQuery({
    queryKey: ['backups'],
    queryFn: () => api.get<BackupGroups>('/api/backups'),
  });

  // —— 端口 / 日志级别 ——
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const savePort = useMutation({
    mutationFn: (port: number) => api.patch('/api/settings', { port }),
    onSuccess: () => {
      toast.ok('端口已保存，重启 daemon 后生效');
      setPortDraft(null);
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
    },
    onError: (e) => toast.err(`保存失败：${String(e)}`),
  });
  const saveLogLevel = useMutation({
    mutationFn: (logLevel: string) => api.patch('/api/settings', { logLevel }),
    onSuccess: () => {
      toast.ok('日志级别已生效');
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
    },
    onError: (e) => toast.err(`保存失败：${String(e)}`),
  });

  // —— 开机自启 ——
  const setAutostart = useMutation({
    mutationFn: (installed: boolean) => api.put<AutostartInfo>('/api/autostart', { installed }),
    onSuccess: (data) => {
      toast.ok(data.installed ? '已开启开机自启' : '已关闭开机自启');
      void queryClient.invalidateQueries({ queryKey: ['autostart'] });
    },
    onError: (e) => toast.err(`操作失败：${String(e)}`),
  });

  // —— 恢复备份 ——
  const [backupTab, setBackupTab] = useState<'agent' | 'config'>('agent');
  const [agentSel, setAgentSel] = useState('');
  const groups = backups.data?.groups ?? [];
  const currentGroup = groups.find((g) => g.agentType === agentSel) ?? groups[0];
  const files = currentGroup?.files ?? [];
  const restore = useMutation({
    mutationFn: (p: { agentType: string; name: string }) => api.post('/api/backups/restore', p),
    onSuccess: (_data, vars) => {
      toast.ok(`已恢复 ${vars.name}`);
      void queryClient.invalidateQueries({ queryKey: ['backups'] });
    },
    onError: (e) => toast.err(`恢复失败：${String(e)}`),
  });
  const configBackups = backups.data?.configBackups ?? [];
  const restoreConfig = useMutation({
    mutationFn: (name: string) => api.post('/api/backups/restore', { name, config: true }),
    onSuccess: () => {
      toast.ok('管理配置已回滚并重载');
      void queryClient.invalidateQueries();
    },
    onError: (e) => toast.err(`恢复失败：${String(e)}`),
  });

  // —— 打开数据目录 ——
  const openDir = useMutation({
    mutationFn: () => api.post('/api/settings/open-dir'),
    onError: (e) => toast.err(`打开失败：${String(e)}`),
  });

  // —— Agent 管理技能（教本机 Agent 用 beaver CLI 维护配置） ——
  const adminSkill = useQuery({
    queryKey: ['admin-skill'],
    queryFn: () => api.get<{ installed: boolean; description?: string }>('/api/admin-skill'),
  });
  const installAdminSkill = useMutation({
    mutationFn: () => api.post('/api/admin-skill/install', {}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-skill'] });
      void queryClient.invalidateQueries({ queryKey: ['skills'] });
      toast.ok('已安装/更新管理技能，并启用到全部支持的 Agent');
    },
    onError: (e) => toast.err(`安装失败：${String(e)}`),
  });

  const s = settings.data;
  const st = status.data;
  const currentThemeMeta = THEMES.find((t) => t.id === theme) ?? THEMES[0];
  const hasUpdate = props.updateCheck?.hasUpdate === true;

  return (
    <div className="space-y-4">
      {/* 卡片 1：常规与外观主题 */}
      <Card title="常规">
        {/* 页面主题三选一：三列等宽卡片 */}
        <div className="mb-5">
          <span className={fieldLabelCls}>页面主题</span>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {THEMES.map((t) => {
              const active = theme === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  data-testid={`settings-theme-${t.id}`}
                  onClick={() => setTheme(t.id)}
                  className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-all duration-150 ${
                    active
                      ? 'border-brand-500 bg-brand-50/70 ring-1 ring-brand-500/30'
                      : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    {/* 迷你三色预览方块：画布 + 侧栏 + 主色 */}
                    <span
                      className="flex h-8 w-10 shrink-0 overflow-hidden rounded-lg border border-black/15"
                      style={{ background: t.canvas }}
                    >
                      <span className="h-full w-3.5" style={{ background: t.sidebar }} />
                      <span className="flex flex-1 items-end justify-end p-1">
                        <span className="h-2 w-3.5 rounded-sm" style={{ background: t.accent }} />
                      </span>
                    </span>
                    <div className="min-w-0 leading-tight">
                      <div className="text-sm font-medium text-slate-900">{t.label}</div>
                      <div className="mt-0.5 truncate text-xs text-slate-500">{t.tag}</div>
                    </div>
                  </div>
                  {active && <Icon name="checkPlain" className="h-4 w-4 shrink-0 text-brand-600" />}
                </button>
              );
            })}
          </div>
        </div>

        {/* 2×2 严格等宽等高常规网格 */}
        <div className="grid grid-cols-1 gap-x-6 gap-y-4 border-t border-slate-100 pt-4 md:grid-cols-2">
          <div>
            <div className="mb-1.5 flex h-5 items-center justify-between gap-2">
              <label htmlFor="settings-port" className="text-xs font-medium text-slate-600">
                监听端口
              </label>
              {(st?.port ?? 0) !== (st?.configuredPort ?? 0) && (
                <Badge tone="amber">实际端口 {st?.port}</Badge>
              )}
            </div>
            <div className="flex items-center gap-2">
              <input
                id="settings-port"
                data-testid="settings-port"
                className={`${ctrlInputCls} flex-1 font-mono`}
                type="number"
                min={1}
                max={65535}
                value={portDraft ?? String(s?.port ?? '')}
                onChange={(e) => setPortDraft(e.target.value)}
              />
              <Btn
                kind="primary"
                className="h-9! w-24! px-0!"
                disabled={portDraft === null || Number(portDraft) === s?.port || !/^\d+$/.test(portDraft)}
                onClick={() => savePort.mutate(Number(portDraft))}
              >
                保存
              </Btn>
            </div>
          </div>

          <div>
            <label htmlFor="settings-loglevel" className={fieldLabelCls}>
              日志级别
            </label>
            <select
              id="settings-loglevel"
              data-testid="settings-loglevel"
              className={ctrlSelectCls}
              value={s?.logLevel ?? 'info'}
              onChange={(e) => saveLogLevel.mutate(e.target.value)}
            >
              <option value="debug">debug</option>
              <option value="info">info</option>
              <option value="warn">warn</option>
              <option value="error">error</option>
            </select>
          </div>

          <div>
            <span className={fieldLabelCls}>开机自启</span>
            <div className="flex h-9 items-center justify-between rounded-lg border border-slate-200 bg-slate-50/50 px-3">
              <span className="text-sm text-slate-700">登录时启动 daemon</span>
              <Toggle
                testId="settings-autostart"
                checked={autostart.data?.installed === true}
                disabled={setAutostart.isPending}
                onChange={(v) => setAutostart.mutate(v)}
              />
            </div>
          </div>

          <div>
            <span className={fieldLabelCls}>数据目录</span>
            <div className="flex items-center gap-2">
              <div
                title={st?.homeDir}
                className="flex h-9 min-w-0 flex-1 items-center rounded-lg border border-slate-200 bg-slate-50/60 px-3 font-mono text-xs text-slate-600"
              >
                <span className="truncate">{st?.homeDir}</span>
              </div>
              <Btn className="h-9! w-24! px-0!" onClick={() => openDir.mutate()}>
                打开目录
              </Btn>
            </div>
          </div>

          <div>
            <span className={fieldLabelCls}>Agent 管理技能</span>
            <div className="flex items-center gap-2">
              <div
                title="安装后，本机 Agent 就能用 beaver 命令维护配置（新增 MCP、装 Skill、分发、同步）"
                className="flex h-9 min-w-0 flex-1 items-center rounded-lg border border-slate-200 bg-slate-50/60 px-3"
              >
                {adminSkill.data?.installed ? (
                  <span className="truncate text-sm text-slate-700">
                    已安装
                    {adminSkill.data.description ? (
                      <span className="text-slate-400"> · {adminSkill.data.description}</span>
                    ) : null}
                  </span>
                ) : (
                  <span className="truncate text-sm text-slate-400">
                    未安装——装了它，本机 Agent 就能用 beaver 命令维护配置
                  </span>
                )}
              </div>
              <Btn
                className="h-9! w-24! px-0!"
                testId="settings-admin-skill"
                disabled={installAdminSkill.isPending}
                onClick={() => installAdminSkill.mutate()}
              >
                {adminSkill.data?.installed ? '更新内容' : '安装'}
              </Btn>
            </div>
          </div>
        </div>
      </Card>

      {/* 卡片 2：配置迁移（完整导出与跨机导入） */}
      <Card title="配置迁移">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="gray">MCP Server {st?.serverCount ?? 0}</Badge>
            <Badge tone="gray">分组 {st?.groupCount ?? 0}</Badge>
            <Badge tone="gray">聚合网关 {(st?.customGatewayCount ?? 0) + 1}</Badge>
            <Badge tone="gray">Skill {st?.skillCount ?? 0}</Badge>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Btn
              testId="btn-open-export"
              className="h-9! w-28! px-0!"
              onClick={() => setActiveModal('export')}
            >
              <Icon name="download" className="h-4 w-4" />
              导出配置
            </Btn>
            <Btn
              kind="primary"
              testId="btn-open-import"
              className="h-9! w-28! px-0!"
              onClick={() => setActiveModal('import')}
            >
              <Icon name="upload" className="h-4 w-4" />
              导入配置
            </Btn>
          </div>
        </div>
      </Card>

      {/* 卡片 3：备份与恢复 */}
      <Card title="备份与恢复">
        <ErrorBanner message={restore.error !== null ? String(restore.error) : null} />
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex h-9 items-center gap-1 rounded-lg bg-slate-100 p-1">
            {(
              [
                { key: 'agent', label: 'Agent 配置备份' },
                { key: 'config', label: '管理配置自身' },
              ] as const
            ).map((t) => (
              <button
                key={t.key}
                type="button"
                data-testid={`backup-tab-${t.key}`}
                onClick={() => setBackupTab(t.key)}
                className={`h-7 rounded-md px-3 text-xs font-medium transition-colors ${
                  backupTab === t.key ? 'bg-white text-brand-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {backupTab === 'agent' && groups.length > 0 && (
            <select
              data-testid="backup-agent"
              className={`${ctrlSelectCls} w-56!`}
              value={currentGroup?.agentType ?? ''}
              onChange={(e) => setAgentSel(e.target.value)}
            >
              {groups.map((g) => (
                <option key={g.agentType} value={g.agentType}>
                  {g.displayName ?? g.agentType}（{g.files.length} 份）
                </option>
              ))}
            </select>
          )}
        </div>

        {backupTab === 'agent' ? (
          groups.length === 0 ? (
            <p className="py-2 text-sm text-slate-400">暂无 Agent 配置备份</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs font-medium text-slate-400">
                  <th className="w-40 px-2 py-2 font-medium">时间</th>
                  <th className="px-3 py-2 font-medium">文件</th>
                  <th className="w-40 px-2 py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {files.map((f, k) => (
                  <tr
                    key={f.name}
                    data-testid={`backup-row-${k}`}
                    className="border-b border-slate-100 transition-colors last:border-b-0 hover:bg-slate-50/60"
                  >
                    <td className="px-2 py-2.5 text-slate-600" title={f.modifiedAt}>
                      {relativeTime(f.modifiedAt)}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-xs text-slate-600">{f.name}</td>
                    <td className="px-2 py-2.5 text-right">
                      <div className="flex items-center justify-end gap-3">
                        <button
                          type="button"
                          disabled
                          title="需后端差异接口"
                          className="cursor-not-allowed text-xs font-medium text-slate-400"
                        >
                          预览差异
                        </button>
                        <Btn
                          small
                          testId={`btn-restore-${k}`}
                          disabled={restore.isPending}
                          onClick={() => restore.mutate({ agentType: currentGroup?.agentType ?? '', name: f.name })}
                        >
                          恢复
                        </Btn>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : configBackups.length === 0 ? (
          <p className="py-2 text-sm text-slate-400">暂无管理配置备份</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-xs font-medium text-slate-400">
                <th className="w-40 px-2 py-2 font-medium">时间</th>
                <th className="px-3 py-2 font-medium">文件</th>
                <th className="w-40 px-2 py-2 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {configBackups.map((f, k) => (
                <tr
                  key={f.name}
                  data-testid={`config-backup-row-${k}`}
                  className="border-b border-slate-100 transition-colors last:border-b-0 hover:bg-slate-50/60"
                >
                  <td className="px-2 py-2.5 text-slate-600" title={f.modifiedAt}>
                    {relativeTime(f.modifiedAt)}
                  </td>
                  <td className="px-3 py-2.5 font-mono text-xs text-slate-600">{f.name}</td>
                  <td className="px-2 py-2.5 text-right">
                    <Btn
                      small
                      testId={`btn-rollback-${k}`}
                      disabled={restoreConfig.isPending}
                      onClick={() => restoreConfig.mutate(f.name)}
                    >
                      回滚
                    </Btn>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {restore.isSuccess && <OkBanner message="恢复完成" />}
        {restoreConfig.isSuccess && <OkBanner message="配置已回滚" />}
      </Card>

      {/* 卡片 4：关于与版本更新 */}
      <Card title="关于">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-slate-900">Beaver —— Every agent&apos;s gear. One dam.</span>
              <Badge tone="gray">v{st?.version}</Badge>
              {hasUpdate && props.updateCheck && (
                <button type="button" onClick={props.onOpenUpdateModal}>
                  <Badge tone="blue">新版本 v{props.updateCheck.latestVersion}</Badge>
                </button>
              )}
            </div>
            <div className="text-xs text-slate-500">
              运行 {Math.floor((st?.uptimeSec ?? 0) / 60)} 分钟 · GitHub: hxgh776/beaver
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Btn
              testId="settings-github"
              className="h-9! w-28! px-0!"
              onClick={() => void openExternalUrl(GITHUB_REPO_URL)}
            >
              <GitHubIcon className="h-4 w-4" />
              GitHub
            </Btn>
            <Btn
              testId="settings-check-update"
              className="h-9! w-28! px-0!"
              disabled={props.checkingUpdate}
              onClick={props.onCheckUpdate}
            >
              {props.checkingUpdate ? '检查中…' : '检查更新'}
            </Btn>
            {hasUpdate && (
              <Btn
                kind="primary"
                testId="settings-do-update"
                className="h-9! w-28! px-0!"
                onClick={props.onOpenUpdateModal}
              >
                立即更新
              </Btn>
            )}
          </div>
        </div>
      </Card>

      <ExportConfigModal
        open={activeModal === 'export'}
        onClose={() => setActiveModal('none')}
        status={st}
        themeLabel={currentThemeMeta.label}
      />

      <ImportConfigModal
        open={activeModal === 'import'}
        onClose={() => setActiveModal('none')}
      />
    </div>
  );
}

/** 相对时间：ISO → 「10 分钟前 / 昨天 23:41 / 11 月 27 日」 */
function relativeTime(iso: string): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso;
  const diff = Date.now() - t;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const d = new Date(t);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}
