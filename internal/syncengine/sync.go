// Package syncengine 把注册表 + 绑定矩阵落成各 agent 的配置变更（C3/C8）。
// 对应 TS 侧 packages/core/src/sync.ts。
//
//   - Agent 分发 = 直连：绑定的 server 一律按适配器写真实条目（键 = server.id），不看 gatewayMode；
//   - 聚合网关是另一件事：全量网关（/mcp）和自定义网关（/gw/<slug>/mcp）各自「配置到哪些 Agent」，
//     为这些 Agent 各写一条 http 条目（键 = beaver-gateway / beaver-gateway-<id>），与直连条目并存；
//   - 不支持 http 的 agent（如 Codex）→ G7 stdio 反向桥命令（桥 URL + token/headers）；
//   - 不再受管的片段（解绑/删除/网关取消配置）按 syncState 收敛移除；
//   - 无桥可用且传输不支持 → 记入 unsupported 并跳过；
//   - S0：homeDir 提供时启用发布日志（写前意图）与首写字节备份。
package syncengine

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/hxgh776/beaver/internal/adapters"
	"github.com/hxgh776/beaver/internal/backup"
	"github.com/hxgh776/beaver/internal/registry"
	"github.com/hxgh776/beaver/internal/secretbox"
	"github.com/hxgh776/beaver/internal/store"
	"github.com/hxgh776/beaver/internal/writeengine"
)

// StdioBridge G7 stdio 反向桥：command + 固定前缀参数，daemon 按自身安装路径注入。
type StdioBridge struct {
	Command  string
	BaseArgs []string
}

type Options struct {
	BackupsDir string
	// HomeDir S0：数据目录——提供后启用 pending-publication 发布日志
	HomeDir string
	Agents  map[string]registry.AgentRef
	// StdioBridge 反向桥配置；nil = 无桥可用
	StdioBridge *StdioBridge
}

type Input struct {
	DryRun      bool
	Resolutions map[string]adapters.ConflictResolution
}

// SyncChange TS 侧在报告层把 serverId 附加到 changes 上（网关公共键/收敛键为空）。
type SyncChange struct {
	Key      string  `json:"key"`
	Action   string  `json:"action"`
	ServerID *string `json:"serverId,omitempty"`
}

// SyncConflict 在适配器冲突信息上补充 resolutionKey（"<agentType>:<key>"）。
type SyncConflict struct {
	Key           string                      `json:"key"`
	ExpectedHash  string                      `json:"expectedHash"`
	CurrentHash   string                      `json:"currentHash"`
	Resolution    adapters.ConflictResolution `json:"resolution"`
	ResolutionKey string                      `json:"resolutionKey"`
}

type UnsupportedItem struct {
	ServerID string `json:"serverId"`
	Reason   string `json:"reason"`
}

type AgentSyncReport struct {
	AgentType   string            `json:"agentType"`
	File        string            `json:"file"`
	Changes     []SyncChange      `json:"changes"`
	Conflicts   []SyncConflict    `json:"conflicts"`
	Unsupported []UnsupportedItem `json:"unsupported"`
	// Error 该 agent 本次同步失败的摘要。仅远端型 agent（RemoteAgent）会把失败
	// 隔离在报告里继续跑其余 agent；文件型 agent 失败仍使整个 Sync 返回错误。
	Error string `json:"error,omitempty"`
}

type Report struct {
	PerAgent []AgentSyncReport `json:"perAgent"`
}

func timeNowUTC() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

// mapResolutions 把 API 层的冲突处置键（"<agentType>:<key>"）映射为适配器键（"<key>"）。
func mapResolutions(agentType string, resolutions map[string]adapters.ConflictResolution) map[string]adapters.ConflictResolution {
	if resolutions == nil {
		return nil
	}
	out := map[string]adapters.ConflictResolution{}
	prefix := agentType + ":"
	for k, v := range resolutions {
		if strings.HasPrefix(k, prefix) {
			out[strings.TrimPrefix(k, prefix)] = v
		}
	}
	return out
}

// Sync 把注册表 + 绑定矩阵落成各 agent 的配置变更。
func Sync(config *store.Config, opts Options, input Input) (Report, error) {
	report := Report{PerAgent: []AgentSyncReport{}}
	agents := opts.Agents
	if agents == nil {
		agents = DefaultAgentRefs("")
	}
	// S0：一次 sync 全程共用一份发布日志；没有 homeDir（部分测试）则不启用
	var journal writeengine.Journal
	if opts.HomeDir != "" {
		journal = writeengine.NewPublicationJournal(opts.HomeDir)
	}
	gatewayEntryWritten := false
	for _, def := range adapters.AgentDefinitions("") {
		src, ok := agents[def.Type]
		if !ok {
			continue
		}
		agentReport, err := syncAgent(def.Type, src.Adapter, config, opts, input, journal)
		if err != nil {
			// 远端型 agent（multica 等）：失败隔离在本 agent 的报告里（CLI 缺失/未登录/
			// 无权限等属常态），不拖垮其余 agent；文件型失败仍视为整个同步失败。
			if ra, ok := src.Adapter.(adapters.RemoteAgent); ok && ra.IsRemote() {
				agentReport = AgentSyncReport{
					AgentType:   def.Type,
					File:        firstCandidate(src.Adapter),
					Changes:     []SyncChange{},
					Conflicts:   []SyncConflict{},
					Unsupported: []UnsupportedItem{},
					Error:       err.Error(),
				}
			} else {
				return Report{}, err
			}
		}
		for _, c := range agentReport.Changes {
			// 全量网关（beaver-gateway）与自定义网关（beaver-gateway-<id>）的 upsert 都算「端点已按新令牌重写」
			if c.Action == "upsert" && (c.Key == store.GatewayKey || strings.HasPrefix(c.Key, "beaver-gateway-")) {
				gatewayEntryWritten = true
			}
		}
		report.PerAgent = append(report.PerAgent, agentReport)
	}
	// M2.4：端点条目已按新 token 重写 → 轮换提醒解除；
	// 或当前没有任何端点配置给任何 Agent（提醒已无对象）→ 一并解除
	anyGatewayBound := len(config.FullGatewayAgents) > 0
	if !anyGatewayBound {
		for _, gw := range config.Gateways {
			if len(gw.AgentTypes) > 0 {
				anyGatewayBound = true
				break
			}
		}
	}
	if !input.DryRun && config.Settings.TokenRotatedAt != nil && (gatewayEntryWritten || !anyGatewayBound) {
		config.Settings.TokenRotatedAt = nil
	}
	return report, nil
}

func syncAgent(
	agentType string,
	adapter adapters.Adapter,
	config *store.Config,
	opts Options,
	input Input,
	journal writeengine.Journal,
) (AgentSyncReport, error) {
	dryRun := input.DryRun
	resolutions := mapResolutions(agentType, input.Resolutions)
	previous := []store.KeyState{}
	if st, ok := config.SyncState[agentType]; ok {
		previous = st.KeyStates
	}

	servers := registry.BoundServers(config, agentType)
	enabled := []*store.ServerDef{}
	for _, s := range servers {
		if s.Enabled {
			enabled = append(enabled, s)
		}
	}
	writes := []adapters.FragmentWrite{}
	unsupported := []UnsupportedItem{}
	// TS keyToServer：direct/bridge 键 → server.id；网关公共键 → undefined
	keyToServer := map[string]*string{}

	// Agent 分发 = 直连：绑定的 MCP Server 一律写完整配置，不再按 gatewayMode 分流。
	// 网关使用是另一件事——由下面「配置到该 Agent 的端点」决定，两者自由组合、互不排斥。
	for _, server := range enabled {
		native := containsTransport(adapter.Transports(), server.Transport)
		httpFamily := server.Transport == store.TransportHTTP || server.Transport == store.TransportSSE
		if native {
			// S4：静态加密的 env/headers 在直连分发时解密（agent 进程需真实读取）
			entry := toRawEntry(server)
			env, err := secretbox.DecryptRecord(entry.Env)
			if err != nil {
				return AgentSyncReport{}, err
			}
			entry.Env = env
			headers, err := secretbox.DecryptRecord(entry.Headers)
			if err != nil {
				return AgentSyncReport{}, err
			}
			entry.Headers = headers
			writes = append(writes, adapters.FragmentWrite{Key: server.ID, Entry: entry})
			id := server.ID
			keyToServer[server.ID] = &id
		} else if httpFamily && opts.StdioBridge != nil {
			// G7：经本地 stdio 桥使用远程 server
			writes = append(writes, adapters.FragmentWrite{
				Key:   server.ID,
				Entry: bridgeEntry(opts.StdioBridge, server.ID, deref(server.URL), derefMap(server.Headers), ""),
			})
			id := server.ID
			keyToServer[server.ID] = &id
		} else {
			reason := fmt.Sprintf("%s 不支持 %s 传输", agentType, server.Transport)
			if httpFamily {
				reason = fmt.Sprintf("%s 直连不支持 %s 传输且反向桥不可用", agentType, server.Transport)
			}
			unsupported = append(unsupported, UnsupportedItem{ServerID: server.ID, Reason: reason})
		}
	}

	// 配置到该 Agent 的聚合端点：全量网关（/mcp）+ 每个勾选了该 Agent 的自定义网关（/gw/<slug>/mcp）。
	// 每个端点在 Agent 配置里是一条 http 条目（键名互不冲突），与上面的直连条目并存。
	type endpoint struct {
		key  string
		path string // 以 / 开头，拼在 base 后面
	}
	endpoints := []endpoint{}
	if slices.Contains(config.FullGatewayAgents, agentType) {
		endpoints = append(endpoints, endpoint{key: store.GatewayKey, path: "/mcp"})
	}
	for _, gw := range config.Gateways {
		if slices.Contains(gw.AgentTypes, agentType) {
			endpoints = append(endpoints, endpoint{key: store.GatewayKeyOf(gw.ID), path: "/gw/" + gw.Slug + "/mcp"})
		}
	}

	withAuth := config.Settings.AuthRequired != nil && *config.Settings.AuthRequired
	base := fmt.Sprintf("http://127.0.0.1:%d", config.Settings.Port)
	if len(endpoints) > 0 {
		if containsTransport(adapter.Transports(), store.TransportHTTP) {
			for _, ep := range endpoints {
				gwEntry := &adapters.RawServerEntry{
					Transport: store.TransportHTTP,
					URL:       ptr(base + ep.path),
				}
				if withAuth {
					gwEntry.Headers = map[string]string{"Authorization": "Bearer " + config.Settings.Token}
				}
				writes = append(writes, adapters.FragmentWrite{Key: ep.key, Entry: gwEntry})
			}
			// 项目更名前的旧公共键：顺手清理，避免在 agent 配置里残留死条目
			writes = append(writes, adapters.FragmentWrite{Key: store.LegacyGatewayKey})
		} else if opts.StdioBridge != nil {
			// G7：Codex 等经 stdio 桥接入聚合端点
			token := ""
			if withAuth {
				token = config.Settings.Token
			}
			for _, ep := range endpoints {
				writes = append(writes, adapters.FragmentWrite{
					Key:   ep.key,
					Entry: bridgeEntry(opts.StdioBridge, ep.key, base+ep.path, nil, token),
				})
			}
			writes = append(writes, adapters.FragmentWrite{Key: store.LegacyGatewayKey}) // 旧键清理
		} else {
			unsupported = append(unsupported, UnsupportedItem{
				ServerID: "gateway",
				Reason:   fmt.Sprintf("%s 原生不支持 http 传输且反向桥不可用，无法接入聚合网关", agentType),
			})
		}
	}
	// 上次写过、这次没有任何端点配给该 Agent → 移除全量网关键与旧键（收敛在下面统一做，这里只需不写）。
	// 自定义网关被删除或取消配置该 Agent 时，其 beaver-gateway-<id> 键同样由下面的收敛移除。

	// 收敛：上次写过、本次不再受管的片段 → 移除
	managedKeys := map[string]struct{}{}
	for _, w := range writes {
		managedKeys[w.Key] = struct{}{}
	}
	for _, ks := range previous {
		if _, managed := managedKeys[ks.Key]; !managed {
			writes = append(writes, adapters.FragmentWrite{Key: ks.Key})
		}
	}

	file := resolveTargetFile(adapter)
	var backupFn func() error
	if !dryRun && opts.BackupsDir != "" {
		backupFn = func() error {
			if _, err := backup.BackupFile(file, agentType, opts.BackupsDir, 10); err != nil {
				return err
			}
			// S0：首次写入前的字节级原始备份（每文件只做一次）
			if _, err := writeengine.FirstWriteBackup(file, opts.BackupsDir); err != nil {
				return err
			}
			return nil
		}
	}

	result, err := adapter.Apply(file, writes, adapters.ApplyOptions{
		Previous:    previous,
		Resolutions: resolutions,
		DryRun:      dryRun,
		Backup:      backupFn,
		Journal:     journal,
	})
	if err != nil {
		return AgentSyncReport{}, err
	}

	if !dryRun {
		config.SyncState[agentType] = store.AgentSyncState{
			AgentType: agentType,
			KeyStates: result.KeyStates,
			UpdatedAt: timeNowUTC(),
		}
	}

	changes := make([]SyncChange, 0, len(result.Changes))
	for _, c := range result.Changes {
		change := SyncChange{Key: c.Key, Action: c.Action}
		if sid, ok := keyToServer[c.Key]; ok {
			change.ServerID = sid
		}
		changes = append(changes, change)
	}
	conflicts := make([]SyncConflict, 0, len(result.Conflicts))
	for _, c := range result.Conflicts {
		conflicts = append(conflicts, SyncConflict{
			Key:           c.Key,
			ExpectedHash:  c.ExpectedHash,
			CurrentHash:   c.CurrentHash,
			Resolution:    c.Resolution,
			ResolutionKey: agentType + ":" + c.Key,
		})
	}

	return AgentSyncReport{
		AgentType:   agentType,
		File:        file,
		Changes:     changes,
		Conflicts:   conflicts,
		Unsupported: unsupported,
	}, nil
}

// resolveTargetFile 候选中第一个存在的文件；都不存在时返回首个候选（写入时新建）。
func resolveTargetFile(adapter adapters.Adapter) string {
	paths := adapter.CandidatePaths()
	for _, p := range paths {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	if len(paths) > 0 {
		return paths[0]
	}
	return ""
}

// firstCandidate 首个候选路径（错误报告里的 File 展示用）。
func firstCandidate(adapter adapters.Adapter) string {
	if paths := adapter.CandidatePaths(); len(paths) > 0 {
		return paths[0]
	}
	return ""
}

func containsTransport(list []store.Transport, t store.Transport) bool {
	for _, x := range list {
		if x == t {
			return true
		}
	}
	return false
}

func derefMap(m *map[string]string) map[string]string {
	if m == nil {
		return nil
	}
	return *m
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func ptr(s string) *string { return &s }

// toRawEntry ServerDef → agent 原生条目（claude-style 形状，经适配器归一化语义）。
func toRawEntry(s *store.ServerDef) *adapters.RawServerEntry {
	entry := &adapters.RawServerEntry{Transport: s.Transport}
	if s.Command != nil {
		entry.Command = s.Command
	}
	if s.Args != nil {
		entry.Args = *s.Args
	}
	entry.Env = derefMap(s.Env)
	if s.Cwd != nil {
		entry.Cwd = s.Cwd
	}
	if s.URL != nil {
		entry.URL = s.URL
	}
	entry.Headers = derefMap(s.Headers)
	return entry
}

// bridgeEntry G7 反向桥条目：command + baseArgs + url + token/headers + --name。
// Authorization 头已由 --token 承载，跳过避免重复。
func bridgeEntry(bridge *StdioBridge, key, url string, headers map[string]string, token string) *adapters.RawServerEntry {
	args := append([]string{}, bridge.BaseArgs...)
	args = append(args, url)
	if token != "" {
		args = append(args, "--token="+token)
	}
	if headers != nil {
		for k, v := range headers {
			if k == "Authorization" || strings.EqualFold(k, "Authorization") {
				continue // token 已带 Authorization
			}
			args = append(args, "--header", fmt.Sprintf("%s=%s", k, v))
		}
	}
	args = append(args, "--name", key)
	return &adapters.RawServerEntry{
		Transport: store.TransportStdio,
		Command:   &bridge.Command,
		Args:      args,
	}
}

// DefaultAgentRefs 构建 agent 引用表（daemon/测试共用）。
func DefaultAgentRefs(baseDir string) map[string]registry.AgentRef {
	refs := map[string]registry.AgentRef{}
	for _, def := range adapters.AgentDefinitions(baseDir) {
		refs[def.Type] = registry.AgentRef{DisplayName: def.DisplayName, Adapter: def.Adapter}
	}
	return refs
}
