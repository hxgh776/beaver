package daemon

// 聚合网关 API（2026-11-30 评审定稿）：
// 全量网关 /mcp 与自定义网关 /gw/<slug>/mcp 并存；每个端点可「配置到哪些 Agent」，
// 同步时为这些 Agent 各写一条端点 URL（见 internal/syncengine）。
// 自定义网关的 CRUD 在这里；全量网关是内置端点，只可配置 Agent、不可删除。

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/hxgh776/beaver/internal/adapters"
	"github.com/hxgh776/beaver/internal/store"
)

var gwSlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

func registerGatewayExtraRoutes(rt *Router, d *Daemon) {
	save := func(ctx *RequestContext) bool {
		if err := d.SaveConfig(); err != nil {
			SendError(ctx.Res, 500, fmt.Sprintf("保存配置失败: %v", err))
			return false
		}
		return true
	}
	find := func(id string) *store.CustomGateway {
		for i := range d.Config.Gateways {
			if d.Config.Gateways[i].ID == id {
				return &d.Config.Gateways[i]
			}
		}
		return nil
	}
	validServers := func(ids []string) bool {
		for _, id := range ids {
			ok := false
			for _, s := range d.Config.Servers {
				if s.ID == id {
					ok = true
					break
				}
			}
			if !ok {
				return false
			}
		}
		return true
	}

	rt.Get("/api/gateways", func(ctx *RequestContext) {
		gateways := d.Config.Gateways
		if gateways == nil {
			gateways = []store.CustomGateway{}
		}
		agents := d.Config.FullGatewayAgents
		if agents == nil {
			agents = []string{}
		}
		SendJSON(ctx.Res, 200, map[string]any{"gateways": gateways, "fullGatewayAgents": agents})
	})

	rt.Post("/api/gateways", func(ctx *RequestContext) {
		body, err := ctx.Body()
		if err != nil {
			SendError(ctx.Res, 400, err.Error())
			return
		}
		name, _ := body["name"].(string)
		name = strings.TrimSpace(name)
		if name == "" {
			SendError(ctx.Res, 400, "名称：不能为空")
			return
		}
		rawIDs, _ := body["serverIds"].([]any)
		serverIDs := []string{}
		for _, v := range rawIDs {
			if s, ok := v.(string); ok {
				serverIDs = append(serverIDs, s)
			}
		}
		if !validServers(serverIDs) {
			SendError(ctx.Res, 400, "serverIds：包含未知的 MCP Server")
			return
		}
		gw := store.CustomGateway{
			ID:         uniqueGatewayID(d, name),
			Name:       name,
			Slug:       uniqueGatewayID(d, name),
			ServerIDs:  serverIDs,
			AgentTypes: []string{},
			CreatedAt:  nowISO(),
			UpdatedAt:  nowISO(),
		}
		d.Config.Gateways = append(d.Config.Gateways, gw)
		if !save(ctx) {
			return
		}
		SendJSON(ctx.Res, 201, map[string]any{"gateway": find(gw.ID)})
	})

	rt.Patch("/api/gateways/:id", func(ctx *RequestContext) {
		gw := find(ctx.Params["id"])
		if gw == nil {
			SendError(ctx.Res, 404, "自定义网关不存在")
			return
		}
		body, err := ctx.Body()
		if err != nil {
			SendError(ctx.Res, 400, err.Error())
			return
		}
		if v, ok := body["name"].(string); ok {
			name := strings.TrimSpace(v)
			if name == "" {
				SendError(ctx.Res, 400, "名称：不能为空")
				return
			}
			gw.Name = name
		}
		if raw, ok := body["serverIds"].([]any); ok {
			ids := []string{}
			for _, v := range raw {
				if s, ok := v.(string); ok {
					ids = append(ids, s)
				}
			}
			if !validServers(ids) {
				SendError(ctx.Res, 400, "serverIds：包含未知的 MCP Server")
				return
			}
			gw.ServerIDs = ids
		}
		if raw, ok := body["agentTypes"].([]any); ok {
			ids := []string{}
			for _, v := range raw {
				if s, ok := v.(string); ok {
					ids = append(ids, s)
				}
			}
			gw.AgentTypes = ids
		}
		gw.UpdatedAt = nowISO()
		if !save(ctx) {
			return
		}
		SendJSON(ctx.Res, 200, map[string]any{"gateway": gw})
	})

	rt.Delete("/api/gateways/:id", func(ctx *RequestContext) {
		id := ctx.Params["id"]
		found := false
		out := []store.CustomGateway{}
		for _, gw := range d.Config.Gateways {
			if gw.ID == id {
				found = true
				continue
			}
			out = append(out, gw)
		}
		if !found {
			SendError(ctx.Res, 404, "自定义网关不存在")
			return
		}
		d.Config.Gateways = out
		// Agent 配置里的 beaver-gateway-<id> 条目由下次同步收敛移除
		if !save(ctx) {
			return
		}
		SendJSON(ctx.Res, 200, map[string]any{"ok": true})
	})

	// —— 每个端点「配置到哪些 Agent」——

	setFullGatewayAgent := func(ctx *RequestContext, on bool) {
		agentType := ctx.Params["agentType"]
		if !knownAgent(d, agentType) {
			SendError(ctx.Res, 404, "未知 Agent: "+agentType)
			return
		}
		out := []string{}
		for _, a := range d.Config.FullGatewayAgents {
			if a != agentType {
				out = append(out, a)
			}
		}
		if on {
			out = append(out, agentType)
		}
		d.Config.FullGatewayAgents = out
		if !save(ctx) {
			return
		}
		SendJSON(ctx.Res, 200, map[string]any{"ok": true})
	}
	rt.Put("/api/gateway/full/agents/:agentType", func(ctx *RequestContext) { setFullGatewayAgent(ctx, true) })
	rt.Delete("/api/gateway/full/agents/:agentType", func(ctx *RequestContext) { setFullGatewayAgent(ctx, false) })

	setCustomGatewayAgent := func(ctx *RequestContext, on bool) {
		gw := find(ctx.Params["id"])
		if gw == nil {
			SendError(ctx.Res, 404, "自定义网关不存在")
			return
		}
		agentType := ctx.Params["agentType"]
		if !knownAgent(d, agentType) {
			SendError(ctx.Res, 404, "未知 Agent: "+agentType)
			return
		}
		out := []string{}
		for _, a := range gw.AgentTypes {
			if a != agentType {
				out = append(out, a)
			}
		}
		if on {
			out = append(out, agentType)
		}
		gw.AgentTypes = out
		gw.UpdatedAt = nowISO()
		if !save(ctx) {
			return
		}
		SendJSON(ctx.Res, 200, map[string]any{"ok": true})
	}
	rt.Put("/api/gateways/:id/agents/:agentType", func(ctx *RequestContext) { setCustomGatewayAgent(ctx, true) })
	rt.Delete("/api/gateways/:id/agents/:agentType", func(ctx *RequestContext) { setCustomGatewayAgent(ctx, false) })

	// —— 连通性测试：经网关完整链路逐个 MCP Server 拉起并 tools/list ——
	rt.Post("/api/gateway/test", func(ctx *RequestContext) {
		body, err := ctx.Body()
		if err != nil {
			SendError(ctx.Res, 400, err.Error())
			return
		}
		gatewayID, _ := body["gateway"].(string)
		if gatewayID == "full" {
			gatewayID = "" // 空串 = 全量端点
		}
		if gatewayID != "" && find(gatewayID) == nil {
			SendError(ctx.Res, 404, "自定义网关不存在")
			return
		}
		if d.GatewayTestEndpoint == nil {
			SendError(ctx.Res, 503, "gateway 模块未加载", "GATEWAY_DOWN")
			return
		}
		SendJSON(ctx.Res, 200, map[string]any{"results": d.GatewayTestEndpoint(gatewayID)})
	})
}

func knownAgent(d *Daemon, agentType string) bool {
	for _, def := range adapters.AgentDefinitions("") {
		if def.Type == agentType {
			return true
		}
	}
	return false
}

// uniqueGatewayID 由名称生成唯一 slug（ASCII 字母数字与连字符；中文等退化为 gw-<序号>）。
func uniqueGatewayID(d *Daemon, name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(name) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == ' ', r == '-', r == '_', r == '.':
			b.WriteByte('-')
		}
	}
	slug := strings.Trim(b.String(), "-")
	slug = strings.TrimSuffix(slug, "-")
	if !gwSlugRe.MatchString(slug) {
		slug = "gw"
	}
	base := slug
	for i := 2; ; i++ {
		taken := false
		for _, gw := range d.Config.Gateways {
			if gw.ID == slug {
				taken = true
				break
			}
		}
		if !taken {
			return slug
		}
		slug = fmt.Sprintf("%s-%d", base, i)
	}
}
