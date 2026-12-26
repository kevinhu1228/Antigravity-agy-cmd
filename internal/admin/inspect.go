package admin

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"

	assets "github.com/zou172866/Antigravity-agy-cmd"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
)

func normalizeLF(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "\r\n", "\n"), "\r", "\n")
}

func sameBytes(a, b []byte) bool {
	if bytes.Equal(a, b) {
		return true
	}
	if bytes.IndexByte(a, 0) >= 0 || bytes.IndexByte(b, 0) >= 0 {
		return false
	}
	text := func(v []byte) string { return normalizeLF(strings.TrimPrefix(string(v), "\ufeff")) }
	return text(a) == text(b)
}

func syncedRule(path, body string) bool {
	data, err := os.ReadFile(path)
	return err == nil && sameBytes(data, []byte(body))
}

type statusResult struct {
	OK         bool               `json:"ok"`
	Installed  bool               `json:"installed"`
	Mode       any                `json:"mode"`
	Enabled    bool               `json:"enabled"`
	RuleSynced *bool              `json:"ruleSynced,omitempty"`
	PluginDir  string             `json:"pluginDir,omitempty"`
	RulePath   string             `json:"rulePath,omitempty"`
	Issues     []string           `json:"issues"`
	Settings   *settings.Settings `json:"settings,omitempty"`
}

func (c *cli) inspect(mode string) int {
	check := c.action == "--sync-check"
	switch mode {
	case "plugin":
		return c.inspectPlugin(check)
	case "standalone":
		synced := syncedRule(c.standaloneRule, frontmatter+assets.Rules)
		issues := []string{}
		if !synced {
			desc := "独立规则存在漂移："
			if check {
				desc = "独立规则与脚本 RULE_CONTENT 存在漂移："
			}
			issues = append(issues, desc+c.standaloneRule)
		}
		issues = append(issues, c.inspectSkill()...)
		if check {
			return c.syncResult(issues, "standalone")
		}
		healthy := len(issues) == 0
		label := "存在漂移或缺失"
		if healthy {
			label = "已同步"
		}
		c.line("模式：独立规则 | 状态：已启用（%s，%s）", label, c.standaloneRule)
		for _, issue := range issues {
			c.line("警告：%s", issue)
		}
		if healthy {
			c.hint(false)
		}
		return c.result(0, statusResult{OK: healthy, Installed: true, Mode: "standalone", Enabled: true,
			RuleSynced: &synced, RulePath: c.standaloneRule, Issues: issues})
	}
	if check {
		msg := "独立规则不存在：" + c.standaloneRule
		c.line("FAIL：%s", msg)
		return c.result(1, object{"ok": false, "installed": false, "mode": "standalone", "issues": []string{msg}})
	}
	msg := "未检测到插件 " + c.plugin + " 或独立规则 " + c.standaloneRule
	c.line("状态：未启用（%s）", msg)
	return c.result(0, statusResult{Issues: []string{msg}})
}

func (c *cli) syncResult(issues []string, mode string) int {
	healthy := len(issues) == 0
	payload := object{"ok": healthy, "installed": true, "mode": mode, "issues": issues}
	if mode == "plugin" {
		payload["pluginDir"] = c.plugin
	} else {
		payload["rulePath"] = c.standaloneRule
	}
	if !healthy {
		for _, issue := range issues {
			c.line("FAIL：%s", issue)
		}
		return c.result(2, payload)
	}
	if mode == "plugin" {
		c.line("OK：插件规则、钩子与右侧面板均已零漂移同步且无重复加载（%s）", c.rule)
	} else {
		c.line("OK：独立规则已零漂移同步（%s）", c.standaloneRule)
	}
	c.hint(false)
	return c.result(0, payload)
}

func (c *cli) inspectPlugin(check bool) int {
	ruleSynced := syncedRule(c.rule, assets.Rules)
	hookIssues := checkHooks(c.plugin)
	sidecarIssues := checkSidecar(c.plugin)
	issues := []string{}
	if check && !ruleSynced {
		if isFile(c.rule) {
			issues = append(issues, "插件规则与脚本 RULE_BODY 存在漂移："+c.rule)
		} else {
			issues = append(issues, "缺少插件规则文件："+c.rule)
		}
	}
	if check {
		issues = append(issues, c.duplicates(true)...)
		issues = append(issues, markerIssues(c.plugin)...)
	}
	issues = append(issues, hookIssues...)
	issues = append(issues, sidecarIssues...)
	if !check {
		issues = append(issues, markerIssues(c.plugin)...)
	}
	issues = append(issues, verifier(c.plugin)...)
	issues = append(issues, checkRequired(c.plugin)...)
	issues = append(issues, c.bundleDrift()...)
	if check {
		return c.syncResult(issues, "plugin")
	}
	issues = append(issues, c.duplicates(false)...)
	enabled, warning := c.enabled()
	state := "已启用"
	if !enabled {
		state = "已停用"
	}
	c.line("模式：正式插件（%s）\n插件状态：%s", c.plugin, state)
	if warning != "" {
		c.line("警告：%s", warning)
	}
	ruleLabel := "已同步"
	if !ruleSynced {
		if isFile(c.rule) {
			ruleLabel = "存在漂移"
		} else {
			ruleLabel = "缺失"
		}
	}
	c.line("插件规则：%s（%s）", ruleLabel, c.rule)
	hooks, panel := "已配置", "已就绪 (sidecar://agy-cmd/panel/)"
	if len(hookIssues) > 0 {
		hooks = "异常/缺失"
	}
	if len(sidecarIssues) > 0 {
		panel = "缺失文件"
	}
	c.line("生命周期钩子：%s（%s）", hooks, filepath.Join(c.plugin, "hooks.json"))
	c.line("右侧边栏面板：%s", panel)
	s := settings.Read(c.state)
	if !c.asJSON {
		c.line("当前策略：%s", summary(s))
		if !s.ConfiguredByUser {
			c.line("%s", reminder)
		}
		for _, issue := range issues {
			c.line("警告：%s", issue)
		}
	}
	if warning != "" {
		issues = append([]string{warning}, issues...)
	}
	healthy := enabled && ruleSynced && len(issues) == 0
	if healthy {
		c.hint(false)
	}
	return c.result(0, statusResult{OK: healthy, Installed: true, Mode: "plugin", Enabled: enabled,
		RuleSynced: &ruleSynced, PluginDir: c.plugin, Issues: issues, Settings: &s})
}

func (c *cli) duplicates(check bool) []string {
	var issues []string
	rule, skill := "检测到旧版独立规则，可能造成重复注入：", "检测到旧版独立 Skill，可能造成重复加载："
	if check {
		rule, skill = "存在重复的旧版独立规则：", "存在重复的旧版独立 Skill："
	}
	if isFile(c.standaloneRule) {
		issues = append(issues, rule+c.standaloneRule)
	}
	if isFile(filepath.Join(c.skill, "SKILL.md")) {
		issues = append(issues, skill+c.skill)
	}
	return issues
}
