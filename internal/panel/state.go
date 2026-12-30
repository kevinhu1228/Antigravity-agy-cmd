package panel

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	assets "github.com/zou172866/Antigravity-agy-cmd"
	"github.com/zou172866/Antigravity-agy-cmd/internal/admin"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

// A running panel has one root and one state directory. Cache only display
// data, never permission decisions, updates, lock state or active sessions.
type fileCache[T any] struct {
	mu    sync.Mutex
	stamp os.FileInfo
	value T
}

func (c *fileCache[T]) read(path string, load func() T) T {
	c.mu.Lock()
	defer c.mu.Unlock()
	now, err := os.Stat(path)
	if err != nil || time.Since(now.ModTime()) < 50*time.Millisecond {
		c.stamp = nil
		return load()
	}
	old := c.stamp
	if old == nil || !old.ModTime().Equal(now.ModTime()) || old.Size() != now.Size() || !os.SameFile(old, now) {
		c.value = load()
		c.stamp = now
	}
	return c.value
}

type statCache struct {
	version fileCache[string]
	count   fileCache[int]
}

func (m *management) version() string {
	if m.root == "" {
		manifest, _ := assets.Files.ReadFile("plugin.json")
		return protocol.Str(protocol.Parse(manifest)["version"])
	}
	return m.cache.version.read(filepath.Join(m.root, "plugin.json"), func() string { return update.LocalVersion(m.root) })
}

func (m *management) count() int {
	dir := filepath.Join(m.dir, "sessions")
	return m.cache.count.read(dir, func() int {
		entries, _ := os.ReadDir(dir)
		total := 0
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".state.json") {
				total++
			}
		}
		return total
	})
}

type effectiveUpdate struct {
	check, install             bool
	checkReason, installReason string
}

func envBool(key string) (bool, bool) {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true", "yes", "on":
		return true, true
	case "0", "false", "no", "off":
		return false, true
	}
	return false, false
}

func effective(s settings.Settings) effectiveUpdate {
	x := effectiveUpdate{check: s.AutoUpdateCheck}
	check, checkSet := envBool("AGY_CMD_AUTO_UPDATE_CHECK")
	disableCheck, _ := envBool("AGY_CMD_DISABLE_AUTO_UPDATE_CHECK")
	switch {
	case disableCheck || checkSet && !check:
		x.check = false
		x.checkReason = "env_disabled"
	case check:
		x.check = true
		x.checkReason = "env_enabled"
	}
	install, installSet := envBool("AGY_CMD_AUTO_UPDATE_INSTALL")
	disableInstall, _ := envBool("AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL")
	switch {
	case x.checkReason == "env_disabled" || disableInstall || installSet && !install:
		x.installReason = "env_disabled"
	case !x.check:
		x.installReason = "check_disabled"
	case install:
		x.install = true
		x.installReason = "env_enabled"
	default:
		x.install = s.AutoUpdateCheck && s.AutoUpdateInstall
	}
	return x
}

var exitLabels = sync.OnceValue(func() map[string]string {
	return map[string]string{
		"all_green_or_no_failure":              "全部通过或无失败",
		"retry_inactive":                       "未触发自动重试",
		"retry_limit_reached":                  "已达自动重试上限",
		"no_progress_guard":                    "无新进展刹车放行",
		"not_fully_idle":                       "存在运行中后台任务",
		"host_rate_limit_or_runaway":           "宿主限流或运行异常，已停止续跑",
		"awaiting_user_input":                  "等待用户审批或回复",
		"user_denied_tool_permission":          "用户拒绝了工具权限请求",
		"native_goal_active":                   "原生 /goal 接管",
		"native_goal_ended":                    "原生 /goal 已结束",
		"native_autonomy_active":               "原生自治/Swarm 接管",
		"delivery_gate_invalid_custom_command": "自定义验证命令无效",
		"delivery_gate_missing_verification":   "交付门禁提醒补测",
		"approved_plan_missing_verification":   "计划补验提醒",
		"approved_plan_missing_review":         "盲审真实调起补验提醒",
		"strict_review_missing":                "严格模式盲审补验提醒",
		"review_stale_after_edit":              "审后改码触发复核",
		"review_verdict_rejected":              "盲审未通过续跑修复",
		"review_service_unavailable":           "盲审服务不可用（未核实放行）",
		"review_reply_unmatched":               "盲审未收到匹配回执（未核实放行）",
		"review_verdict_unknown":               "盲审结论未识别（未核实放行）",
		"review_version_unverified":            "盲审版本无法核对（未核实放行）",
		"review_request_unrecoverable":         "原始需求无法恢复（未核实放行）",
		"review_retry_exhausted":               "盲审复审耗尽（未核实放行）",
		"stub_placeholder_detected":            "未实现空壳占位拦截",
		"zero_edit_false_completion":           "零改动宣称完成核验",
		"auto_continue":                        "自动续跑修复",
		"term_user_canceled":                   "用户手动取消",

		"dangling_grill_me_missing_ask_question": "已提醒助手补发提问卡片",
		"dangling_ask_already_retried":           "已提醒补发提问卡片，本次不再重试",
	}
})

func stopOutcome(raw object) any {
	if raw == nil {
		return nil
	}
	status := protocol.First(raw["verificationStatus"], "not_run")
	label := map[string]string{"passed": "验证通过", "not_run": "未运行验证", "failed": "验证失败", "user_exempt": "用户豁免", "insufficient_evidence": "证据不足"}[status]
	reason := protocol.First(raw["exitReason"], raw["reasonCode"])
	decision := "allow"
	if raw["decision"] == "continue" {
		decision = "continue"
	}
	return object{
		"decision": decision, "verificationStatus": status, "verificationStatusZh": protocol.First(label, "未知"),
		"exitReason": reason, "exitReasonZh": protocol.First(exitLabels()[reason], reason, "—"), "ts": protocol.Int(raw["ts"]),
	}
}

func (m *management) active(id string) any {
	key := protocol.Key(id)
	if key == "" {
		return nil
	}
	if _, err := os.Stat(filepath.Join(m.dir, "sessions", key+".state.json")); err != nil {
		return nil
	}
	s, err := store.New(m.dir, key).Read()
	if err != nil {
		return nil
	}
	return object{
		"conversationId": key[:min(12, len(key))], "userTurnCount": protocol.Int(s["userTurnCount"]),
		"turnAutoRetries": protocol.Int(s["turnAutoRetries"]), "debugTurnStreak": protocol.Int(s["debugTurnStreak"]),
		"swarmActive": s["swarmActive"] == true, "goalActive": s["goalActive"] == true, "lastStopOutcome": stopOutcome(protocol.Obj(s["lastStopOutcome"])),
	}
}

func (m *management) snapshot(id string, mark bool) object {
	s := settings.Read(m.dir)
	v := m.version()
	effective := effective(s)
	a := s.AutoUpdateState
	var notice any
	if a.LastAutoUpdatedVersion != "" && (v == "" || v == a.LastAutoUpdatedVersion) {
		notice = object{"version": a.LastAutoUpdatedVersion, "previousVersion": a.LastAutoUpdatedFrom, "updatedAt": a.LastAutoUpdatedAt, "releaseUrl": a.LastAutoUpdatedURL, "assetName": a.LastAutoUpdatedAssetName, "verifiedSha256": a.LastAutoUpdatedSHA256}
	}
	status, details := update.MarkerStatus(m.root)
	recoverable := status == "recovery" || status == "interrupted"
	journal := recoverable && details["hasJournal"] == true
	payload := object{
		"ok": true, "version": v, "runningVersion": protocol.First(m.running, v),
		"autoUpdateCheckEffective": effective.check, "autoUpdateCheckOverrideReason": effective.checkReason,
		"autoUpdateInstallEffective": effective.install, "autoUpdateInstallOverrideReason": effective.installReason,
		"autoUpdateNotice": notice, "updateRecoveryNeeded": recoverable, "updateRecoveryHasJournal": journal, "recoveryCliCommand": "",
		"settings": s, "starPrompt": settings.EvaluateStar(m.dir, s, mark),
		"summaryZh": s.RetrySummary(), "deliveryGateStatusZh": s.DeliverySummary(), "integrityGuardStatusZh": s.IntegritySummary(),
		"strictDeliveryStatusZh": s.StrictSummary(), "lightExecutorStatusZh": s.LightSummary(), "prePlanReviewStatusZh": s.PrePlanSummary(),
		"planReviewStatusZh": s.ReviewSummary(), "deliveryCommandError": s.DeliveryError(), "boostStatusZh": s.BoostSummary(),
		"trackedSessions": m.count(), "activeSession": m.active(id), "hostDiagnostics": store.Diagnostics(m.dir),
	}
	if m.instance != "" {
		payload["serverInstanceId"] = m.instance
	}
	if recoverable {
		cfg := configForRoot(m.root)
		if journal {
			payload["recoveryCliCommand"] = admin.RecoveryCommand(m.root, cfg)
		}
		if payload["recoveryCliCommand"] == "" {
			payload["recoveryPluginDir"] = m.root
			payload["recoveryConfigDir"] = cfg
		}
	}
	return payload
}

func configForRoot(root string) string {
	if strings.EqualFold(filepath.Base(filepath.Dir(root)), "plugins") {
		return filepath.Dir(filepath.Dir(root))
	}
	return ""
}
