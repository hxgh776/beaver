package main

// beaver tui / 无参数启动：直接进入终端面板（VENU-16）。
// 双模式与 tray 一致：daemon 未跑 = 自持有（退出即停）；已跑 = 挂远端（退出保留）。
// BEAVER_TUI_SNAPSHOT=<page|all> 环境变量 = 无头快照（渲染后输出屏幕文本退出），
// 供验收证明「界面确实渲染」与 CI 冒烟。

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/hxgh776/beaver/internal/store"
	"github.com/hxgh776/beaver/internal/tui"
)

func cmdTui() error {
	// --home/--agent-home/--port 由入口层 extractGlobalFlags 统一摘入全局变量
	// （无参数、`beaver tui`、flag 打头三条入口路径行为一致）。
	opts := tui.Options{HomeDir: homeOverride, AgentHome: agentHomeOverride, Port: portOverride}
	if snap := os.Getenv("BEAVER_TUI_SNAPSHOT"); snap != "" {
		opts.Snapshot = snap
		opts.SyncUI = true
	}
	return tui.Run(opts)
}

// tuiNoConsole 交互 TUI 没有终端可画时的可见错误。GUI 子系统进程此时连 stderr 都是空句柄，
// 静默退出在用户眼里就是「双击后什么都没发生」：消息框给桌面用户，<home>/logs/panel.log
// 给排障，退出码 1。BEAVER_NO_MSGBOX=1（自动化、无桌面会话）只写日志与 stderr。
func tuiNoConsole() int {
	homeDir := store.NewStore(homeOverride).HomeDir
	logPath := filepath.Join(homeDir, "logs", "panel.log")
	msg := "beaver tui 需要一个终端窗口，但当前没有可用的终端。\n\n" +
		"桌面使用：直接双击 beaver.exe（托盘 + 面板窗口）\n" +
		"终端使用：在终端里执行 cmd /c beaver tui\n\n" +
		"日志：" + logPath
	appendDesktopLog(homeDir, "tui 无法启动：进程没有控制台，父进程也没有控制台可挂载")
	fmt.Fprintln(os.Stderr, "✗ beaver tui 需要一个终端窗口，但当前没有可用的终端。日志："+logPath)
	if os.Getenv("BEAVER_NO_MSGBOX") == "" {
		desktopNotify("Beaver TUI 无法启动", msg)
	}
	return 1
}
