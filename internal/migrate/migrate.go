// Package migrate 实现 Beaver 配置的完整导出与跨机导入迁移（.beaver.zip）。
//
// 迁移包打包 MCP Server（Windows 上先用本机 DPAPI 解密、导入目标机后用目标机密钥重加密）、
// 分组与 Agent 绑定、聚合网关端点、Skill 元数据及本地 SKILL.md 目录文件、基础设置；
// 绝不导出本机 syncState 账本、网关访问令牌与滚动历史备份。
package migrate

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/hxgh776/beaver/internal/secretbox"
	"github.com/hxgh776/beaver/internal/store"
)

const (
	SchemaVersion      = 1
	manifestEntryName  = "manifest.json"
	payloadEntryName   = "payload.json"
	encryptedEntryName = "encrypted.bin"
	maxArchiveBytes    = 64 << 20 // 解压总上限 64 MiB，防 zip bomb
)

// Sections 控制导出或导入包含的模块。
type Sections struct {
	Servers           bool `json:"servers"`
	GroupsAndBindings bool `json:"groupsAndBindings"`
	Gateways          bool `json:"gateways"`
	Skills            bool `json:"skills"`
	Settings          bool `json:"settings"`
}

func DefaultSections() Sections {
	return Sections{
		Servers:           true,
		GroupsAndBindings: true,
		Gateways:          true,
		Skills:            true,
		Settings:          true,
	}
}

// Manifest 明文包头：导入前无需解密即可识别来源环境与是否加密。
type Manifest struct {
	SchemaVersion   int          `json:"schemaVersion"`
	AppVersion      string       `json:"appVersion"`
	ExportedAt      string       `json:"exportedAt"`
	SourceOS        string       `json:"sourceOS"`
	SourceArch      string       `json:"sourceArch"`
	Encrypted       bool         `json:"encrypted"`
	IncludesSecrets bool         `json:"includesSecrets"`
	Crypto          cryptoParams `json:"crypto,omitempty"`
	Sections        Sections     `json:"sections"`
}

// PortableSettings 允许跨机迁移的基础设置子集（不含 token / syncState / 本机备份）。
type PortableSettings struct {
	Port            *int                   `json:"port,omitempty"`
	LogLevel        *string                `json:"logLevel,omitempty"`
	Theme           *string                `json:"theme,omitempty"`
	AutoCheckUpdate *bool                  `json:"autoCheckUpdate,omitempty"`
	Multica         *store.MulticaSettings `json:"multica,omitempty"`
}

// Payload 迁移包内的核心配置数据。
type Payload struct {
	Servers           []*store.ServerDef    `json:"servers,omitempty"`
	Groups            []store.ServerGroup   `json:"groups,omitempty"`
	Bindings          []store.AgentBinding  `json:"bindings,omitempty"`
	Gateways          []store.CustomGateway `json:"gateways,omitempty"`
	FullGatewayAgents []string              `json:"fullGatewayAgents,omitempty"`
	Skills            []store.InstalledSkill `json:"skills,omitempty"`
	SkillTargets      []store.SkillTarget   `json:"skillTargets,omitempty"`
	Settings          *PortableSettings     `json:"settings,omitempty"`
}

// ExportOptions 导出选项。
type ExportOptions struct {
	AppVersion     string
	Sections       Sections
	IncludeSecrets bool
	Password       string
	// DecryptRecord 测试可注入桩；nil 时走 secretbox.DecryptRecord。
	DecryptRecord func(map[string]string) (map[string]string, error)
}

// ExportResult 导出产物。
type ExportResult struct {
	Filename string   `json:"filename"`
	Archive  []byte   `json:"-"`
	Size     int      `json:"size"`
	SHA256   string   `json:"sha256"`
	Manifest Manifest `json:"manifest"`
}

// Export 将当前 Beaver 配置与本地 Skill 目录打包为 .beaver.zip。
func Export(cfg *store.Config, skillsDir string, opts ExportOptions) (*ExportResult, error) {
	if cfg == nil {
		return nil, errors.New("配置为空")
	}
	decryptFn := opts.DecryptRecord
	if decryptFn == nil {
		decryptFn = secretbox.DecryptRecord
	}

	payload := Payload{}
	if opts.Sections.Servers {
		payload.Servers = make([]*store.ServerDef, 0, len(cfg.Servers))
		for _, srv := range cfg.Servers {
			cp := cloneServerForExport(srv, opts.IncludeSecrets, decryptFn)
			payload.Servers = append(payload.Servers, cp)
		}
	}
	if opts.Sections.GroupsAndBindings {
		payload.Groups = append([]store.ServerGroup(nil), cfg.Groups...)
		payload.Bindings = append([]store.AgentBinding(nil), cfg.Bindings...)
	}
	if opts.Sections.Gateways {
		payload.Gateways = append([]store.CustomGateway(nil), cfg.Gateways...)
		payload.FullGatewayAgents = append([]string(nil), cfg.FullGatewayAgents...)
	}
	if opts.Sections.Skills {
		payload.Skills = append([]store.InstalledSkill(nil), cfg.Skills...)
		payload.SkillTargets = append([]store.SkillTarget(nil), cfg.SkillTargets...)
	}
	if opts.Sections.Settings {
		port := cfg.Settings.Port
		logLevel := cfg.Settings.LogLevel
		ps := &PortableSettings{
			Port:            &port,
			LogLevel:        &logLevel,
			Theme:           cloneStrPtr(cfg.Settings.Theme),
			AutoCheckUpdate: cloneBoolPtr(cfg.Settings.AutoCheckUpdate),
		}
		if cfg.Settings.Multica != nil {
			m := *cfg.Settings.Multica
			ps.Multica = &m
		}
		payload.Settings = ps
	}

	now := time.Now().UTC()
	manifest := Manifest{
		SchemaVersion:   SchemaVersion,
		AppVersion:      opts.AppVersion,
		ExportedAt:      now.Format(time.RFC3339),
		SourceOS:        runtime.GOOS,
		SourceArch:      runtime.GOARCH,
		Encrypted:       opts.Password != "",
		IncludesSecrets: opts.IncludeSecrets,
		Sections:        opts.Sections,
	}

	innerBytes, err := buildContentZip(payload, skillsDir, opts.Sections.Skills)
	if err != nil {
		return nil, err
	}

	var outerBuf bytes.Buffer
	zw := zip.NewWriter(&outerBuf)

	if opts.Password != "" {
		sealed, cp, err := encryptBytes(innerBytes, opts.Password)
		if err != nil {
			return nil, err
		}
		manifest.Crypto = cp
		if err := writeZipJSON(zw, manifestEntryName, manifest); err != nil {
			return nil, err
		}
		fw, err := zw.Create(encryptedEntryName)
		if err != nil {
			return nil, err
		}
		if _, err := fw.Write(sealed); err != nil {
			return nil, err
		}
	} else {
		if err := writeZipJSON(zw, manifestEntryName, manifest); err != nil {
			return nil, err
		}
		// 明文模式把内部 zip 的条目直接展开到外层，便于用户查看/调试
		ir, err := zip.NewReader(bytes.NewReader(innerBytes), int64(len(innerBytes)))
		if err != nil {
			return nil, err
		}
		for _, f := range ir.File {
			if err := copyZipEntry(zw, f); err != nil {
				return nil, err
			}
		}
	}

	if err := zw.Close(); err != nil {
		return nil, err
	}
	archive := outerBuf.Bytes()
	sum := sha256.Sum256(archive)
	filename := fmt.Sprintf("beaver-config-%s.beaver.zip", now.Local().Format("20060102"))
	return &ExportResult{
		Filename: filename,
		Archive:  archive,
		Size:     len(archive),
		SHA256:   hex.EncodeToString(sum[:]),
		Manifest: manifest,
	}, nil
}

func buildContentZip(payload Payload, skillsDir string, includeSkills bool) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	if err := writeZipJSON(zw, payloadEntryName, payload); err != nil {
		return nil, err
	}
	if includeSkills && skillsDir != "" && len(payload.Skills) > 0 {
		seenDir := map[string]struct{}{}
		for _, sk := range payload.Skills {
			dirName := strings.TrimSpace(sk.Directory)
			if dirName == "" || strings.ContainsAny(dirName, `/\`) || dirName == "." || dirName == ".." {
				continue
			}
			if _, dup := seenDir[dirName]; dup {
				continue
			}
			seenDir[dirName] = struct{}{}
			absDir := filepath.Join(skillsDir, dirName)
			st, err := os.Stat(absDir)
			if err != nil || !st.IsDir() {
				continue
			}
			err = filepath.WalkDir(absDir, func(p string, d fs.DirEntry, werr error) error {
				if werr != nil {
					return nil
				}
				if d.Type()&os.ModeSymlink != 0 {
					return nil
				}
				if d.IsDir() {
					return nil
				}
				rel, err := filepath.Rel(absDir, p)
				if err != nil {
					return nil
				}
				entryPath := path.Join("skills", dirName, filepath.ToSlash(rel))
				data, err := os.ReadFile(p)
				if err != nil {
					return err
				}
				fw, err := zw.Create(entryPath)
				if err != nil {
					return err
				}
				_, err = fw.Write(data)
				return err
			})
			if err != nil {
				return nil, fmt.Errorf("打包 Skill %s 失败: %w", dirName, err)
			}
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// SectionDiff 单个模块的新增/同名差异计数。
type SectionDiff struct {
	Total    int `json:"total"`
	Added    int `json:"added"`
	Conflict int `json:"conflict"`
}

// MissingAgentWarning 迁移包中引用但本机未安装的 Agent。
type MissingAgentWarning struct {
	AgentType   string `json:"agentType"`
	DisplayName string `json:"displayName"`
}

// ForeignPathWarning 迁移包中含旧机绝对路径且在本机不存在的 MCP Server。
type ForeignPathWarning struct {
	ServerID   string `json:"serverId"`
	ServerName string `json:"serverName"`
	Path       string `json:"path"`
}

// PreviewReport 导入前预检报告。
type PreviewReport struct {
	NeedsPassword bool     `json:"needsPassword"`
	Manifest      Manifest `json:"manifest"`
	Servers       SectionDiff `json:"servers"`
	Groups        SectionDiff `json:"groups"`
	BindingsCount int         `json:"bindingsCount"`
	Gateways      SectionDiff `json:"gateways"`
	FullGwAgents  int         `json:"fullGatewayAgentsCount"`
	Skills        SectionDiff `json:"skills"`
	SkillFiles    int         `json:"skillFilesCount"`
	Settings      *PortableSettings `json:"settings,omitempty"`
	MissingAgents []MissingAgentWarning `json:"missingAgents"`
	ForeignPaths  []ForeignPathWarning  `json:"foreignPaths"`
}

type unpackedArchive struct {
	manifest   Manifest
	payload    Payload
	skillFiles map[string][]byte // entryPath ("skills/<dir>/...") -> content
}

func unpackArchive(archive []byte, password string) (*unpackedArchive, bool, error) {
	if len(archive) == 0 {
		return nil, false, errors.New("配置包为空")
	}
	zr, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		return nil, false, fmt.Errorf("不是合法的 .beaver.zip 配置包: %w", err)
	}
	manifestBytes, ok, err := readZipEntry(zr, manifestEntryName, 1<<20)
	if err != nil {
		return nil, false, err
	}
	if !ok {
		return nil, false, errors.New("配置包缺少 manifest.json")
	}
	var manifest Manifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return nil, false, fmt.Errorf("解析 manifest.json 失败: %w", err)
	}
	if manifest.SchemaVersion != SchemaVersion {
		return nil, false, fmt.Errorf("不支持的配置包格式版本: %d", manifest.SchemaVersion)
	}
	if manifest.Encrypted {
		if password == "" {
			return &unpackedArchive{manifest: manifest}, true, nil
		}
		encBytes, ok, err := readZipEntry(zr, encryptedEntryName, maxArchiveBytes)
		if err != nil {
			return nil, false, err
		}
		if !ok {
			return nil, false, errors.New("加密配置包缺少 encrypted.bin")
		}
		innerZip, err := decryptBytes(encBytes, password, manifest.Crypto)
		if err != nil {
			return nil, false, err
		}
		zr, err = zip.NewReader(bytes.NewReader(innerZip), int64(len(innerZip)))
		if err != nil {
			return nil, false, ErrWrongPassword
		}
	}

	payloadBytes, ok, err := readZipEntry(zr, payloadEntryName, 16<<20)
	if err != nil {
		return nil, false, err
	}
	if !ok {
		return nil, false, errors.New("配置包缺少 payload.json")
	}
	var payload Payload
	if err := json.Unmarshal(payloadBytes, &payload); err != nil {
		return nil, false, fmt.Errorf("解析 payload.json 失败: %w", err)
	}

	files := map[string][]byte{}
	var totalBytes int64
	for _, f := range zr.File {
		if f.FileInfo().IsDir() || !strings.HasPrefix(f.Name, "skills/") {
			continue
		}
		clean := path.Clean(f.Name)
		if !strings.HasPrefix(clean, "skills/") || strings.Contains(clean, "..") {
			return nil, false, fmt.Errorf("检测到非法归档路径: %s", f.Name)
		}
		rc, err := f.Open()
		if err != nil {
			return nil, false, err
		}
		data, err := io.ReadAll(io.LimitReader(rc, maxArchiveBytes-totalBytes+1))
		_ = rc.Close()
		if err != nil {
			return nil, false, err
		}
		totalBytes += int64(len(data))
		if totalBytes > maxArchiveBytes {
			return nil, false, errors.New("配置包解压后超出大小上限（64 MB）")
		}
		files[clean] = data
	}

	return &unpackedArchive{
		manifest:   manifest,
		payload:    payload,
		skillFiles: files,
	}, false, nil
}

// Preview 读取配置包并与本机现状比对，返回差异与跨机提醒。
func Preview(archive []byte, password string, cur *store.Config, agentNames map[string]string, installedAgents map[string]bool) (*PreviewReport, error) {
	u, needsPwd, err := unpackArchive(archive, password)
	if err != nil {
		return nil, err
	}
	if needsPwd {
		return &PreviewReport{
			NeedsPassword: true,
			Manifest:      u.manifest,
			MissingAgents: []MissingAgentWarning{},
			ForeignPaths:  []ForeignPathWarning{},
		}, nil
	}

	rep := &PreviewReport{
		NeedsPassword: false,
		Manifest:      u.manifest,
		BindingsCount: len(u.payload.Bindings),
		FullGwAgents:  len(u.payload.FullGatewayAgents),
		SkillFiles:    len(u.skillFiles),
		Settings:      u.payload.Settings,
		MissingAgents: []MissingAgentWarning{},
		ForeignPaths:  []ForeignPathWarning{},
	}

	curServers := map[string]struct{}{}
	curGroups := map[string]struct{}{}
	curGateways := map[string]struct{}{}
	curSkills := map[string]struct{}{}
	if cur != nil {
		for _, s := range cur.Servers {
			curServers[s.ID] = struct{}{}
		}
		for _, g := range cur.Groups {
			curGroups[g.ID] = struct{}{}
		}
		for _, gw := range cur.Gateways {
			curGateways[gw.ID] = struct{}{}
		}
		for _, sk := range cur.Skills {
			curSkills[sk.ID] = struct{}{}
		}
	}

	rep.Servers.Total = len(u.payload.Servers)
	for _, s := range u.payload.Servers {
		if _, ok := curServers[s.ID]; ok {
			rep.Servers.Conflict++
		} else {
			rep.Servers.Added++
		}
		// 检测可能失效的旧机绝对路径
		if p := detectForeignPath(s); p != "" {
			rep.ForeignPaths = append(rep.ForeignPaths, ForeignPathWarning{
				ServerID:   s.ID,
				ServerName: s.Name,
				Path:       p,
			})
		}
	}

	rep.Groups.Total = len(u.payload.Groups)
	for _, g := range u.payload.Groups {
		if _, ok := curGroups[g.ID]; ok {
			rep.Groups.Conflict++
		} else {
			rep.Groups.Added++
		}
	}

	rep.Gateways.Total = len(u.payload.Gateways)
	for _, gw := range u.payload.Gateways {
		if _, ok := curGateways[gw.ID]; ok {
			rep.Gateways.Conflict++
		} else {
			rep.Gateways.Added++
		}
	}

	rep.Skills.Total = len(u.payload.Skills)
	for _, sk := range u.payload.Skills {
		if _, ok := curSkills[sk.ID]; ok {
			rep.Skills.Conflict++
		} else {
			rep.Skills.Added++
		}
	}

	// 汇总所有引用的 Agent，挑出本机未安装的项
	referencedAgents := map[string]struct{}{}
	for _, b := range u.payload.Bindings {
		referencedAgents[b.AgentType] = struct{}{}
	}
	for _, g := range u.payload.Groups {
		for _, at := range g.AgentTypes {
			referencedAgents[at] = struct{}{}
		}
	}
	for _, gw := range u.payload.Gateways {
		for _, at := range gw.AgentTypes {
			referencedAgents[at] = struct{}{}
		}
	}
	for _, at := range u.payload.FullGatewayAgents {
		referencedAgents[at] = struct{}{}
	}
	for _, st := range u.payload.SkillTargets {
		if st.Enabled {
			referencedAgents[st.AgentType] = struct{}{}
		}
	}
	missingKeys := make([]string, 0)
	for at := range referencedAgents {
		if !installedAgents[at] {
			missingKeys = append(missingKeys, at)
		}
	}
	sort.Strings(missingKeys)
	for _, at := range missingKeys {
		name := agentNames[at]
		if name == "" {
			name = at
		}
		rep.MissingAgents = append(rep.MissingAgents, MissingAgentWarning{AgentType: at, DisplayName: name})
	}

	return rep, nil
}

// ImportOptions 导入选项。
type ImportOptions struct {
	Password string
	Sections Sections
	Strategy string // "merge" | "overwrite"
	// EncryptRecord 测试可注入桩；nil 时走 secretbox.EncryptRecord。
	EncryptRecord func(map[string]string) (map[string]string, error)
}

// ImportReport 导入结果汇总。
type ImportReport struct {
	ServersAdded     int      `json:"serversAdded"`
	ServersUpdated   int      `json:"serversUpdated"`
	GroupsAdded      int      `json:"groupsAdded"`
	GroupsUpdated    int      `json:"groupsUpdated"`
	BindingsAdded    int      `json:"bindingsAdded"`
	GatewaysAdded    int      `json:"gatewaysAdded"`
	GatewaysUpdated  int      `json:"gatewaysUpdated"`
	SkillsAdded      int      `json:"skillsAdded"`
	SkillsUpdated    int      `json:"skillsUpdated"`
	SettingsApplied  bool     `json:"settingsApplied"`
	ImportedSkillIDs []string `json:"importedSkillIds"`
}

// Import 将迁移包合入目标机配置并解压本地 Skill 文件（调用方负责落盘保存与可选同步）。
func Import(archive []byte, opts ImportOptions, cur *store.Config, skillsDir string) (*ImportReport, error) {
	if cur == nil {
		return nil, errors.New("目标配置为空")
	}
	strategy := opts.Strategy
	if strategy == "" {
		strategy = "merge"
	}
	if strategy != "merge" && strategy != "overwrite" {
		return nil, fmt.Errorf("不支持的冲突策略: %s", strategy)
	}
	encryptFn := opts.EncryptRecord
	if encryptFn == nil {
		encryptFn = secretbox.EncryptRecord
	}

	u, needsPwd, err := unpackArchive(archive, opts.Password)
	if err != nil {
		return nil, err
	}
	if needsPwd {
		return nil, ErrWrongPassword
	}

	rep := &ImportReport{ImportedSkillIDs: []string{}}

	// 1. MCP Server
	if opts.Sections.Servers {
		idxByID := map[string]int{}
		for i, s := range cur.Servers {
			idxByID[s.ID] = i
		}
		for _, in := range u.payload.Servers {
			if in == nil || in.ID == "" || in.Name == "" {
				continue
			}
			prepared, err := cloneServerForImport(in, encryptFn)
			if err != nil {
				return nil, fmt.Errorf("加密 MCP Server %s 凭据失败: %w", in.Name, err)
			}
			if idx, exists := idxByID[prepared.ID]; exists {
				if strategy == "overwrite" {
					cur.Servers[idx] = prepared
					rep.ServersUpdated++
				}
			} else {
				idxByID[prepared.ID] = len(cur.Servers)
				cur.Servers = append(cur.Servers, prepared)
				rep.ServersAdded++
			}
		}
	}

	// 2. 分组与 Agent 分发绑定
	if opts.Sections.GroupsAndBindings {
		grpIdx := map[string]int{}
		for i, g := range cur.Groups {
			grpIdx[g.ID] = i
		}
		for _, g := range u.payload.Groups {
			if g.ID == "" {
				continue
			}
			if idx, exists := grpIdx[g.ID]; exists {
				if strategy == "overwrite" {
					cur.Groups[idx] = g
					rep.GroupsUpdated++
				}
			} else {
				grpIdx[g.ID] = len(cur.Groups)
				cur.Groups = append(cur.Groups, g)
				rep.GroupsAdded++
			}
		}
		bindSeen := map[string]struct{}{}
		for _, b := range cur.Bindings {
			bindSeen[b.ServerID+"\x00"+b.AgentType] = struct{}{}
		}
		for _, b := range u.payload.Bindings {
			if b.ServerID == "" || !store.IsValidAgentType(b.AgentType) {
				continue
			}
			key := b.ServerID + "\x00" + b.AgentType
			if _, exists := bindSeen[key]; !exists {
				bindSeen[key] = struct{}{}
				cur.Bindings = append(cur.Bindings, b)
				rep.BindingsAdded++
			}
		}
	}

	// 3. 聚合网关端点
	if opts.Sections.Gateways {
		gwIdx := map[string]int{}
		slugSet := map[string]string{} // slug -> id
		for i, gw := range cur.Gateways {
			gwIdx[gw.ID] = i
			slugSet[gw.Slug] = gw.ID
		}
		for _, gw := range u.payload.Gateways {
			if gw.ID == "" || gw.Slug == "" {
				continue
			}
			if idx, exists := gwIdx[gw.ID]; exists {
				if strategy == "overwrite" {
					cur.Gateways[idx] = gw
					rep.GatewaysUpdated++
				}
			} else if existingID, slugDup := slugSet[gw.Slug]; slugDup {
				if strategy == "overwrite" {
					if idx2, ok := gwIdx[existingID]; ok {
						cur.Gateways[idx2] = gw
						rep.GatewaysUpdated++
					}
				}
			} else {
				gwIdx[gw.ID] = len(cur.Gateways)
				slugSet[gw.Slug] = gw.ID
				cur.Gateways = append(cur.Gateways, gw)
				rep.GatewaysAdded++
			}
		}
		// 全量网关绑定的 Agent：merge 取并集，overwrite 替换为导入值（若导入非空）
		if strategy == "overwrite" && u.payload.FullGatewayAgents != nil {
			cur.FullGatewayAgents = filterValidAgents(u.payload.FullGatewayAgents)
		} else {
			cur.FullGatewayAgents = unionAgents(cur.FullGatewayAgents, u.payload.FullGatewayAgents)
		}
	}

	// 4. Skill 与本地文件
	if opts.Sections.Skills {
		skIdx := map[string]int{}
		for i, sk := range cur.Skills {
			skIdx[sk.ID] = i
		}
		for _, sk := range u.payload.Skills {
			if sk.ID == "" || sk.Directory == "" {
				continue
			}
			// 跨机迁入的文件均归属新机 SSOT，清掉旧机纳管标记避免守卫误判
			sk.AdoptedFrom = nil
			idx, exists := skIdx[sk.ID]
			if exists && strategy == "merge" {
				continue
			}
			if skillsDir != "" {
				if err := extractSkillDirFiles(u.skillFiles, sk.Directory, skillsDir); err != nil {
					return nil, fmt.Errorf("恢复 Skill %s 文件失败: %w", sk.Name, err)
				}
			}
			if exists {
				cur.Skills[idx] = sk
				rep.SkillsUpdated++
			} else {
				skIdx[sk.ID] = len(cur.Skills)
				cur.Skills = append(cur.Skills, sk)
				rep.SkillsAdded++
			}
			rep.ImportedSkillIDs = append(rep.ImportedSkillIDs, sk.ID)
		}

		// 合并 SkillTarget
		targetIdx := map[string]int{}
		for i, t := range cur.SkillTargets {
			targetIdx[t.SkillID+"\x00"+t.AgentType] = i
		}
		for _, t := range u.payload.SkillTargets {
			if t.SkillID == "" || !store.IsValidAgentType(t.AgentType) {
				continue
			}
			key := t.SkillID + "\x00" + t.AgentType
			if idx, exists := targetIdx[key]; exists {
				if strategy == "overwrite" {
					cur.SkillTargets[idx] = t
				}
			} else {
				targetIdx[key] = len(cur.SkillTargets)
				cur.SkillTargets = append(cur.SkillTargets, t)
			}
		}
	}

	// 5. 基础设置（绝不覆盖目标机 token 与 syncState）
	if opts.Sections.Settings && u.payload.Settings != nil {
		ps := u.payload.Settings
		if ps.Port != nil && *ps.Port >= 1 && *ps.Port <= 65535 {
			cur.Settings.Port = *ps.Port
		}
		if ps.LogLevel != nil {
			switch *ps.LogLevel {
			case "debug", "info", "warn", "error":
				cur.Settings.LogLevel = *ps.LogLevel
			}
		}
		if ps.Theme != nil && store.IsValidTheme(*ps.Theme) {
			t := *ps.Theme
			cur.Settings.Theme = &t
		}
		if ps.AutoCheckUpdate != nil {
			b := *ps.AutoCheckUpdate
			cur.Settings.AutoCheckUpdate = &b
		}
		if ps.Multica != nil {
			m := *ps.Multica
			cur.Settings.Multica = &m
		}
		rep.SettingsApplied = true
	}

	return rep, nil
}

// —— 辅助函数 —— //

func extractSkillDirFiles(all map[string][]byte, dirName, skillsDir string) error {
	if strings.ContainsAny(dirName, `/\`) || dirName == "." || dirName == ".." {
		return fmt.Errorf("非法 Skill 目录名: %s", dirName)
	}
	prefix := "skills/" + dirName + "/"
	hasAny := false
	for k := range all {
		if strings.HasPrefix(k, prefix) {
			hasAny = true
			break
		}
	}
	if !hasAny {
		return nil
	}
	targetRoot := filepath.Join(skillsDir, dirName)
	if err := os.MkdirAll(targetRoot, 0o755); err != nil {
		return err
	}
	absRoot, err := filepath.Abs(targetRoot)
	if err != nil {
		return err
	}
	for entryPath, data := range all {
		if !strings.HasPrefix(entryPath, prefix) {
			continue
		}
		rel := strings.TrimPrefix(entryPath, prefix)
		dst := filepath.Join(targetRoot, filepath.FromSlash(rel))
		absDst, err := filepath.Abs(dst)
		if err != nil {
			return err
		}
		// 严格防 ZipSlip 路径穿越
		if !strings.HasPrefix(absDst, absRoot+string(filepath.Separator)) && absDst != absRoot {
			return fmt.Errorf("路径越界: %s", entryPath)
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(dst, data, 0o644); err != nil {
			return err
		}
	}
	return nil
}

func cloneServerForExport(src *store.ServerDef, includeSecrets bool, decryptFn func(map[string]string) (map[string]string, error)) *store.ServerDef {
	cp := *src
	if src.Args != nil {
		a := append([]string(nil), *src.Args...)
		cp.Args = &a
	}
	if src.ToolOverrides != nil {
		m := make(map[string]store.ToolOverride, len(*src.ToolOverrides))
		for k, v := range *src.ToolOverrides {
			m[k] = v
		}
		cp.ToolOverrides = &m
	}
	if includeSecrets {
		if src.Env != nil {
			if dec, err := decryptFn(*src.Env); err == nil {
				cp.Env = &dec
			} else {
				m := copyStrMap(*src.Env)
				cp.Env = &m
			}
		}
		if src.Headers != nil {
			if dec, err := decryptFn(*src.Headers); err == nil {
				cp.Headers = &dec
			} else {
				m := copyStrMap(*src.Headers)
				cp.Headers = &m
			}
		}
	} else {
		cp.Env = nil
		cp.Headers = nil
		if src.URL != nil {
			sanitized := stripURLSecrets(*src.URL)
			cp.URL = &sanitized
		}
	}
	return &cp
}

func cloneServerForImport(src *store.ServerDef, encryptFn func(map[string]string) (map[string]string, error)) (*store.ServerDef, error) {
	cp := *src
	if src.Args != nil {
		a := append([]string(nil), *src.Args...)
		cp.Args = &a
	}
	if src.Env != nil {
		enc, err := encryptFn(*src.Env)
		if err != nil {
			return nil, err
		}
		cp.Env = &enc
	}
	if src.Headers != nil {
		enc, err := encryptFn(*src.Headers)
		if err != nil {
			return nil, err
		}
		cp.Headers = &enc
	}
	return &cp, nil
}

var sensitiveQueryKeys = map[string]struct{}{
	"token": {}, "usertoken": {}, "apikey": {}, "api_key": {}, "key": {},
	"secret": {}, "password": {}, "passwd": {}, "auth": {}, "access_token": {},
	"client_secret": {}, "bearer": {},
}

func stripURLSecrets(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.RawQuery == "" {
		return raw
	}
	q := u.Query()
	changed := false
	for k := range q {
		if _, bad := sensitiveQueryKeys[strings.ToLower(k)]; bad {
			q.Del(k)
			changed = true
		}
	}
	if !changed {
		return raw
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// detectForeignPath 检查 ServerDef 的 cwd 或 args 中是否存在本机缺失的绝对路径。
func detectForeignPath(s *store.ServerDef) string {
	candidates := []string{}
	if s.Cwd != nil && *s.Cwd != "" {
		candidates = append(candidates, *s.Cwd)
	}
	if s.Args != nil {
		for _, a := range *s.Args {
			if looksLikeAbsolutePath(a) {
				candidates = append(candidates, a)
			}
		}
	}
	for _, p := range candidates {
		if _, err := os.Stat(p); err != nil {
			return p
		}
	}
	return ""
}

func looksLikeAbsolutePath(s string) bool {
	if len(s) < 3 {
		return false
	}
	// Windows 盘符路径 C:\... 或 C:/...
	if ((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z')) && s[1] == ':' && (s[2] == '\\' || s[2] == '/') {
		return true
	}
	// Unix 常见家目录/挂载路径（避开 /mcp 或短参数 flag）
	for _, pref := range []string{"/Users/", "/home/", "/opt/", "/usr/local/", "/var/"} {
		if strings.HasPrefix(s, pref) {
			return true
		}
	}
	return false
}

func writeZipJSON(zw *zip.Writer, name string, v any) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return err
	}
	fw, err := zw.Create(name)
	if err != nil {
		return err
	}
	_, err = fw.Write(buf.Bytes())
	return err
}

func copyZipEntry(zw *zip.Writer, src *zip.File) error {
	rc, err := src.Open()
	if err != nil {
		return err
	}
	defer rc.Close()
	fw, err := zw.Create(src.Name)
	if err != nil {
		return err
	}
	_, err = io.Copy(fw, rc)
	return err
}

func readZipEntry(zr *zip.Reader, name string, limit int64) ([]byte, bool, error) {
	for _, f := range zr.File {
		if f.Name == name {
			rc, err := f.Open()
			if err != nil {
				return nil, true, err
			}
			defer rc.Close()
			data, err := io.ReadAll(io.LimitReader(rc, limit+1))
			if err != nil {
				return nil, true, err
			}
			if int64(len(data)) > limit {
				return nil, true, fmt.Errorf("归档条目 %s 超出大小限制", name)
			}
			return data, true, nil
		}
	}
	return nil, false, nil
}

func filterValidAgents(list []string) []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, len(list))
	for _, a := range list {
		if !store.IsValidAgentType(a) {
			continue
		}
		if _, dup := seen[a]; dup {
			continue
		}
		seen[a] = struct{}{}
		out = append(out, a)
	}
	return out
}

func unionAgents(a, b []string) []string {
	return filterValidAgents(append(append([]string(nil), a...), b...))
}

func copyStrMap(m map[string]string) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func cloneStrPtr(p *string) *string {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func cloneBoolPtr(p *bool) *bool {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}
