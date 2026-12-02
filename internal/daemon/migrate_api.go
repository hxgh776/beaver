package daemon

// 配置完整导出与跨机导入迁移 API（v6）：
//   POST /api/migration/export  — 打包本机配置与 Skill 目录为 .beaver.zip
//   POST /api/migration/preview — 解析迁移包并与本机现状比对（支持加密包密码校验）
//   POST /api/migration/import  — 合入迁移包（导入前自动备份、可选导入后立即同步）

import (
	"encoding/base64"
	"errors"
	"fmt"

	"github.com/hxgh776/beaver/internal/adapters"
	"github.com/hxgh776/beaver/internal/migrate"
	"github.com/hxgh776/beaver/internal/version"
)

const maxMigrationUploadBytes = 48 << 20 // 允许含多本地 Skill 目录的 base64 迁移包上传

func registerMigrateRoutes(rt *Router, d *Daemon) {
	rt.Post("/api/migration/export", func(ctx *RequestContext) {
		body, err := ctx.Body()
		if err != nil {
			SendError(ctx.Res, 400, err.Error())
			return
		}
		sections := parseMigrateSections(body["sections"])
		includeSecrets := true
		if v, ok := body["includeSecrets"].(bool); ok {
			includeSecrets = v
		}
		password, _ := body["password"].(string)

		res, err := migrate.Export(d.Config, d.Skills.SkillsDir(), migrate.ExportOptions{
			AppVersion:     version.Raw(),
			Sections:       sections,
			IncludeSecrets: includeSecrets,
			Password:       password,
		})
		if err != nil {
			SendError(ctx.Res, 500, err.Error(), "MIGRATION_EXPORT_FAILED")
			return
		}
		SendJSON(ctx.Res, 200, map[string]any{
			"filename":      res.Filename,
			"size":          res.Size,
			"sha256":        res.SHA256,
			"manifest":      res.Manifest,
			"contentBase64": base64.StdEncoding.EncodeToString(res.Archive),
		})
	})

	rt.Post("/api/migration/preview", func(ctx *RequestContext) {
		body, err := ReadJSONBodyLimit(ctx.Req.Body, maxMigrationUploadBytes)
		if err != nil {
			SendError(ctx.Res, 400, err.Error())
			return
		}
		archive, err := decodeArchiveBase64(body["archiveBase64"])
		if err != nil {
			SendError(ctx.Res, 400, err.Error())
			return
		}
		password, _ := body["password"].(string)

		detections, _ := d.AgentDetections(false)
		agentNames := map[string]string{}
		installed := map[string]bool{}
		for _, def := range adapters.AgentDefinitions("") {
			agentNames[def.Type] = def.DisplayName
		}
		for _, det := range detections {
			agentNames[det.AgentType] = det.DisplayName
			installed[det.AgentType] = det.Detected
		}

		report, err := migrate.Preview(archive, password, d.Config, agentNames, installed)
		if err != nil {
			if errors.Is(err, migrate.ErrWrongPassword) {
				SendError(ctx.Res, 400, err.Error(), "WRONG_PASSWORD")
				return
			}
			SendError(ctx.Res, 400, err.Error(), "MIGRATION_PREVIEW_FAILED")
			return
		}
		SendJSON(ctx.Res, 200, report)
	})

	rt.Post("/api/migration/import", func(ctx *RequestContext) {
		body, err := ReadJSONBodyLimit(ctx.Req.Body, maxMigrationUploadBytes)
		if err != nil {
			SendError(ctx.Res, 400, err.Error())
			return
		}
		archive, err := decodeArchiveBase64(body["archiveBase64"])
		if err != nil {
			SendError(ctx.Res, 400, err.Error())
			return
		}
		password, _ := body["password"].(string)
		sections := parseMigrateSections(body["sections"])
		strategy, _ := body["strategy"].(string)
		if strategy == "" {
			strategy = "merge"
		}
		syncAfter := false
		if v, ok := body["syncAfter"].(bool); ok {
			syncAfter = v
		}

		// 导入前确保当前配置在磁盘有一份滚动快照（Store.Save 自动写前备份 keep=10）
		if err := d.SaveConfig(); err != nil {
			SendError(ctx.Res, 500, fmt.Sprintf("导入前备份配置失败: %v", err))
			return
		}

		report, err := migrate.Import(archive, migrate.ImportOptions{
			Password: password,
			Sections: sections,
			Strategy: strategy,
		}, d.Config, d.Skills.SkillsDir())
		if err != nil {
			if errors.Is(err, migrate.ErrWrongPassword) {
				SendError(ctx.Res, 400, err.Error(), "WRONG_PASSWORD")
				return
			}
			SendError(ctx.Res, 400, err.Error(), "MIGRATION_IMPORT_FAILED")
			return
		}

		// 同步应用已导入的日志级别
		d.Logger.SetLevel(d.Config.Settings.LogLevel)
		if err := d.SaveConfig(); err != nil {
			SendError(ctx.Res, 500, fmt.Sprintf("保存导入配置失败: %v", err))
			return
		}

		var syncReport any
		var syncErr string
		skillProjected := 0
		if syncAfter {
			// 1. 同步 MCP Server 与聚合网关到本机已安装的 Agent
			if r, err := d.Sync(false, nil); err != nil {
				syncErr = err.Error()
			} else {
				syncReport = r
				_ = d.SaveConfig()
			}
			// 2. 为导入的 Skill 触发本机已安装 Agent 的投影
			if len(report.ImportedSkillIDs) > 0 {
				detections, _ := d.AgentDetections(false)
				installed := map[string]bool{}
				for _, det := range detections {
					installed[det.AgentType] = det.Detected
				}
				importedSet := map[string]struct{}{}
				for _, id := range report.ImportedSkillIDs {
					importedSet[id] = struct{}{}
				}
				for _, t := range d.Config.SkillTargets {
					if !t.Enabled || !installed[t.AgentType] {
						continue
					}
					if _, ok := importedSet[t.SkillID]; !ok {
						continue
					}
					if _, err := d.Skills.Toggle(t.SkillID, t.AgentType, true); err == nil {
						skillProjected++
					}
				}
			}
		}

		out := map[string]any{
			"ok":             true,
			"report":         report,
			"skillProjected": skillProjected,
		}
		if syncReport != nil {
			out["syncReport"] = syncReport
		}
		if syncErr != "" {
			out["syncError"] = syncErr
		}
		SendJSON(ctx.Res, 200, out)
	})
}

func parseMigrateSections(raw any) migrate.Sections {
	m, ok := raw.(map[string]any)
	if !ok {
		return migrate.DefaultSections()
	}
	boolField := func(k string, def bool) bool {
		if v, exists := m[k]; exists {
			if b, ok := v.(bool); ok {
				return b
			}
		}
		return def
	}
	return migrate.Sections{
		Servers:           boolField("servers", true),
		GroupsAndBindings: boolField("groupsAndBindings", true),
		Gateways:          boolField("gateways", true),
		Skills:            boolField("skills", true),
		Settings:          boolField("settings", true),
	}
}

func decodeArchiveBase64(raw any) ([]byte, error) {
	b64, _ := raw.(string)
	if len(b64) < 16 {
		return nil, errors.New("缺少迁移配置包内容")
	}
	data, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(data) == 0 {
		return nil, errors.New("迁移配置包编码非法")
	}
	return data, nil
}
