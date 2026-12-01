//go:build !windows

package main

// holdTuiFailureWindow 非 Windows 的终端窗口不随进程关闭，无需驻留；空实现统一调用点。
func holdTuiFailureWindow() {}

// hideConsoleWindow 非 Windows 无独立控制台窗口可隐藏；空实现统一调用点。
func hideConsoleWindow() {}

// ownsConsole 非 Windows 恒 false：进程总继承调用方终端，不存在独占的系统控制台，也无窗口可隐藏。
func ownsConsole() bool { return false }

// desktopNotify 非 Windows 无系统消息框；错误仍从 stderr 输出。
func desktopNotify(title, message string) {}