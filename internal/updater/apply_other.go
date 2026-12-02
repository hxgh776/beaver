//go:build !windows

package updater

import (
	"os"
	"os/exec"
	"syscall"
)

// SpawnDetached 在新会话中拉起新版本可执行文件。
func SpawnDetached(exePath string, args []string) error {
	cmd := exec.Command(exePath, args...)
	cmd.Env = os.Environ()
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return cmd.Start()
}
