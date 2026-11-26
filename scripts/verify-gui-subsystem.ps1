# VENU-46 GUI 子系统回归验证（Windows）：一条命令跑完五条验收判据并给出 PASS/FAIL。
#
#   pwsh -File scripts/verify-gui-subsystem.ps1
#   pwsh -File scripts/verify-gui-subsystem.ps1 -Exe release/v0.2.1/beaver.exe -Port 16346
#
# 判据（与 issue 一致）：
#   1 产物 PE subsystem == 2
#   2 资源管理器双击后 3 秒内不出现新的 ConsoleWindowClass 窗口；托盘出现、面板打开
#   3 在已有终端里执行 beaver.exe version，版本行打印到该终端（AttachConsole 生效）
#   4 血脉一致：exe 的 sha256、go version -m 的 vcs.revision、beaver version 三者一致，
#     且 commit 在当前分支上
#   5 干净环境（独立 --home / --agent-home）首启与二次启动都过
# 另加：tui 无终端时给出可见错误（消息框 + 日志）；daemon / __panel 不持有控制台。
#   判据 3 的补充：失败原因（stderr）同样打印到终端；批处理与 cmd /c 拿得到退出码；TUI 在终端里
#   响应按键并干净退出（Ctrl+Q → 确认 → 退出码 0）；PowerShell 终端；Windows Terminal 的托管方式（ConPTY）。
#
# 「双击」= explorer.exe 打开 .lnk：与手点一样由资源管理器 ShellExecute，父进程是
# explorer.exe（GUI、无控制台）。explorer.exe 不可用时自动回退 WMI，-SkipExplorer 可强制。
# 「已有终端」= 隐藏的真实控制台 + 模拟敲键 + 读屏幕缓冲（桌面上不闪窗）；ConPTY = 伪控制台 + 输入 / 输出管道。
# 全程使用系统临时目录 + 独立端口，不碰 ~/.beaver、真实 agent 配置与 6280。

param(
    [string]$Exe = "",
    [int]$Port = 16346,
    [switch]$SkipExplorer,
    # —— 以下为脚本自调用的 Helper 入口，使用者无需关心 ——
    [string]$HelperMode = "",
    [string]$SpecFile = ""
)

$ErrorActionPreference = "Stop"

$native = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.ComponentModel;
using System.Text.RegularExpressions;

public static class BeaverVerifyNative {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }
  [StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; public COORD(short x, short y) { X = x; Y = y; } }
  [StructLayout(LayoutKind.Sequential)] public struct SMALL_RECT { public short Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct CONSOLE_SCREEN_BUFFER_INFO { public COORD dwSize; public COORD dwCursorPosition; public short wAttributes; public SMALL_RECT srWindow; public COORD dwMaximumWindowSize; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct KEY_EVENT_RECORD { public int bKeyDown; public ushort wRepeatCount; public ushort wVirtualKeyCode; public ushort wVirtualScanCode; public char UnicodeChar; public int dwControlKeyState; }
  [StructLayout(LayoutKind.Explicit, Size = 20)]
  public struct INPUT_RECORD { [FieldOffset(0)] public ushort EventType; [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct NOTIFYICONIDENTIFIER { public uint cbSize; public IntPtr hWnd; public uint uID; public Guid guidItem; }

  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetConsoleScreenBufferInfo(IntPtr h, out CONSOLE_SCREEN_BUFFER_INFO info);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool ReadConsoleOutputCharacterW(IntPtr h, [Out] char[] buf, uint len, COORD pos, out uint read);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool WriteConsoleInputW(IntPtr h, INPUT_RECORD[] buf, uint len, out uint written);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string cls, string title);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hwnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hwnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW")]
  public static extern IntPtr SendMessageTextW(IntPtr hwnd, uint msg, IntPtr w, StringBuilder l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScanW(char ch);
  [DllImport("user32.dll")] public static extern uint MapVirtualKeyW(uint code, uint mapType);
  [DllImport("shell32.dll")] public static extern int Shell_NotifyIconGetRect(ref NOTIFYICONIDENTIFIER identifier, out RECT iconLocation);

  static IntPtr conin = IntPtr.Zero;
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }

  // —— 控制台实验室 ——

  public static int StartConsole(string cmd) {
    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = 0x00000100; si.wShowWindow = 0; // STARTF_USESHOWWINDOW + SW_HIDE：桌面上不闪窗
    StringBuilder sb = new StringBuilder(cmd);
    PROCESS_INFORMATION pi;
    Check(CreateProcessW(null, sb, IntPtr.Zero, IntPtr.Zero, false, 0x00000010, IntPtr.Zero, null, ref si, out pi)); // CREATE_NEW_CONSOLE
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
    return pi.dwProcessId;
  }

  // Attach 把本进程挂到目标控制台（会先脱离自己的控制台，只能在独立子进程里调用）。
  public static void Attach(uint pid) {
    FreeConsole();
    Check(AttachConsole(pid));
    conin = CreateFileW("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (conin == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }

  static INPUT_RECORD Rec(char ch, bool down) {
    INPUT_RECORD r = new INPUT_RECORD();
    r.EventType = 0x0001;
    r.KeyEvent.bKeyDown = down ? 1 : 0;
    r.KeyEvent.wRepeatCount = 1;
    r.KeyEvent.UnicodeChar = ch;
    if (ch == (char)13) { r.KeyEvent.wVirtualKeyCode = 0x0D; r.KeyEvent.wVirtualScanCode = 0x1C; }
    else {
      short vk = VkKeyScanW(ch);
      if (vk != -1) {
        r.KeyEvent.wVirtualKeyCode = (ushort)(vk & 0xFF);
        r.KeyEvent.wVirtualScanCode = (ushort)MapVirtualKeyW((uint)(vk & 0xFF), 0);
      }
    }
    return r;
  }

  // Type 模拟在终端里敲入一行并回车。
  public static void Type(string text) {
    List<INPUT_RECORD> recs = new List<INPUT_RECORD>();
    foreach (char ch in text) { recs.Add(Rec(ch, true)); recs.Add(Rec(ch, false)); }
    uint written;
    Check(WriteConsoleInputW(conin, recs.ToArray(), (uint)recs.Count, out written));
  }

  // Screen 读当前活动屏幕缓冲的末尾若干行。每次重新打开 CONOUT$：
  // TUI 会切到备用屏幕缓冲，旧句柄仍指向原缓冲，读不到 TUI 画面。
  public static string Screen(int tailRows) {
    IntPtr conout = CreateFileW("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (conout == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      CONSOLE_SCREEN_BUFFER_INFO info;
      Check(GetConsoleScreenBufferInfo(conout, out info));
      int w = info.dwSize.X, h = info.dwSize.Y, cur = info.dwCursorPosition.Y;
      int from = Math.Max(0, cur - tailRows + 1);
      StringBuilder sb = new StringBuilder();
      char[] buf = new char[w];
      for (int y = from; y <= cur && y < h; y++) {
        uint read;
        ReadConsoleOutputCharacterW(conout, buf, (uint)w, new COORD(0, (short)y), out read);
        sb.Append(new string(buf).TrimEnd()).Append('\n');
      }
      return sb.ToString();
    } finally { CloseHandle(conout); }
  }

  // CtrlKey 模拟 Ctrl+<字母>，字段与真实键盘上报一致：VK + 扫描码 + 控制字符 + LEFT_CTRL_PRESSED。
  public static void CtrlKey(char letter) {
    ushort vk = (ushort)char.ToUpper(letter);
    INPUT_RECORD[] recs = new INPUT_RECORD[2];
    for (int i = 0; i < 2; i++) {
      INPUT_RECORD r = new INPUT_RECORD();
      r.EventType = 0x0001;
      r.KeyEvent.bKeyDown = (i == 0) ? 1 : 0;
      r.KeyEvent.wRepeatCount = 1;
      r.KeyEvent.wVirtualKeyCode = vk;
      r.KeyEvent.wVirtualScanCode = (ushort)MapVirtualKeyW(vk, 0);
      r.KeyEvent.UnicodeChar = (char)(char.ToUpper(letter) - '@');
      r.KeyEvent.dwControlKeyState = 0x0008;
      recs[i] = r;
    }
    uint written;
    Check(WriteConsoleInputW(conin, recs, 2, out written));
  }

  // WaitScreen 轮询屏幕直到匹配（wantMatch=false：直到不再匹配）或超时。
  public static string WaitScreen(string expect, bool wantMatch, int timeoutMs, int tailRows, out bool ok) {
    Regex re = new Regex(expect, RegexOptions.Multiline);
    DateTime until = DateTime.Now.AddMilliseconds(timeoutMs);
    while (true) {
      System.Threading.Thread.Sleep(150); // 敲键要先被控制台 / shell 处理，屏幕才有变化
      string screen = Screen(tailRows);
      ok = re.IsMatch(screen) == wantMatch;
      if (ok || DateTime.Now > until) return screen;
    }
  }

  // ConsoleWindows 枚举全部 ConsoleWindowClass 顶层窗口（含隐藏）："hwnd|pid|visible|title"。
  public static string[] ConsoleWindows() { return WindowsOfClass("ConsoleWindowClass"); }

  public static string[] WindowsOfClass(string want) {
    List<string> list = new List<string>();
    EnumWindows(delegate(IntPtr hwnd, IntPtr lp) {
      StringBuilder sb = new StringBuilder(256); GetClassNameW(hwnd, sb, 256);
      if (sb.ToString() == want) {
        uint pid; GetWindowThreadProcessId(hwnd, out pid);
        StringBuilder t = new StringBuilder(512); GetWindowTextW(hwnd, t, 512);
        list.Add(hwnd.ToInt64() + "|" + pid + "|" + (IsWindowVisible(hwnd) ? 1 : 0) + "|" + t.ToString());
      }
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }

  public static uint WindowPid(IntPtr hwnd) { uint pid; GetWindowThreadProcessId(hwnd, out pid); return pid; }
  public static bool WindowVisible(IntPtr hwnd) { return IsWindowVisible(hwnd); }

  // —— 托盘：systray 库的窗口类 SystrayClass、图标 id 100 ——

  // NotifyIconStatus 0 = 图标已注册（即使收进溢出区也算）；非 0 为 Shell_NotifyIconGetRect 的 HRESULT。
  public static int NotifyIconStatus(IntPtr hWnd, out RECT rect) {
    NOTIFYICONIDENTIFIER id = new NOTIFYICONIDENTIFIER();
    id.cbSize = (uint)Marshal.SizeOf(typeof(NOTIFYICONIDENTIFIER));
    id.hWnd = hWnd; id.uID = 100; id.guidItem = Guid.Empty;
    return Shell_NotifyIconGetRect(ref id, out rect);
  }

  // —— 消息框 ——

  public static IntPtr WaitDialog(uint pid, int timeoutMs) {
    IntPtr found = IntPtr.Zero;
    DateTime until = DateTime.Now.AddMilliseconds(timeoutMs);
    while (found == IntPtr.Zero && DateTime.Now < until) {
      EnumWindows(delegate(IntPtr hwnd, IntPtr lp) {
        uint p; GetWindowThreadProcessId(hwnd, out p);
        if (p != pid) return true;
        StringBuilder sb = new StringBuilder(256); GetClassNameW(hwnd, sb, 256);
        if (sb.ToString() == "#32770") { found = hwnd; return false; }
        return true;
      }, IntPtr.Zero);
      if (found == IntPtr.Zero) System.Threading.Thread.Sleep(100);
    }
    return found;
  }

  public static string ReadDialog(IntPtr hwnd) {
    List<string> texts = new List<string>();
    EnumChildWindows(hwnd, delegate(IntPtr h, IntPtr lp) {
      StringBuilder t = new StringBuilder(4096); SendMessageTextW(h, 0x000D, (IntPtr)4096, t);
      StringBuilder c = new StringBuilder(256); GetClassNameW(h, c, 256);
      if (t.Length > 0) texts.Add(c.ToString() + ": " + t.ToString());
      return true;
    }, IntPtr.Zero);
    return string.Join("\n", texts.ToArray());
  }

  public static void CloseDialog(IntPtr hwnd) { PostMessageW(hwnd, 0x0010, IntPtr.Zero, IntPtr.Zero); } // WM_CLOSE

  // HasConsole 逐个进程判定是否持有控制台：1 = 有，0 = 没有，负数 = AttachConsole 的错误码。
  // 原理：AttachConsole(pid) 仅在目标进程持有控制台时成功（失败且无控制台 = ERROR_INVALID_HANDLE 6）。
  public static int[] HasConsole(uint[] pids) {
    int[] r = new int[pids.Length];
    for (int i = 0; i < pids.Length; i++) {
      FreeConsole();
      if (AttachConsole(pids[i])) { r[i] = 1; continue; }
      int e = Marshal.GetLastWin32Error();
      r[i] = (e == 6) ? 0 : -e;
    }
    FreeConsole();
    return r;
  }

  // —— ConPTY：Windows Terminal 的托管方式。cmd 挂在伪控制台上，输入 / 输出走管道 ——

  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

  [DllImport("kernel32.dll", SetLastError = true)] static extern int CreatePseudoConsole(COORD size, IntPtr hInput, IntPtr hOutput, uint dwFlags, out IntPtr phPC);
  [DllImport("kernel32.dll", SetLastError = true)] static extern void ClosePseudoConsole(IntPtr hPC);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);
  [DllImport("kernel32.dll", SetLastError = true)] static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "CreateProcessW")]
  static extern bool CreateProcessWEx(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(IntPtr h, byte[] buf, uint n, out uint written, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadFile(IntPtr h, byte[] buf, uint n, out uint read, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int nStdHandle);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetStdHandle(int nStdHandle, IntPtr hHandle);

  static IntPtr ptyPC = IntPtr.Zero, ptyIn = IntPtr.Zero, ptyOut = IntPtr.Zero;
  static PROCESS_INFORMATION ptyPi;
  static StringBuilder ptyBuf = new StringBuilder();

  // PtyReader 后台线程：把伪控制台的输出（UTF-8 + VT 序列）持续收进 ptyBuf。
  static void PtyReader() {
    Decoder dec = Encoding.UTF8.GetDecoder();
    byte[] raw = new byte[8192];
    char[] chars = new char[8192];
    while (true) {
      uint n;
      if (!ReadFile(ptyOut, raw, (uint)raw.Length, out n, IntPtr.Zero) || n == 0) break;
      int c = dec.GetCharCount(raw, 0, (int)n);
      dec.GetChars(raw, 0, (int)n, chars, 0);
      lock (ptyBuf) { ptyBuf.Append(chars, 0, c); }
    }
  }

  // PtyStart 在伪控制台里启动 cmd。失败抛异常，由调用方降级为跳过（老系统没有 ConPTY 不是产物的问题）。
  public static void PtyStart(string cmd, int cols, int rows) {
    SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
    sa.nLength = Marshal.SizeOf(sa); sa.bInheritHandle = 0;
    IntPtr inRead, inWrite, outRead, outWrite;
    Check(CreatePipe(out outRead, out outWrite, ref sa, 0));
    Check(CreatePipe(out inRead, out inWrite, ref sa, 0));
    int hr = CreatePseudoConsole(new COORD((short)cols, (short)rows), inRead, outWrite, 0, out ptyPC);
    if (hr != 0) throw new Exception("CreatePseudoConsole hr=0x" + hr.ToString("X"));
    CloseHandle(inRead); CloseHandle(outWrite);
    ptyIn = inWrite; ptyOut = outRead;
    // 属性表把伪控制台交给子进程（PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE）
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    IntPtr list = Marshal.AllocHGlobal(size);
    Check(InitializeProcThreadAttributeList(list, 1, 0, ref size));
    Check(UpdateProcThreadAttribute(list, 0, (IntPtr)0x00020016, ptyPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
    STARTUPINFOEX si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(si);
    si.lpAttributeList = list;
    // 不带 STARTF_USESTDHANDLES 时子进程沿用本进程的标准句柄：本脚本若是在输出被重定向的环境里跑
    // （管道 / CI），cmd 会抱着那对管道而不是伪控制台，敲进去的键永远没有回显。CreateProcess 期间
    // 先把本进程标准句柄置空，让系统改发伪控制台的句柄，建完立刻恢复。
    IntPtr savedIn = GetStdHandle(-10), savedOut = GetStdHandle(-11), savedErr = GetStdHandle(-12);
    SetStdHandle(-10, IntPtr.Zero); SetStdHandle(-11, IntPtr.Zero); SetStdHandle(-12, IntPtr.Zero);
    bool ok = CreateProcessWEx(null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x00080000, IntPtr.Zero, null, ref si, out ptyPi);
    int err = Marshal.GetLastWin32Error();
    SetStdHandle(-10, savedIn); SetStdHandle(-11, savedOut); SetStdHandle(-12, savedErr);
    DeleteProcThreadAttributeList(list);
    Marshal.FreeHGlobal(list);
    if (!ok) throw new Win32Exception(err);
    System.Threading.Thread reader = new System.Threading.Thread(PtyReader);
    reader.IsBackground = true;
    reader.Start();
  }

  public static void PtySend(string text) {
    byte[] b = Encoding.UTF8.GetBytes(text);
    uint written;
    Check(WriteFile(ptyIn, b, (uint)b.Length, out written, IntPtr.Zero));
  }

  public static string PtyOutput() { lock (ptyBuf) return ptyBuf.ToString(); }

  public static void PtyStop() {
    if (ptyPi.hProcess != IntPtr.Zero) {
      TerminateProcess(ptyPi.hProcess, 1);
      CloseHandle(ptyPi.hProcess); CloseHandle(ptyPi.hThread);
      ptyPi = new PROCESS_INFORMATION();
    }
    if (ptyPC != IntPtr.Zero) { ClosePseudoConsole(ptyPC); ptyPC = IntPtr.Zero; }
  }
}
'@
Add-Type -TypeDefinition $native -Language CSharp

# ───────────────────────── Helper（独立进程）─────────────────────────

function Write-Json($Path, $Obj) {
    [System.IO.File]::WriteAllText($Path, ($Obj | ConvertTo-Json -Compress -Depth 6), (New-Object System.Text.UTF8Encoding $false))
}

if ($HelperMode) {
    $spec = Get-Content $SpecFile -Raw -Encoding UTF8 | ConvertFrom-Json
    switch ($HelperMode) {
        # Type：先按可选的 Ctrl+<字母>（Ctrl），再敲 CommandLine 并回车（NoEnter 时只敲不回车），
        # 然后等屏幕匹配 Expect（Gone 时等它消失）或超时。
        'Type' {
            $matched = $false
            [BeaverVerifyNative]::Attach([uint32]$spec.OwnerPid)
            if ($spec.Ctrl) { [BeaverVerifyNative]::CtrlKey([string]$spec.Ctrl) }
            $line = [string]$spec.CommandLine
            if (-not $spec.NoEnter) { $line += [char]13 }
            if ($line.Length -gt 0) { [BeaverVerifyNative]::Type($line) }
            $want = -not [bool]$spec.Gone
            $screen = [BeaverVerifyNative]::WaitScreen([string]$spec.Expect, $want, [int]$spec.TimeoutSec * 1000, 120, [ref]$matched)
            Write-Json $spec.OutFile @{ matched = $matched; screen = $screen }
        }
        'HasConsole' {
            $ids = @($spec.Pids | ForEach-Object { [uint32]$_ })
            $states = @([BeaverVerifyNative]::HasConsole([uint32[]]$ids))
            Write-Json $spec.OutFile @{ states = $states }
        }
        default { throw "未知 HelperMode: $HelperMode" }
    }
    exit 0
}

# ───────────────────────── 主流程 ─────────────────────────

$root = Split-Path -Parent $PSScriptRoot
if (-not $Exe) { $Exe = Join-Path $root "release\v0.2.1\beaver.exe" }
if (-not (Test-Path $Exe)) { throw "找不到 exe: $Exe（先运行 scripts/build-release.ps1 -Zip）" }
$Exe = (Resolve-Path $Exe).Path
$procName = Split-Path -Leaf $Exe
$Port2 = $Port + 1
$Port3 = $Port + 2
$Port4 = $Port + 3
$Port5 = $Port + 4   # 失败判据用：只写进隔离配置，全程没人监听
$psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"

$base = Join-Path $env:TEMP ("beaver-gui-verify-" + (Get-Date -Format "yyyyMMddHHmmss"))
$homeDir = Join-Path $base "home"
$agents = Join-Path $base "agents"
$home2 = Join-Path $base "home2"
$agents2 = Join-Path $base "agents2"
$home3 = Join-Path $base "home3"
$agents3 = Join-Path $base "agents3"
$home4 = Join-Path $base "home4"
$agents4 = Join-Path $base "agents4"
$homeX = Join-Path $base "homeX"
New-Item -ItemType Directory -Force -Path $homeDir, $agents, $home2, $agents2, $home3, $agents3, $home4, $agents4, $homeX | Out-Null
# 失败判据用的隔离配置：CLI 的 api() 只认配置里的端口、不认 --port，默认配置会指向 6280（用户真实 daemon）。
# 这里把端口写成没人监听的 $Port5，`status` 必然失败且绝不碰 6280。
$isolatedToken = [guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N").Substring(0, 16)
$isolatedConfig = '{"version":1,"servers":[],"bindings":[],"groups":[],"skills":[],"skillTargets":[],"syncState":{},"settings":{"port":' + $Port5 + ',"token":"' + $isolatedToken + '","logLevel":"info","authRequired":false}}'
[System.IO.File]::WriteAllText((Join-Path $homeX "config.json"), $isolatedConfig, (New-Object System.Text.UTF8Encoding $false))
$failText = 'daemon \u672A\u8FD0\u884C'   # 「daemon 未运行」：status 在 daemon 不在时的失败原因（写 stderr）

$failures = New-Object 'System.Collections.Generic.List[string]'
$consoleOwner = 0
$consoleOwner2 = 0
$psOwner = 0
function Pass($m) { Write-Host "PASS  $m" -ForegroundColor Green }
function Fail($m) { Write-Host "FAIL  $m" -ForegroundColor Red; $failures.Add([string]$m) }
function Note($m) { Write-Host "      $m" }
function Known($m) { Write-Host "KNOWN $m" -ForegroundColor Yellow }

function Assert-PortFree([int]$p) {
    $l = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $p)
    try { $l.Start() } catch { throw "端口 $p 被占用（用户真实 daemon 在 6280；可用 -Port 另选）" } finally { $l.Stop() }
}

function BeaverProcs {
    # 只认命令行里带本次临时目录的进程：用户自己的 beaver（如 6280 上的真实 daemon）绝不触碰
    @(Get-CimInstance Win32_Process -Filter "name='$procName'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($base) })
}
function ProcsFor([string]$dir) { @(BeaverProcs | Where-Object { $_.CommandLine.Contains($dir) }) }
function ParentName($proc) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ParentProcessId)" -ErrorAction SilentlyContinue
    if ($p) { return $p.Name } else { return "(已退出)" }
}
function KillScoped {
    foreach ($p in (BeaverProcs)) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop } catch {} }
}
function Status() {
    try { return Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/status" -TimeoutSec 3 } catch { return $null }
}
function PanelLog([string]$dir) {
    $p = Join-Path $dir "logs\panel.log"
    if (Test-Path $p) { return (Get-Content $p -Encoding UTF8) -join "`n" }
    return ""
}

function Invoke-Helper([string]$Mode, [hashtable]$Spec) {
    $specPath = Join-Path $base ("helper-" + $Mode + "-" + [guid]::NewGuid().ToString("N") + ".json")
    $Spec.OutFile = $specPath + ".out"
    Write-Json $specPath $Spec
    $helperArgs = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -HelperMode $Mode -SpecFile `"$specPath`""
    $p = Start-Process -FilePath $psExe -ArgumentList $helperArgs -NoNewWindow -Wait -PassThru `
        -RedirectStandardOutput ($specPath + ".stdout") -RedirectStandardError ($specPath + ".err")
    if ($p.ExitCode -ne 0) { throw "Helper $Mode 失败（exit $($p.ExitCode)）：$(Get-Content ($specPath + '.err') -Raw -ErrorAction SilentlyContinue)" }
    if (-not (Test-Path $Spec.OutFile)) { throw "Helper $Mode 没有产出结果" }
    return Get-Content $Spec.OutFile -Raw -Encoding UTF8 | ConvertFrom-Json
}

# Send-Pty 往伪控制台敲一行并回车，只在本行之后新到的输出里等 Expect；返回这段输出，超时返回 $null。
function Send-Pty([string]$Line, [string]$Expect, [int]$TimeoutSec = 15, [switch]$NoEnter) {
    $from = [BeaverVerifyNative]::PtyOutput().Length
    if ($NoEnter) { [BeaverVerifyNative]::PtySend($Line) } else { [BeaverVerifyNative]::PtySend($Line + "`r") }
    Wait-Pty $Expect $from $TimeoutSec
}
# Wait-Pty 在 From 之后新到的伪控制台输出里等 Expect；返回这段输出，超时返回 $null。
function Wait-Pty([string]$Expect, [int]$From, [int]$TimeoutSec) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $text = [BeaverVerifyNative]::PtyOutput()
        if ($text.Length -gt $From) {
            $fresh = $text.Substring($From)
            if ([regex]::IsMatch($fresh, $Expect, [Text.RegularExpressions.RegexOptions]::Multiline)) { return $fresh }
        }
        if ($sw.Elapsed.TotalSeconds -ge $TimeoutSec) { return $null }
        Start-Sleep -Milliseconds 150
    }
}

function Start-WmiLaunch([string]$Arguments) {
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "`"$Exe`" $Arguments" }
    if ($r.ReturnValue -ne 0) { throw "WMI 启动失败：$($r.ReturnValue)" }
}

function Start-LikeDoubleClick([string]$Arguments, [string]$Tag, [switch]$ForceWmi) {
    if ($SkipExplorer -or $ForceWmi) { Start-WmiLaunch $Arguments; return }
    # explorer.exe 打开 .lnk = 资源管理器 ShellExecute，与手点双击同一条路径
    $lnk = Join-Path $base ("double-click-$Tag.lnk")
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
    $shortcut.TargetPath = $Exe
    $shortcut.Arguments = $Arguments
    $shortcut.WorkingDirectory = Split-Path -Parent $Exe
    $shortcut.Save()
    Start-Process -FilePath (Join-Path $env:SystemRoot "explorer.exe") -ArgumentList "`"$lnk`"" | Out-Null
}

function NewConsoleWindowSet { return @([BeaverVerifyNative]::ConsoleWindows() | ForEach-Object { ($_ -split '\|')[0] }) }
function Get-NewConsoleWindows($baseline) {
    $set = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($h in $baseline) { [void]$set.Add($h) }
    $new = @()
    foreach ($w in [BeaverVerifyNative]::ConsoleWindows()) {
        $h = ($w -split '\|')[0]
        if (-not $set.Contains($h)) { $new += $w }
    }
    return ,$new
}

# 启动并从启动那一刻起持续枚举 ConsoleWindowClass：出现启动前不存在的新进程后，再观察 settleSec 秒。
function Watch-Launch([string]$Arguments, [string]$Tag, [int]$SettleSec, [int]$TimeoutSec) {
    $baseline = NewConsoleWindowSet
    $prePids = @(BeaverProcs | ForEach-Object { $_.ProcessId })
    $sw = [Diagnostics.Stopwatch]::StartNew()
    Start-LikeDoubleClick $Arguments $Tag
    $firstSeen = $null
    $newWindows = @{}
    $fellBack = $false
    while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
        foreach ($w in (Get-NewConsoleWindows $baseline)) { $newWindows[$w] = $true }
        $sawNew = $false
        foreach ($p in (BeaverProcs)) { if ($prePids -notcontains $p.ProcessId) { $sawNew = $true } }
        if (-not $firstSeen) {
            if ($sawNew) { $firstSeen = $sw.Elapsed.TotalSeconds }
            elseif (-not $fellBack -and -not $SkipExplorer -and $sw.Elapsed.TotalSeconds -gt 8) {
                # explorer.exe 没把 .lnk 启动起来（个别环境策略限制）：回退 WMI，同样是 GUI 父进程、无控制台
                $fellBack = $true
                Note "explorer.exe 未在 8 秒内启动进程，回退 WMI"
                Start-WmiLaunch $Arguments
            } elseif ($prePids.Count -gt 0 -and $sw.Elapsed.TotalSeconds -gt 5) {
                $firstSeen = $sw.Elapsed.TotalSeconds # 进程可能在两次轮询之间就已退出
            }
        } elseif ($sw.Elapsed.TotalSeconds - $firstSeen -ge $SettleSec) { break }
        Start-Sleep -Milliseconds 100
    }
    return @{
        firstSeenSec = $firstSeen
        newConsole   = @($newWindows.Keys)
        explorerUsed = (-not $SkipExplorer -and -not $fellBack)
    }
}

# PrintWindow 单独放一个类：保持上面的原生类专注控制台与枚举
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
public static class PrintWindowShot {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  public static bool Capture(IntPtr hwnd, string path) {
    RECT r; if (!GetWindowRect(hwnd, out r)) return false;
    int w = r.Right - r.Left, h = r.Bottom - r.Top;
    if (w <= 0 || h <= 0) return false;
    using (Bitmap bmp = new Bitmap(w, h)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        IntPtr hdc = g.GetHdc();
        bool ok = PrintWindow(hwnd, hdc, 2); // PW_RENDERFULLCONTENT
        g.ReleaseHdc(hdc);
        if (!ok) return false;
      }
      bmp.Save(path, ImageFormat.Png);
    }
    return true;
  }
}
'@ -Language CSharp
# 面板窗口：go-webview2 的窗口类是 webview，标题 PanelTitle。
# 不用 FindWindowW($null, …)——PowerShell 调 .NET 方法时会把 $null 转成空字符串，按空类名找不到。
function Find-PanelWindow {
    foreach ($w in [BeaverVerifyNative]::WindowsOfClass("webview")) {
        $parts = $w -split '\|', 4
        if ($parts[3] -eq "Beaver（河狸）") { return [IntPtr][int64]$parts[0] }
    }
    return [IntPtr]::Zero
}
function Wait-PanelWindow([int]$TimeoutSec) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
        $h = Find-PanelWindow
        if ($h -ne [IntPtr]::Zero -and [BeaverVerifyNative]::WindowVisible($h)) { return $h }
        Start-Sleep -Milliseconds 200
    }
    return [IntPtr]::Zero
}
function Save-PanelShot([IntPtr]$Hwnd, [string]$Path) {
    if ([PrintWindowShot]::Capture($Hwnd, $Path)) { Note "截图: $Path ($((Get-Item $Path).Length) bytes)" } else { Note "面板截图失败（不影响判定）" }
}
function Save-TrayShot([string]$Path) {
    # 任务栏（Shell_TrayWnd）用 PrintWindow 让它自己画出来；屏幕抓取在息屏 / 锁屏下只会得到全黑
    foreach ($w in [BeaverVerifyNative]::WindowsOfClass("Shell_TrayWnd")) {
        $hwnd = [IntPtr][int64](($w -split '\|')[0])
        if ([PrintWindowShot]::Capture($hwnd, $Path)) { Note "截图: $Path（任务栏；图标可能收在溢出区）"; return }
    }
    Note "任务栏截图跳过：找不到 Shell_TrayWnd"
}

try {
    Write-Host "exe=$Exe"
    Write-Host "base=$base port=$Port"
    Assert-PortFree $Port
    Assert-PortFree $Port2
    Assert-PortFree $Port3
    Assert-PortFree $Port4
    Assert-PortFree $Port5

    # ── 判据 1：PE subsystem == 2 ──
    Write-Host ""
    Write-Host "[1] PE subsystem"
    $fs = [System.IO.File]::OpenRead($Exe)
    try {
        $fs.Position = 0x3c
        $peOffset = (New-Object System.IO.BinaryReader($fs)).ReadInt32()
        $fs.Position = $peOffset + 24 + 0x44
        $subsystem = (New-Object System.IO.BinaryReader($fs)).ReadUInt16()
    } finally { $fs.Dispose() }
    if ($subsystem -eq 2) { Pass "PE subsystem = 2（WINDOWS_GUI）" }
    else {
        Fail "PE subsystem = $subsystem（期望 2 = WINDOWS_GUI；3 = 控制台子系统）"
        throw "产物不是 GUI 子系统，后续判据无意义"
    }

    # ── 判据 4 前半：血脉（sha256 / vcs.revision / beaver version）──
    Write-Host ""
    Write-Host "[4] 血脉"
    $hash = (Get-FileHash $Exe -Algorithm SHA256).Hash.ToLower()
    Note "sha256        : $hash"
    $info = (& go version -m $Exe 2>$null | Out-String)
    $revision = ""; $modified = ""
    if ($info -match 'vcs\.revision=([0-9a-f]{40})') { $revision = $Matches[1] }
    if ($info -match 'vcs\.modified=(\w+)') { $modified = $Matches[1] }
    if (-not $revision) { Fail "exe 未带 vcs.revision（需 -buildvcs=true 构建），血脉无从核对" }
    else {
        Note "vcs.revision  : $revision (vcs.modified=$modified)"
        $short = $revision.Substring(0, 12)
        # 管道：GUI 子系统进程没有控制台也要能把输出写进管道
        $pipeVersion = (& $Exe version 2>&1 | Out-String).Trim()
        Note "beaver version: $pipeVersion"
        $branch = (& git -C $root rev-parse --abbrev-ref HEAD 2>$null | Out-String).Trim()
        & git -C $root merge-base --is-ancestor $revision HEAD 2>$null
        $onBranch = ($LASTEXITCODE -eq 0)
        $lineOk = ($pipeVersion -match ('^beaver (\S+) \(' + [regex]::Escape($short) + '\)$')) -and ($modified -eq 'false')
        if ($lineOk -and $onBranch) {
            Pass "血脉一致：beaver version 含 commit $short = vcs.revision 前 12 位，vcs.modified=false，commit 在分支 $branch 上"
        } else {
            Fail "血脉不一致：version='$pipeVersion' revision=$revision modified=$modified onBranch=$onBranch"
        }
    }

    # ── 判据 2 + 5：首次双击 ──
    Write-Host ""
    Write-Host "[2][5] 首次双击"
    $launchArgs = "--home `"$homeDir`" --agent-home `"$agents`" --port $Port"
    $sinceLaunch = [Diagnostics.Stopwatch]::StartNew()
    $first = Watch-Launch $launchArgs "first" 3 20
    if (-not $first.firstSeenSec) { Fail "双击后 20 秒内没有出现 beaver 进程" }
    $procs = @(BeaverProcs)
    if ($procs.Count -gt 0) {
        $shell = @($procs | Where-Object { -not $_.CommandLine.Contains('__panel') })
        $launcher = if ($shell.Count -gt 0) { ParentName $shell[0] } else { "(未找到托盘壳进程)" }
        $how = if ($first.explorerUsed) { "explorer.exe 打开 .lnk（资源管理器 ShellExecute）" } else { "WMI（无控制台父进程）" }
        if ($first.newConsole.Count -eq 0) { Pass "启动后 3 秒内没有新的 ConsoleWindowClass 窗口（$how，父进程 $launcher）" }
        else { Fail "出现了新的 ConsoleWindowClass 窗口：$($first.newConsole -join '; ')（$how，父进程 $launcher）" }
    }
    $deadline = (Get-Date).AddSeconds(40); $s = $null
    while ((Get-Date) -lt $deadline -and -not $s) { $s = Status; if (-not $s) { Start-Sleep -Milliseconds 300 } }
    if ($s -and $s.port -eq $Port -and $s.homeDir -eq $homeDir) {
        Pass "首启就绪：/api/status 200，port=$($s.port)，homeDir=临时目录，version=$($s.version)，commit=$($s.commit)"
    } else {
        Fail "首启失败：/api/status 不可达或端口/目录不符（$(if ($s) { "port=$($s.port) homeDir=$($s.homeDir)" } else { '无响应' })）"
        Note (PanelLog $homeDir)
    }
    # 托盘：tray.pid 指向的进程持有 SystrayClass 窗口，且通知区图标已注册
    $trayPid = 0
    $trayPidPath = Join-Path $homeDir "tray.pid"
    if (Test-Path $trayPidPath) { $trayPid = [int](Get-Content $trayPidPath -Raw).Trim() }
    $trayOk = $false
    if ($trayPid -gt 0) {
        foreach ($w in [BeaverVerifyNative]::WindowsOfClass("SystrayClass")) {
            $parts = $w -split '\|', 3
            if ([int]$parts[1] -eq $trayPid) {
                $rect = New-Object BeaverVerifyNative+RECT
                $hr = [BeaverVerifyNative]::NotifyIconStatus([IntPtr][int64]$parts[0], [ref]$rect)
                if ($hr -eq 0) {
                    $trayOk = $true
                    Note "托盘图标已注册（SystrayClass 窗口 hwnd=$($parts[0])，Shell_NotifyIconGetRect=S_OK）"
                } else { Note "Shell_NotifyIconGetRect hr=0x$($hr.ToString('X'))" }
            }
        }
    }
    if ($trayOk) { Pass "托盘出现：tray.pid=$trayPid 持有托盘窗口，通知区图标已注册" }
    else { Fail "托盘未出现：tray.pid=$trayPid" }
    if ($trayOk) { Save-TrayShot (Join-Path $base "shot-tray.png") }   # 图标可能收在溢出区：任务栏角截图留证

    # 面板窗口（WebView2 初始化需要一两秒，轮询等待）
    $panelHwnd = Wait-PanelWindow 20
    $panelOk = $false
    if ($panelHwnd -ne [IntPtr]::Zero) {
        $panelPid = [BeaverVerifyNative]::WindowPid($panelHwnd)
        $ownerName = if (@(BeaverProcs | Where-Object { $_.ProcessId -eq $panelPid }).Count -gt 0) { "__panel 进程" } else { "pid $panelPid" }
        $panelOk = $true
        Note "面板窗口 hwnd=$panelHwnd pid=$panelPid（$ownerName）"
        Save-PanelShot $panelHwnd (Join-Path $base "shot-panel.png")
    }
    if ($panelOk) { Pass "面板打开：标题「Beaver（河狸）」的窗口可见，由 __panel 进程承载（双击后 $([Math]::Round($sinceLaunch.Elapsed.TotalSeconds, 1)) 秒）" }
    else { Fail "面板未打开：找不到可见的面板窗口" }

    # daemon / __panel / 托盘进程都不得持有控制台
    $ids = @($procs | ForEach-Object { "$($_.ProcessId)" })
    $states = @()
    if ($ids.Count -gt 0) { $states = @((Invoke-Helper 'HasConsole' @{ Pids = $ids }).states) }
    $holders = @()
    for ($i = 0; $i -lt $ids.Count; $i++) { if ($states[$i] -ne 0) { $holders += "$($ids[$i])(state=$($states[$i]))" } }
    if ($ids.Count -ge 2 -and $holders.Count -eq 0) {
        Pass "进程模型：$($ids.Count) 个 beaver 进程（托盘 + __panel），无一持有控制台（AttachConsole 探测全部拒绝）"
    } else {
        Fail "进程持有控制台或数量不足：$($ids.Count) 个，持有者 $($holders -join ',')"
    }
    $conhosts = @(Get-CimInstance Win32_Process -Filter "name='conhost.exe'" | Where-Object { $ids -contains "$($_.ParentProcessId)" })
    if ($conhosts.Count -eq 0) { Pass "没有 conhost.exe 以这些进程为父进程（daemon / __panel 自身不新建控制台）" }
    else { Fail "出现以 beaver 进程为父的 conhost.exe：$($conhosts.ProcessId -join ',')" }

    # ── 判据 2 + 5：二次双击 ──
    Write-Host ""
    Write-Host "[2][5] 二次双击"
    $countBefore = @(BeaverProcs).Count
    $second = Watch-Launch $launchArgs "second" 3 20
    Start-Sleep -Seconds 2
    $countAfter = @(BeaverProcs).Count
    if ($second.newConsole.Count -eq 0) { Pass "二次双击后 3 秒内没有新的 ConsoleWindowClass 窗口" }
    else { Fail "二次双击出现了新的 ConsoleWindowClass 窗口：$($second.newConsole -join ';')" }
    if ($countAfter -eq $countBefore) { Pass "二次双击不新开常驻进程（$countBefore 个），daemon 仍在服务" }
    else { Fail "二次双击后进程数变化：$countBefore → $countAfter" }
    if ((Status) -and (Find-PanelWindow) -ne [IntPtr]::Zero) {
        Pass "二次双击后 daemon 仍可达、面板窗口仍在"
    } else { Fail "二次双击后 daemon 或面板不可用" }

    # ── tui 无终端 ──
    Write-Host ""
    Write-Host "[+] tui 无终端"
    $tuiArgs = "tui --home `"$home2`" --agent-home `"$agents2`" --port $Port2"
    $tui = Watch-Launch $tuiArgs "tui" 1 15
    $tuiProc = $null
    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline -and -not $tuiProc) {
        $tuiProc = @(ProcsFor $home2) | Select-Object -First 1
        if (-not $tuiProc) { Start-Sleep -Milliseconds 100 }
    }
    if (-not $tuiProc) { Fail "tui 进程没有启动" }
    else {
        $procObj = $null
        try {
            $procObj = [Diagnostics.Process]::GetProcessById([int]$tuiProc.ProcessId)
            $null = $procObj.Handle
        } catch { $procObj = $null }
        $dlg = [IntPtr]::Zero
        if ($procObj) { $dlg = [BeaverVerifyNative]::WaitDialog([uint32]$tuiProc.ProcessId, 10000) }
        if ($dlg -eq [IntPtr]::Zero) {
            Fail "tui 无终端时没有任何可见错误（既无消息框，进程可能已静默退出）"
            try { Stop-Process -Id $tuiProc.ProcessId -Force -ErrorAction Stop } catch {}
        } else {
            $text = [BeaverVerifyNative]::ReadDialog($dlg)
            foreach ($line in ($text -split "`n")) { Note "消息框: $line" }
            [BeaverVerifyNative]::CloseDialog($dlg)
            $null = $procObj.WaitForExit(10000)
            $exitCode = if ($procObj.HasExited) { $procObj.ExitCode } else { -1 }
            $log = PanelLog $home2
            $ok = ($text -match '终端') -and ($exitCode -eq 1) -and ($log -match 'tui 无法启动')
            if ($ok) { Pass "tui 无终端：弹出消息框说明原因，panel.log 留痕，退出码 1（不静默）" }
            else { Fail "tui 无终端处理不完整：exit=$exitCode log=$($log -match 'tui 无法启动') text=$($text -match '终端')" }
            if ($tui.newConsole.Count -eq 0) { Pass "tui 无终端路径没有创建控制台窗口" }
            else { Fail "tui 无终端路径出现了新的控制台窗口：$($tui.newConsole -join ';')" }
        }
    }

    # ── 判据 3：已有终端 ──
    Write-Host ""
    Write-Host "[3] 已有终端"
    # 短提示符：命令行不折行，读屏结果才好断言
    $consoleOwner = [BeaverVerifyNative]::StartConsole('cmd.exe /d /q /k "prompt $G"')
    Start-Sleep -Milliseconds 800
    # cmd / PowerShell 不等待 GUI 子系统程序：提示符先回来，beaver 的输出落在提示符之后
    $expectVersion = 'beaver \S+ \([0-9a-f]{12}\)\s*$'
    $r = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner; CommandLine = "`"$Exe`" version"; Expect = $expectVersion; TimeoutSec = 15 }
    $typedOk = $false
    if ($r.matched) {
        $line = ([regex]::Match($r.screen, 'beaver \S+ \([0-9a-f]{12}\)')).Value.Trim()
        $typedOk = ($line -eq $pipeVersion)
        Note "终端屏幕上的版本行: $line"
    }
    if ($typedOk) {
        Pass "已有终端里执行 beaver.exe version：版本行打印到该终端（AttachConsole 生效）"
        Note "注意：交互式 cmd 不等待 GUI 子系统程序，提示符先于输出出现（终端里跑 tui 的已知限制见交付说明）"
    }
    else {
        Fail "已有终端里没有看到版本行"
        Note ($r.screen.TrimEnd())
    }
    # CLI 的 api() 只认配置端口、不认 --port（显式端口不持久化），这里用只依赖 pid 文件的 stop
    $r2 = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner; CommandLine = "`"$Exe`" stop --home `"$homeDir`""; Expect = 'daemon 已停止 \(pid \d+\)'; TimeoutSec = 15 }
    if ($r2.matched) { Pass "已有终端里执行 beaver.exe stop：daemon 已停止 (pid N) 打印到该终端" }
    else { Fail "已有终端里没有看到 stop 输出"; Note ($r2.screen.TrimEnd()) }

    # 失败不静默：stdout / stderr 是两次独立的重绑，stderr 也要落到终端。daemon 不在时 status 必然报错。
    $rf = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner; CommandLine = "`"$Exe`" status --home `"$homeX`""; Expect = $failText; TimeoutSec = 15 }
    if ($rf.matched) { Pass "失败可见：daemon 不在时 beaver.exe status 的失败原因（stderr）打印到该终端" }
    else { Fail "失败原因没有打印到终端（stderr 丢失）"; Note ($rf.screen.TrimEnd()) }

    # 退出码：交互式 cmd 不等待 GUI 子系统程序，%errorlevel% 不更新；批处理与 cmd /c 会等待，拿得到退出码。
    $bat = Join-Path $base "exitcodes.bat"
    $batText = "@echo off`r`n`"$Exe`" version`r`necho EXIT=%errorlevel%`r`n`"$Exe`" status --home `"$homeX`"`r`necho EXIT2=%errorlevel%`r`n"
    [System.IO.File]::WriteAllText($bat, $batText, (New-Object System.Text.UTF8Encoding $false))
    $rb = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner; CommandLine = "`"$bat`""; Expect = 'EXIT2=\d+'; TimeoutSec = 20 }
    $batchOk = $rb.matched -and ([string]$rb.screen -match 'EXIT=0') -and ([string]$rb.screen -match 'EXIT2=1') -and ([string]$rb.screen -match $failText)
    if ($batchOk) { Pass "批处理里调用：等待完成，退出码正确（version → 0，失败的 status → 1），失败原因照样可见" }
    else { Fail "批处理里的退出码 / 输出不正确"; Note ($rb.screen.TrimEnd()) }

    # TUI 在真实终端里渲染（tcell 自己打开 CONIN$/CONOUT$，依赖进程已挂到该控制台）。
    # 已有终端里的正确形态是 cmd /c：交互式 shell 不等待 GUI 子系统程序，直接敲 beaver tui 时
    # TUI 运行期间 shell 还在读同一个控制台（见下面的已知限制）。
    $r3 = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner; CommandLine = "cmd /v:on /c `"`"$Exe`" tui --home `"$home3`" --agent-home `"$agents3`" --port $Port3 & echo TUIEXIT=!errorlevel!`""; Expect = 'Beaver'; TimeoutSec = 25 }
    if ($r3.matched) {
        Pass "已有终端里执行 cmd /c beaver.exe tui：TUI 画面渲染在该终端"
        [System.IO.File]::WriteAllText((Join-Path $base "tui-screen.txt"), $r3.screen, (New-Object System.Text.UTF8Encoding $false))
    } else { Fail "已有终端里的 tui 没有渲染出画面"; Note ($r3.screen.TrimEnd()) }
    $leak = "leaked-" + (Get-Random)
    $r4 = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner; CommandLine = "echo $leak"; Expect = '^' + $leak + '\s*$'; TimeoutSec = 3 }
    if ($r4.matched -or ([string]$r4.screen -match 'More\?')) { Fail "TUI 运行期间 shell 仍在处理输入（抢键盘）" }
    else { Pass "TUI 运行期间 shell 被等待方阻塞：敲入的命令既没执行，也没有任何回显" }
    # 像用户一样退出：Ctrl+Q 弹出确认框，回车确认。TUI 必须真的收到按键并自行退出。
    $rq = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner; Ctrl = 'Q'; NoEnter = $true; Expect = '\u9000\u51FA Beaver \u9762\u677F'; TimeoutSec = 6 }
    if ($rq.matched) { Pass "TUI 响应键盘：Ctrl+Q 弹出「退出 Beaver 面板？」确认框" }
    else { Fail "TUI 没有响应 Ctrl+Q（没有出现退出确认框）"; Note ($rq.screen.TrimEnd()) }
    $rg = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner; CommandLine = ''; Expect = 'Beaver'; Gone = $true; TimeoutSec = 15 }
    if ($rg.matched) { Pass "回车确认后 TUI 自行退出（画面消失，切回原屏幕缓冲）" }
    else { Fail "确认退出后 TUI 仍在运行"; Note ($rg.screen.TrimEnd()) }
    $resume = "resumed-" + (Get-Random)
    $r5 = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner; CommandLine = "echo $resume"; Expect = '^' + $resume + '\s*$'; TimeoutSec = 8 }
    if ($r5.matched -and ([string]$r5.screen -notmatch 'More\?')) { Pass "TUI 退出后终端干净恢复" }
    else { Fail "TUI 退出后终端没有干净恢复"; Note ($r5.screen.TrimEnd()) }
    $tuiLeft = @(ProcsFor $home3)
    if (([string]$r5.screen -match 'TUIEXIT=0') -and $tuiLeft.Count -eq 0) { Pass "TUI 退出码 0，没有残留进程" }
    else { Fail "TUI 退出状态不对：TUIEXIT=$([regex]::Match([string]$r5.screen, 'TUIEXIT=(-?\d+)').Groups[1].Value) 残留进程=$($tuiLeft.Count)" }
    foreach ($p in $tuiLeft) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop } catch {} }

    # ── 判据 3 补充：PowerShell 终端 ──
    Write-Host ""
    Write-Host "[3] PowerShell 终端"
    $psOwner = [BeaverVerifyNative]::StartConsole('"' + $psExe + '" -NoProfile -NoLogo -NoExit -Command "Set-Location C:\; function prompt {''PS> ''}"')
    Start-Sleep -Milliseconds 2500
    $rp = Invoke-Helper 'Type' @{ OwnerPid = $psOwner; CommandLine = "& `"$Exe`" version"; Expect = 'beaver \S+ \([0-9a-f]{12}\)'; TimeoutSec = 20 }
    if ($rp.matched) { Pass "PowerShell 里执行 beaver.exe version：版本行打印到该终端" }
    else { Fail "PowerShell 终端里没有看到版本行"; Note ($rp.screen.TrimEnd()) }
    # 直接调用：失败原因经 stderr 落到终端。PowerShell 把原生命令的 stderr 按 2>&1 接管时会用控制台代码页
    # 重新解码（UTF-8 输出在 GBK 控制台里变乱码），所以失败文本只在直接调用这条路上断言。
    $rfp = Invoke-Helper 'Type' @{ OwnerPid = $psOwner; CommandLine = "& `"$Exe`" status --home `"$homeX`""; Expect = $failText; TimeoutSec = 15 }
    if ($rfp.matched) { Pass "PowerShell 里执行失败的 beaver.exe status：失败原因（stderr）打印到该终端" }
    else { Fail "PowerShell 终端里没有看到失败原因"; Note ($rfp.screen.TrimEnd()) }
    # PowerShell 直接调用不等待 GUI 子系统程序（$LASTEXITCODE 不更新）；经管道则等待并带回退出码。
    $rq2 = Invoke-Helper 'Type' @{ OwnerPid = $psOwner; CommandLine = "& `"$Exe`" status --home `"$homeX`" | Out-Null; Write-Output (`"LAST=`" + `$LASTEXITCODE)"; Expect = 'LAST=-?\d+'; TimeoutSec = 20 }
    if ($rq2.matched -and ([string]$rq2.screen -match 'LAST=1')) {
        Pass "PowerShell 里经管道调用失败的 status：等待完成，`$LASTEXITCODE = 1"
    } else { Fail "PowerShell 管道调用没有等到退出码"; Note ($rq2.screen.TrimEnd()) }

    # ── 判据 3 补充：Windows Terminal 的托管方式（ConPTY：cmd 挂在伪控制台上，输入 / 输出走管道）──
    Write-Host ""
    Write-Host "[3] Windows Terminal 托管（ConPTY）"
    $ptyReady = $false
    try {
        [BeaverVerifyNative]::PtyStart('cmd.exe /d /q /k "prompt $G"', 120, 40)
        $ptyReady = $true
    } catch {
        # 老系统没有 ConPTY 属于环境限制，不是产物的问题：跳过本节（判据 3 已由上面的控制台覆盖）
        Note "本机创建不了伪控制台，跳过本节（$($_.Exception.Message)）"
    }
    if ($ptyReady) {
        Start-Sleep -Milliseconds 1200
        $pt1 = Send-Pty "`"$Exe`" version" 'beaver \S+ \([0-9a-f]{12}\)'
        if ($pt1) { Pass "ConPTY 里执行 beaver.exe version：版本行出现在终端输出流" }
        else { Fail "ConPTY 里没有看到版本行" }
        $pt2 = Send-Pty "cmd /v:on /c `"`"$Exe`" status --home `"$homeX`" & echo CPTEXIT=!errorlevel!`"" 'CPTEXIT=-?\d+' 20
        if ($pt2 -and $pt2 -match 'CPTEXIT=1' -and $pt2 -match $failText) { Pass "ConPTY 里 cmd /c 调用失败的 status：退出码 1，失败原因可见" }
        else { Fail "ConPTY 里的退出码 / 失败原因不正确" }
        $pt3 = Send-Pty "cmd /c `"`"$Exe`" tui --home `"$home3`" --agent-home `"$agents3`" --port $Port3`"" 'Beaver' 30
        if ($pt3) { Pass "ConPTY 里执行 cmd /c beaver.exe tui：TUI 画面出现在终端输出流" }
        else { Fail "ConPTY 里的 tui 没有渲染出画面" }
        if ($pt3) {
            Start-Sleep -Milliseconds 2000
            $from = [BeaverVerifyNative]::PtyOutput().Length
            [BeaverVerifyNative]::PtySend([string][char]17)   # Ctrl+Q
            $ptq = Wait-Pty '\u9000\u51FA Beaver \u9762\u677F' $from 8
            if ($ptq) { Pass "ConPTY 里 TUI 响应键盘：Ctrl+Q 弹出退出确认框" }
            else { Fail "ConPTY 里的 TUI 没有响应 Ctrl+Q" }
            [BeaverVerifyNative]::PtySend("`r")
            Start-Sleep -Milliseconds 3000
            # 敲进去的行不含 PTY-RESUMED-RESUMED：只有 TUI 退出、cmd 执行了这条 for，输出流里才会出现它。
            # 不锚定行首：伪控制台用光标定位序列排版，输出流里的"行首"不一定是 \n。
            $pts = Send-Pty 'for %i in (RESUMED) do @echo PTY-RESUMED-%i' 'PTY-RESUMED-RESUMED' 10
            $ptyLeft = @(ProcsFor $home3)
            if ($pts -and $ptyLeft.Count -eq 0) { Pass "ConPTY 里回车确认后 TUI 退出，shell 接着处理下一条命令，没有残留进程" }
            else { Fail "ConPTY 里 TUI 退出后 shell 没有恢复（shell=$([bool]$pts) 残留进程=$($ptyLeft.Count)）" }
            foreach ($p in $ptyLeft) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop } catch {} }
        }
    }

    # ── 已知限制留证：交互式终端里直接敲 beaver tui（不经 cmd /c）──
    # GUI 子系统程序的固有行为：交互式 shell 不等待它。TUI 能渲染，但运行期间 shell 仍在读同一个
    # 控制台，按键被分走。cmd /c（以及任何会等待的调用方）没有这个问题。
    Write-Host ""
    Write-Host "[已知限制] 交互式终端里直接敲 beaver tui"
    $consoleOwner2 = [BeaverVerifyNative]::StartConsole('cmd.exe /d /q /k "prompt $G"')
    Start-Sleep -Milliseconds 800
    $raw = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner2; CommandLine = "`"$Exe`" tui --home `"$home4`" --agent-home `"$agents4`" --port $Port4"; Expect = 'Beaver'; TimeoutSec = 25 }
    if ($raw.matched) {
        $r6 = Invoke-Helper 'Type' @{ OwnerPid = $consoleOwner2; CommandLine = "echo typed-during-tui"; Expect = '^typed-during-tui\s*$'; TimeoutSec = 3 }
        if (([string]$r6.screen -match 'More\?') -or $r6.matched) {
            Known "直接敲 beaver tui：TUI 已渲染，但运行期间敲入的命令被 shell 分走（cmd 进入 More? 续行状态）——交互式 shell 不等待 GUI 子系统程序。绕行：cmd /c beaver tui"
        } else {
            Known "直接敲 beaver tui：TUI 已渲染；本次未捕捉到按键被 shell 分走的痕迹"
        }
    } else {
        Known "直接敲 beaver tui 的形态未能复现（TUI 未渲染）"
    }
    foreach ($p in @(ProcsFor $home4)) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop } catch {} }

    # ── 收尾 ──
    $leftover = @(BeaverProcs)
    if ($leftover.Count -gt 0) { Note "仍有 $($leftover.Count) 个 beaver 进程（清理阶段结束）" }
} catch {
    Fail "脚本异常：$($_.Exception.Message)"
    Note (($_ | Format-List * -Force | Out-String).Trim())
} finally {
    KillScoped
    try { [BeaverVerifyNative]::PtyStop() } catch {}
    # 只结束本脚本自己开的终端宿主（按 pid 核对镜像名），其余 cmd / powershell 一概不碰
    foreach ($ownerPid in @($consoleOwner, $consoleOwner2, $psOwner)) {
        if ($ownerPid -gt 0) {
            $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue
            if ($owner -and $owner.Name -in @('cmd.exe', 'powershell.exe')) { & taskkill /PID $ownerPid /T /F 2>&1 | Out-Null }
        }
    }
    Note "artifacts: $base"
}

Write-Host ""
if ($failures.Count -eq 0) { Write-Host "RESULT: PASS" -ForegroundColor Green; exit 0 }
Write-Host "RESULT: FAIL ($($failures.Count))" -ForegroundColor Red
exit 1
