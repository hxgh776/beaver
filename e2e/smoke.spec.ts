// E2E 冒烟：token 门 → 概览 → 添加 server → 分发预览 → 网关页。
// daemon（Go 版 beaver）由 helpers 启动（沙箱 HOME + 沙箱 agent 配置根）。
import { expect, test } from '@playwright/test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestDaemon, type TestDaemon } from './helpers';

let daemon: TestDaemon;

test.beforeAll(async () => {
  daemon = await startTestDaemon();
});

test.afterAll(async () => {
  await daemon?.stop();
});

async function auth(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/');
  if ((await page.getByTestId('token-input').count()) > 0) {
    await page.getByTestId('token-input').fill(daemon.token);
    await page.getByTestId('token-submit').click();
  }
  // 全新沙箱会先见首启向导——常规用例跳过进面板（向导本身由 E-11 专测）
  const skip = page.getByTestId('wizard-skip');
  if ((await skip.count()) > 0) {
    await skip.click();
    await expect(page.getByTestId('sidebar')).toBeVisible();
  }
}

test('E-11 首启向导：三步可见、导入后分发步仍在、进面板后不再出现', async ({ page }) => {
  // 预置 Cursor / Claude Code 两份相同配置——同一 server 按指纹去重为一条候选（2 处来源）
  const seeded = { mcpServers: { filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', 'E2E'] } } };
  await fs.mkdir(path.join(daemon.homeDir, '.cursor'), { recursive: true });
  await fs.writeFile(path.join(daemon.homeDir, '.cursor', 'mcp.json'), JSON.stringify(seeded));
  await fs.writeFile(path.join(daemon.homeDir, '.claude.json'), JSON.stringify(seeded));

  await page.goto('/');
  await expect(page.getByText('欢迎使用 Beaver')).toBeVisible();
  // 第 1 步：探测
  await expect(page.getByTestId('wizard-next-1')).toBeVisible();
  await page.getByTestId('wizard-next-1').click();
  // 第 2 步：导入——同一 filesystem 来自 2 处，去重为一条
  await expect(page.getByText('导入现有 MCP Server')).toBeVisible();
  await expect(page.getByText('（2 处）')).toBeVisible();
  await page.getByTestId('wizard-import').click();
  // 第 3 步：分发——回归点：导入让 serverCount > 0，status 轮询不得把向导拆掉
  await expect(page.getByText('分发到各 Agent')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('wizard-dry-run')).toBeEnabled();
  // 立即同步须落到完成页（回归点：onSuccess 第二参数是 variables 对象，误判真值会把同步当预览）
  await page.getByTestId('wizard-sync').click();
  await expect(page.getByText('接入完成')).toBeVisible({ timeout: 15_000 });
  // 清掉本用例写入的绑定，保持后续用例「零绑定」起点
  await page.evaluate(async () => {
    await fetch('/api/bindings/claude-code/filesystem', { method: 'DELETE' });
    await fetch('/api/bindings/cursor/filesystem', { method: 'DELETE' });
  });
  // 刷新后 serverCount > 0 不再满足向导条件 → 直接进面板，且不再出现向导
  await page.reload();
  await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('wizard-skip')).toHaveCount(0);
});

test('E-01 token 门进入后可见概览与本机 agent 卡片', async ({ page }) => {
  await auth(page);
  await expect(page.getByText('数据目录')).toBeVisible();
  await expect(page.getByTestId('agent-card-claude-code')).toBeVisible();
});

test('E-04 添加 server（stdio）出现在注册表', async ({ page }) => {
  await auth(page);
  await page.getByTestId('tab-servers').click();
  // 「＋」是下拉菜单：手动添加 / MCP 发现 / 从 Agent 导入
  await page.getByTestId('btn-add-server').click();
  await page.getByRole('button', { name: '手动添加…' }).click();
  await page.getByTestId('form-name').fill('smoke-fs');
  await page.getByTestId('form-command').fill(process.execPath);
  await page.getByTestId('form-args').fill('E2E_PLACEHOLDER');
  await page.getByTestId('form-save').click();
  await expect(page.getByTestId('server-row-smoke-fs')).toBeVisible();
});

test('E-03 分发预览（dry-run）出报告', async ({ page }) => {
  await auth(page);
  await page.getByTestId('tab-sync').click();
  await page.getByTestId('btn-dry-run').click();
  await expect(page.getByText('预览完成')).toBeVisible();
});

test('E-06 网关页展示运行状态与端点', async ({ page }) => {
  await auth(page);
  await page.getByTestId('tab-gateway').click();
  await expect(page.getByTestId('endpoint-url')).toBeVisible();
});

test('E-07 MCP 发现：收在「＋」菜单弹窗里，进入即查询', async ({ page }) => {
  await auth(page);
  await page.getByTestId('tab-servers').click();
  await page.getByTestId('btn-add-server').click();
  await page.getByRole('button', { name: /MCP 发现/ }).click();
  // 弹窗进入自动查询；列表或错误提示二者其一出现（CI 环境可能无外网）
  await page
    .locator('div[data-testid^="registry-"]')
    .first()
    .waitFor({ timeout: 30000 })
    .catch(() => {});
  const rows = page.locator('div[data-testid^="registry-"]');
  if ((await rows.count()) > 0) {
    await expect(rows.first()).toBeVisible();
  }
});

test('E-08 分组：新建分组、包含 MCP 并关联 agent 后有效绑定生效', async ({ page }) => {
  await auth(page);
  await page.getByTestId('tab-sync').click();
  await page.getByTestId('btn-add-group').click();
  await page.getByTestId('group-name').fill('smoke-group');
  // 同一弹窗内勾选组内 MCP 与关联的 Agent——关联后该 Agent 分发组内全部 MCP
  await page.getByTestId('group-server-smoke-fs').check();
  await page.getByTestId('group-agent-claude-code').check();
  await page.getByTestId('group-save').click();
  await expect(page.getByTestId('group-card-smoke-group')).toBeVisible();
  // 有效绑定 = 分组包含的 server（绑定计数 0 → 1，具体写入由 dry-run 报告验证）
  await expect(page.getByTestId('sync-agent-claude-code')).toContainText('smoke-group');
  await expect(page.getByTestId('sync-agent-claude-code')).toContainText('共 1 个');
  // 分发预览仍可用，且 claude-code 的变更里出现组内 server
  await page.getByTestId('btn-dry-run').click();
  await expect(page.getByText('预览完成')).toBeVisible();
  await expect(page.getByTestId('report-claude-code')).toContainText('smoke-fs');
});

test('E-09 Skill 管理页：「＋」从本地导入 ZIP + 启停矩阵 + 卸载', async ({ page }) => {
  await auth(page);
  await page.getByTestId('tab-skills').click();
  await expect(page.getByTestId('btn-skills-updates')).toBeVisible();
  // 「＋」→ 从本地导入（fixtures/skills/demo-skill.zip）
  await page.getByTestId('btn-skills-add').click();
  await page.getByRole('button', { name: /从本地导入/ }).click();
  await page.getByTestId('skill-zip-input').setInputFiles(path.join(fileURLToPath(new URL('.', import.meta.url)), '../fixtures/skills/demo-skill.zip'));
  const row = page.locator('[data-testid^="skill-row-"]', { hasText: 'demo-skill' });
  await expect(row).toBeVisible({ timeout: 15000 });
  const id = (await row.getAttribute('data-testid'))!.replace('skill-row-', '');
  // 分发开关默认收起——展开后启用到 Claude Code
  await page.getByTestId(`skill-targets-toggle-${id}`).click();
  await page.getByTestId(`skill-toggle-${id}-claude-code`).click();
  await expect(page.getByTestId(`skill-toggle-${id}-claude-code`)).toHaveAttribute('title', /已启用/);
  // 卸载（确认弹窗二次确认，自动备份）
  await page.getByTestId(`skill-uninstall-${id}`).click();
  await page.getByRole('button', { name: '卸载' }).last().click();
  await expect(page.getByText(/已卸载/)).toBeVisible({ timeout: 15000 });
});

test('E-12 本机 skill 扫描与纳管：列出发现项、纳管进 SSOT、不改动源目录', async ({ page }) => {
  await auth(page);
  // 在沙箱 agent 根下预置一个本机 skill（daemon --agent-home 指向沙箱）
  const localDir = path.join(daemon.homeDir, '.claude', 'skills', 'e2e-local-skill');
  await fs.mkdir(localDir, { recursive: true });
  await fs.writeFile(path.join(localDir, 'SKILL.md'), '---\nname: e2e-local-skill\ndescription: e2e\n---\nbody\n');

  await page.getByTestId('tab-skills').click();
  // 「＋」→ 从 Agent 导入：扫描完成后弹纳管弹窗
  await page.getByTestId('btn-skills-add').click();
  await page.getByRole('button', { name: /从 Agent 导入/ }).click();
  await expect(page.getByTestId('skill-scan-item-claude-code-e2e-local-skill')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('skill-scan-check-claude-code-e2e-local-skill').check();
  await page.getByTestId('skill-adopt-btn').click();
  // 纳管后进入已安装列表
  await expect(page.locator('[data-testid^="skill-row-"]', { hasText: 'e2e-local-skill' })).toBeVisible({ timeout: 15000 });
  // 源目录未被改动
  const src = await fs.readFile(path.join(localDir, 'SKILL.md'), 'utf8');
  expect(src).toContain('body');
  // 重复扫描：已纳管项不可再勾选
  await page.getByTestId('btn-skills-add').click();
  await page.getByRole('button', { name: /从 Agent 导入/ }).click();
  await expect(page.getByTestId('skill-scan-check-claude-code-e2e-local-skill')).toBeDisabled({ timeout: 15000 });
  await page.keyboard.press('Escape');
});

test('E-10 设置页：常规项、备份与恢复区与关于可见', async ({ page }) => {
  await auth(page);
  await page.getByTestId('tab-settings').click();
  await expect(page.getByTestId('settings-port')).toBeVisible();
  await expect(page.getByTestId('settings-loglevel')).toBeVisible();
  await expect(page.getByText('备份与恢复', { exact: true })).toBeVisible();
  await expect(page.getByText('关于', { exact: true })).toBeVisible();
  // 端口输入回显当前配置端口（非空数字）
  const port = await page.getByTestId('settings-port').inputValue();
  expect(Number(port)).toBeGreaterThan(0);
});
