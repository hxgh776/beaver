import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, api } from '../api';
import type {
  MigrationExportResult,
  MigrationImportResult,
  MigrationPreviewReport,
  MigrationSections,
  StatusInfo,
} from '../api';
import { Dialog } from '../motion';
import { isThemeId, useTheme } from '../theme';
import { Badge, Btn, ErrorBanner, Icon, inputCls, Spinner, useToast } from '../ui';

const DEFAULT_SECTIONS: MigrationSections = {
  servers: true,
  groupsAndBindings: true,
  gateways: true,
  skills: true,
  settings: true,
};

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function triggerDownloadBase64(base64: string, filename: string): void {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const blob = new Blob([bytes], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// —— 导出配置弹窗 —— //

export function ExportConfigModal(props: {
  open: boolean;
  onClose: () => void;
  status?: StatusInfo;
  themeLabel: string;
}) {
  const toast = useToast();
  const [sections, setSections] = useState<MigrationSections>(DEFAULT_SECTIONS);
  const [includeSecrets, setIncludeSecrets] = useState(true);
  const [password, setPassword] = useState('');

  const doExport = useMutation({
    mutationFn: () =>
      api.post<MigrationExportResult>('/api/migration/export', {
        sections,
        includeSecrets,
        password: password.trim(),
      }),
    onSuccess: (res) => {
      triggerDownloadBase64(res.contentBase64, res.filename);
      toast.ok(`已导出 ${res.filename}`);
      props.onClose();
    },
    onError: (e) => toast.err(`导出失败：${String(e)}`),
  });

  const anySelected = Object.values(sections).some(Boolean);
  const toggle = (k: keyof MigrationSections) => setSections((prev) => ({ ...prev, [k]: !prev[k] }));
  const s = props.status;

  const rows: Array<{ key: keyof MigrationSections; label: string; meta: string }> = [
    { key: 'servers', label: 'MCP Server', meta: `${s?.serverCount ?? 0} 个` },
    {
      key: 'groupsAndBindings',
      label: '分组与 Agent 分发',
      meta: `${s?.groupCount ?? 0} 个分组 · ${s?.bindingCount ?? 0} 条绑定`,
    },
    { key: 'gateways', label: '聚合网关端点', meta: `全量 + ${s?.customGatewayCount ?? 0} 个自定义` },
    { key: 'skills', label: 'Skill 与本地文件', meta: `${s?.skillCount ?? 0} 个 Skill` },
    { key: 'settings', label: '基础设置', meta: `端口 ${s?.configuredPort ?? 6280} · 主题 ${props.themeLabel}` },
  ];

  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title="导出配置"
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          <span className="truncate font-mono text-xs text-slate-400">
            beaver-config-{new Date().toISOString().slice(0, 10).replace(/-/g, '')}.beaver.zip
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <Btn onClick={props.onClose}>取消</Btn>
            <Btn
              kind="primary"
              testId="btn-confirm-export"
              disabled={!anySelected || doExport.isPending}
              onClick={() => doExport.mutate()}
            >
              {doExport.isPending ? '打包中…' : '导出配置包'}
            </Btn>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <div>
          <div className="mb-2 text-xs font-medium text-slate-500">导出内容</div>
          <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-slate-50/50">
            {rows.map((r) => (
              <label key={r.key} className="flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-sm">
                <span className="flex items-center gap-2.5 font-medium text-slate-800">
                  <input
                    type="checkbox"
                    checked={sections[r.key]}
                    onChange={() => toggle(r.key)}
                    className="h-4 w-4 rounded"
                  />
                  {r.label}
                </span>
                <span className="shrink-0 text-xs text-slate-500">{r.meta}</span>
              </label>
            ))}
          </div>
        </div>

        <div className="space-y-3 border-t border-slate-100 pt-4">
          <div className="text-xs font-medium text-slate-500">安全选项</div>
          <label className="flex cursor-pointer items-center gap-2.5 text-sm text-slate-800">
            <input
              type="checkbox"
              data-testid="export-include-secrets"
              checked={includeSecrets}
              onChange={(e) => setIncludeSecrets(e.target.checked)}
              className="h-4 w-4 rounded"
            />
            包含凭据（Env / Headers / URL 参数）
          </label>
          <div>
            <input
              data-testid="export-password"
              type="password"
              autoComplete="new-password"
              placeholder="压缩包加密密码（可选，留空不加密）"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={inputCls}
            />
          </div>
        </div>
      </div>
    </Dialog>
  );
}

// —— 导入配置弹窗（跨机迁移，设置页与首启向导共用） —— //

export function ImportConfigModal(props: {
  open: boolean;
  onClose: () => void;
  onImported?: (res: MigrationImportResult) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const { syncThemeFromServer } = useTheme();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [fileName, setFileName] = useState('');
  const [archiveBase64, setArchiveBase64] = useState('');
  const [password, setPassword] = useState('');
  const [preview, setPreview] = useState<MigrationPreviewReport | null>(null);
  const [sections, setSections] = useState<MigrationSections>(DEFAULT_SECTIONS);
  const [strategy, setStrategy] = useState<'merge' | 'overwrite'>('merge');
  const [syncAfter, setSyncAfter] = useState(true);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const reset = () => {
    setFileName('');
    setArchiveBase64('');
    setPassword('');
    setPreview(null);
    setSections(DEFAULT_SECTIONS);
    setStrategy('merge');
    setSyncAfter(true);
    setErrMsg(null);
  };

  const handleClose = () => {
    reset();
    props.onClose();
  };

  const runPreview = useMutation({
    mutationFn: (p: { archiveBase64: string; password?: string }) =>
      api.post<MigrationPreviewReport>('/api/migration/preview', p),
    onSuccess: (rep) => {
      setErrMsg(null);
      setPreview(rep);
      if (!rep.needsPassword) {
        setSections({
          servers: rep.servers.total > 0,
          groupsAndBindings: rep.groups.total > 0 || rep.bindingsCount > 0,
          gateways: rep.gateways.total > 0 || rep.fullGatewayAgentsCount > 0,
          skills: rep.skills.total > 0,
          settings: rep.settings !== undefined,
        });
      }
    },
    onError: (e) => {
      if (e instanceof ApiError) {
        setErrMsg(e.message);
      } else {
        setErrMsg(String(e));
      }
    },
  });

  const runImport = useMutation({
    mutationFn: () =>
      api.post<MigrationImportResult>('/api/migration/import', {
        archiveBase64,
        password: password || undefined,
        sections,
        strategy,
        syncAfter,
      }),
    onSuccess: (res) => {
      if (preview?.settings?.theme && sections.settings && isThemeId(preview.settings.theme)) {
        syncThemeFromServer(preview.settings.theme);
      }
      void qc.invalidateQueries();
      const r = res.report;
      const parts: string[] = [];
      if (r.serversAdded + r.serversUpdated > 0) parts.push(`MCP Server ${r.serversAdded + r.serversUpdated}`);
      if (r.skillsAdded + r.skillsUpdated > 0) parts.push(`Skill ${r.skillsAdded + r.skillsUpdated}`);
      if (r.groupsAdded + r.groupsUpdated > 0) parts.push(`分组 ${r.groupsAdded + r.groupsUpdated}`);
      if (r.gatewaysAdded + r.gatewaysUpdated > 0) parts.push(`网关 ${r.gatewaysAdded + r.gatewaysUpdated}`);
      const summary = parts.length > 0 ? parts.join(' · ') : '配置已更新';
      toast.ok(`导入完成：${summary}${res.syncError ? `（同步告警：${res.syncError}）` : ''}`);
      props.onImported?.(res);
      handleClose();
    },
    onError: (e) => {
      setErrMsg(e instanceof ApiError ? e.message : String(e));
    },
  });

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setErrMsg(null);
    setPassword('');
    setPreview(null);
    setFileName(file.name);
    try {
      const b64 = await fileToBase64(file);
      setArchiveBase64(b64);
      runPreview.mutate({ archiveBase64: b64 });
    } catch (e) {
      setErrMsg(String(e));
    }
  };

  const canImport =
    preview !== null &&
    !preview.needsPassword &&
    Object.values(sections).some(Boolean) &&
    !runImport.isPending;

  const toggle = (k: keyof MigrationSections) => setSections((prev) => ({ ...prev, [k]: !prev[k] }));

  return (
    <Dialog
      open={props.open}
      onClose={handleClose}
      title="导入配置"
      wide
      footer={
        <>
          <Btn onClick={handleClose}>取消</Btn>
          {preview?.needsPassword ? (
            <Btn
              kind="primary"
              testId="btn-unlock-archive"
              disabled={password === '' || runPreview.isPending}
              onClick={() => runPreview.mutate({ archiveBase64, password })}
            >
              {runPreview.isPending ? '解密中…' : '解锁预览'}
            </Btn>
          ) : (
            <Btn
              kind="primary"
              testId="btn-confirm-import"
              disabled={!canImport}
              onClick={() => runImport.mutate()}
            >
              {runImport.isPending ? '导入中…' : '开始导入'}
            </Btn>
          )}
        </>
      }
    >
      <input
        ref={fileInputRef}
        data-testid="import-file-input"
        type="file"
        accept=".zip,.beaver.zip"
        className="hidden"
        onChange={(e) => {
          void handleFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />

      <ErrorBanner message={errMsg} />

      {archiveBase64 === '' ? (
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void handleFile(e.dataTransfer.files?.[0]);
          }}
          className="flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/60 px-6 py-10 text-center"
        >
          <Icon name="upload" className="mb-3 h-7 w-7 text-slate-400" />
          <div className="text-sm font-medium text-slate-800">选择或拖入 .beaver.zip 配置包</div>
          <div className="mt-1 text-xs text-slate-500">支持另一台电脑导出的完整配置包（含加密包）</div>
          <Btn className="mt-4" onClick={() => fileInputRef.current?.click()}>
            选择配置包文件…
          </Btn>
        </div>
      ) : runPreview.isPending && preview === null ? (
        <div className="flex items-center justify-center gap-2 py-10 text-sm text-slate-500">
          <Spinner /> 正在解析配置包…
        </div>
      ) : preview !== null ? (
        <div className="space-y-4">
          {/* 顶部文件摘要 */}
          <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-semibold text-slate-900">{fileName}</span>
                {preview.manifest.encrypted && <Badge tone="amber">已加密</Badge>}
              </div>
              <div className="mt-0.5 text-xs text-slate-500">
                {preview.manifest.sourceOS} · Beaver v{preview.manifest.appVersion} ·{' '}
                {preview.manifest.exportedAt.slice(0, 10)}
              </div>
            </div>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="shrink-0 text-xs font-medium text-brand-600 hover:underline"
            >
              重新选择
            </button>
          </div>

          {preview.needsPassword ? (
            <div className="space-y-2 py-2">
              <div className="text-sm font-medium text-slate-800">该配置包已加密，请输入导出时设置的密码</div>
              <input
                data-testid="import-password"
                type="password"
                placeholder="输入压缩包密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && password !== '') {
                    runPreview.mutate({ archiveBase64, password });
                  }
                }}
                className={inputCls}
              />
            </div>
          ) : (
            <>
              <div>
                <div className="mb-2 text-xs font-medium text-slate-500">导入内容</div>
                <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-slate-50/50">
                  <ImportRow
                    checked={sections.servers}
                    disabled={preview.servers.total === 0}
                    onChange={() => toggle('servers')}
                    label="MCP Server"
                    meta={
                      preview.servers.total === 0
                        ? '无'
                        : `共 ${preview.servers.total} 个 · 新增 ${preview.servers.added} · 同名 ${preview.servers.conflict}`
                    }
                  />
                  <ImportRow
                    checked={sections.groupsAndBindings}
                    disabled={preview.groups.total === 0 && preview.bindingsCount === 0}
                    onChange={() => toggle('groupsAndBindings')}
                    label="分组与 Agent 分发"
                    meta={`${preview.groups.total} 个分组 · ${preview.bindingsCount} 条绑定`}
                  />
                  <ImportRow
                    checked={sections.gateways}
                    disabled={preview.gateways.total === 0 && preview.fullGatewayAgentsCount === 0}
                    onChange={() => toggle('gateways')}
                    label="聚合网关端点"
                    meta={`${preview.gateways.total} 个自定义端点`}
                  />
                  <ImportRow
                    checked={sections.skills}
                    disabled={preview.skills.total === 0}
                    onChange={() => toggle('skills')}
                    label="Skill 与本地文件"
                    meta={
                      preview.skills.total === 0
                        ? '无'
                        : `共 ${preview.skills.total} 个 · 新增 ${preview.skills.added} · 同名 ${preview.skills.conflict}`
                    }
                  />
                  <ImportRow
                    checked={sections.settings}
                    disabled={preview.settings === undefined}
                    onChange={() => toggle('settings')}
                    label="基础设置"
                    meta={
                      preview.settings
                        ? `端口 ${preview.settings.port ?? 6280} · 主题 ${themeNameZH(preview.settings.theme)}`
                        : '无'
                    }
                  />
                </div>
              </div>

              <div className="space-y-2 border-t border-slate-100 pt-3">
                <div className="text-xs font-medium text-slate-500">同名项处理</div>
                <label className="flex cursor-pointer items-center gap-2.5 text-sm text-slate-800">
                  <input
                    type="radio"
                    name="migration-strategy"
                    checked={strategy === 'merge'}
                    onChange={() => setStrategy('merge')}
                    className="h-4 w-4"
                  />
                  合并（保留本机已有项，仅新增缺失项）
                </label>
                <label className="flex cursor-pointer items-center gap-2.5 text-sm text-slate-800">
                  <input
                    type="radio"
                    name="migration-strategy"
                    checked={strategy === 'overwrite'}
                    onChange={() => setStrategy('overwrite')}
                    className="h-4 w-4"
                  />
                  覆盖（同名项以配置包为准，导入前自动备份）
                </label>
              </div>

              {(preview.missingAgents.length > 0 || preview.foreignPaths.length > 0) && (
                <div className="space-y-1 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs">
                  {preview.missingAgents.length > 0 && (
                    <div className="font-medium text-amber-800">
                      ⚠ {preview.missingAgents.length} 个 Agent 本机未安装：
                      {preview.missingAgents.map((a) => a.displayName).join('、')}
                    </div>
                  )}
                  {preview.foreignPaths.length > 0 && (
                    <div className="text-amber-800/90">
                      ⚠ {preview.foreignPaths.length} 个 MCP Server 含旧机绝对路径：
                      {preview.foreignPaths.map((p) => p.serverName).join('、')}
                    </div>
                  )}
                </div>
              )}

              <label className="flex cursor-pointer items-center gap-2.5 pt-1 text-sm text-slate-800">
                <input
                  type="checkbox"
                  checked={syncAfter}
                  onChange={(e) => setSyncAfter(e.target.checked)}
                  className="h-4 w-4 rounded"
                />
                导入后立即同步到本机已安装的 Agent
              </label>
            </>
          )}
        </div>
      ) : null}
    </Dialog>
  );
}

function ImportRow(props: {
  checked: boolean;
  disabled?: boolean;
  onChange: () => void;
  label: string;
  meta: string;
}) {
  return (
    <label
      className={`flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm ${
        props.disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
      }`}
    >
      <span className="flex items-center gap-2.5 font-medium text-slate-800">
        <input
          type="checkbox"
          checked={props.checked}
          disabled={props.disabled}
          onChange={props.onChange}
          className="h-4 w-4 rounded"
        />
        {props.label}
      </span>
      <span className="shrink-0 text-xs text-slate-500">{props.meta}</span>
    </label>
  );
}

function themeNameZH(t?: string): string {
  if (t === 'light') return '白色';
  if (t === 'dark') return '黑色';
  return '浅橙';
}
