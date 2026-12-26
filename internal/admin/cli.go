// Package admin implements the plugin's original CLI options, exit codes and
// status reports. Install and repair share the panel's update transaction.
package admin

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	assets "github.com/zou172866/Antigravity-agy-cmd"
	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

type cli struct {
	options
	root, cfg, plugin, rule, standaloneRule, skill string
	out, errOut                                    io.Writer
}

// Run expects the trusted package root from the executable's location. An
// empty root permits configuration and embedded standalone installation only.
func Run(root string, args []string, out, errOut io.Writer) int {
	opt, err := parse(args)
	if err != nil {
		fmt.Fprintln(errOut, usage)
		fmt.Fprintln(errOut, "error:", err)
		return 2
	}
	if opt.action == "--help" {
		fmt.Fprintln(out, usage)
		return 0
	}
	c := &cli{options: opt, root: root, out: out, errOut: errOut}
	c.cfg, c.state, err = resolveDirs(opt)
	if err != nil {
		return c.fail(err)
	}
	c.plugin = filepath.Join(c.cfg, "plugins", pluginName)
	c.rule = filepath.Join(c.plugin, "rules", "AGENTS.md")
	c.standaloneRule = filepath.Join(c.cfg, "rules", ruleName)
	c.skill = filepath.Join(c.cfg, "skills", pluginName)
	if opt.action == "--install" && !opt.standalone && update.ContainsState(c.plugin, c.state) {
		return c.transactionError("pathConflict", fmt.Errorf("会话目录位于将被替换的插件目录内。请先备份并将状态移到插件目录外，再用 --state-dir 指定迁出位置。"))
	}
	if len(opt.values) > 0 {
		patch, err := opt.patch()
		if err != nil {
			return c.fail(err)
		}
		s, err := settings.Update(c.state, patch, true)
		if err != nil {
			return c.settingsError(err)
		}
		if !c.asJSON {
			c.line("已更新 agy-cmd 运行设置（%s）：", filepath.Join(c.state, "settings.json"))
			c.line("  %s", summary(s))
		}
		if opt.action == "" {
			return c.result(0, object{"ok": true, "settings": s})
		}
	}
	mode := ""
	if !opt.standalone && isFile(filepath.Join(c.plugin, "plugin.json")) {
		mode = "plugin"
	} else if isFile(c.standaloneRule) {
		mode = "standalone"
	}
	switch opt.action {
	case "--tier":
		return c.tier(mode)
	case "--status", "--sync-check":
		return c.inspect(mode)
	case "--remove":
		return c.remove(mode)
	case "--install":
		if !opt.standalone && (mode == "plugin" || c.hasSource() || exists(filepath.Join(c.plugin, update.MarkerName))) {
			return c.installPlugin()
		}
		return c.installStandalone()
	}
	return 1
}

func (c *cli) hasSource() bool { return c.root != "" && isFile(filepath.Join(c.root, "plugin.json")) }
func (c *cli) line(format string, args ...any) {
	if !c.asJSON {
		fmt.Fprintf(c.out, format+"\n", args...)
	}
}
func (c *cli) result(code int, value any) int {
	if c.asJSON {
		enc := json.NewEncoder(c.out)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(value); err != nil {
			return c.fail(err)
		}
	}
	return code
}

func (c *cli) fail(err error) int { fmt.Fprintf(c.errOut, "ERROR：%v\n", err); return 1 }

func (c *cli) settingsError(err error) int {
	var problem *settings.Error
	if !errors.As(err, &problem) || (problem.Code != "SETTINGS_LOCK_TIMEOUT" && problem.Code != "SETTINGS_CORRUPT") {
		return c.fail(err)
	}
	status := 2
	if problem.Retryable {
		status = 3
	}
	if !c.asJSON {
		c.fail(err)
	}
	return c.result(status, object{"ok": false, "code": problem.Code, "retryable": problem.Retryable, "error": problem.Error()})
}

func (c *cli) transactionError(reason string, err error) int {
	if errors.Is(err, fsx.ErrLockTimeout) {
		reason = "busy"
	}
	code := 2
	if reason == "busy" {
		code = 3
	}
	if !c.asJSON {
		c.fail(err)
	}
	return c.result(code, object{"ok": false, "reason": reason, "error": err.Error()})
}

// The forwarding shim also compares the byte order of tier and status fields.
type tierResult struct {
	OK           bool   `json:"ok"`
	Mode         any    `json:"mode"`
	PlanTier     string `json:"planTier"`
	BoostEnabled bool   `json:"boostEnabled"`
	ConfigRev    string `json:"configRev"`
}

func (c *cli) tier(mode string) int {
	s := settings.Read(c.state)
	var active any
	if mode != "" {
		active = mode
	}
	cfgRev := revision(s)
	label := "关闭"
	if s.BoostEnabled {
		label = "开启"
	}
	c.line("套餐档位：%s | Boost 自动接入：%s | 配置修订号：%s", s.PlanTier, label, cfgRev)
	return c.result(0, tierResult{true, active, s.PlanTier, s.BoostEnabled, cfgRev})
}

func (c *cli) remove(mode string) int {
	if mode == "plugin" {
		if err := c.setEnabled(false); err != nil {
			return c.fail(err)
		}
	}
	removed := isFile(c.standaloneRule)
	if removed {
		if err := os.Remove(c.standaloneRule); err != nil {
			return c.fail(err)
		}
	}
	if mode == "plugin" {
		config := filepath.Join(c.cfg, "config.json")
		c.line("已在配置中停用 agy-cmd 插件：%s", config)
		if removed {
			c.line("已同时清理旧版独立规则：%s", c.standaloneRule)
		}
		return c.result(0, object{"ok": true, "mode": "plugin", "enabled": false, "configPath": config, "removedLegacyRule": removed})
	}
	if removed {
		c.line("已移除全局自动路由规则：%s", c.standaloneRule)
	} else {
		c.line("无需移除，规则文件不存在：%s", c.standaloneRule)
	}
	return c.result(0, object{"ok": true, "mode": "standalone", "enabled": false, "removed": removed, "rulePath": c.standaloneRule})
}

func (c *cli) installPlugin() int {
	// Invalid config is a CLI input error (exit 1), not a host-owned install
	// slot. Refuse before replacing files. setEnabled re-reads under lock.
	config := filepath.Join(c.cfg, "config.json")
	if _, err := editableConfig(config); err != nil {
		return c.fail(err)
	}
	local := same(c.root, c.plugin) || !c.hasSource()
	if !local {
		if issues := verifier(c.root); len(issues) > 0 {
			return c.invalidVerifier(issues)
		}
	}
	// Empty-root invocation may only recover an already installed plugin.
	synced, recovery, err := update.Sync(c.root, c.plugin)
	if err != nil {
		return c.transactionError(update.Reason(err), err)
	}
	// Rolling back an interrupted first install can remove the very bundle
	// that launched this process. Recovery alone does not enable a plugin.
	if _, err := pluginManifest(c.plugin); err != nil {
		return c.transactionError("incomplete", fmt.Errorf("%w。请从完整插件包重新安装。", err))
	}
	if local {
		if issues := verifier(c.plugin); len(issues) > 0 {
			return c.invalidVerifier(issues)
		}
	}
	if (!synced || local) && !(recovery == "recovered" && isFile(c.rule)) {
		if err := fsx.WriteAtomic(c.rule, []byte(assets.Rules)); err != nil {
			return c.fail(err)
		}
	}
	if err := c.setEnabled(true); err != nil {
		return c.fail(err)
	}
	// A corrupt settings file must never be replaced by migration defaults.
	// Installation itself remains available for recovery.
	if err := settings.Migrate(c.state); err != nil && !c.asJSON {
		c.line("警告：%s", err)
	}
	duplicate := isFile(c.standaloneRule)
	if duplicate {
		if err := os.Remove(c.standaloneRule); err != nil {
			return c.fail(err)
		}
	}
	migrated, err := c.migrateSkill()
	if err != nil {
		return c.transactionError("pathConflict", err)
	}
	response := object{"ok": true, "mode": "plugin", "enabled": true, "pluginDir": c.plugin, "configPath": config, "syncedBundle": synced}
	if recovery != "" && recovery != "clean" {
		response["recoveredUpdate"] = recovery
	}
	if synced && !local {
		c.line("已将完整插件包同步安装至：%s", c.plugin)
	}
	c.line("已同步并启用插件规则：%s\n已确认插件启用状态：%s", c.rule, config)
	if duplicate {
		c.line("已清理旧版独立规则以防重复加载：%s", c.standaloneRule)
	}
	if migrated != nil {
		c.line("已清理旧版独立 Skill 以防重复加载：%s", c.skill)
		if migrated.backup != "" {
			response["legacySkillBackupDir"] = migrated.backup
			response["preservedLegacySkillFiles"] = migrated.files
			c.line("已将旧版独立 Skill 中新增、修改或未核实的文件备份至：%s（共 %d 项）", migrated.backup, len(migrated.files))
		}
	}
	c.line("\n%s", reminder)
	c.hint(true)
	return c.result(0, response)
}

func (c *cli) invalidVerifier(issues []string) int {
	if !c.asJSON {
		fmt.Fprintln(c.errOut, issues[0])
	}
	return c.result(2, object{"ok": false, "issues": issues})
}
