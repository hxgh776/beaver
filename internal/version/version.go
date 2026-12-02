// Package version 单一版本注入点（ldflags -X）。
package version

var (
	value  = "0.2.3"
	commit = ""
)

// String 返回版本号；构建时注入了 commit 则一并给出（交付物血脉可核对）。
func String() string {
	if commit == "" || commit == "unknown" {
		return value
	}
	return value + " (" + commit + ")"
}

// Raw 返回不含 commit 的纯语义化版本号（如 "0.2.1"）。
func Raw() string { return value }

// Commit 返回构建时注入的 commit（未注入时为空）。
func Commit() string { return commit }