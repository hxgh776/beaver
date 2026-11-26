<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-lockup-dark.png" />
    <img src="docs/brand/logo-lockup.png" alt="Beaver —— Every agent's gear. One dam." width="440" />
  </picture>
</p>

# Beaver（河狸）

[![CI](https://github.com/hxgh776/beaver/actions/workflows/ci.yml/badge.svg)](https://github.com/hxgh776/beaver/actions/workflows/ci.yml)
![License](https://img.shields.io/badge/license-MIT-green)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)

**Beaver**（单文件桌面程序，命令 `beaver`）——面向开发者个人电脑的 **Agent 装备总控台**：MCP Server **配置一次，多个 AI Coding Agent 一键启用**；可选网关模式统一聚合、代理、过滤与观测所有 MCP 流量。**Skill 管理**已内置。

> **Every agent's gear. One dam.** —— 河狸修坝：把所有水流收进同一座坝，每道闸门独立启闭，坝上看得见每一笔流量。配置一次，全局生效，很河狸。

支持 **11 个 Agent**：Claude Code · Codex CLI · Cursor · Trae · OpenCode · Claude Desktop · Windsurf · Gemini CLI · ZCode · WorkBuddy，以及 **Multica 平台**（经其 CLI 收敛 MCP 与 Skill 库）

## 🧭 它管什么、不管什么

- **Beaver 管"工具从哪来"**：MCP server / Skill 的注册、分发、网关代理、工具级过滤与调用观测；
- **[magpie](https://github.com/yetone/magpie) 管"模型从哪来"**：LLM API 网关（多供应商路由、订阅共享、用量计费）。
- 两者改写的配置字段不同（`mcpServers` vs model/baseURL），**可同时使用，互不冲突**：magpie 管模型，Beaver 管装备。

> [cc-switch](https://github.com/farion1231/cc-switch) 是本项目的灵感来源之一，Skill 管理的防御性写入设计吸收自它；重度多供应商路由需求建议直接用 magpie。

## ✨ 界面一览

单文件 exe **双击即打开桌面面板窗口**（独立应用窗口 + 托盘常驻，观感同 cc-switch / magpie 这类桌面应用），八个页签：概览 / MCP 管理 / MCP 发现 / Agent 分发 / 聚合网关 / 调用日志 / Skill 管理 / 设置。

面板前端是 `packages/web`（React + Tailwind），构建产物经 `go:embed` 打进单文件 exe；Windows 上窗口由 beaver.exe 自己创建并嵌入 **WebView2 原生宿主**（系统组件，Win10/11 自带，与 Tauri / Wails 同款），不再拉起 Edge/Chrome 浏览器进程，无地址栏、无标签页、任务栏显示为独立应用。WebView2 Runtime 缺失时自动回退 Edge/Chrome `--app` 链路。托盘菜单含「打开面板」，关闭窗口不等于退出，托盘常驻在后台。

daemon 未跑时托盘壳自持有（退出即停），已跑则挂远端（退出后 daemon 保留）；面板数据全部走本地 daemon 的 REST API，与 CLI 同源。Multica 的 CLI 诊断、workspace 切换与远端库现状在「Agent 分发」页的「Multica 连接」按钮里。

> 无图形环境（SSH、纯终端、CI）可用 `beaver tui` 进入终端面板，功能面与桌面面板一致。

## 🤔 为什么需要它

如果你的机器上装了多个 AI Coding Agent，你大概率遇到过：

- **同一个 MCP server 要配置 N 遍**——Claude Code 用 JSON、Codex 用 TOML、Cursor 又是另一个文件，改一处要改 N 处，极易不同步；
- **API Key 散落在每个 agent 的配置文件里**，轮换密钥 = 手改 N 个文件；
- **工具一多上下文爆炸**，却只能整体开关，没法精细控制每个 agent 看到哪些工具；
- **出了问题无从排查**——stdio 进程日志散落在各 agent 的缓存目录里。

Beaver 把所有 MCP Server 收进**单一注册表**，然后二选一（可混搭）地分发：

| | 直连模式 | 网关模式 |
|---|---|---|
| 原理 | 把真实配置写进各 agent | agent 只写一条指向本地网关的 URL |
| 凭证 | 随配置复制到各 agent | **只在本地一份，不落地 agent 配置** |
| 工具过滤 | 受 agent 能力限制 | 网关层工具级开关，改完即刻生效 |
| 进程 | 各 agent 各自拉起 | 全部 agent 共享一份进程 |
| 适合 | 本地文件/终端类 server | 远程 API 类、工具多的 server |

Codex 这类只支持 stdio 的 agent 也没问题——内置 **stdio 反向桥**，让它们同样能用上网关和远程 HTTP server。

## 🚀 快速开始

到 [Releases](https://github.com/hxgh776/beaver/releases) 下载对应平台的单文件（`beaver-vX.Y.Z-windows-x64.exe.zip` / `linux-x64.tar.gz` / `macos-arm64.tar.gz`），解压后：

```bash
beaver            # 双击/直接运行 = 打开桌面面板窗口（托盘常驻；daemon 未跑则自动拉起）
beaver tui        # 终端面板 TUI（无图形环境时使用，daemon 未跑则自动拉起；已有终端里用 cmd /c beaver tui）
beaver start      # daemon 后台常驻（REST API + MCP 网关）
beaver tray       # 只起托盘（不自动开窗口）：网关开关 / 立即同步 / 自启开关 / 退出
beaver open       # 打开桌面面板窗口（确保 daemon 在跑再开窗）
```

> **Windows 终端里跑 TUI / 取退出码**：Windows 产物是 GUI 子系统——双击不再弹 cmd 黑框，代价是交互式 cmd / PowerShell 不会等待它退出（`.ps1` 脚本里的直接调用也一样）：输出在提示符回来之后才到，`%errorlevel%` / `$LASTEXITCODE` 也不更新；直接敲 `beaver tui` 时 TUI 还会与 shell 同时读键盘。需要等待时：cmd 用 `cmd /c beaver tui`，PowerShell 用 `beaver stop | Out-Host` 或 `cmd /c beaver stop`。批处理、`cmd /c` 与管道调用本来就会等待，不受影响。

> **桌面形态**：`beaver`（无参数）与 `beaver open` 都会确保 daemon 在跑，然后打开**原生 WebView2 窗口**（窗口由 beaver.exe 自建，独立进程承载，不依赖 Edge/Chrome 浏览器进程）；WebView2 Runtime 缺失或非 Windows 平台回退 Edge/Chrome `--app` → 默认浏览器。关闭窗口 ≠ 退出，托盘里可再次打开面板或彻底退出。

> **首次运行提示**：Windows SmartScreen 会拦一道——点「更多信息 → 仍要运行」（v1 不签名，证书后续迭代上）；macOS Gatekeeper 右键打开或 `xattr -cr beaver`。

**5 分钟上手路径**（在桌面面板窗口内完成）：

1. **探测**：概览页自动识别本机已安装的 agent；
2. **导入**：MCP 管理页把各 agent 里现有的 MCP 配置收进注册表（跨 agent 自动按指纹去重）；
3. **同步**：Agent 分发页勾选要启用的 agent → 一键分发。此后改配置/换密钥/开关工具都只在这一处。

免 Node、免安装、单文件 ~13 MB；数据目录 `~/.beaver`，监听恒为 127.0.0.1。

## 🖥 CLI

```bash
beaver（无参数）            # 打开桌面面板窗口：概览 / MCP 管理 / MCP 发现 / Agent 分发 /
                          # 聚合网关 / 调用日志 / Skill 管理 / 设置，数据走 daemon REST API
                          # daemon 未跑 = 托盘壳自持有（退出即停）；已跑 = 挂远端（退出保留）
beaver tui                # 终端面板 TUI（同样的八页，全键盘 F1–F8 / Ctrl+P / Ctrl+Q）
beaver start | stop | status
beaver servers list | servers add --name X --transport stdio --command npx --args ...
beaver agents             # 探测本机 agent
beaver import [--all]     # 从现有 agent 配置导入
beaver sync [--dry-run]   # 分发到各 agent
beaver gateway status | start | stop
beaver bridge <url> --token xxx    # stdio 反向桥（供 stdio agent 连远程端点）
beaver autostart on | off | status # 开机自启（Win: HKCU Run 键 + 隐藏窗口；macOS: LaunchAgent；Linux: systemd user unit）
beaver tray               # 只起托盘：打开面板 / 网关开关 / 立即同步 / 自启开关 / 退出
beaver open               # 打开桌面面板窗口（确保 daemon 在跑再开窗）
beaver --home <dir> ...   # 指定数据目录（缺省 ~/.beaver）
```

## 🤖 支持的 Agent

| Agent | 配置文件 | 网关模式 |
|---|---|---|
| Claude Code | `~/.claude.json` | ✅ 原生 |
| Codex CLI | `~/.codex/config.toml` | ✅ 经内置反向桥 |
| Cursor | `~/.cursor/mcp.json` | ✅ 原生 |
| Trae | `~/.trae/mcp.json` | ✅ 原生 |
| OpenCode | `~/.config/opencode/opencode.json` | ✅ 原生 |
| Claude Desktop | 分平台 `claude_desktop_config.json` | ✅ 原生 |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | ✅ 原生 |
| Gemini CLI | `~/.gemini/settings.json` | ✅ 原生 |
| ZCode | `~/.zcode/cli/config.json`（`mcp.servers`） | ✅ 原生 |
| WorkBuddy | `~/.workbuddy/mcp.json`（`type: streamableHttp`） | ✅ 原生 |
| Multica | 无本地文件：`multica` CLI 的 workspace MCP 库 | ✅ 原生（库条目即 mcpServers 形状） |

> 写入保真承诺：只动 MCP 配置键，写入前自动备份、原子写入、写后校验；你在配置里的手工修改会被检测并交给你决定，绝不静默覆盖。Multica 是 CLI 外置型（配置在 workspace 库，不落本地文件），登录态复用本机 `multica` CLI，beaver 不持有 token。

## 🧰 核心能力

- **配置分发**：注册表为单一事实来源，勾选矩阵分发，支持冲突检测与 dry-run 预览；
- **MCP 网关**：多上游聚合成一个 streamable HTTP 端点；工具级开关、重名自动加前缀；上游懒启动、崩溃自愈（指数退避）；per-agent 分组端点让每个 agent 只看到自己的工具子集；
- **MCP 发现**：国内外九源聚合——官方 Registry、GitHub 镜像、Smithery、npm，国内魔搭 ModelScope MCP 广场与百度 MCP World，以及 Cline 市场、Docker MCP 目录、mcpm 聚合库；搜索按热度排序（npm 周下载量、魔搭调用量等），相关性过滤 + 按名去重，官方源不可达自动回退；
- **协议桥接**：stdio ↔ streamable HTTP / SSE 双向兼容，老协议 server 和老协议 agent 都能接入；
- **服务管理**：进程启停/重启、stderr 日志、调用日志（含耗时与错误）、工具调试台（不经 agent 直接调用）；
- **Skill 管理**：skills.sh 搜索 + GitHub/本地 ZIP 安装（128MiB/512MiB/30000 条目供应链预算、zip-slip 双防线、symlink 拒收），SSOT + 每-agent 启停矩阵（内容哈希所有权守卫），更新检查与卸载备份（保留 20 份）；
- **Multica 平台接入**：multica 作为 CLI 外置型 agent 与本地 agent 并列——绑定的 MCP 条目收敛进 workspace MCP 库，启用的 Skill 推进 workspace Skill 库（create/update + 附属文件对齐）；CLI 缺失/未登录/无权限等远端失败隔离在报告里，不拖垮其他 agent。库里的条目在 Multica 内部归哪些智能体使用，完全由 Multica 自己决定，beaver 不碰；
- **安全**：默认仅监听 127.0.0.1；访问令牌默认关闭、可在界面开启；上游凭证静态加密（Windows DPAPI），网关模式下不落地 agent 配置；Multica 的凭据只经内存与一次性临时文件传给 CLI，绝不写进 beaver 配置。


## 📚 文档

- 多任务协作与运行期隔离规则见 [`AGENTS.md`](AGENTS.md)。
- 品牌资产见 `docs/brand/`。

## 🛠 开发

单文件 Go 实现（CLI + daemon + 桌面面板 + TUI + 托盘），前端源码在 `packages/web`：

```bash
pnpm install                             # 仅前端构建需要
pnpm --filter @beaver/web build          # 构建 React 面板
node scripts/sync-web-dist.mjs           # 产物同步到 internal/webui/dist（go:embed 消费）
go build -o beaver ./cmd/beaver          # 单文件 CLI + daemon + 面板窗口 + 终端面板 + 托盘
go test ./...                            # 全量用例（含 TUI 无头渲染与真实 stdio/HTTP 上游网关全链路）
export GOPROXY=https://goproxy.cn,direct # 国内代理（CI 无需）
```

> `internal/webui/dist` 已提交构建产物：只改 Go 代码时可直接 `go build`，无需 Node。
> 改了 `packages/web` 才需要跑前两条 pnpm/node 命令重新生成产物。

> Windows 面板壳用 `github.com/jchv/go-webview2`（纯 Go、无 CGO）：WebView2Loader.dll 已内嵌进 exe，运行时从内存加载，不落盘、不需要额外 DLL；依赖系统 WebView2 Runtime（Win10/11 自带，缺失则回退浏览器）。托盘退出会一并关闭面板窗口进程。

> 所有自动化测试通过沙箱目录重定向，**绝不读写真实 agent 配置**。
> Linux 构建需 `libayatana-appindicator3-dev libgtk-3-dev`（托盘 cgo 后端）；Windows 纯 Go，macOS 需 Xcode 命令行工具。
> 版本号单点 `internal/version/version.go`，CI 以 `-ldflags -X ...value=<tag>` 注入。

## 🗺 Roadmap

- [x] ~~Go 单文件桌面版~~（[v0.1.0](https://github.com/hxgh776/beaver/releases/tag/v0.1.0)）
- [x] ~~Skill 管理~~（skills.sh 搜索 + GitHub/ZIP 安装 + 启停矩阵 + 更新检查）
- [x] ~~更名 Beaver~~（含 magpie 互补定位：magpie 管模型，Beaver 管装备）
- [x] ~~桌面化交付~~（Go 单文件 exe + 桌面面板窗口 + 托盘；二进制经 go-build workflow 手动产出）
- [x] ~~TUI 终端面板~~（`beaver tui`，无图形环境时使用）
- [x] ~~Multica 平台接入~~（第 11 个 agent：MCP 库与 Skill 库经 multica CLI 收敛；不管平台内智能体的 skill 分配）
- [ ] 项目级作用域（per-project 分发）
- [ ] VS Code 适配器
- [ ] macOS Keychain / Linux libsecret 凭证加密

## 📄 License

[MIT](LICENSE)
