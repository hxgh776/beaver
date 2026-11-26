//go:build !windows

package main

import "os"

// 非 Windows 平台进程始终继承调用方终端，无需挂载；stderr 恒有接收方。
// 统一调用点见 console_windows.go。

func attachParentConsole() bool { return true }

func stderrHasSink() bool { return true }
