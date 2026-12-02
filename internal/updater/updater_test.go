package updater

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCompareVersion(t *testing.T) {
	cases := [][3]any{
		{"v0.3.0", "0.2.1", 1},
		{"0.2.1", "v0.2.1", 0},
		{"0.2.0", "0.2.1", -1},
		{"1.0.0", "0.9.9", 1},
		{"0.3.0", "0.3.0-rc.1", 1},
		{"0.3.0-beta.1", "0.3.0", -1},
		{"0.2.1 (abcdef123456)", "0.2.1", 0},
	}
	for _, tc := range cases {
		got := CompareVersion(tc[0].(string), tc[1].(string))
		want := tc[2].(int)
		if got != want {
			t.Fatalf("CompareVersion(%q, %q) = %d, want %d", tc[0], tc[1], got, want)
		}
	}
}

func TestUpdaterCheckDownloadVerifyAndApply(t *testing.T) {
	// 构造一个包含伪 Windows PE(MZ 头) 的 zip 资产
	fakeExe := append([]byte{'M', 'Z', 0x90, 0x00}, bytes.Repeat([]byte("NEW-BEAVER-0.3.0"), 64)...)
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	fw, err := zw.Create("beaver-v0.3.0-windows-x64.exe")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write(fakeExe)
	_ = zw.Close()
	zipBytes := zipBuf.Bytes()
	sum := sha256.Sum256(zipBytes)
	sumHex := hex.EncodeToString(sum[:])

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/hxgh776/beaver/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":     "v0.3.0",
				"body":         "- 新增三套主题\n- 新增跨机配置迁移",
				"html_url":     "https://github.com/hxgh776/beaver/releases/tag/v0.3.0",
				"published_at": "2026-12-01T10:00:00Z",
				"assets": []map[string]any{
					{
						"name":                 "beaver-v0.3.0-windows-x64.exe.zip",
						"size":                 len(zipBytes),
						"browser_download_url": srvURL + "/download/win.zip",
					},
					{
						"name":                 "checksums.txt",
						"size":                 120,
						"browser_download_url": srvURL + "/download/checksums.txt",
					},
				},
			})
		case "/download/win.zip":
			_, _ = w.Write(zipBytes)
		case "/download/checksums.txt":
			_, _ = w.Write([]byte(sumHex + "  beaver-v0.3.0-windows-x64.exe.zip\n"))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	home := t.TempDir()
	fakeCurrentExe := filepath.Join(t.TempDir(), "beaver.exe")
	if err := os.WriteFile(fakeCurrentExe, []byte("MZ\x00\x00OLD-BINARY"), 0o755); err != nil {
		t.Fatal(err)
	}

	restarted := ""
	mgr := New(Options{
		APIBase:        srv.URL,
		CurrentVersion: "0.2.1",
		HomeDir:        home,
		GOOS:           "windows",
		GOARCH:         "amd64",
		HTTPClient:     srv.Client(),
		ExecPath:       fakeCurrentExe,
		RestartFn: func(p string) error {
			restarted = p
			return nil
		},
	})

	chk, err := mgr.Check(context.Background(), true)
	if err != nil {
		t.Fatalf("Check failed: %v", err)
	}
	if !chk.HasUpdate || chk.LatestVersion != "0.3.0" || chk.AssetName != "beaver-v0.3.0-windows-x64.exe.zip" {
		t.Fatalf("unexpected check result: %+v", chk)
	}

	if _, err := mgr.StartDownload(context.Background()); err != nil {
		t.Fatalf("StartDownload failed: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		st := mgr.Status()
		if st.Phase == "ready" {
			if !st.SHA256Verified || st.SHA256 != sumHex {
				t.Fatalf("expected verified sha256 %s, got %+v", sumHex, st)
			}
			break
		}
		if st.Phase == "error" {
			t.Fatalf("download error: %s", st.Error)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if st := mgr.Status(); st.Phase != "ready" {
		t.Fatalf("did not reach ready phase: %+v", st)
	}

	if err := mgr.Apply(); err != nil {
		t.Fatalf("Apply failed: %v", err)
	}
	if restarted != fakeCurrentExe {
		t.Fatalf("expected RestartFn(%s), got %q", fakeCurrentExe, restarted)
	}
	gotBytes, err := os.ReadFile(fakeCurrentExe)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotBytes, fakeExe) {
		t.Fatalf("replaced binary content mismatch")
	}
}

func TestUpdaterRejectsBadChecksum(t *testing.T) {
	fakeExe := []byte("MZ\x90\x00BODY")
	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/hxgh776/beaver/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.3.0",
				"assets": []map[string]any{
					{"name": "beaver-v0.3.0-windows-x64.exe", "size": len(fakeExe), "browser_download_url": srvURL + "/bin"},
					{"name": "checksums.txt", "size": 90, "browser_download_url": srvURL + "/sum"},
				},
			})
		case "/bin":
			_, _ = w.Write(fakeExe)
		case "/sum":
			_, _ = w.Write([]byte("0000000000000000000000000000000000000000000000000000000000000000  beaver-v0.3.0-windows-x64.exe\n"))
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	mgr := New(Options{
		APIBase:        srv.URL,
		CurrentVersion: "0.2.1",
		HomeDir:        t.TempDir(),
		GOOS:           "windows",
		GOARCH:         "amd64",
		HTTPClient:     srv.Client(),
	})
	if _, err := mgr.StartDownload(context.Background()); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st := mgr.Status()
		if st.Phase == "error" {
			return
		}
		if st.Phase == "ready" {
			t.Fatalf("should have rejected bad checksum")
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for error state")
}

func TestUpdaterNoReleaseYet404(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(404)
	}))
	defer srv.Close()

	mgr := New(Options{
		APIBase:        srv.URL,
		CurrentVersion: "0.2.1",
		HomeDir:        t.TempDir(),
		HTTPClient:     srv.Client(),
	})
	chk, err := mgr.Check(context.Background(), true)
	if err != nil {
		t.Fatalf("404 should not return hard error: %v", err)
	}
	if chk.HasUpdate || !chk.NoReleaseYet {
		t.Fatalf("unexpected 404 result: %+v", chk)
	}
}
