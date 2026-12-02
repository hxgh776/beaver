//go:build windows

package updater

import (
	"os"
	"os/exec"

	"golang.org/x/sys/windows"
)

// SpawnDetached 以完全分离方式拉起新版本可执行文件（无控制台黑框）。
func SpawnDetached(exePath string, args []string) error {
	cmd := exec.Command(exePath, args...)
	cmd.Env = os.Environ()
	cmd.SysProcAttr = &windows.SysProcAttr{
		CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP,
	}
	return cmd.Start()
}
