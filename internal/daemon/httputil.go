package daemon

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

const maxBodyBytes = 1024 * 1024

// SendJSON 以统一 JSON 响应头写状态码与数据。
func SendJSON(w http.ResponseWriter, status int, data any) {
	body, err := json.Marshal(data)
	if err != nil {
		body = []byte(`{"error":"响应序列化失败"}`)
		status = 500
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", fmt.Sprint(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// SendError 写 {"error": message}（code 非空时附带）。
func SendError(w http.ResponseWriter, status int, message string, code ...string) {
	payload := map[string]any{"error": message}
	if len(code) > 0 && code[0] != "" {
		payload["code"] = code[0]
	}
	SendJSON(w, status, payload)
}

// ReadJSONBody 读取请求体为 JSON；空 body 视为 {}（TS readJsonBody 同语义）。
func ReadJSONBody(r io.Reader) (map[string]any, error) {
	return ReadJSONBodyLimit(r, maxBodyBytes)
}

// ReadJSONBodyLimit 读取带自定义上限的 JSON 请求体（如配置迁移包上传）。
func ReadJSONBodyLimit(r io.Reader, limit int64) (map[string]any, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, fmt.Errorf("读取请求体失败: %w", err)
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("body too large")
	}
	if len(data) == 0 {
		return map[string]any{}, nil
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return map[string]any{}, nil
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, fmt.Errorf("请求体不是合法 JSON 对象: %w", err)
	}
	return out, nil
}

// CheckToken Bearer token 校验（G9）：支持 Authorization 头或 ?token= 查询参数。
func CheckToken(r *http.Request, expectedToken string, query url.Values) bool {
	if r.Header.Get("Authorization") == "Bearer "+expectedToken {
		return true
	}
	return query.Get("token") == expectedToken && expectedToken != ""
}

// isLocalOnlyRequest 判断请求是否只可能来自本机面板自身或本机进程：
//   - 浏览器会带 Sec-Fetch-Site；面板页面自己发的请求是 same-origin，地址栏直接打开是 none。
//     其余取值（cross-site / same-site）意味着别的网站在借用户的浏览器发请求，拒绝。
//   - 不带 Sec-Fetch-Site 的是非浏览器客户端（CLI、托盘、curl），本机进程，放行。
//
// 注意这是「浏览器 CSRF 防线」而不是鉴权：它能守住的是恶意网页，守不住本机进程——
// 本机进程本来就能读 config.json，不需要这个接口。
func isLocalOnlyRequest(r *http.Request) bool {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "", "none", "same-origin":
		return true
	}
	return false
}
