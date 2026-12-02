package main

// skill 子命令：Skill 管理的命令行入口（教本机 Agent 用 CLI 维护配置，人也能用）。
// 全部走 daemon REST API（api()），与面板共享同一配置中心；Skill 的安装与启停是
// 即时投影，不需要 sync。

import (
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"os"
	"strings"
)

func cmdSkill(args []string) error {
	sub := "list"
	if len(args) > 0 {
		sub = args[0]
	}
	switch sub {
	case "list":
		return skillList(args[1:])
	case "search":
		return skillSearch(args[1:])
	case "install":
		return skillInstall(args[1:])
	case "create":
		return skillCreate(args[1:])
	case "enable", "disable":
		return skillToggle(sub, args[1:])
	case "update":
		return skillUpdate(args[1:])
	case "check-updates":
		return skillCheckUpdates()
	case "uninstall":
		return skillUninstall(args[1:])
	default:
		return fmt.Errorf("未知子命令: skill %s（可用：list / search / install / create / enable / disable / update / check-updates / uninstall）", sub)
	}
}

func skillList(argv []string) error {
	fs := flag.NewFlagSet("skill list", flag.ContinueOnError)
	jsonOut := fs.Bool("json", false, "输出原始 JSON")
	fs.SetOutput(os.Stderr)
	if err := fs.Parse(argv); err != nil {
		return err
	}
	_, data, err := api("GET", "/api/skills", nil)
	if err != nil {
		return err
	}
	if *jsonOut {
		return printJSON(data)
	}
	skills, _ := data["skills"].([]any)
	if len(skills) == 0 {
		fmt.Println("（空）先用 beaver skill install / skill create 添加")
		return nil
	}
	for _, raw := range skills {
		s, _ := raw.(map[string]any)
		enabled, total := skillEnabledCount(s["targets"])
		fmt.Printf("%-24s %-30s 已启用 %d/%d  %v\n", s["id"], s["directory"], enabled, total, s["name"])
	}
	return nil
}

func skillSearch(argv []string) error {
	fs := flag.NewFlagSet("skill search", flag.ContinueOnError)
	source := fs.String("source", "", "搜索来源：skills.sh（默认）/ clawhub / github")
	limit := fs.Int("limit", 10, "返回条数（1-50）")
	fs.SetOutput(os.Stderr)
	if err := fs.Parse(argv); err != nil {
		return err
	}
	q := strings.Join(fs.Args(), " ")
	if q == "" {
		return fmt.Errorf("用法：beaver skill search <关键词> [--source clawhub]")
	}
	_, data, err := api("GET", fmt.Sprintf("/api/skills/search?q=%s&source=%s&limit=%d", urlQueryEscape(q), urlQueryEscape(*source), *limit), nil)
	if err != nil {
		return err
	}
	items, _ := data["skills"].([]any)
	if len(items) == 0 {
		fmt.Println("没有搜索结果")
		return nil
	}
	for i, raw := range items {
		row, _ := raw.(map[string]any)
		owner, _ := row["owner"].(string)
		if owner != "" {
			fmt.Printf("%d. %s（clawhub，作者 %s）\n   安装：beaver skill install --clawhub %s --owner %s\n", i+1, row["name"], owner, row["skillId"], owner)
		} else {
			fmt.Printf("%d. %s（%s）\n   安装：beaver skill install --repo %s\n", i+1, row["name"], row["branch"], row["repo"])
		}
	}
	return nil
}

func skillInstall(argv []string) error {
	fs := flag.NewFlagSet("skill install", flag.ContinueOnError)
	repo := fs.String("repo", "", "GitHub 仓库（owner/repo 或仓库 URL）")
	skill := fs.String("skill", "", "只装仓库里的某一个技能（默认整仓集合）")
	branch := fs.String("branch", "", "分支（默认仓库默认分支）")
	clawhub := fs.String("clawhub", "", "clawhub 技能名（slug）")
	owner := fs.String("owner", "", "clawhub 作者名（--clawhub 时必填）")
	enable := fs.String("enable", "", "安装后启用的 Agent（逗号分隔；缺省只入库存不投影）")
	collection := fs.Bool("collection", false, "--repo 时整仓集合安装（默认单技能不指定 --skill 时也是集合）")
	fs.SetOutput(os.Stderr)
	if err := fs.Parse(argv); err != nil {
		return err
	}
	enableFor := splitCSV(*enable)
	switch {
	case *clawhub != "":
		if *owner == "" {
			return fmt.Errorf("--clawhub 需要搭配 --owner 作者名")
		}
		body := map[string]any{"slug": *clawhub, "ownerHandle": *owner, "enableFor": enableFor}
		status, data, err := api("POST", "/api/skills/install-clawhub", body)
		return skillInstallResult(status, data, err)
	case *repo != "":
		if *collection || *skill == "" {
			body := map[string]any{"repo": *repo, "branch": *branch, "enableFor": enableFor}
			if *branch == "" {
				delete(body, "branch")
			}
			status, data, err := api("POST", "/api/skills/install-collection", body)
			return skillInstallCollectionResult(status, data, err)
		}
		body := map[string]any{"repo": *repo, "skill": *skill, "branch": *branch, "enableFor": enableFor}
		if *branch == "" {
			delete(body, "branch")
		}
		status, data, err := api("POST", "/api/skills/install", body)
		return skillInstallResult(status, data, err)
	default:
		return fmt.Errorf("用法：beaver skill install --repo owner/repo [--skill 名] 或 --clawhub 技能名 --owner 作者名")
	}
}

func skillCreate(argv []string) error {
	fs := flag.NewFlagSet("skill create", flag.ContinueOnError)
	name := fs.String("name", "", "技能名（必填）")
	desc := fs.String("desc", "", "技能描述")
	enable := fs.String("enable", "", "创建后启用的 Agent（逗号分隔）")
	fs.SetOutput(os.Stderr)
	if err := fs.Parse(argv); err != nil {
		return err
	}
	if *name == "" {
		return fmt.Errorf("--name 必填")
	}
	body := map[string]any{"name": *name, "description": *desc, "enableFor": splitCSV(*enable)}
	status, data, err := api("POST", "/api/skills/create", body)
	if err != nil {
		return err
	}
	return skillInstallResult(status, data, err)
}

// skillToggle enable/disable：<id> --agent a1,a2（逐个调 toggle，立即投影，无需 sync）
func skillToggle(action string, argv []string) error {
	// 手动扫描而非 flag.Parse：--agent 位置任意（Agent 传参顺序不可控）
	agentsFlag := ""
	rest := []string{}
	for i := 0; i < len(argv); i++ {
		a := argv[i]
		switch {
		case a == "--agent" || a == "-agent":
			if i+1 >= len(argv) {
				return fmt.Errorf("--agent 需要取值（逗号分隔的 Agent 类型）")
			}
			agentsFlag = argv[i+1]
			i++
		case strings.HasPrefix(a, "--agent="), strings.HasPrefix(a, "-agent="):
			agentsFlag = strings.SplitN(a, "=", 2)[1]
		default:
			rest = append(rest, a)
		}
	}
	if len(rest) != 1 || agentsFlag == "" {
		return fmt.Errorf("用法：beaver skill %s <id> --agent a1,a2", action)
	}
	id := rest[0]
	enabled := action == "enable"
	list := splitCSV(agentsFlag)
	for i, agentType := range list {
		body := map[string]any{"agentType": agentType, "enabled": enabled}
		status, data, err := api("POST", "/api/skills/"+id+"/toggle", body)
		if err != nil {
			return err
		}
		if status != http.StatusOK {
			return fmt.Errorf("切换失败（%s）: %v", agentType, data)
		}
		if preserved, _ := data["preserved"].(string); preserved != "" {
			fmt.Printf("  %s：目标目录被修改过，为保护用户内容未删除（%s）\n", agentType, preserved)
		} else {
			fmt.Printf("  %s：已%s\n", agentType, map[bool]string{true: "启用", false: "停用"}[enabled])
		}
		if i == len(list)-1 {
			fmt.Printf("完成：%s 已对 %d 个 Agent %s\n", id, len(list), map[bool]string{true: "启用", false: "停用"}[enabled])
		}
	}
	return nil
}

func skillUpdate(argv []string) error {
	fs := flag.NewFlagSet("skill update", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	if err := fs.Parse(argv); err != nil {
		return err
	}
	rest := fs.Args()
	if len(rest) != 1 {
		return fmt.Errorf("用法：beaver skill update <id>")
	}
	status, data, err := api("POST", "/api/skills/"+rest[0]+"/update", nil)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return fmt.Errorf("更新失败: %v", data)
	}
	skill, _ := data["skill"].(map[string]any)
	fmt.Printf("已更新 %v 并按原分发重新投影\n", skill["name"])
	return nil
}

func skillCheckUpdates() error {
	_, data, err := api("GET", "/api/skills/updates", nil)
	if err != nil {
		return err
	}
	updates, _ := data["updates"].([]any)
	failures, _ := data["failures"].([]any)
	fmt.Printf("更新检查完成：%d 个可更新 · %d 个来源失败\n", len(updates), len(failures))
	for _, raw := range updates {
		u, _ := raw.(map[string]any)
		fmt.Printf("  %v 有新版本（%v）→ beaver skill update %v\n", u["directory"], u["repo"], u["skillId"])
	}
	for _, raw := range failures {
		f, _ := raw.(map[string]any)
		fmt.Printf("  %v：%v\n", f["repo"], f["reason"])
	}
	return nil
}

func skillUninstall(argv []string) error {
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
		return fmt.Errorf("用法：beaver skill uninstall <id> --confirm")
	}
	if !confirm {
		return fmt.Errorf("卸载会删除 SSOT 目录与全部投影（各自有备份）：确认无误请加 --confirm")
	}
	status, data, err := api("DELETE", "/api/skills/"+rest[0], nil)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return fmt.Errorf("卸载失败: %v", data)
	}
	preserved, _ := data["preserved"].([]any)
	backup, _ := data["backup"].(string)
	msg := "已卸载"
	if len(preserved) > 0 {
		list := make([]string, 0, len(preserved))
		for _, p := range preserved {
			list = append(list, fmt.Sprint(p))
		}
		msg += fmt.Sprintf("（这些目录被用户改过，已原样保留：%s）", strings.Join(list, "、"))
	}
	if backup != "" {
		msg += fmt.Sprintf("；备份：%s", backup)
	}
	fmt.Println(msg)
	return nil
}

// skillInstallResult / skillInstallCollectionResult：安装类响应的统一输出
func skillInstallResult(status int, data map[string]any, err error) error {
	if err != nil {
		return err
	}
	if status != http.StatusOK && status != http.StatusCreated {
		return fmt.Errorf("安装失败: %v", data)
	}
	skill, _ := data["skill"].(map[string]any)
	fmt.Printf("已安装：%v（id=%v）\n", skill["name"], skill["id"])
	return nil
}

func skillInstallCollectionResult(status int, data map[string]any, err error) error {
	if err != nil {
		return err
	}
	if status != http.StatusOK && status != http.StatusCreated {
		return fmt.Errorf("安装失败: %v", data)
	}
	report, _ := data["report"].(map[string]any)
	if report == nil {
		return printJSON(data)
	}
	out, _ := json.MarshalIndent(report, "", "  ")
	fmt.Println(string(out))
	return nil
}

func skillEnabledCount(targets any) (int, int) {
	list, _ := targets.([]any)
	enabled := 0
	for _, raw := range list {
		t, _ := raw.(map[string]any)
		if v, _ := t["enabled"].(bool); v {
			enabled++
		}
	}
	return enabled, len(list)
}
