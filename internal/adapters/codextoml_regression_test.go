package adapters

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hxgh776/beaver/internal/store"
)

func strp(s string) *string { return &s }

// 回归（2026-11-30）：直连段 + 网关桥段并存的配置，第二轮只改网关段时，
// 未变更的直连段曾被「按全部计划键剥离、只补回变更段」丢掉，校验失败回滚。
// 修复：剥离集合只含真正要动的键（upsert / remove），未变更与冲突跳过的段原样保留。
func TestCodexTomlRound2KeepsUnchangedSections(t *testing.T) {
	a := &CodexTomlAdapter{}
	file := filepath.Join(t.TempDir(), "config.toml")
	if err := os.WriteFile(file, []byte("# my config\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	direct := &RawServerEntry{
		Transport: store.TransportStdio,
		Command:   strp("npx"),
		Args:      []string{"-y", "@modelcontextprotocol/server-filesystem", `D:\dir`},
		Env:       map[string]string{"TOKEN": "t"},
	}
	bridge := func(token string) *RawServerEntry {
		return &RawServerEntry{
			Transport: store.TransportStdio,
			Command:   strp("node"),
			Args:      []string{"bridge-main.js", "http://127.0.0.1:6280/mcp", "--token=" + token, "--name", "beaver-gateway"},
		}
	}
	w1 := []FragmentWrite{
		{Key: "fs", Entry: direct},
		{Key: store.GatewayKey, Entry: bridge("")},
		{Key: store.LegacyGatewayKey},
	}
	r1, err := a.Apply(file, w1, ApplyOptions{})
	if err != nil {
		t.Fatalf("round1: %v", err)
	}
	w2 := []FragmentWrite{
		{Key: "fs", Entry: direct},
		{Key: store.GatewayKey, Entry: bridge("rotated-token")},
		{Key: store.LegacyGatewayKey},
	}
	if _, err := a.Apply(file, w2, ApplyOptions{Previous: r1.KeyStates}); err != nil {
		t.Fatalf("round2 应改写成功且保留未变更段: %v", err)
	}
	text, _ := os.ReadFile(file)
	for _, want := range []string{
		"[mcp_servers.fs]",
		`TOKEN = "t"`,
		"--token=rotated-token",
		"# my config",
	} {
		if !strings.Contains(string(text), want) {
			t.Fatalf("round2 后缺少 %q：\n%s", want, text)
		}
	}
	if strings.Contains(string(text), "--token=\"\n") || strings.Contains(string(text), "--token=\n") {
		t.Fatalf("旧 token 残留：\n%s", text)
	}
}
