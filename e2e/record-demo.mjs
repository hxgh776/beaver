// 录制 README 演示视频（docs/screenshots/demo.gif 的素材）：沙箱 daemon + 种子数据 + Playwright 录屏。
// 沙箱纪律与 capture.mjs 相同——数据目录与 agent 配置根都指向临时目录，绝不触碰真实配置。
// 面板偶发整壳重挂载（/api/status 瞬时错误的错误卡片闪回），所以按幕组织：每幕先 goto 定位，
// 失败自动重试，正常路径没有可见刷新。
// 用法：node record-demo.mjs <输出目录>（输出 demo.webm；GIF / MP4 由 ffmpeg 另行合成）
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

// Windows 下 new URL(...).pathname 带前导斜杠，统一转回盘符路径
const local = (url) => fileURLToPath(new URL(url, import.meta.url));

const outDir = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'beaver-demo-out'));
await fs.mkdir(outDir, { recursive: true });

const port = 6293;
const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beaver-demo-'));

// 种子：Cursor 与 Claude Code 各放同一份 filesystem 配置——向导导入时演示「跨 Agent 按指纹去重（2 处）」。
// 候选配置文件存在即视为已安装，探测步骤因此有内容可看。
await fs.mkdir(path.join(homeDir, '.cursor'), { recursive: true });
const fsConfig = {
  mcpServers: {
    filesystem: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\demo-projects'],
    },
  },
};
await fs.writeFile(path.join(homeDir, '.cursor', 'mcp.json'), JSON.stringify(fsConfig, null, 2));
await fs.writeFile(path.join(homeDir, '.claude.json'), JSON.stringify(fsConfig, null, 2));

const beaverBin = process.env['BEAVER_E2E_BIN'] ?? local('../beaver.exe');
const child = spawn(beaverBin, ['daemon', '--home', homeDir, '--agent-home', homeDir, '--port', String(port)], {
  stdio: ['ignore', 'inherit', 'inherit'],
  windowsHide: true,
});

const configPath = path.join(homeDir, 'config.json');
let token = '';
for (let i = 0; i < 100; i++) {
  try {
    token = JSON.parse(await fs.readFile(configPath, 'utf8')).settings.token;
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 100));
  }
}
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) {
  try {
    const res = await fetch(`${base}/api/status`, { headers: { authorization: `Bearer ${token}` } });
    if (res.ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 100));
}

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1280, height: 720 },
  recordVideo: { dir: outDir, size: { width: 1280, height: 720 } },
  reducedMotion: 'reduce',
});
const page = await context.newPage();
const beat = (ms) => page.waitForTimeout(ms);
const gotoTab = async (tab) => {
  await page.goto(tab ? `${base}?tab=${tab}` : base);
  await page.getByTestId('sidebar').waitFor({ timeout: 20000 });
};

// 按幕重试：每幕以 gotoTab 开头自复位，失败重试时状态无残留
async function scene(name, fn, tries = 3) {
  for (let i = 1; i <= tries; i++) {
    try {
      await fn();
      return;
    } catch (e) {
      const line = String(e.message).split('\n')[0];
      if (i === tries) throw new Error(`第 ${name} 幕三次未过：${line}`);
      console.log(`[retry] ${name} 第 ${i} 次失败：${line}`);
      await beat(1200);
    }
  }
}

try {
  // —— 第 1 幕：首启向导 · 探测（README「上手」的故事线）——
  await scene('向导探测', async () => {
    await page.goto(base);
    await page.getByTestId('wizard-next-1').waitFor({ timeout: 20000 });
    await beat(1600);
    await page.getByTestId('wizard-next-1').click();
  });

  // —— 第 2 幕：向导 · 导入（同一 server 来自 2 处，按指纹去重）——
  await scene('向导导入', async () => {
    await page.getByText('导入现有 MCP Server').waitFor({ timeout: 15000 });
    await beat(1400);
    await page.getByTestId('wizard-import').click();
    await page.getByText('分发到各 Agent').waitFor({ timeout: 15000 });
  });

  // —— 第 3 幕：向导 · 分发（默认勾选已发现的 Agent，直连写入）——
  // 不点「预览变更」：种子的 Agent 配置本来就含该 server，预览报告为空；真实预览在第 6 幕
  await scene('向导分发', async () => {
    await beat(1200);
    await page.getByTestId('wizard-sync').click();
    await page.getByText('接入完成').waitFor({ timeout: 20000 });
    await beat(1500);
    await page.getByRole('button', { name: '进入面板' }).click();
    await page.getByTestId('agent-card-claude-code').waitFor({ timeout: 20000 });
    await beat(1200);
  });

  // —— 第 4 幕：概览——
  await scene('概览', async () => {
    await gotoTab('status');
    await page.getByTestId('agent-card-claude-code').waitFor({ timeout: 15000 });
    await beat(1400);
  });

  // —— 第 5 幕：MCP 管理——注册表 + 手动添加 ——
  await scene('MCP管理', async () => {
    await gotoTab('servers');
    await beat(900);
    await page.getByTestId('btn-add-server').click();
    await page.getByRole('button', { name: '手动添加…' }).click();
    await page.getByTestId('form-name').waitFor({ timeout: 10000 });
    await beat(400);
    await page.getByTestId('form-name').fill('fetch');
    await beat(300);
    await page.getByTestId('form-command').fill('npx');
    await beat(300);
    await page.getByTestId('form-args').fill('-y @modelcontextprotocol/server-fetch');
    await beat(400);
    await page.getByTestId('form-save').click();
    await page.getByTestId('server-row-fetch').waitFor({ timeout: 15000 });
    await beat(1100);
  });

  // —— 第 6 幕：Agent 分发——预览变更报告（fetch 尚未分发，报告有真实改动）——
  await scene('Agent分发', async () => {
    await gotoTab('sync');
    await beat(1000);
    await page.getByTestId('btn-dry-run').click();
    await page.getByText('预览完成').waitFor({ timeout: 15000 });
    await beat(1800);
  });

  // —— 第 7 幕：聚合网关——把注册表 server 切进网关模式后启动 ——
  await scene('聚合网关', async () => {
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const { servers } = await (await fetch(`${base}/api/servers`, { headers: auth })).json();
    for (const s of servers) {
      await fetch(`${base}/api/servers/${s.id}`, {
        method: 'PATCH',
        headers: auth,
        body: JSON.stringify({ gatewayMode: true }),
      });
    }
    await gotoTab('gateway');
    await beat(900);
    // 重试进入本幕时网关可能已在上次尝试中启动——已运行就直接展示
    const stop = page.getByTestId('btn-gateway-stop');
    if ((await stop.count()) === 0) {
      await page.getByTestId('btn-gateway-start').click({ timeout: 10000 });
      await stop.waitFor({ timeout: 30000 });
    }
    await beat(1600);
  });

  // —— 第 8 幕：Skill 管理——「＋」从本地导入 ZIP + 勾选分发 ——
  await scene('Skill管理', async () => {
    await gotoTab('skills');
    await beat(900);
    await page.getByTestId('btn-skills-add').click();
    await page.getByRole('button', { name: /从本地导入/ }).click();
    await page.getByTestId('skill-zip-input').setInputFiles(local('../fixtures/skills/demo-skill.zip'));
    const row = page.locator('[data-testid^="skill-row-"]', { hasText: 'demo-skill' });
    await row.waitFor({ timeout: 20000 });
    await beat(800);
    const id = (await row.getAttribute('data-testid')).replace('skill-row-', '');
    await page.getByTestId(`skill-targets-toggle-${id}`).click();
    await beat(500);
    await page.getByTestId(`skill-toggle-${id}-claude-code`).click();
    await beat(1200);
  });

  // —— 第 9 幕：主题切换（浅橙 → 黑色），回到概览收尾 ——
  await scene('主题收尾', async () => {
    await gotoTab('status');
    await beat(900);
    await page.getByTestId('sidebar-theme-btn').click();
    await page.getByTestId('sidebar-theme-menu').waitFor({ timeout: 5000 });
    await beat(700);
    await page.getByTestId('theme-menu-dark').click();
    await beat(900);
    await beat(1500);
  });
} catch (err) {
  // 失败现场取证：页面文本 + 截图（视频已在 finally 落盘）
  console.log('FAIL SCENE TEXT:', (await page.locator('body').innerText()).slice(0, 400).replace(/\n+/g, ' | '));
  await page.screenshot({ path: path.join(outDir, 'fail.png') }).catch(() => {});
  throw err;
} finally {
  await context.close();
  await browser.close();
  child.kill();
  await new Promise((r) => setTimeout(r, 500));
  await fs.rm(homeDir, { recursive: true, force: true }).catch(() => {});
}

// Playwright 用随机文件名存 webm——目录里应只有一个，改名成 demo.webm
const files = (await fs.readdir(outDir)).filter((f) => f.endsWith('.webm'));
if (files.length !== 1) throw new Error(`预期 1 个 webm，实际：${files.join(', ')}`);
await fs.rename(path.join(outDir, files[0]), path.join(outDir, 'demo.webm'));
console.log(`demo.webm saved to ${path.join(outDir, 'demo.webm')}`);
