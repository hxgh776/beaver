<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-lockup-dark.png" />
    <img src="docs/brand/logo-lockup.png" alt="Beaver" width="260" />
  </picture>
</p>

<p align="center">
  MCP Server 和 Skill 配置一次，分发给本机所有 Coding Agent。
</p>

<p align="center">
  <a href="https://github.com/hxgh776/beaver/actions/workflows/ci.yml">
    <img src="https://github.com/hxgh776/beaver/actions/workflows/ci.yml/badge.svg" alt="CI" />
  </a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue" alt="Platform" />
  <img src="https://img.shields.io/badge/license-MIT-green" alt="License" />
</p>

---

同一个 MCP Server，Claude Code 写 JSON、Codex 写 TOML、Cursor 又是另一个文件。装一遍要改三个地方，换一次 Key 要再改三个地方。

Beaver 把这些配置收进一份注册表，你只维护这一份，再勾选分发给哪些 Agent。

## 安装

从 [Releases](https://github.com/hxgh776/beaver/releases) 下载对应平台的单文件，解压后双击。

| 平台 | 文件 | 依赖 |
|---|---|---|
| Windows | `beaver-vX.Y.Z-windows-x64.exe.zip` | 无（WebView2 为系统组件） |
| macOS | `beaver-vX.Y.Z-macos-arm64.tar.gz` | 无 |
| Linux | `beaver-vX.Y.Z-linux-x64.tar.gz` | 无 |

无需 Node，无需安装，约 13 MB。数据全部存在 `~/.beaver`，只监听 `127.0.0.1`。

> Windows 首次运行会触发 SmartScreen，点「更多信息 → 仍要运行」（可执行文件暂未签名）。
> macOS 若被 Gatekeeper 拦截，右键打开，或执行 `xattr -cr beaver`。

## 上手

首次打开是三步向导：

1. **探测**：列出本机已安装的 Agent。
2. **导入**：把各 Agent 里已有的 MCP 配置收进注册表，跨 Agent 按指纹去重。
3. **分发**：勾选 Agent，写入配置。

也可以跳过向导，直接从另一台电脑迁移：在旧电脑的「设置 → 配置迁移」导出配置包，在新电脑导入。

## 界面

桌面面板是单文件 exe 自带的窗口（Windows 上为 WebView2 原生宿主，不启动浏览器进程），带托盘常驻。关闭窗口不退出，从托盘可以再打开或彻底退出。

七个页面：

| 页面 | 做什么 |
|---|---|
| 概览 | daemon 状态、运行环境、本机 Agent 列表 |
| MCP 管理 | 注册表的增删改，工具开关，调用调试；「＋」里是九源 MCP 发现与从 Agent 导入 |
| Agent 分发 | 按 Agent 或按 MCP Server 勾选分发，分发前预览变更 |
| 聚合网关 | 把多个 MCP Server 聚合成一个端点，按端点配置到 Agent |
| Skill 管理 | 搜索、安装、更新 SKILL.md，按 Agent 启停 |
| 调用日志 | 网关调用记录与 MCP Server 进程日志 |
| 设置 | 主题、端口、开机自启、配置迁移、备份恢复、检查更新 |

主题有浅橙、白色、黑色三套。无图形环境时用 `beaver tui` 进入终端面板。

## 两种用法

注册表里的每个 MCP Server 都可以分发给 Agent 直连，也可以加进聚合网关，两者能同时使用。

| | 直连 | 聚合网关 |
|---|---|---|
| 写入 Agent 的内容 | 完整的 MCP Server 配置 | 一条指向本地网关的 URL |
| 凭证 | 复制到每个 Agent 的配置文件 | 只留在 Beaver 里 |
| 工具过滤 | 取决于 Agent 自身能力 | 网关层按工具开关，即时生效 |
| 进程 | 每个 Agent 各自启动 | 所有 Agent 共用一个进程 |
| 适合 | 本地文件、终端类 | 远程 API、工具数量多的 |

Codex 这类只支持 stdio 的 Agent 也能走网关：内置 stdio 反向桥，把网关端点转成本地 stdio。

## 支持的 Agent

| Agent | 配置文件 |
|---|---|
| Claude Code | `~/.claude.json` |
| Codex CLI | `~/.codex/config.toml` |
| Cursor | `~/.cursor/mcp.json` |
| Trae | `~/.trae/mcp.json` |
| OpenCode | `~/.config/opencode/opencode.json` |
| Claude Desktop | `claude_desktop_config.json`（路径分平台） |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| Gemini CLI | `~/.gemini/settings.json` |
| ZCode | `~/.zcode/cli/config.json` |
| WorkBuddy | `~/.workbuddy/mcp.json` |
| Multica | 无本地文件，经 `multica` CLI 写入 workspace 库 |

写入只动 MCP 配置键。每次写入前自动备份，配置里的手工修改会被检测出来交给你决定，不会静默覆盖。

## Skill

- 从 skills.sh、clawhub、GitHub 搜索安装，也可以导入本地 ZIP 或手动创建。
- 每个 Skill 单独选择启用到哪些 Agent。
- 解压时校验路径与条目数量，带哈希所有权守卫：Agent 目录里的文件被你改过，Beaver 不会覆盖。
- 卸载前自动备份。

## 命令行

```bash
beaver                    # 打开桌面面板
beaver tui                # 终端面板
beaver start | stop | status
beaver servers list | servers add --name X --transport stdio --command npx --args ...
beaver agents             # 列出本机 Agent
beaver import [--all]     # 从现有 Agent 配置导入
beaver sync [--dry-run]   # 分发
beaver gateway status | start | stop
beaver autostart on | off | status
beaver --home <dir> ...   # 指定数据目录
```

> Windows 产物是 GUI 子系统，双击没有黑框。副作用是在交互式 cmd / PowerShell 里直接调用不会等待它退出。需要等结果时用 `cmd /c beaver <command>`。

## 配置迁移与更新

**配置迁移**：设置页把注册表、分组、网关、Skill（含本地文件）和基础设置打包成一个 `.beaver.zip`。可以设密码加密，也可以导出时去掉凭证。导入前会预览新增和同名的条目，并提示目标机上没装的 Agent、以及带着旧电脑绝对路径的 MCP Server。

**更新**：从 GitHub Releases 检查新版本，面板内下载、校验 SHA256 后重启。失败时当前版本不受影响。

## 安全

- 只监听 `127.0.0.1`。访问令牌默认关闭，可在界面开启。
- 上游凭证静态加密存储（Windows 用 DPAPI）。
- 走聚合网关时，凭证不落进任何 Agent 的配置文件。
- 配置包导出时默认包含凭证，传到别的电脑前建议设密码或取消勾选。

## 开发

Go 单文件实现，包含 CLI、daemon、桌面面板、TUI 和托盘。前端在 `packages/web`（React + Tailwind），构建产物经 `go:embed` 打进 exe。

```bash
go build -o beaver ./cmd/beaver   # 只改 Go 代码时，这一条就够

pnpm install                      # 改了前端才需要下面三条
pnpm --filter @beaver/web build
node scripts/sync-web-dist.mjs
go build -o beaver ./cmd/beaver

go test ./...                     # 测试全部走沙箱目录，不碰真实的 Agent 配置
```

`internal/webui/dist` 已提交构建产物。Linux 构建托盘需要 `libayatana-appindicator3-dev libgtk-3-dev`，macOS 需要 Xcode 命令行工具。

多任务并行开发时的 worktree 与端口隔离规则见 [`AGENTS.md`](AGENTS.md)。品牌资产在 `docs/brand/`。

## 相关项目

[magpie](https://github.com/yetone/magpie) 管模型从哪来：多供应商路由、订阅共享、用量计费。Beaver 管工具从哪来。两者改写的配置字段不同，可以同时使用。

Skill 管理的写入设计参考了 [cc-switch](https://github.com/farion1231/cc-switch)。

## Roadmap

- [x] Go 单文件桌面版
- [x] Skill 管理
- [x] TUI 终端面板
- [x] Multica 平台接入
- [x] 主题切换、应用内更新、配置迁移
- [ ] 项目级作用域
- [ ] VS Code 适配器
- [ ] macOS Keychain / Linux libsecret 凭证加密

## License

[MIT](LICENSE)
