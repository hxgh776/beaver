package desktop

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hxgh776/beaver/internal/store"
)

// 原生面板壳的自动登录脚本。它把令牌写进页面 localStorage，三条边界必须成立：
// 只对 daemon 自己的源生效、不覆盖页面已有的令牌、令牌内容不会打断脚本语法。
func TestPanelAuthInitScript(t *testing.T) {
	spec := PanelSpec{BaseURL: "http://127.0.0.1:6280", AuthToken: `abc"def\ghi`}
	script := spec.authInitScript()

	if !strings.Contains(script, `location.origin==="http://127.0.0.1:6280"`) {
		t.Fatalf("脚本应校验 daemon 源: %s", script)
	}
	if !strings.Contains(script, `localStorage.getItem('beaver_token')===null`) {
		t.Fatalf("脚本应只在 localStorage 没有令牌时写入: %s", script)
	}
	// 令牌以 JSON 字符串字面量嵌入，引号和反斜杠都必须被转义
	var quoted string
	if _, err := fmtSscanf(script, &quoted); err != nil {
		t.Fatalf("提取嵌入的令牌字面量失败: %v", err)
	}
	if quoted != spec.AuthToken {
		t.Fatalf("嵌入的令牌应与原值一致: %q != %q", quoted, spec.AuthToken)
	}
	// 顶层 return 在注入脚本里不合法，必须包成函数调用
	if !strings.HasPrefix(script, "(function(){") || !strings.HasSuffix(script, "})()") {
		t.Fatalf("脚本应包成自执行函数: %s", script)
	}
}

// 没有 AuthToken（或读配置失败）时不能产出脚本——照常显示令牌门，而不是写入空串。
func TestPanelAuthInitScriptEmpty(t *testing.T) {
	if got := (PanelSpec{BaseURL: "http://127.0.0.1:6280"}).authInitScript(); got != "" {
		t.Fatalf("无令牌时不应产出脚本，得到 %q", got)
	}
}

// withLocalAuth 从数据目录读令牌；数据目录没有可用配置时保持为空并放行到令牌门。
func TestPanelWithLocalAuth(t *testing.T) {
	home := t.TempDir()
	cfg := store.DefaultConfig()
	cfg.Settings.Token = "local-token-123456"
	if err := store.NewStore(home).Save(cfg); err != nil {
		t.Fatal(err)
	}
	spec := defaultPanelSpec("http://127.0.0.1:6280", home).withLocalAuth()
	if spec.AuthToken != "local-token-123456" {
		t.Fatalf("应读出数据目录里的令牌，得到 %q", spec.AuthToken)
	}

	missing := filepath.Join(home, "no-such-dir")
	if got := defaultPanelSpec("http://127.0.0.1:6280", missing).withLocalAuth(); got.AuthToken == "" {
		// Store.Load 对缺失配置会重建默认配置（含新随机令牌），这是既有行为；
		// 这里只断言它不会 panic 且产出可用的脚本。
		t.Fatalf("数据目录缺失时 withLocalAuth 结果异常: %+v", got)
	}
	_ = os.Remove(filepath.Join(home, "config.json"))
}

// fmtSscanf 从脚本里取出 setItem 的第二个参数（JSON 字符串字面量）。
func fmtSscanf(script string, out *string) (int, error) {
	const marker = "localStorage.setItem('beaver_token',"
	i := strings.Index(script, marker)
	if i < 0 {
		return 0, os.ErrInvalid
	}
	rest := script[i+len(marker):]
	j := strings.Index(rest, ")}catch")
	if j < 0 {
		return 0, os.ErrInvalid
	}
	return 1, json.Unmarshal([]byte(rest[:j]), out)
}
