package skills

// 搜索源扩展（2026-11-30 评审定稿）：skills.sh 之外增加 clawhub 与 GitHub 仓库搜索。
// 三源结果统一映射为 SearchRow（repo / skillId / branch 可直接喂给 InstallFromRepo）。

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/hxgh776/beaver/internal/store"
)

const (
	clawhubBaseURL  = "https://clawhub.ai"
	githubSearchURL = "https://api.github.com/search/repositories"
)

// SearchClawHub clawhub（clawhub.ai）搜索：结果映射为 slug + ownerHandle，
// 安装走 InstallFromClawHub（/api/download 返回根目录带 SKILL.md 的 zip）。
func SearchClawHub(ctx context.Context, q string, limit int) (SearchResult, error) {
	target := clawhubBaseURL + "/api/search?q=" + url.QueryEscape(q)
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, target, nil)
	if err != nil {
		return SearchResult{}, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return SearchResult{}, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return SearchResult{}, fmt.Errorf("clawhub 搜索失败: HTTP %d", res.StatusCode)
	}
	var raw struct {
		Results []struct {
			CanonicalURL string   `json:"canonicalUrl"`
			DisplayName  *string  `json:"displayName"`
			Downloads    *float64 `json:"downloads"`
			Install      *struct {
				Reference string `json:"reference"`
			} `json:"install"`
		} `json:"results"`
	}
	if err := json.NewDecoder(res.Body).Decode(&raw); err != nil {
		return SearchResult{}, err
	}
	skills := []SearchRow{}
	for _, r := range raw.Results {
		if len(r.CanonicalURL) == 0 {
			continue
		}
		// canonical 形如 /owner/skills/skill → 中段是展示来源路径，末段是 slug
		seg := strings.Split(strings.Trim(r.CanonicalURL, "/"), "/")
		if len(seg) < 2 {
			continue
		}
		slug := seg[len(seg)-1]
		owner := ""
		if r.Install != nil {
			// install.reference 形如 owner/slug —— owner 即下载端点的归属参数
			if i := strings.Index(r.Install.Reference, "/"); i > 0 {
				owner = r.Install.Reference[:i]
			}
		}
		repo := strings.Join(seg[:len(seg)-1], "/")
		name := ""
		if r.DisplayName != nil {
			name = *r.DisplayName
		}
		installs := 0.0
		if r.Downloads != nil {
			installs = *r.Downloads
		}
		skills = append(skills, SearchRow{
			SkillID:  slug,
			Name:     name,
			Installs: installs,
			Repo:     repo,
			Owner:    owner,
		})
		if len(skills) >= limit {
			break
		}
	}
	return SearchResult{Query: q, Count: float64(len(skills)), Skills: skills}, nil
}

// InstallFromClawHub 下载 clawhub 端点的技能 zip（根目录含 SKILL.md）并走本地 zip 收编；
// 下载来源（slug/owner）落在 Skill 上，供「更新」按同源重新下载。
func (s *Service) InstallFromClawHub(ctx context.Context, slug, ownerHandle string, enableFor []string) (store.InstalledSkill, error) {
	target := clawhubBaseURL + "/api/download?slug=" + url.QueryEscape(slug)
	if ownerHandle != "" {
		target += "&ownerHandle=" + url.QueryEscape(ownerHandle)
	}
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, target, nil)
	if err != nil {
		return store.InstalledSkill{}, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return store.InstalledSkill{}, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return store.InstalledSkill{}, fmt.Errorf("clawhub 下载失败: HTTP %d", res.StatusCode)
	}
	zip, err := io.ReadAll(res.Body)
	if err != nil {
		return store.InstalledSkill{}, err
	}
	tmp, err := os.MkdirTemp("", "beaver-clawhub-")
	if err != nil {
		return store.InstalledSkill{}, err
	}
	defer os.RemoveAll(tmp)
	if err := ExtractZip(zip, tmp); err != nil {
		return store.InstalledSkill{}, err
	}
	rootName := singleRootDir(tmp)
	root := tmp
	if rootName != "" {
		root = filepath.Join(tmp, rootName)
	}
	scanned, err := ScanSkillDirs(root)
	if err != nil {
		return store.InstalledSkill{}, err
	}
	sourceDir := ResolveSkillSourceDir(root, scanned, slug)
	if sourceDir == "" {
		return store.InstalledSkill{}, inputErrf("clawhub 技能包中未找到包含 SKILL.md 的目录")
	}
	slugPtr, ownerPtr := slug, ownerHandle
	return s.admit(admitInput{
		Source:        "local",
		DirectoryHint: slug,
		SourceDir:     sourceDir,
		EnableFor:     enableFor,
		ClawHubSlug:   &slugPtr,
		ClawHubOwner:  &ownerPtr,
	})
}

// SearchGitHubSkills GitHub 仓库搜索：搜 name/description 含关键词的仓库，
// 安装走既有的整仓 / 单技能安装路径（SKILL.md 是唯一准入条件）。
func SearchGitHubSkills(ctx context.Context, q string, limit int) (SearchResult, error) {
	target := githubSearchURL + "?q=" + url.QueryEscape(q+" skill in:name,description") + "&per_page=" + fmt.Sprint(limit)
	cctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, target, nil)
	if err != nil {
		return SearchResult{}, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return SearchResult{}, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return SearchResult{}, fmt.Errorf("GitHub 搜索失败: HTTP %d", res.StatusCode)
	}
	var raw struct {
		Items []struct {
			FullName      string  `json:"full_name"`
			Name          string  `json:"name"`
			Description   *string `json:"description"`
			Stargazers    int     `json:"stargazers_count"`
			DefaultBranch string  `json:"default_branch"`
		} `json:"items"`
	}
	if err := json.NewDecoder(res.Body).Decode(&raw); err != nil {
		return SearchResult{}, err
	}
	skills := []SearchRow{}
	for _, it := range raw.Items {
		branch := it.DefaultBranch
		if branch == "" {
			branch = "main"
		}
		skills = append(skills, SearchRow{
			SkillID:  it.Name,
			Name:     it.Name,
			Installs: float64(it.Stargazers),
			Repo:     it.FullName,
			Branch:   branch,
		})
		if len(skills) >= limit {
			break
		}
	}
	return SearchResult{Query: q, Count: float64(len(skills)), Skills: skills}, nil
}

// Create 手动创建：从空白 SKILL.md 起步（frontmatter + 标题占位），走同一套收编机制入 SSOT。
func (s *Service) Create(name, description string, enableFor []string) (store.InstalledSkill, error) {
	dirName := SanitizeInstallName(name)
	if dirName == "" {
		return store.InstalledSkill{}, inputErrf("名称只能包含字母、数字、连字符与下划线")
	}
	// 重名检查：同目录名已存在时直接报错（收编语义是刷新，不适合手动创建）
	for _, row := range s.opts.GetConfig().Skills {
		if row.Directory == dirName {
			return store.InstalledSkill{}, inputErrf("已存在同名 skill：%s", dirName)
		}
	}
	desc := strings.TrimSpace(description)
	if desc == "" {
		desc = "（补充这个 skill 的用途说明）"
	}
	tmp, err := os.MkdirTemp("", "beaver-skillnew-")
	if err != nil {
		return store.InstalledSkill{}, err
	}
	defer os.RemoveAll(tmp)
	sourceDir := filepath.Join(tmp, dirName)
	if err := os.MkdirAll(sourceDir, 0o755); err != nil {
		return store.InstalledSkill{}, err
	}
	md := "---\nname: " + dirName + "\ndescription: " + desc + "\n---\n\n# " + name + "\n\n（从空白 SKILL.md 开始写。）\n"
	if err := os.WriteFile(filepath.Join(sourceDir, skillMD), []byte(md), 0o644); err != nil {
		return store.InstalledSkill{}, err
	}
	return s.admit(admitInput{
		Source:        "local",
		DirectoryHint: dirName,
		SourceDir:     sourceDir,
		EnableFor:     enableFor,
	})
}
