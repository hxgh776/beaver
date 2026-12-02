package daemon

// 内置「beaver 管理」技能（internal/adminskill）：把教本机 Agent 用 beaver CLI 维护
// 配置的 SKILL.md 作为一份普通 Skill 装进 SSOT，之后完全复用 Skill 的启用与投影分发。
// 安装 = adminskill.Zip → Skills.InstallFromLocalZip（同名目录就地刷新，重复安装即更新）。

import (
	"os"

	"github.com/hxgh776/beaver/internal/adminskill"
	"github.com/hxgh776/beaver/internal/skills"
	"github.com/hxgh776/beaver/internal/version"
)

// skillAgentFilter 按 skills.SkillAgentList 过滤请求里的 Agent 类型（与 registerSkillRoutes
// 内的 asSkillAgents 同语义；那边是闭包这里复用不了）。
func skillAgentFilter(list []string) []string {
	out := []string{}
	for _, a := range list {
		for _, valid := range skills.SkillAgentList {
			if a == valid {
				out = append(out, a)
				break
			}
		}
	}
	return out
}

func registerAdminSkillRoutes(rt *Router, d *Daemon) {
	rt.Get("/api/admin-skill", func(ctx *RequestContext) {
		list, err := d.Skills.List()
		if err != nil {
			SendError(ctx.Res, 500, err.Error())
			return
		}
		for _, row := range list {
			if row.ID != adminskill.ID {
				continue
			}
			SendJSON(ctx.Res, 200, map[string]any{
				"installed":   true,
				"id":          row.ID,
				"name":        row.Name,
				"description": row.Description,
				"targets":     row.Targets,
			})
			return
		}
		SendJSON(ctx.Res, 200, map[string]any{"installed": false})
	})

	rt.Post("/api/admin-skill/install", func(ctx *RequestContext) {
		body, err := ctx.Body()
		if err != nil {
			SendError(ctx.Res, 400, err.Error())
			return
		}
		enableFor := skillAgentFilter(strList(body["enableFor"]))
		if len(enableFor) == 0 {
			// 缺省启用到全部本地型 Agent（multica 是远端 sink、依赖 multica CLI，需显式指定才启用）
			for _, at := range skills.SkillAgentList {
				if _, local := skills.SkillAgentDirs[at]; local {
					enableFor = append(enableFor, at)
				}
			}
		}
		exePath, err := os.Executable()
		if err != nil {
			SendError(ctx.Res, 500, err.Error())
			return
		}
		zipBytes, err := adminskill.Zip(exePath, version.Raw())
		if err != nil {
			SendError(ctx.Res, 500, err.Error())
			return
		}
		skill, err := d.Skills.InstallFromLocalZip(zipBytes, adminskill.DirName, enableFor)
		if err != nil {
			SendError(ctx.Res, 500, err.Error(), "ADMIN_SKILL_INSTALL_FAILED")
			return
		}
		SendJSON(ctx.Res, 200, map[string]any{"skill": skill})
	})
}
