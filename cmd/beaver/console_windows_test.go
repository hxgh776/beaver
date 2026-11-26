//go:build windows

package main

// GUI 子系统产物的回归测试（VENU-46）。
// release 产物用 ldflags -H windowsgui 构建：系统不再为进程创建控制台（双击零黑框），
// 代价是进程不再自动挂到调用方终端。这里按相同的链接参数真实构建 beaver.exe，钉住：
//   - 产物 PE 子系统 = 2；
//   - 标准流重绑规则：重定向 / 管道句柄保留，失效句柄才换成控制台；
//   - 无控制台（父进程也没有）时 version / 未知命令 / tui 不崩溃、不静默；
//   - 分离式拉起的 daemon 不挂到调用方终端。
//
// 无控制台场景必须与测试环境无关：测试进程自己可能持有控制台（开发机终端），直接起 exe
// 会让它挂到那个控制台上。因此经 detachedHelperMain——把自己以 DETACHED_PROCESS 重新
// 拉起成无控制台的中转进程，再由它启动目标 exe，目标的父进程必然没有控制台。

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/hxgh776/beaver/internal/daemon"
	"github.com/hxgh776/beaver/internal/version"
)

const (
	peSubsystemWindowsGUI = 2
	peSubsystemWindowsCUI = 3

	detachedHelperEnv  = "BEAVER_TEST_DETACHED_HELPER"
	detachedHelperSpec = "BEAVER_TEST_HELPER_SPEC"
)

// —— 测试用 GUI 子系统 exe ——

var (
	guiExeOnce sync.Once
	guiExePath string
	guiExeDir  string
	guiExeErr  error
)

func TestMain(m *testing.M) {
	if os.Getenv(detachedHelperEnv) == "1" {
		os.Exit(detachedHelperMain())
	}
	code := m.Run()
	if guiExeDir != "" {
		_ = os.RemoveAll(guiExeDir)
	}
	os.Exit(code)
}

// buildGUIExe 以 scripts/build-release.ps1 的子系统链接参数构建 beaver.exe（包级只构建一次）。
func buildGUIExe(t *testing.T) string {
	t.Helper()
	if testing.Short() {
		t.Skip("短模式跳过：需要链接完整的 beaver.exe")
	}
	guiExeOnce.Do(func() {
		goTool, err := exec.LookPath("go")
		if err != nil {
			guiExeErr = fmt.Errorf("PATH 中找不到 go 工具链: %w", err)
			return
		}
		guiExeDir, err = os.MkdirTemp("", "beaver-gui-exe-")
		if err != nil {
			guiExeErr = err
			return
		}
		guiExePath = filepath.Join(guiExeDir, "beaver.exe")
		cmd := exec.Command(goTool, "build", "-buildvcs=false", "-ldflags", "-H windowsgui", "-o", guiExePath, ".")
		if out, err := cmd.CombinedOutput(); err != nil {
			guiExeErr = fmt.Errorf("构建 GUI 子系统 beaver.exe 失败: %v\n%s", err, out)
		}
	})
	if guiExeErr != nil {
		t.Fatal(guiExeErr)
	}
	return guiExePath
}

const peOffsetSubsystem = 24 + 0x44 // e_lfanew 起跳：签名 4 + COFF 20 + 0x44

// peSubsystem 读 PE 头的 Subsystem 字段，偏移与验收用的 python 一行脚本一致。
func peSubsystem(t *testing.T, path string) uint16 {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var hdr [4096]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		t.Fatalf("读 PE 头: %v", err)
	}
	e := int(binary.LittleEndian.Uint32(hdr[0x3c:]))
	if e <= 0 || e+peOffsetSubsystem+2 > len(hdr) {
		t.Fatalf("e_lfanew=%#x 不在前 4KB 内", e)
	}
	return binary.LittleEndian.Uint16(hdr[e+peOffsetSubsystem:])
}

// —— 标准流重绑规则 ——

// TestClassifyStream 按「写出去有没有人接」分类。cmd / PowerShell 启动 GUI 子系统进程时
// 三个标准句柄都是 0：Go 仍会建出句柄为 0 的 File，必须判为无效才会被换成控制台句柄。
// NUL 句柄有效但等于丢弃（os/exec 给未设置的 Stdout / Stderr 就是 NUL），不能算有接收方。
func TestClassifyStream(t *testing.T) {
	if got := classifyStream(nil); got != streamInvalid {
		t.Errorf("nil File = %d，期望 streamInvalid", got)
	}
	if got := classifyStream(os.NewFile(0, "empty-handle")); got != streamInvalid {
		t.Errorf("句柄 0 = %d，期望 streamInvalid", got)
	}
	f, err := os.CreateTemp(t.TempDir(), "out")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if got := classifyStream(f); got != streamSink {
		t.Errorf("普通文件 = %d，期望 streamSink", got)
	}
	pr, pw, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer pr.Close()
	defer pw.Close()
	if got := classifyStream(pw); got != streamSink {
		t.Errorf("管道 = %d，期望 streamSink", got)
	}
	nul, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer nul.Close()
	if got := classifyStream(nul); got != streamNull {
		t.Errorf("NUL = %d，期望 streamNull", got)
	}
	if stderrHasSink() && classifyStream(os.Stderr) == streamNull {
		t.Error("stderr 是 NUL 时不应判定为有接收方")
	}
}

// TestAttachParentConsoleKeepsRedirectedStreams 重定向 / 管道句柄必须原样保留。
// 挂载后 GetStdHandle 会被系统改写成控制台句柄；若拿它重绑，`beaver version > out.txt`
// 会把输出写到终端而不是文件。
func TestAttachParentConsoleKeepsRedirectedStreams(t *testing.T) {
	fileOut, err := os.CreateTemp(t.TempDir(), "out")
	if err != nil {
		t.Fatal(err)
	}
	defer fileOut.Close()
	pipeR, pipeW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer pipeR.Close()
	defer pipeW.Close()

	cases := []struct {
		name string
		std  *os.File
	}{
		{"重定向到文件", fileOut},
		{"重定向到管道", pipeW},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, slot := range []struct {
				name string
				ptr  **os.File
			}{{"stdout", &os.Stdout}, {"stderr", &os.Stderr}, {"stdin", &os.Stdin}} {
				saved := *slot.ptr
				*slot.ptr = tc.std
				attachParentConsole()
				got := *slot.ptr
				*slot.ptr = saved
				if got != tc.std {
					t.Errorf("%s 被替换了：挂载控制台不得动有效的重定向句柄", slot.name)
				}
			}
		})
	}
}

// TestRebindStreamOnlyReplacesUnusableHandle 有效句柄不动；失效句柄在持有控制台时换成控制台句柄。
func TestRebindStreamOnlyReplacesUnusableHandle(t *testing.T) {
	pipeR, pipeW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer pipeR.Close()
	defer pipeW.Close()

	var f *os.File
	f = pipeW
	rebindStream(&f, "/dev/stdout", "CONOUT$")
	if f != pipeW {
		t.Error("有效句柄不应被替换")
	}

	f = nil
	rebindStream(&f, "/dev/stdout", "CONOUT$")
	switch {
	case consoleProcessCount() == 0:
		// 没有控制台就打不开 CONOUT$：保持不可用，且不能崩溃。
		if f != nil {
			t.Error("没有控制台时不应凭空造出句柄")
		}
	case f == nil || classifyStream(f) != streamConsole:
		t.Error("持有控制台时失效句柄应被换成可用的控制台句柄")
	default:
		_ = f.Close()
	}
}

// —— 无控制台中转进程 ——

type helperSpec struct {
	Exe    string   `json:"exe"`
	Args   []string `json:"args"`
	Env    []string `json:"env,omitempty"`
	Pipes  bool     `json:"pipes,omitempty"` // true = 接管子进程 stdout/stderr；false = 全部留空句柄
	Result string   `json:"result"`
}

type helperResult struct {
	Code   int    `json:"code"`
	Stdout string `json:"stdout"`
	Stderr string `json:"stderr"`
	Err    string `json:"err,omitempty"`
}

// detachedHelperMain 无控制台中转进程的入口：启动目标 exe 并把结果写回 JSON 文件。
func detachedHelperMain() int {
	var spec helperSpec
	if err := json.Unmarshal([]byte(os.Getenv(detachedHelperSpec)), &spec); err != nil {
		return 90
	}
	cmd := exec.Command(spec.Exe, spec.Args...)
	cmd.Env = append(os.Environ(), spec.Env...)
	var stdout, stderr bytes.Buffer
	if spec.Pipes {
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
	}
	err := cmd.Run()
	res := helperResult{Stdout: stdout.String(), Stderr: stderr.String()}
	if err != nil {
		res.Err = err.Error()
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			res.Code = exitErr.ExitCode()
		} else {
			res.Code = -1
		}
	}
	raw, _ := json.Marshal(res)
	if err := os.WriteFile(spec.Result, raw, 0o644); err != nil {
		return 91
	}
	return 0
}

// runDetached 在「父进程没有控制台」的条件下运行 exe，返回其退出码与（可选）输出。
func runDetached(t *testing.T, spec helperSpec) helperResult {
	t.Helper()
	spec.Exe = buildGUIExe(t)
	spec.Result = filepath.Join(t.TempDir(), "result.json")
	raw, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(os.Environ(), detachedHelperEnv+"=1", detachedHelperSpec+"="+string(raw))
	cmd.SysProcAttr = &windows.SysProcAttr{CreationFlags: windows.DETACHED_PROCESS}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("无控制台中转进程失败: %v\n%s", err, out)
	}
	data, err := os.ReadFile(spec.Result)
	if err != nil {
		t.Fatalf("中转进程没有写出结果: %v", err)
	}
	var res helperResult
	if err := json.Unmarshal(data, &res); err != nil {
		t.Fatalf("解析中转结果: %v", err)
	}
	return res
}

// —— 集成：真实 exe 的行为 ——

// TestReleaseExeIsGUISubsystem 交付门槛：GUI 子系统（2）。3 = 控制台子系统，双击必弹黑框。
func TestReleaseExeIsGUISubsystem(t *testing.T) {
	if got := peSubsystem(t, buildGUIExe(t)); got != peSubsystemWindowsGUI {
		t.Fatalf("PE subsystem = %d，期望 %d（WINDOWS_GUI）", got, peSubsystemWindowsGUI)
	}
}

// TestReleaseExeVersionThroughPipe CI / 管道路径：没有控制台也照常把版本行写进管道。
func TestReleaseExeVersionThroughPipe(t *testing.T) {
	res := runDetached(t, helperSpec{Args: []string{"version"}, Pipes: true})
	if res.Code != 0 {
		t.Fatalf("退出码 = %d（err=%s），期望 0", res.Code, res.Err)
	}
	if want := "beaver " + version.String() + "\n"; res.Stdout != want {
		t.Fatalf("stdout = %q，期望 %q", res.Stdout, want)
	}
}

// TestReleaseExeNoOutputSinkKeepsExitCodes 输出没有去处（标准句柄全空）时不得崩溃，
// 退出码照旧；未知子命令的失败原因落进 <home>/logs/panel.log，不静默。
func TestReleaseExeNoOutputSinkKeepsExitCodes(t *testing.T) {
	home := t.TempDir()
	if res := runDetached(t, helperSpec{Args: []string{"version"}}); res.Code != 0 {
		t.Fatalf("version 退出码 = %d（err=%s），期望 0", res.Code, res.Err)
	}
	res := runDetached(t, helperSpec{Args: []string{"frobnicate", "--home", home}})
	if res.Code != 2 {
		t.Fatalf("未知子命令退出码 = %d（err=%s），期望 2（usage）", res.Code, res.Err)
	}
	log, err := os.ReadFile(filepath.Join(home, "logs", "panel.log"))
	if err != nil {
		t.Fatalf("panel.log 未写入（静默失败）: %v", err)
	}
	if !strings.Contains(string(log), "frobnicate") {
		t.Fatalf("panel.log 应记录未知子命令，内容: %s", log)
	}
}

// TestReleaseExeTuiWithoutConsoleIsVisibleError 无控制台的交互 TUI：不静默退出——
// 明确的错误信息 + panel.log 记录 + 退出码 1，且不能先把 daemon 拉起来。
func TestReleaseExeTuiWithoutConsoleIsVisibleError(t *testing.T) {
	home, agents := t.TempDir(), t.TempDir()
	res := runDetached(t, helperSpec{
		Args:  []string{"tui", "--home", home, "--agent-home", agents, "--port", "0"},
		Env:   []string{"BEAVER_NO_MSGBOX=1"},
		Pipes: true,
	})
	if res.Code != 1 {
		t.Fatalf("退出码 = %d（err=%s），期望 1", res.Code, res.Err)
	}
	if !strings.Contains(res.Stderr, "终端") {
		t.Fatalf("stderr 应说明没有可用终端，实际: %q", res.Stderr)
	}
	log, err := os.ReadFile(filepath.Join(home, "logs", "panel.log"))
	if err != nil {
		t.Fatalf("panel.log 未写入（静默失败）: %v", err)
	}
	if !strings.Contains(string(log), "tui 无法启动") {
		t.Fatalf("panel.log 应记录 tui 无法启动，内容: %s", log)
	}
	if _, err := os.Stat(daemon.PidFilePath(home)); !os.IsNotExist(err) {
		t.Fatalf("无终端的 tui 不应拉起 daemon（stat err=%v）", err)
	}
}

// TestReleaseExeTuiSnapshotWithoutConsole 快照模式是无头渲染，不依赖控制台：
// CI / 管道里没有终端也必须照常输出屏幕文本。
func TestReleaseExeTuiSnapshotWithoutConsole(t *testing.T) {
	home, agents := t.TempDir(), t.TempDir()
	res := runDetached(t, helperSpec{
		Args:  []string{"tui", "--home", home, "--agent-home", agents, "--port", "0"},
		Env:   []string{"BEAVER_TUI_SNAPSHOT=status"},
		Pipes: true,
	})
	if res.Code != 0 {
		t.Fatalf("退出码 = %d（err=%s），期望 0", res.Code, res.Err)
	}
	if !strings.Contains(res.Stdout, "Beaver") {
		t.Fatalf("快照 stdout 应包含面板内容，实际: %q", res.Stdout)
	}
}

// consoleProcessList 挂在当前控制台上的全部进程 pid；没有控制台时为空。
func consoleProcessList() []uint32 {
	var one [1]uint32
	n, _, _ := procGetConsoleProcessList.Call(uintptr(unsafe.Pointer(&one[0])), 1)
	if n == 0 {
		return nil
	}
	list := make([]uint32, n)
	got, _, _ := procGetConsoleProcessList.Call(uintptr(unsafe.Pointer(&list[0])), n)
	return list[:got]
}

// TestReleaseExeDaemonStaysOffCallerConsole `beaver start` 从终端拉起 daemon 时，调用方终端
// 持有控制台；daemon 绝不能挂上去——否则会占住终端，关终端还会连带杀掉 daemon。
// 启动参数与 daemon.SpawnDetached 一致（DETACHED_PROCESS + 新进程组）。
func TestReleaseExeDaemonStaysOffCallerConsole(t *testing.T) {
	if consoleProcessCount() == 0 {
		t.Skip("测试进程没有控制台，无法判定 daemon 是否挂到调用方终端")
	}
	home, agents := t.TempDir(), t.TempDir()
	cmd := exec.Command(buildGUIExe(t), "daemon", "--home", home, "--port", "0", "--agent-home", agents)
	cmd.SysProcAttr = &windows.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP,
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("拉起 daemon: %v", err)
	}
	pid := cmd.Process.Pid
	t.Cleanup(func() {
		_ = daemon.KillTree(pid)
		_ = cmd.Wait()
	})

	pidPath := daemon.PidFilePath(home)
	deadline := time.Now().Add(15 * time.Second)
	for {
		got, _ := daemon.ReadPid(pidPath)
		if got == pid {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("daemon 未在期限内就绪（pid 文件 = %d）", got)
		}
		time.Sleep(50 * time.Millisecond)
	}
	for _, attached := range consoleProcessList() {
		if attached == uint32(pid) {
			t.Fatalf("daemon（pid %d）挂到了调用方终端的控制台上", pid)
		}
	}
}
