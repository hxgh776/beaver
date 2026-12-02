package desktop

// 原生面板壳（跨平台调度）。
//
// 形态：窗口由 beaver.exe 自身创建（Windows 用 WebView2 宿主），不再拉起
// Edge/Chrome 的 --app 窗口，因此不再有浏览器进程参与；WebView2 Runtime 缺失
// 或非 Windows 平台仍回退原浏览器链路，保证可用性。
//
// 进程模型：窗口由分离式 `__panel` 子进程承载，一个进程一个窗口。窗口关闭 =
// 子进程退出，托盘 / CLI 立即返回，不会残留 WebView2 宿主或阻塞 daemon。

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/hxgh776/beaver/internal/store"
)

// PanelTitle 原生面板窗口标题。跨进程聚焦（FindWindow）按它匹配，改动需同步。
const PanelTitle = "Beaver（河狸）"

// PanelSpec 面板窗口参数。
type PanelSpec struct {
	BaseURL   string
	HomeDir   string
	Title     string
	Width     int
	Height    int
	MinWidth  int
	MinHeight int
	// AuthToken 原生壳自动登录用的访问令牌（从同一数据目录的 config.json 读出）。
	// 空串 = 不注入。仅原生 WebView2 壳使用；浏览器回退窗口不享受，必须过令牌门。
	AuthToken string
}

func defaultPanelSpec(base, homeDir string) PanelSpec {
	return PanelSpec{
		BaseURL:   base,
		HomeDir:   homeDir,
		Title:     PanelTitle,
		Width:     1280,
		Height:    860,
		MinWidth:  1000,
		MinHeight: 640,
	}
}

// withLocalAuth 从数据目录读出当前访问令牌，供原生面板壳自动进入。
// 面板窗口进程与 daemon 是同一个 exe、同一份 config.json，用户刚开启访问令牌后
// 不应该被自己锁在门外、再去找一串 48 位随机串手输。读不到就保持为空（照常走令牌门）。
func (s PanelSpec) withLocalAuth() PanelSpec {
	cfg, err := store.NewStore(s.HomeDir).Load()
	if err != nil {
		appendPanelLog(s.HomeDir, "读取本地访问令牌失败，面板将显示令牌门: %v", err)
		return s
	}
	s.AuthToken = cfg.Settings.Token
	return s
}

// authInitScript 返回在每个页面文档创建时、页面脚本之前执行的脚本：把令牌写进
// 面板前端约定的 localStorage 键。用 JSON 编码嵌入，令牌内容不会被引号或反斜杠打断。
//
// 只在 localStorage 里还没有令牌时写入（getItem 返回 null），不覆盖已有值：
// 注入的是窗口启动那一刻的快照，而面板内可以轮换令牌——若每次刷新都拿旧快照覆盖，
// 轮换后的面板下次加载就会被自己锁在门外。面板自己存错的令牌由用户在令牌门里改。
// 只对 daemon 自己的源生效，不去碰错误页（file://）等其他源的存储。
func (s PanelSpec) authInitScript() string {
	if s.AuthToken == "" {
		return ""
	}
	guard := "true"
	if u, err := url.Parse(s.BaseURL); err == nil && u.Scheme != "" && u.Host != "" {
		guard = "location.origin===" + jsString(u.Scheme+"://"+u.Host)
	}
	// 包成函数：顶层 return 在注入脚本里不合法
	return "(function(){if(!" + guard + ")return;try{if(localStorage.getItem('beaver_token')===null)" +
		"localStorage.setItem('beaver_token'," + jsString(s.AuthToken) + ")}catch(e){}})()"
}

func jsString(v string) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// dataDir WebView2 用户数据目录：放在 beaver 数据目录下，不污染 exe 所在目录
// （go-webview2 默认会落到 %AppData%\<exe 名>）。
func (s PanelSpec) dataDir() string { return filepath.Join(s.HomeDir, "webview2") }

func (s PanelSpec) iconPath() string { return filepath.Join(s.dataDir(), "beaver.ico") }

// LaunchPanel 打开面板：已有原生窗口则聚焦；否则由分离式 `__panel` 子进程承载窗口。
// base 为空时先确保 daemon 在跑并探测实际端口。
func LaunchPanel(homeOverride string, portOverride *int, agentHomeOverride, base string) error {
	if focusPanelWindow() {
		return nil
	}
	if base == "" {
		b, err := EnsureRunning(homeOverride, portOverride, agentHomeOverride)
		if err != nil {
			return err
		}
		base = b
	}
	return launchPanelProcess(homeOverride, portOverride, agentHomeOverride, base)
}

// FocusPanel 把已有原生面板窗口带到前台；没有窗口时返回 false。
func FocusPanel() bool { return focusPanelWindow() }

// ClosePanel 关闭已有原生面板窗口（托盘退出时用，避免留下无主窗口进程）。
func ClosePanel() { closePanelWindow() }

// appendPanelLog 面板 / daemon 就绪链路的诊断日志，始终写入 <home>/logs/panel.log。
// 双击路径没有可见控制台，静默失败（白屏、托盘未起）只能靠这份日志定位，
// 因此不设 debug 开关；写入失败本身也不能影响主流程。
func appendPanelLog(homeDir, format string, args ...any) {
	if homeDir == "" {
		return
	}
	dir := filepath.Join(homeDir, "logs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return
	}
	f, err := os.OpenFile(filepath.Join(dir, "panel.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = fmt.Fprintf(f, "%s %s\n", time.Now().Format(time.RFC3339), fmt.Sprintf(format, args...))
}
