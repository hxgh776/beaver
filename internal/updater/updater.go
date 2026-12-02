// Package updater 实现 Beaver 单文件自更新：
// 通过 GitHub Releases 检查最新版本、异步流式下载与进度汇报、SHA256 校验、
// 解包暂存，以及跨平台原子二进制替换与重启。
package updater

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	DefaultRepo        = "hxgh776/beaver"
	DefaultAPIBase     = "https://api.github.com"
	DefaultReleasePage = "https://github.com/hxgh776/beaver/releases"
	checkCacheTTL      = 5 * time.Minute
)

// CheckResult 最新版本检查结果。
type CheckResult struct {
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion"`
	HasUpdate      bool   `json:"hasUpdate"`
	NoReleaseYet   bool   `json:"noReleaseYet,omitempty"`
	PublishedAt    string `json:"publishedAt,omitempty"`
	ReleaseNotes   string `json:"releaseNotes,omitempty"`
	ReleaseURL     string `json:"releaseUrl"`
	AssetName      string `json:"assetName,omitempty"`
	AssetSize      int64  `json:"assetSize,omitempty"`
	AssetURL       string `json:"-"`
	ChecksumURL    string `json:"-"`
	CheckedAt      string `json:"checkedAt"`
}

// Progress 下载 / 校验 / 安装的实时状态快照。
type Progress struct {
	Phase           string `json:"phase"` // idle | downloading | verifying | ready | applying | error
	TargetVersion   string `json:"targetVersion,omitempty"`
	AssetName       string `json:"assetName,omitempty"`
	DownloadedBytes int64  `json:"downloadedBytes"`
	TotalBytes      int64  `json:"totalBytes"`
	Percent         int    `json:"percent"`
	SpeedBps        int64  `json:"speedBps"`
	SHA256          string `json:"sha256,omitempty"`
	SHA256Verified  bool   `json:"sha256Verified"`
	StagedPath      string `json:"stagedPath,omitempty"`
	ReleaseURL      string `json:"releaseUrl,omitempty"`
	Error           string `json:"error,omitempty"`
}

// Options 构造参数（空值走生产默认值，测试可注入桩）。
type Options struct {
	Repo           string
	APIBase        string
	CurrentVersion string
	HomeDir        string
	GOOS           string
	GOARCH         string
	HTTPClient     *http.Client
	// ExecPath 覆盖自身可执行文件路径（测试用；空 = os.Executable()）。
	ExecPath string
	// RestartFn 覆盖替换后的拉起逻辑（测试用；nil = 平台真实分离重启）。
	RestartFn func(exePath string) error
}

// Manager 持有版本检查缓存与下载状态机，并发安全。
type Manager struct {
	opts       Options
	httpClient *http.Client

	mu           sync.Mutex
	lastCheck    *CheckResult
	lastCheckAt  time.Time
	progress     Progress
	cancelActive context.CancelFunc
}

func New(opts Options) *Manager {
	if opts.Repo == "" {
		if env := strings.TrimSpace(os.Getenv("BEAVER_UPDATE_REPO")); env != "" {
			opts.Repo = env
		} else {
			opts.Repo = DefaultRepo
		}
	}
	if opts.APIBase == "" {
		if env := strings.TrimSpace(os.Getenv("BEAVER_UPDATE_API_BASE")); env != "" {
			opts.APIBase = strings.TrimRight(env, "/")
		} else {
			opts.APIBase = DefaultAPIBase
		}
	}
	if opts.GOOS == "" {
		opts.GOOS = runtime.GOOS
	}
	if opts.GOARCH == "" {
		opts.GOARCH = runtime.GOARCH
	}
	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	return &Manager{
		opts:       opts,
		httpClient: client,
		progress:   Progress{Phase: "idle"},
	}
}

func (m *Manager) releasePageURL() string {
	return "https://github.com/" + m.opts.Repo + "/releases"
}

// Status 返回当前下载/安装状态快照。
func (m *Manager) Status() Progress {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.progress
}

type ghRelease struct {
	TagName     string    `json:"tag_name"`
	Name        string    `json:"name"`
	Body        string    `json:"body"`
	HTMLURL     string    `json:"html_url"`
	PublishedAt string    `json:"published_at"`
	Draft       bool      `json:"draft"`
	Prerelease  bool      `json:"prerelease"`
	Assets      []ghAsset `json:"assets"`
}

type ghAsset struct {
	Name               string `json:"name"`
	Size               int64  `json:"size"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

// Check 查询 GitHub Releases 最新正式版本；5 分钟内重复调用走缓存（force=true 强刷）。
func (m *Manager) Check(ctx context.Context, force bool) (*CheckResult, error) {
	m.mu.Lock()
	if !force && m.lastCheck != nil && time.Since(m.lastCheckAt) < checkCacheTTL {
		cp := *m.lastCheck
		m.mu.Unlock()
		return &cp, nil
	}
	m.mu.Unlock()

	endpoint := fmt.Sprintf("%s/repos/%s/releases/latest", strings.TrimRight(m.opts.APIBase, "/"), m.opts.Repo)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "beaver/"+m.opts.CurrentVersion)

	resp, err := m.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("连接 GitHub Releases 失败: %w", err)
	}
	defer resp.Body.Close()

	now := time.Now().UTC().Format(time.RFC3339)
	if resp.StatusCode == http.StatusNotFound {
		res := &CheckResult{
			CurrentVersion: m.opts.CurrentVersion,
			LatestVersion:  m.opts.CurrentVersion,
			HasUpdate:      false,
			NoReleaseYet:   true,
			ReleaseURL:     m.releasePageURL(),
			CheckedAt:      now,
		}
		m.mu.Lock()
		m.lastCheck = res
		m.lastCheckAt = time.Now()
		m.mu.Unlock()
		cp := *res
		return &cp, nil
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("GitHub Releases 返回 HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var rel ghRelease
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&rel); err != nil {
		return nil, fmt.Errorf("解析 GitHub Release 响应失败: %w", err)
	}

	latest := strings.TrimPrefix(strings.TrimSpace(rel.TagName), "v")
	if latest == "" {
		latest = strings.TrimPrefix(strings.TrimSpace(rel.Name), "v")
	}
	asset, checksum := selectReleaseAssets(rel.Assets, m.opts.GOOS, m.opts.GOARCH)
	relURL := rel.HTMLURL
	if relURL == "" {
		relURL = m.releasePageURL()
	}

	res := &CheckResult{
		CurrentVersion: m.opts.CurrentVersion,
		LatestVersion:  latest,
		HasUpdate:      CompareVersion(latest, m.opts.CurrentVersion) > 0,
		PublishedAt:    rel.PublishedAt,
		ReleaseNotes:   strings.TrimSpace(rel.Body),
		ReleaseURL:     relURL,
		CheckedAt:      now,
	}
	if asset != nil {
		res.AssetName = asset.Name
		res.AssetSize = asset.Size
		res.AssetURL = asset.BrowserDownloadURL
	}
	if checksum != nil {
		res.ChecksumURL = checksum.BrowserDownloadURL
	}

	m.mu.Lock()
	m.lastCheck = res
	m.lastCheckAt = time.Now()
	m.mu.Unlock()
	cp := *res
	return &cp, nil
}

// StartDownload 启动异步下载与校验任务。
func (m *Manager) StartDownload(ctx context.Context) (Progress, error) {
	m.mu.Lock()
	if m.progress.Phase == "downloading" || m.progress.Phase == "verifying" || m.progress.Phase == "applying" {
		p := m.progress
		m.mu.Unlock()
		return p, nil
	}
	check := m.lastCheck
	m.mu.Unlock()

	if check == nil || check.AssetURL == "" {
		var err error
		check, err = m.Check(ctx, true)
		if err != nil {
			return m.Status(), err
		}
	}
	if !check.HasUpdate {
		return m.Status(), errors.New("当前已是最新版本")
	}
	if check.AssetURL == "" {
		return m.Status(), fmt.Errorf("未找到适配 %s/%s 的安装包，请前往 GitHub Releases 手动下载", m.opts.GOOS, m.opts.GOARCH)
	}

	dlCtx, cancel := context.WithCancel(context.Background())
	m.mu.Lock()
	m.cancelActive = cancel
	m.progress = Progress{
		Phase:         "downloading",
		TargetVersion: check.LatestVersion,
		AssetName:     check.AssetName,
		TotalBytes:    check.AssetSize,
		ReleaseURL:    check.ReleaseURL,
	}
	snap := m.progress
	m.mu.Unlock()

	go m.runDownload(dlCtx, *check)
	return snap, nil
}

// Cancel 中止正在进行的下载并复位状态。
func (m *Manager) Cancel() Progress {
	m.mu.Lock()
	cancel := m.cancelActive
	m.cancelActive = nil
	if m.progress.Phase == "downloading" || m.progress.Phase == "verifying" {
		m.progress = Progress{Phase: "idle"}
	}
	snap := m.progress
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return snap
}

func (m *Manager) runDownload(ctx context.Context, check CheckResult) {
	fail := func(err error) {
		if errors.Is(err, context.Canceled) {
			return
		}
		m.mu.Lock()
		m.cancelActive = nil
		m.progress.Phase = "error"
		m.progress.Error = err.Error()
		m.mu.Unlock()
	}

	updatesDir := filepath.Join(m.opts.HomeDir, "updates", "v"+check.LatestVersion)
	if err := os.MkdirAll(updatesDir, 0o755); err != nil {
		fail(fmt.Errorf("创建更新暂存目录失败: %w", err))
		return
	}
	rawPath := filepath.Join(updatesDir, filepath.Base(check.AssetName))
	tmpPath := rawPath + ".part"

	// 下载客户端不设短总超时，靠 context 取消控制
	dlClient := m.opts.HTTPClient
	if dlClient == nil {
		dlClient = &http.Client{Timeout: 10 * time.Minute}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, check.AssetURL, nil)
	if err != nil {
		fail(err)
		return
	}
	req.Header.Set("User-Agent", "beaver/"+m.opts.CurrentVersion)
	resp, err := dlClient.Do(req)
	if err != nil {
		fail(fmt.Errorf("下载更新包失败: %w", err))
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		fail(fmt.Errorf("下载更新包返回 HTTP %d", resp.StatusCode))
		return
	}

	total := resp.ContentLength
	if total <= 0 {
		total = check.AssetSize
	}
	m.mu.Lock()
	m.progress.TotalBytes = total
	m.mu.Unlock()

	f, err := os.Create(tmpPath)
	if err != nil {
		fail(fmt.Errorf("写入暂存文件失败: %w", err))
		return
	}

	hasher := sha256.New()
	buf := make([]byte, 32*1024)
	var written int64
	startedAt := time.Now()
	lastTick := startedAt

	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := f.Write(buf[:n]); werr != nil {
				_ = f.Close()
				_ = os.Remove(tmpPath)
				fail(fmt.Errorf("写入更新包失败: %w", werr))
				return
			}
			_, _ = hasher.Write(buf[:n])
			written += int64(n)

			now := time.Now()
			if now.Sub(lastTick) >= 120*time.Millisecond || rerr == io.EOF {
				elapsed := now.Sub(startedAt).Seconds()
				var bps int64
				if elapsed > 0.05 {
					bps = int64(float64(written) / elapsed)
				}
				pct := 0
				if total > 0 {
					pct = int(written * 100 / total)
					if pct > 100 {
						pct = 100
					}
				}
				m.mu.Lock()
				if m.progress.Phase == "downloading" {
					m.progress.DownloadedBytes = written
					m.progress.TotalBytes = total
					m.progress.Percent = pct
					m.progress.SpeedBps = bps
				}
				m.mu.Unlock()
				lastTick = now
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				break
			}
			_ = f.Close()
			_ = os.Remove(tmpPath)
			fail(fmt.Errorf("读取更新流中断: %w", rerr))
			return
		}
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		fail(err)
		return
	}
	if err := os.Rename(tmpPath, rawPath); err != nil {
		_ = os.Remove(tmpPath)
		fail(err)
		return
	}

	m.mu.Lock()
	m.progress.Phase = "verifying"
	m.progress.DownloadedBytes = written
	m.progress.Percent = 100
	m.mu.Unlock()

	actualHash := hex.EncodeToString(hasher.Sum(nil))
	verified := false
	if check.ChecksumURL != "" {
		expected, err := m.fetchExpectedSHA256(ctx, dlClient, check.ChecksumURL, check.AssetName)
		if err != nil {
			_ = os.Remove(rawPath)
			fail(fmt.Errorf("拉取 SHA256 校验文件失败: %w", err))
			return
		}
		if expected != "" {
			if !strings.EqualFold(actualHash, expected) {
				_ = os.Remove(rawPath)
				fail(fmt.Errorf("SHA256 校验不匹配（期望 %s，实际 %s）", expected[:min(12, len(expected))], actualHash[:12]))
				return
			}
			verified = true
		}
	}

	stagedBin, err := extractBinary(rawPath, updatesDir, m.opts.GOOS)
	if err != nil {
		fail(fmt.Errorf("解包更新文件失败: %w", err))
		return
	}
	if err := validateBinaryHeader(stagedBin, m.opts.GOOS); err != nil {
		_ = os.Remove(stagedBin)
		fail(err)
		return
	}

	m.mu.Lock()
	m.cancelActive = nil
	m.progress.Phase = "ready"
	m.progress.SHA256 = actualHash
	m.progress.SHA256Verified = verified
	m.progress.StagedPath = stagedBin
	m.progress.Error = ""
	m.mu.Unlock()
}

func (m *Manager) fetchExpectedSHA256(ctx context.Context, client *http.Client, url, assetName string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "beaver/"+m.opts.CurrentVersion)
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return "", err
	}
	return parseChecksumForAsset(string(data), assetName), nil
}

// parseChecksumForAsset 支持标准 `sha256sum` 多行清单与单哈希 `.sha256` 文件。
func parseChecksumForAsset(text, assetName string) string {
	lines := strings.Split(text, "\n")
	var singleHash string
	nonEmpty := 0
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		nonEmpty++
		fields := strings.Fields(line)
		if len(fields) == 0 || !isHex64(fields[0]) {
			continue
		}
		if len(fields) == 1 {
			singleHash = strings.ToLower(fields[0])
			continue
		}
		target := strings.TrimPrefix(fields[1], "*")
		target = filepath.Base(target)
		if strings.EqualFold(target, assetName) {
			return strings.ToLower(fields[0])
		}
	}
	if nonEmpty == 1 && singleHash != "" {
		return singleHash
	}
	return ""
}

func isHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

// Apply 将已就绪的更新二进制原子替换当前可执行文件并触发重启。
// 替换失败会自动还原旧文件，确保绝不损坏现有安装。
func (m *Manager) Apply() error {
	m.mu.Lock()
	if m.progress.Phase != "ready" || m.progress.StagedPath == "" {
		m.mu.Unlock()
		return errors.New("尚无已校验就绪的更新包")
	}
	staged := m.progress.StagedPath
	m.progress.Phase = "applying"
	m.mu.Unlock()

	exePath := m.opts.ExecPath
	if exePath == "" {
		var err error
		exePath, err = os.Executable()
		if err != nil {
			m.setApplyErr(err)
			return err
		}
		if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
			exePath = resolved
		}
	}

	if err := validateBinaryHeader(staged, m.opts.GOOS); err != nil {
		m.setApplyErr(err)
		return err
	}

	if err := atomicReplaceBinary(exePath, staged, m.opts.GOOS); err != nil {
		m.setApplyErr(err)
		return err
	}

	if m.opts.RestartFn != nil {
		if err := m.opts.RestartFn(exePath); err != nil {
			m.setApplyErr(err)
			return err
		}
	}
	return nil
}

func (m *Manager) setApplyErr(err error) {
	m.mu.Lock()
	m.progress.Phase = "error"
	m.progress.Error = err.Error()
	m.mu.Unlock()
}

// atomicReplaceBinary 将 staged 替换到 exePath，保留 .old 以便失败时立即回滚。
func atomicReplaceBinary(exePath, staged, goos string) error {
	dir := filepath.Dir(exePath)
	nextInDir := filepath.Join(dir, "."+filepath.Base(exePath)+".new")
	oldPath := exePath + ".old"

	// 先复制到同目录，确保后续 Rename 在同一卷上原子完成（规避跨盘 EXDEV）
	if err := copyFileMode(staged, nextInDir, 0o755); err != nil {
		return fmt.Errorf("准备新版本文件失败: %w", err)
	}
	_ = os.Remove(oldPath)

	if err := os.Rename(exePath, oldPath); err != nil {
		_ = os.Remove(nextInDir)
		return fmt.Errorf("备份当前程序失败（可能需要权限或解除占用）: %w", err)
	}
	if err := os.Rename(nextInDir, exePath); err != nil {
		// 立即回滚，保证程序不丢失
		_ = os.Rename(oldPath, exePath)
		_ = os.Remove(nextInDir)
		return fmt.Errorf("写入新版本程序失败: %w", err)
	}
	if goos != "windows" {
		_ = os.Remove(oldPath)
	}
	return nil
}

func copyFileMode(src, dst string, perm os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	return out.Close()
}

// extractBinary 支持直接二进制、.zip 与 .tar.gz 三种发布包格式。
func extractBinary(rawPath, outDir, goos string) (string, error) {
	lower := strings.ToLower(rawPath)
	wantExe := goos == "windows"
	if strings.HasSuffix(lower, ".zip") {
		zr, err := zip.OpenReader(rawPath)
		if err != nil {
			return "", err
		}
		defer zr.Close()
		for _, f := range zr.File {
			if f.FileInfo().IsDir() {
				continue
			}
			base := strings.ToLower(filepath.Base(f.Name))
			if !isBeaverBinaryName(base, wantExe) {
				continue
			}
			rc, err := f.Open()
			if err != nil {
				return "", err
			}
			dst := filepath.Join(outDir, "beaver-staged"+exeExt(wantExe))
			err = writeLimitedFile(dst, rc, 256<<20)
			_ = rc.Close()
			if err != nil {
				return "", err
			}
			return dst, nil
		}
		return "", errors.New("ZIP 压缩包内未找到 beaver 可执行文件")
	}
	if strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz") {
		f, err := os.Open(rawPath)
		if err != nil {
			return "", err
		}
		defer f.Close()
		gz, err := gzip.NewReader(f)
		if err != nil {
			return "", err
		}
		defer gz.Close()
		tr := tar.NewReader(gz)
		for {
			hdr, err := tr.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return "", err
			}
			if hdr.Typeflag != tar.TypeReg {
				continue
			}
			base := strings.ToLower(filepath.Base(hdr.Name))
			if !isBeaverBinaryName(base, wantExe) {
				continue
			}
			dst := filepath.Join(outDir, "beaver-staged"+exeExt(wantExe))
			if err := writeLimitedFile(dst, tr, 256<<20); err != nil {
				return "", err
			}
			return dst, nil
		}
		return "", errors.New("tar.gz 归档内未找到 beaver 可执行文件")
	}
	// 直接单文件可执行程序
	if err := os.Chmod(rawPath, 0o755); err != nil && goos != "windows" {
		return "", err
	}
	return rawPath, nil
}

func isBeaverBinaryName(base string, wantExe bool) bool {
	if !strings.HasPrefix(base, "beaver") {
		return false
	}
	if wantExe {
		return strings.HasSuffix(base, ".exe")
	}
	return !strings.HasSuffix(base, ".exe") &&
		!strings.HasSuffix(base, ".zip") &&
		!strings.HasSuffix(base, ".gz") &&
		!strings.HasSuffix(base, ".txt") &&
		!strings.HasSuffix(base, ".sha256")
}

func exeExt(wantExe bool) string {
	if wantExe {
		return ".exe"
	}
	return ""
}

func writeLimitedFile(dst string, r io.Reader, limit int64) error {
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	n, err := io.Copy(out, io.LimitReader(r, limit+1))
	if err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	if n > limit {
		_ = out.Close()
		_ = os.Remove(dst)
		return errors.New("更新文件超过大小限制")
	}
	return out.Close()
}

// validateBinaryHeader 做基本魔数校验，防止误把 HTML 404 错误页当可执行文件覆盖。
func validateBinaryHeader(path, goos string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	var hdr [4]byte
	n, err := io.ReadFull(f, hdr[:])
	if err != nil || n < 4 {
		return errors.New("更新文件不完整")
	}
	switch goos {
	case "windows":
		if hdr[0] != 'M' || hdr[1] != 'Z' {
			return errors.New("更新文件不是合法的 Windows 可执行文件（缺少 MZ 头）")
		}
	case "linux":
		if !bytes.Equal(hdr[:], []byte{0x7f, 'E', 'L', 'F'}) {
			return errors.New("更新文件不是合法的 Linux ELF 可执行文件")
		}
	case "darwin":
		isMachO := bytes.Equal(hdr[:], []byte{0xcf, 0xfa, 0xed, 0xfe}) ||
			bytes.Equal(hdr[:], []byte{0xfe, 0xed, 0xfa, 0xcf}) ||
			bytes.Equal(hdr[:], []byte{0xca, 0xfe, 0xba, 0xbe})
		if !isMachO {
			return errors.New("更新文件不是合法的 macOS Mach-O 可执行文件")
		}
	}
	return nil
}

// selectReleaseAssets 匹配当前 OS/ARCH 最合适的安装包与可选 SHA256 校验文件。
func selectReleaseAssets(assets []ghAsset, goos, goarch string) (*ghAsset, *ghAsset) {
	osAliases := map[string][]string{
		"windows": {"windows", "win"},
		"darwin":  {"darwin", "macos", "osx"},
		"linux":   {"linux"},
	}[goos]
	archAliases := map[string][]string{
		"amd64": {"x64", "amd64", "x86_64"},
		"arm64": {"arm64", "aarch64"},
	}[goarch]

	var best *ghAsset
	bestScore := -1
	var checksum *ghAsset

	for idx := range assets {
		a := &assets[idx]
		lower := strings.ToLower(a.Name)
		if strings.Contains(lower, "checksum") || strings.Contains(lower, "sha256") {
			if checksum == nil {
				checksum = a
			}
			continue
		}
		if !containsAny(lower, osAliases) {
			continue
		}
		if len(archAliases) > 0 && !containsAny(lower, archAliases) {
			continue
		}
		score := 1
		if goos == "windows" {
			if strings.HasSuffix(lower, ".exe") {
				score = 3 // 直接 exe 免解压优先
			} else if strings.HasSuffix(lower, ".zip") {
				score = 2
			}
		} else {
			if strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz") {
				score = 2
			} else if !strings.Contains(lower, ".") {
				score = 3
			}
		}
		if score > bestScore {
			bestScore = score
			best = a
		}
	}

	// 若存在专属 <asset>.sha256，优先于通用 checksums.txt
	if best != nil {
		want := strings.ToLower(best.Name) + ".sha256"
		for idx := range assets {
			if strings.ToLower(assets[idx].Name) == want {
				checksum = &assets[idx]
				break
			}
		}
	}
	return best, checksum
}

func containsAny(s string, list []string) bool {
	for _, k := range list {
		if strings.Contains(s, k) {
			return true
		}
	}
	return false
}

// CompareVersion 比较语义化版本号（支持 v 前缀，忽略 -prerelease/build 元数据用于主版本比对）。
// a > b 返回 1，a < b 返回 -1，相等返回 0。
func CompareVersion(a, b string) int {
	pa := parseSemver(a)
	pb := parseSemver(b)
	for i := 0; i < 3; i++ {
		if pa.nums[i] != pb.nums[i] {
			if pa.nums[i] > pb.nums[i] {
				return 1
			}
			return -1
		}
	}
	// 同主版本时，正式版 > 预发布版
	if pa.pre == "" && pb.pre != "" {
		return 1
	}
	if pa.pre != "" && pb.pre == "" {
		return -1
	}
	return strings.Compare(pa.pre, pb.pre)
}

type semver struct {
	nums [3]int
	pre  string
}

func parseSemver(raw string) semver {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "v")
	s = strings.TrimPrefix(s, "V")
	if idx := strings.IndexAny(s, " +"); idx >= 0 {
		s = s[:idx]
	}
	var pre string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = s[idx+1:]
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	var out semver
	out.pre = pre
	for i := 0; i < 3 && i < len(parts); i++ {
		n, _ := strconv.Atoi(parts[i])
		out.nums[i] = n
	}
	return out
}

// CleanupOldBinary 启动时顺手清理上次升级残留的 .old 旧程序。
func CleanupOldBinary() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	_ = os.Remove(exe + ".old")
}
