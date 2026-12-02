package daemon

import "testing"

// /api/auth/local-token 是被令牌门锁住时的自愈出口。它不校验 Bearer，
// 所以边界必须钉死：本机面板自己发的请求放行，别的网站借浏览器发的拒绝。
func TestLocalTokenEndpoint(t *testing.T) {
	h := newAPIHarness(t)

	// 开启访问令牌：此后所有 /api/* 都要 Bearer
	if code, body := h.api("PATCH", "/api/settings", map[string]any{"authRequired": true}); code != 200 {
		t.Fatalf("开启 authRequired 失败: %d %v", code, body)
	}
	want := h.d.Config.Settings.Token

	cases := []struct {
		name      string
		headers   map[string]string
		wantToken bool
	}{
		{"本机进程（无 Sec-Fetch-Site）放行", nil, true},
		{"面板页面自身（same-origin）放行", map[string]string{"Sec-Fetch-Site": "same-origin"}, true},
		{"地址栏直接打开（none）放行", map[string]string{"Sec-Fetch-Site": "none"}, true},
		{"别的网站跨站发起（cross-site）拒绝", map[string]string{"Sec-Fetch-Site": "cross-site"}, false},
		{"同站不同源（same-site，如兄弟子域）拒绝", map[string]string{"Sec-Fetch-Site": "same-site"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, body := h.apiWithHeaders("GET", "/api/auth/local-token", tc.headers)
			got, _ := body["token"].(string)
			if tc.wantToken {
				if status != 200 || got != want {
					t.Fatalf("应放行并返回当前令牌: status=%d tokenMatch=%v", status, got == want)
				}
			} else if got == want {
				t.Fatalf("跨站请求不应拿到令牌: status=%d", status)
			}
		})
	}

	// 普通接口仍然要鉴权：这个放行口子不能外溢到别的路由
	if status, _ := h.apiWithHeaders("GET", "/api/settings/token", map[string]string{"Sec-Fetch-Site": "same-origin"}); status != 401 {
		t.Fatalf("无 Bearer 访问受保护路由应 401，实际 %d", status)
	}
}
