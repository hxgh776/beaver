package migrate

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hxgh776/beaver/internal/store"
)

func strPtr(s string) *string { return &s }
func boolPtr(b bool) *bool    { return &b }

func sampleSourceConfig(t *testing.T) (*store.Config, string) {
	t.Helper()
	skillsDir := filepath.Join(t.TempDir(), "skills")
	if err := os.MkdirAll(filepath.Join(skillsDir, "my-skill", "refs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillsDir, "my-skill", "SKILL.md"), []byte("# My Skill\nhello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillsDir, "my-skill", "refs", "guide.md"), []byte("guide"), 0o644); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{"API_KEY": "secret-123"}
	headers := map[string]string{"Authorization": "Bearer abc"}
	args := []string{"-y", "@upstash/context7-mcp"}
	cfg := store.DefaultConfig()
	cfg.Settings.Port = 6299
	cfg.Settings.LogLevel = "debug"
	cfg.Settings.Theme = strPtr("dark")
	cfg.Settings.AutoCheckUpdate = boolPtr(false)
	cfg.Settings.Token = "source-machine-only-token"
	cfg.Servers = []*store.ServerDef{
		{
			ID:        "context7",
			Name:      "context7",
			Transport: store.TransportStdio,
			Command:   strPtr("npx"),
			Args:      &args,
			Env:       &env,
			Cwd:       strPtr(`Z:\nonexistent-old-machine\proj`),
			Enabled:   true,
		},
		{
			ID:        "penpot",
			Name:      "Penpot",
			Transport: store.TransportHTTP,
			URL:       strPtr("http://127.0.0.1:9001/mcp?userToken=topsecret&mode=fast"),
			Headers:   &headers,
			Enabled:   true,
		},
	}
	cfg.Groups = []store.ServerGroup{
		{ID: "dev", Name: "开发工具", ServerIDs: []string{"context7"}, AgentTypes: []string{store.AgentCursor}},
	}
	cfg.Bindings = []store.AgentBinding{
		{ServerID: "context7", AgentType: store.AgentClaudeCode, AddedAt: "2026-12-01T00:00:00Z"},
	}
	cfg.Gateways = []store.CustomGateway{
		{ID: "tools", Name: "工具集", Slug: "tools", ServerIDs: []string{"context7"}, AgentTypes: []string{store.AgentZCode}},
	}
	cfg.FullGatewayAgents = []string{store.AgentZCode}
	cfg.Skills = []store.InstalledSkill{
		{ID: "my-skill", Directory: "my-skill", Name: "my-skill", Source: "local", ContentHash: "h1", AdoptedFrom: strPtr("claude-code")},
	}
	cfg.SkillTargets = []store.SkillTarget{
		{SkillID: "my-skill", AgentType: store.AgentClaudeCode, Enabled: true},
	}
	return cfg, skillsDir
}

func identityRecord(m map[string]string) (map[string]string, error) { return copyStrMap(m), nil }

func TestExportPreviewAndImportFullMigration(t *testing.T) {
	srcCfg, srcSkills := sampleSourceConfig(t)

	exp, err := Export(srcCfg, srcSkills, ExportOptions{
		AppVersion:     "0.2.1",
		Sections:       DefaultSections(),
		IncludeSecrets: true,
		DecryptRecord:  identityRecord,
	})
	if err != nil {
		t.Fatalf("Export failed: %v", err)
	}
	if !strings.HasSuffix(exp.Filename, ".beaver.zip") || exp.Size == 0 {
		t.Fatalf("unexpected export result: %+v", exp)
	}

	// 模拟目标电脑：已有同名 penpot、已安装 claude-code 和 zcode、未安装 cursor
	dstCfg := store.DefaultConfig()
	dstToken := dstCfg.Settings.Token
	dstCfg.Servers = []*store.ServerDef{
		{ID: "penpot", Name: "Old Penpot", Transport: store.TransportHTTP, URL: strPtr("http://old"), Enabled: true},
	}
	agentNames := map[string]string{
		store.AgentClaudeCode: "Claude Code",
		store.AgentCursor:     "Cursor",
		store.AgentZCode:      "ZCode",
	}
	installed := map[string]bool{
		store.AgentClaudeCode: true,
		store.AgentZCode:      true,
		store.AgentCursor:     false,
	}

	prev, err := Preview(exp.Archive, "", dstCfg, agentNames, installed)
	if err != nil {
		t.Fatalf("Preview failed: %v", err)
	}
	if prev.NeedsPassword {
		t.Fatalf("plaintext archive should not need password")
	}
	if prev.Servers.Total != 2 || prev.Servers.Added != 1 || prev.Servers.Conflict != 1 {
		t.Fatalf("unexpected server diff: %+v", prev.Servers)
	}
	if len(prev.MissingAgents) != 1 || prev.MissingAgents[0].AgentType != store.AgentCursor {
		t.Fatalf("expected missing agent cursor, got %+v", prev.MissingAgents)
	}
	if len(prev.ForeignPaths) != 1 || prev.ForeignPaths[0].ServerID != "context7" {
		t.Fatalf("expected foreign path warning for context7, got %+v", prev.ForeignPaths)
	}

	// Merge 导入：应保留旧 penpot，新增 context7，并恢复 Skill 目录文件且不覆盖目标机 token
	dstSkills := filepath.Join(t.TempDir(), "skills")
	rep, err := Import(exp.Archive, ImportOptions{
		Sections:      DefaultSections(),
		Strategy:      "merge",
		EncryptRecord: identityRecord,
	}, dstCfg, dstSkills)
	if err != nil {
		t.Fatalf("Import(merge) failed: %v", err)
	}
	if rep.ServersAdded != 1 || rep.ServersUpdated != 0 || rep.SkillsAdded != 1 || !rep.SettingsApplied {
		t.Fatalf("unexpected merge report: %+v", rep)
	}
	if dstCfg.Settings.Token != dstToken {
		t.Fatalf("target machine token must NOT be overwritten")
	}
	if dstCfg.Settings.Theme == nil || *dstCfg.Settings.Theme != "dark" {
		t.Fatalf("theme was not migrated: %v", dstCfg.Settings.Theme)
	}
	if dstCfg.Skills[0].AdoptedFrom != nil {
		t.Fatalf("AdoptedFrom should be cleared on cross-machine import")
	}
	gotSkill, err := os.ReadFile(filepath.Join(dstSkills, "my-skill", "refs", "guide.md"))
	if err != nil || string(gotSkill) != "guide" {
		t.Fatalf("nested skill file not restored: %v, %q", err, string(gotSkill))
	}

	// Overwrite 导入：同名 penpot 应被覆盖
	rep2, err := Import(exp.Archive, ImportOptions{
		Sections:      DefaultSections(),
		Strategy:      "overwrite",
		EncryptRecord: identityRecord,
	}, dstCfg, dstSkills)
	if err != nil {
		t.Fatalf("Import(overwrite) failed: %v", err)
	}
	if rep2.ServersUpdated != 2 {
		t.Fatalf("expected 2 servers updated on overwrite, got %+v", rep2)
	}
}

func TestEncryptedArchiveRoundTripAndWrongPassword(t *testing.T) {
	srcCfg, srcSkills := sampleSourceConfig(t)
	exp, err := Export(srcCfg, srcSkills, ExportOptions{
		AppVersion:     "0.2.1",
		Sections:       DefaultSections(),
		IncludeSecrets: true,
		Password:       "beaver-pass-2026",
		DecryptRecord:  identityRecord,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !exp.Manifest.Encrypted {
		t.Fatalf("expected encrypted manifest")
	}

	// 无密码预检 → NeedsPassword=true
	prev, err := Preview(exp.Archive, "", store.DefaultConfig(), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !prev.NeedsPassword {
		t.Fatalf("expected NeedsPassword=true")
	}

	// 错误密码 → ErrWrongPassword
	if _, err := Preview(exp.Archive, "wrong-pwd", store.DefaultConfig(), nil, nil); !errors.Is(err, ErrWrongPassword) {
		t.Fatalf("expected ErrWrongPassword, got %v", err)
	}

	// 正确密码 → 成功导入
	dstCfg := store.DefaultConfig()
	dstSkills := filepath.Join(t.TempDir(), "skills")
	rep, err := Import(exp.Archive, ImportOptions{
		Password:      "beaver-pass-2026",
		Sections:      DefaultSections(),
		Strategy:      "merge",
		EncryptRecord: identityRecord,
	}, dstCfg, dstSkills)
	if err != nil {
		t.Fatalf("encrypted import failed: %v", err)
	}
	if rep.ServersAdded != 2 || rep.SkillsAdded != 1 {
		t.Fatalf("unexpected encrypted import report: %+v", rep)
	}
}

func TestExportWithoutSecretsStripsCredentials(t *testing.T) {
	srcCfg, srcSkills := sampleSourceConfig(t)
	exp, err := Export(srcCfg, srcSkills, ExportOptions{
		AppVersion:     "0.2.1",
		Sections:       DefaultSections(),
		IncludeSecrets: false,
		DecryptRecord:  identityRecord,
	})
	if err != nil {
		t.Fatal(err)
	}
	dstCfg := store.DefaultConfig()
	if _, err := Import(exp.Archive, ImportOptions{
		Sections:      DefaultSections(),
		Strategy:      "overwrite",
		EncryptRecord: identityRecord,
	}, dstCfg, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	for _, s := range dstCfg.Servers {
		if s.Env != nil || s.Headers != nil {
			t.Fatalf("server %s should not contain env/headers when IncludeSecrets=false", s.ID)
		}
		if s.ID == "penpot" {
			if strings.Contains(*s.URL, "topsecret") || !strings.Contains(*s.URL, "mode=fast") {
				t.Fatalf("expected userToken stripped and mode kept, got %s", *s.URL)
			}
		}
	}
}
