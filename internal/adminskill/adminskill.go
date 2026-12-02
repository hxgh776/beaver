// Package adminskill 生成内置的「beaver 管理」技能：一份教本机 Agent 用 beaver CLI
// 维护配置的 SKILL.md（新增/分发 MCP、安装 Skill、同步等）。目录名固定 beaver-admin，
// 重复安装走 skills.Service 的同名就地刷新（内容更新 + 追加启用），技能 ID 恒为 skill-beaver-admin。
package adminskill

import (
	"archive/zip"
	"bytes"
	"fmt"
)

// DirName 是技能在 SSOT 里的固定目录名（同时是 SKILL.md frontmatter 的 name）。
const DirName = "beaver-admin"

// ID 是技能安装后的固定 ID（skill- + 目录名，见 skills.Service.admit 的派生规则）。
const ID = "skill-" + DirName

// Template 渲染 SKILL.md。exePath 是本机 beaver 可执行文件的绝对路径——Agent 不必猜
// beaver 装在哪；version 写进 frontmatter 的 description，便于面板与 CLI 识别过期。
func Template(exePath, version string) string {
	return fmt.Sprintf(`---
name: beaver-admin
description: 用 beaver CLI 管理本机 Agent 的 MCP 与 Skill 配置：新增/删除 MCP Server、安装 Skill、分发启用、同步落盘。由 beaver v%[1]s 内置生成。
---

# beaver 管理

本机已安装 beaver（本地 Agent 能力总控台）。命令行可执行文件（下文用 beaver 指代）：

` + "```" + `
%[2]s
` + "```" + `

所有命令输出中文；写操作直接写入 beaver 配置中心。MCP 相关变更要再运行 beaver sync 才会落到各 Agent 的配置文件；Skill 的安装与启停是即时投影，无需 sync。

## 常用命令

- 总体状态：beaver status
- 列出 MCP Server：beaver servers list --json
- 新增 MCP Server（stdio）：beaver servers add --name 名称 --transport stdio --command "npx -y 包名" --env KEY=value
- 新增 MCP Server（HTTP）：beaver servers add --name 名称 --transport http --url https://example.com/mcp
- 删除 MCP Server：beaver mcp remove <id> --confirm（不带 --confirm 会被拒绝）
- 分发到 Agent：beaver mcp bind <agentType> <serverId>（解除：beaver mcp unbind <agentType> <serverId>）
- agentType 取值：claude-code、codex、cursor、trae、opencode、claude-desktop、windsurf、gemini-cli、zcode、workbuddy、multica
- 查看各 Agent 及绑定：beaver agents --json
- 列出 Skill：beaver skill list --json
- 搜索 Skill：beaver skill search 关键词 --source clawhub（或 github / skills.sh）
- 安装 Skill（clawhub）：beaver skill install --clawhub 技能名 --owner 作者名 --enable claude-code,cursor
- 安装 Skill（GitHub）：beaver skill install --repo owner/repo（整仓集合加 --collection）
- 创建 Skill：beaver skill create --name 名称 --desc 说明
- 启用 / 停用 Skill 到 Agent：beaver skill enable <id> --agent claude-code（disable 同理）
- 更新 / 卸载 Skill：beaver skill update <id> / beaver skill uninstall <id> --confirm（不带 --confirm 会被拒绝）
- 同步：beaver sync --dry-run 预览，beaver sync 落盘
- 网关状态：beaver gateway status
- 访问令牌：beaver token（被令牌门锁住时取回；--reset 重置并关闭令牌门）

## 规则

1. 删除类命令（mcp remove、skill uninstall）必须带 --confirm，否则拒绝执行。
2. 新增 / 删除 / 分发 MCP Server 只写入 beaver 配置中心，必须再运行 beaver sync 才落到各 Agent；先 beaver sync --dry-run 预览是好习惯。
3. Skill 的安装、启停是即时投影，不需要 sync。
4. 只操作本机的这个 beaver，不要猜测其他路径的 beaver。

## 典型任务

- 「把 XX 加到 Cursor」：beaver servers add --name xx --transport stdio --command "..." → beaver mcp bind cursor xx → beaver sync
- 「装 clawhub 上的 abc 技能给 Claude Code」：beaver skill install --clawhub abc --owner 作者 --enable claude-code
- 「看看现在都配置了什么」：beaver status、beaver servers list --json、beaver agents --json、beaver skill list --json
`, version, exePath)
}

// Zip 把模板打成 skills.Service.InstallFromLocalZip 可接受的压缩包（根目录 beaver-admin/SKILL.md）。
func Zip(exePath, version string) ([]byte, error) {
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	entry, err := w.Create(DirName + "/SKILL.md")
	if err != nil {
		return nil, err
	}
	if _, err := entry.Write([]byte(Template(exePath, version))); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
