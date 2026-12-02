package main

// admin-skill 子命令：安装/查看内置的「beaver 管理」技能（教本机 Agent 用 beaver CLI
// 维护配置的 SKILL.md）。安装走 daemon API，之后与普通 Skill 一样按需启用分发。

import (
	"flag"
	"fmt"
	"net/http"
	"os"
)

func cmdAdminSkill(args []string) error {
	sub := "status"
	if len(args) > 0 {
		sub = args[0]
	}
	switch sub {
	case "status":
		_, data, err := api("GET", "/api/admin-skill", nil)
		if err != nil {
			return err
		}
		return printJSON(data)
	case "install":
		fs := flag.NewFlagSet("admin-skill install", flag.ContinueOnError)
		enable := fs.String("enable", "", "安装后启用的 Agent（逗号分隔；缺省启用到全部支持的 Agent）")
		fs.SetOutput(os.Stderr)
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		body := map[string]any{"enableFor": splitCSV(*enable)}
		status, data, err := api("POST", "/api/admin-skill/install", body)
		if err != nil {
			return err
		}
		if status != http.StatusOK {
			return fmt.Errorf("安装失败: %v", data)
		}
		skill, _ := data["skill"].(map[string]any)
		fmt.Printf("已安装/更新「beaver 管理」技能（id=%v）\n可在面板 Skill 管理里调整分发，或用 beaver skill enable/disable\n", skill["id"])
		return nil
	default:
		return fmt.Errorf("未知子命令: admin-skill %s（可用：status / install）", sub)
	}
}
