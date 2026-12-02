package main

// mcp 子命令：MCP Server 管理与分发的命令行入口。list/add 复用 servers 的实现，
// remove / bind / unbind 走 daemon API；分发变更需再运行 beaver sync 落盘。

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

func cmdMcp(args []string) error {
	sub := "list"
	if len(args) > 0 {
		sub = args[0]
	}
	switch sub {
	case "list":
		return cmdServers([]string{"list"})
	case "add":
		return cmdServers(append([]string{"add"}, args[1:]...))
	case "remove":
		return mcpRemove(args[1:])
	case "bind", "unbind":
		return mcpBind(sub, args[1:])
	default:
		return fmt.Errorf("未知子命令: mcp %s（可用：list / add / remove / bind / unbind）", sub)
	}
}

func mcpRemove(argv []string) error {
	// 手动扫描而非 flag.Parse：--confirm 出现在位置参数前后都认（Agent 传参顺序不可控）
	confirm := false
	rest := []string{}
	for _, a := range argv {
		if a == "--confirm" || a == "-confirm" {
			confirm = true
			continue
		}
		rest = append(rest, a)
	}
	if len(rest) != 1 {
		return fmt.Errorf("用法：beaver mcp remove <id> --confirm")
	}
	if !confirm {
		return fmt.Errorf("删除会连同各 Agent 的绑定与分组引用一起移除：确认无误请加 --confirm")
	}
	status, data, err := api("DELETE", "/api/servers/"+rest[0], nil)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return fmt.Errorf("删除失败: %v", data)
	}
	fmt.Printf("已删除 %v；运行 beaver sync 把移除同步到各 Agent\n", rest[0])
	return nil
}

func mcpBind(action string, argv []string) error {
	rest := argv
	if len(rest) != 2 {
		return fmt.Errorf("用法：beaver mcp %s <agentType> <serverId>（bind 分发 / unbind 解除）", action)
	}
	agentType, serverID := rest[0], rest[1]
	var status int
	var data map[string]any
	var err error
	if action == "bind" {
		status, data, err = api("PUT", "/api/bindings/"+agentType+"/"+serverID, nil)
	} else {
		status, data, err = api("DELETE", "/api/bindings/"+agentType+"/"+serverID, nil)
	}
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return fmt.Errorf("%s 失败: %v", action, data)
	}
	fmt.Printf("已%s %s → %s；运行 beaver sync 把变更落到各 Agent\n", map[string]string{"bind": "分发", "unbind": "解除分发"}[action], serverID, agentType)
	return nil
}

// printJSON 输出美化 JSON（--json 模式的统一出口）。
func printJSON(data map[string]any) error {
	out, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return err
	}
	fmt.Println(string(out))
	return nil
}

// splitCSV 逗号分隔字符串 → 去空白后的非空切片。
func splitCSV(s string) []string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if v := strings.TrimSpace(p); v != "" {
			out = append(out, v)
		}
	}
	return out
}

// urlQueryEscape 供手拼查询串使用。
func urlQueryEscape(s string) string {
	return url.QueryEscape(s)
}
