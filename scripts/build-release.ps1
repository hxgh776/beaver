# 构建可分发单文件 exe：GUI 子系统，注入版本与 commit，输出到 release/v<version>/，
# 并打印 sha256 供交付核对（血脉：exe ↔ commit）。
#
# 用法（仓库根）：
#   pwsh -File scripts/build-release.ps1
#   pwsh -File scripts/build-release.ps1 -Version 0.2.1 -Zip
#
# 注意：前端改动必须先 `pnpm --filter @beaver/web build` +
# `node scripts/sync-web-dist.mjs`，让 internal/webui/dist 与源码一致。
#
# 子系统（VENU-46）：产物必须是 GUI 子系统（PE Subsystem = 2）——控制台子系统由系统在
# 代码执行前就创建 console 窗口，事后隐藏有竞态，双击会残留 cmd 黑框。命令行子命令靠
# 程序启动时 AttachConsole(ATTACH_PARENT_PROCESS) 回到调用方终端（cmd/beaver/console_windows.go）。
# 开发自测请用 `go build -o beaver.exe -ldflags "-H windowsgui" ./cmd/beaver`，否则验的是控制台子系统。
#
# 血脉（VENU-46）：产物必须带 vcs.revision = HEAD 且 vcs.modified=false。Go 的 VCS 识别只认
# .git 目录；git worktree 里 .git 是文件，此时 -buildvcs=true 不报错却产不出 vcs 信息。
# 所以在 worktree 里运行时，脚本把 HEAD 导出到临时普通克隆中构建（要求改动已全部提交）。
param(
    [string]$Version = "0.2.3",
    [switch]$Zip
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

# Get-PeSubsystem 读 PE 头的 Subsystem 字段（2 = WINDOWS_GUI，3 = WINDOWS_CUI）。
# 偏移与验收用的 python 一行脚本一致：e_lfanew 在 0x3c，Subsystem 在 e_lfanew + 24 + 0x44。
function Get-PeSubsystem([string]$Path) {
    $fs = [System.IO.File]::OpenRead($Path)
    try {
        $fs.Position = 0x3c
        $peOffset = (New-Object System.IO.BinaryReader($fs)).ReadInt32()
        $fs.Position = $peOffset + 24 + 0x44
        (New-Object System.IO.BinaryReader($fs)).ReadUInt16()
    } finally {
        $fs.Dispose()
    }
}

$staging = ""
Push-Location $root
try {
    $full = (& git rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0) { throw "无法读取 git commit" }
    $commit = $full.Substring(0, 12)
    $dirty = (& git status --porcelain --untracked-files=no | Out-String).Trim()
    # 未跟踪文件默认不影响血脉（如本机自启动脚本）；但 Go 源 / 模块清单 / 嵌入产物会被编译进二进制，必须拒绝
    $untrackedBuildInputs = (& git status --porcelain --untracked-files=only |
        Select-String -Pattern '\.(go|mod|sum)$|internal/webui/dist' | Out-String).Trim()
    if ($untrackedBuildInputs) { throw "存在会影响构建产物的未跟踪文件，请先处理：`n$untrackedBuildInputs" }

    $buildRoot = $root
    if (Test-Path (Join-Path $root ".git") -PathType Leaf) {
        if ($dirty) { throw "当前是 git worktree 且有未提交改动：worktree 构建基于 HEAD 的干净克隆，请先提交" }
        $staging = Join-Path ([System.IO.Path]::GetTempPath()) "beaver-release-$full"
        if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
        Write-Host "git worktree：导出 HEAD 到临时克隆构建（Go 的 VCS 识别只认 .git 目录）"
        & git clone --quiet --no-hardlinks $root $staging
        if ($LASTEXITCODE -ne 0) { throw "导出临时克隆失败" }
        & git -C $staging checkout --quiet --detach $full
        if ($LASTEXITCODE -ne 0) { throw "临时克隆检出 $full 失败" }
        $buildRoot = $staging
    } elseif ($dirty) {
        Write-Warning "工作区有未提交改动：产物将带 vcs.modified=true，过不了下面的血脉门槛"
    }

    $outDir = Join-Path $root (Join-Path "release" "v$Version")
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    $exe = Join-Path $outDir "beaver.exe"

    $versionPkg = "github.com/hxgh776/beaver/internal/version"
    # -H windowsgui 只对 Windows 目标有意义；交叉到其他 GOOS 时不传。
    $gui = "-H windowsgui"
    if ($env:GOOS -and $env:GOOS -ne "windows") { $gui = "" }
    $ldflags = "-s -w $gui -X $versionPkg.value=$Version -X $versionPkg.commit=$commit"
    Write-Host "构建 beaver v$Version ($commit) -> $exe"
    Set-Location $buildRoot
    & go build -trimpath -buildvcs=true -ldflags $ldflags -o $exe ./cmd/beaver
    if ($LASTEXITCODE -ne 0) { throw "go build 失败" }

    # 交付门槛一：子系统不对就在这里失败，不等验收位读二进制才发现。
    $subsystem = Get-PeSubsystem $exe
    if ($subsystem -ne 2) { throw "产物 PE subsystem = $subsystem（期望 2 = WINDOWS_GUI）：双击会出现控制台黑框" }

    # 交付门槛二：血脉。vcs.revision 必须就是 HEAD，且构建自干净提交。
    $info = & go version -m $exe 2>$null | Out-String
    $revision = ""; $modified = ""
    if ($info -match 'vcs\.revision=([0-9a-f]{40})') { $revision = $Matches[1] }
    if ($info -match 'vcs\.modified=(\w+)') { $modified = $Matches[1] }
    if ($revision -ne $full) { throw "产物 vcs.revision='$revision' 与 HEAD $full 不一致（或不带 vcs 信息）：血脉不完整，不得交付" }
    if ($modified -ne "false") { throw "产物 vcs.modified=$modified：必须在干净提交上构建" }

    # 子命令经管道仍要能打印版本行，且版本行里的 commit 必须就是本次构建的 commit。
    $versionLine = (& $exe version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "beaver version 退出码 $LASTEXITCODE" }
    if ($versionLine -notmatch [regex]::Escape($commit)) { throw "beaver version 输出与 commit 不一致：$versionLine" }

    $hash = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower()
    $size = (Get-Item $exe).Length
    $vcs = ($info -split "`n" | Where-Object { $_ -match "vcs\.(revision|modified)" }) -join " | "
    Write-Host ""
    Write-Host "exe    : $exe"
    Write-Host "bytes  : $size"
    Write-Host "sha256 : $hash"
    Write-Host "PE sub : $subsystem (2 = WINDOWS_GUI)"
    Write-Host "commit : $commit"
    Write-Host "version: $versionLine"
    Write-Host ($vcs.Trim())

    if ($Zip) {
        $zipPath = Join-Path $outDir "beaver-v$Version-windows-x64-native.zip"
        if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
        Compress-Archive -Path $exe -DestinationPath $zipPath
        $zipHash = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLower()
        Write-Host "zip    : $zipPath"
        Write-Host "zip sha: $zipHash"
    }
} finally {
    Pop-Location
    if ($staging -and (Test-Path $staging)) { Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue }
}
