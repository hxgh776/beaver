//go:build windows

package main

// 控制台挂载。release 产物是 GUI 子系统（ldflags -H windowsgui，见 scripts/build-release.ps1）：
// 系统不再为进程创建控制台，资源管理器双击因此零黑框。代价是终端里启动时进程也不会
// 自动挂到调用方终端——需要打印结果的子命令启动时显式 AttachConsole(ATTACH_PARENT_PROCESS)
// 并重绑标准流。全程不新建控制台、不弹窗口。

import (
	"os"

	"golang.org/x/sys/windows"
)

var procAttachConsole = windows.NewLazySystemDLL("kernel32.dll").NewProc("AttachConsole")

// attachParentProcess = ATTACH_PARENT_PROCESS：挂到父进程的控制台，即调用方终端。
const attachParentProcess = ^uintptr(0)

// attachParentConsole 把本进程挂到调用方终端，并把失效的标准流重绑到该控制台。
// 已有控制台（console 子系统开发构建、start 新开的窗口）时原样返回 true。
// 无父控制台（资源管理器双击、计划任务、服务、CI）时返回 false：调用方语义不变——
// 输出继续走继承到的文件 / 管道句柄，没有可用句柄则丢弃，绝不 AllocConsole。
func attachParentConsole() bool {
	if consoleProcessCount() > 0 {
		return true
	}
	if r, _, _ := procAttachConsole.Call(attachParentProcess); r == 0 {
		return false
	}
	rebindConsoleStreams()
	return true
}

// rebindConsoleStreams 挂载成功后修补标准流（真机实测规则，见 console_windows_test.go）：
//   - 启动器传入的有效句柄（> 文件、| 管道、< NUL）原样保留。AttachConsole 之后
//     GetStdHandle 会被系统改写成控制台句柄，拿它重绑等于吃掉重定向；
//   - 句柄无效时（cmd / PowerShell 启动 GUI 子系统进程，三个标准句柄都是 0）
//     打开刚挂上的控制台：输出 CONOUT$，输入 CONIN$。

func rebindConsoleStreams() {
	rebindStream(&os.Stdout, "/dev/stdout", "CONOUT$")
	rebindStream(&os.Stderr, "/dev/stderr", "CONOUT$")
	rebindStream(&os.Stdin, "/dev/stdin", "CONIN$")
}

func rebindStream(std **os.File, name, consoleName string) {
	if classifyStream(*std) != streamInvalid {
		return
	}
	path, err := windows.UTF16PtrFromString(consoleName)
	if err != nil {
		return
	}
	h, err := windows.CreateFile(path, windows.GENERIC_READ|windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return
	}
	*std = os.NewFile(uintptr(h), name)
}

// streamKind 标准流句柄的去向分类。
type streamKind int

const (
	// streamInvalid 没有句柄：nil、0、INVALID_HANDLE_VALUE，或已被关闭。
	streamInvalid streamKind = iota
	// streamConsole 控制台句柄（本进程已挂载，写入即显示）。
	streamConsole
	// streamSink 文件 / 管道：有人接收。
	streamSink
	// streamNull 其他字符设备（NUL、串口）：句柄有效，但写进去等于丢弃。
	// os/exec 把未设置的 Stdout / Stderr 指到 NUL，被 Go 程序拉起时就是这种情形。
	streamNull
)

// classifyStream 按「写出去有没有人接」给标准流句柄分类。
func classifyStream(f *os.File) streamKind {
	if f == nil {
		return streamInvalid
	}
	h := f.Fd()
	if h == 0 || windows.Handle(h) == windows.InvalidHandle {
		return streamInvalid
	}
	switch t, err := windows.GetFileType(windows.Handle(h)); {
	case err != nil:
		return streamInvalid
	case t == windows.FILE_TYPE_CHAR:
		var mode uint32
		if err := windows.GetConsoleMode(windows.Handle(h), &mode); err == nil {
			return streamConsole
		}
		return streamNull
	default:
		return streamSink
	}
}

// stderrHasSink stderr 是否有人接收（文件 / 管道 / 控制台）；NUL 不算。
func stderrHasSink() bool {
	switch classifyStream(os.Stderr) {
	case streamConsole, streamSink:
		return true
	}
	return false
}
