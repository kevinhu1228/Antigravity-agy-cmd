package policy

import (
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

// A settings envelope can reach the hook before the transcript has caught up.
// Ignore the previous turn's model until its user key changes.
func (a *invocation) models() {
	reported := transcript.SettingsModel(a.input())
	configured, active := str(a.tail, "latestSettingsModel"), str(a.tail, "latestModel")
	orchestrator := on(a.tail, "orchestratorDetectedInTail")
	if reported != "" {
		key := ""
		if a.userKey != "" && a.input() != a.latest && (configured != reported || orchestrator != (p.Model(reported).Tier == "orchestrator")) {
			key = a.userKey
		}
		a.put("lastSettingsOverrideTailKey", key)
	} else if override := str(a.next, "lastSettingsOverrideTailKey"); override != "" {
		if a.userKey != "" && a.userKey != override {
			a.put("lastSettingsOverrideTailKey", "")
		} else {
			configured, active, orchestrator = "", "", false
		}
	}
	a.settingsModel = p.First(reported, configured, a.next["lastSettingsModel"])
	a.activeModel = p.First(reported, active, a.next["lastActiveModel"])
	if a.settingsModel != "" {
		a.put("lastSettingsModel", a.settingsModel)
	}
	if a.activeModel != "" {
		a.put("lastActiveModel", a.activeModel)
	}
	switch {
	case reported != "":
		a.orchestrator = p.Model(reported).Tier == "orchestrator"
	case orchestrator:
		a.orchestrator = true
	case configured != "":
		a.orchestrator = p.Model(configured).Tier == "orchestrator"
	default:
		a.orchestrator = p.Model(a.activeModel).Tier == "orchestrator" || on(a.next, "lastOrchestratorDetected") || p.Model(a.settingsModel).Tier == "orchestrator"
	}
	a.put("lastOrchestratorDetected", a.orchestrator)
	a.tokens, _ = intent.ParseNonNegInt(a.tail["latestContextTokens"])
	if a.tokens <= 0 && !on(a.tail, "sawCompactInTail") {
		a.tokens, _ = intent.ParseNonNegInt(a.next["lastContextTokens"])
	}
	if a.tokens < 0 {
		a.tokens = 0
	}
	a.put("lastContextTokens", a.tokens)
}
