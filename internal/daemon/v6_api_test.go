package daemon

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestV6SettingsThemeAndAutoCheck(t *testing.T) {
	h := newAPIHarness(t)

	// 默认 theme=orange, autoCheckUpdate=true
	code, body := h.api("GET", "/api/settings", nil)
	if code != 200 || body["theme"] != "orange" || body["autoCheckUpdate"] != true {
		t.Fatalf("unexpected default settings: %d %+v", code, body)
	}

	// 切换主题为 dark 并关闭自动检查
	code, _ = h.api("PATCH", "/api/settings", map[string]any{
		"theme":           "dark",
		"autoCheckUpdate": false,
	})
	if code != 200 {
		t.Fatalf("patch settings failed: %d", code)
	}

	// 从磁盘重新加载确认 DecodeConfig 持久化不丢字段
	reloaded, err := h.d.Store.Load()
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.Settings.Theme == nil || *reloaded.Settings.Theme != "dark" {
		t.Fatalf("theme lost after reload: %v", reloaded.Settings.Theme)
	}
	if reloaded.Settings.AutoCheckUpdate == nil || *reloaded.Settings.AutoCheckUpdate != false {
		t.Fatalf("autoCheckUpdate lost after reload: %v", reloaded.Settings.AutoCheckUpdate)
	}

	// 非法主题返回 400
	code, _ = h.api("PATCH", "/api/settings", map[string]any{"theme": "neon"})
	if code != 400 {
		t.Fatalf("expected 400 for invalid theme, got %d", code)
	}

	// open-url 拒绝非 http/https 协议
	code, _ = h.api("POST", "/api/settings/open-url", map[string]any{"url": "file:///C:/Windows/win.ini"})
	if code != 400 {
		t.Fatalf("expected 400 for non-http url, got %d", code)
	}
}

func TestV6MigrationEndToEndBetweenTwoDaemons(t *testing.T) {
	src := newAPIHarness(t)

	// 在源电脑添加 MCP Server + 本地 Skill + 主题设置
	code, _ := src.api("POST", "/api/servers", map[string]any{
		"name":      "demo-mcp",
		"transport": "stdio",
		"command":   "npx",
		"args":      []string{"-y", "demo-mcp"},
		"enabled":   true,
	})
	if code != 201 {
		t.Fatalf("create server failed: %d", code)
	}
	code, _ = src.api("POST", "/api/skills/create", map[string]any{
		"name":        "hello-skill",
		"description": "test skill for migration",
	})
	if code != 200 {
		t.Fatalf("create skill failed: %d", code)
	}
	code, _ = src.api("PATCH", "/api/settings", map[string]any{"theme": "light"})
	if code != 200 {
		t.Fatalf("set theme failed: %d", code)
	}

	// 导出加密配置包
	code, exp := src.api("POST", "/api/migration/export", map[string]any{
		"includeSecrets": true,
		"password":       "migrate-secret",
	})
	if code != 200 {
		t.Fatalf("export failed: %d %+v", code, exp)
	}
	b64, _ := exp["contentBase64"].(string)
	if len(b64) < 32 {
		t.Fatalf("empty export archive")
	}

	// 在第二台“新电脑” daemon 上导入
	dst := newAPIHarness(t)

	// 不带密码预检 → needsPassword=true
	code, prev1 := dst.api("POST", "/api/migration/preview", map[string]any{
		"archiveBase64": b64,
	})
	if code != 200 || prev1["needsPassword"] != true {
		t.Fatalf("expected needsPassword=true, got %d %+v", code, prev1)
	}

	// 错误密码 → 400 WRONG_PASSWORD
	code, prevBad := dst.api("POST", "/api/migration/preview", map[string]any{
		"archiveBase64": b64,
		"password":      "bad",
	})
	if code != 400 || prevBad["code"] != "WRONG_PASSWORD" {
		t.Fatalf("expected WRONG_PASSWORD, got %d %+v", code, prevBad)
	}

	// 正确密码预检
	code, prevOk := dst.api("POST", "/api/migration/preview", map[string]any{
		"archiveBase64": b64,
		"password":      "migrate-secret",
	})
	if code != 200 || prevOk["needsPassword"] != false {
		t.Fatalf("preview with password failed: %d %+v", code, prevOk)
	}

	// 导入执行
	code, imp := dst.api("POST", "/api/migration/import", map[string]any{
		"archiveBase64": b64,
		"password":      "migrate-secret",
		"strategy":      "merge",
		"syncAfter":     false,
	})
	if code != 200 || imp["ok"] != true {
		t.Fatalf("import failed: %d %+v", code, imp)
	}

	// 核对目标机状态：Server、Skill 文件与主题全部完整迁入
	if len(dst.d.Config.Servers) != 1 || dst.d.Config.Servers[0].Name != "demo-mcp" {
		t.Fatalf("servers not imported: %+v", dst.d.Config.Servers)
	}
	if len(dst.d.Config.Skills) != 1 || dst.d.Config.Skills[0].Name != "hello-skill" {
		t.Fatalf("skills not imported: %+v", dst.d.Config.Skills)
	}
	if _, err := os.Stat(filepath.Join(dst.d.Skills.SkillsDir(), dst.d.Config.Skills[0].Directory, "SKILL.md")); err != nil {
		t.Fatalf("skill file not extracted on target machine: %v", err)
	}
	if dst.d.Config.Settings.Theme == nil || *dst.d.Config.Settings.Theme != "light" {
		t.Fatalf("theme not migrated: %v", dst.d.Config.Settings.Theme)
	}
}

func TestV6UpdateEndpointsFlow(t *testing.T) {
	fakeExe := append([]byte{'M', 'Z', 0x90, 0x00}, bytes.Repeat([]byte("UPDATED-EXE"), 32)...)
	var srvURL string
	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/hxgh776/beaver/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":     "v9.9.9",
				"body":         "test release notes",
				"html_url":     "https://github.com/hxgh776/beaver/releases/tag/v9.9.9",
				"published_at": "2026-12-01T00:00:00Z",
				"assets": []map[string]any{
					{"name": "beaver-v9.9.9-windows-x64.exe", "size": len(fakeExe), "browser_download_url": srvURL + "/exe"},
					{"name": "beaver-v9.9.9-linux-x64", "size": len(fakeExe), "browser_download_url": srvURL + "/elf"},
					{"name": "beaver-v9.9.9-macos-arm64", "size": len(fakeExe), "browser_download_url": srvURL + "/macho"},
				},
			})
		case "/exe":
			_, _ = w.Write(fakeExe)
		case "/elf":
			_, _ = w.Write(append([]byte{0x7f, 'E', 'L', 'F'}, bytes.Repeat([]byte("A"), 32)...))
		case "/macho":
			_, _ = w.Write(append([]byte{0xcf, 0xfa, 0xed, 0xfe}, bytes.Repeat([]byte("A"), 32)...))
		default:
			w.WriteHeader(404)
		}
	}))
	defer gh.Close()
	srvURL = gh.URL

	fakeSelf := filepath.Join(t.TempDir(), "beaver.exe")
	_ = os.WriteFile(fakeSelf, []byte("MZ\x00\x00OLD"), 0o755)
	restarted := false

	sandbox := t.TempDir()
	d := New(Options{
		HomeDir:           sandbox,
		AgentConfigRoot:   sandbox,
		Port:              intPtr(0),
		UpdaterAPIBase:    gh.URL,
		UpdaterHTTPClient: gh.Client(),
		UpdaterExecPath:   fakeSelf,
		UpdaterRestartFn: func(exePath string) error {
			restarted = true
			return nil
		},
	})
	if err := d.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Stop() })
	h := &apiHarness{t: t, d: d, base: d.BaseURL(), token: d.Config.Settings.Token, sandbox: sandbox}

	code, chk := h.api("GET", "/api/update/check?force=1", nil)
	if code != 200 || chk["hasUpdate"] != true || chk["latestVersion"] != "9.9.9" {
		t.Fatalf("unexpected check: %d %+v", code, chk)
	}

	code, _ = h.api("POST", "/api/update/download", nil)
	if code != 200 {
		t.Fatalf("start download failed: %d", code)
	}

	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		_, st := h.api("GET", "/api/update/status", nil)
		if st["phase"] == "ready" {
			break
		}
		if st["phase"] == "error" {
			t.Fatalf("download failed: %+v", st)
		}
		time.Sleep(20 * time.Millisecond)
	}

	code, applyRes := h.api("POST", "/api/update/apply", nil)
	if code != 200 || applyRes["ok"] != true || !restarted {
		t.Fatalf("apply failed: %d %+v restarted=%v", code, applyRes, restarted)
	}
}
