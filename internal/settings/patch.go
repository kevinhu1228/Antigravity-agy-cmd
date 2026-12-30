package settings

import (
	"fmt"
	"math"
	"slices"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
)

func invalid(msg string) error { return &Error{Status: 400, Message: msg} }

func Update(dir string, patch map[string]any, markConfigured bool) (Settings, error) {
	if patch == nil {
		return Settings{}, invalid("Settings patch must be a JSON object")
	}
	return transact(dir, func(s *Settings, _ map[string]any) (bool, error) {
		if err := s.apply(patch, markConfigured); err != nil {
			return false, err
		}
		s.UpdatedAt = timestamp()
		return true, nil
	})
}

func (s *Settings) apply(patch map[string]any, markConfigured bool) error {
	if tier, ok := patch["planTier"]; ok {
		switch tier {
		case "free":
			s.BoostEnabled = false
		case "paid":
			if _, explicit := patch["boostEnabled"]; !explicit && s.PlanTier == "free" {
				s.BoostEnabled = true
			}
		default:
			return invalid(fmt.Sprintf("Invalid planTier '%v'. Expected 'free' or 'paid'.", tier))
		}
		s.PlanTier = tier.(string)
	}
	if value, ok := patch["boostEnabled"]; ok {
		enable, valid := value.(bool)
		if !valid {
			return invalid("boostEnabled must be a boolean")
		}
		s.BoostEnabled = enable && patch["planTier"] != "free"
		if s.BoostEnabled {
			s.PlanTier = "paid"
		}
	}
	for _, field := range []struct {
		key      string
		target   *string
		allowed  []string
		expected string
	}{
		{"autoRetryMode", &s.AutoRetryMode, []string{"off", "count", "infinite"}, "'off', 'count', or 'infinite'"},
		{"autoRetryScope", &s.AutoRetryScope, []string{"smart", "all_failures", "goal_only"}, "'smart', 'all_failures', or 'goal_only'"},
		{"lightExecutorMode", &s.LightExecutorMode, []string{"off", "plan_approved", "auto"}, "'off', 'plan_approved', or 'auto'"},
		{"lightExecutorModel", &s.LightExecutorModel, []string{"flash", "flash_lite", "same_low"}, "'flash', 'flash_lite' or 'same_low' (built-in self 1x quota only)"},
		{"updateSource", &s.UpdateSource, []string{"auto", "official", "cn"}, ""},
		{"externalReviewer", &s.ExternalReviewer, []string{"auto", "codex", "claude", "orca"}, "'auto', 'codex', 'claude', or 'orca'"},
		{"externalReviewEffort", &s.ExternalReviewEffort, []string{"max", "default", "codex_63_ultra"}, "'max', 'default', or 'codex_63_ultra'"},
	} {
		if raw, ok := patch[field.key]; ok {
			if !slices.Contains(field.allowed, str(raw)) {
				if field.key == "updateSource" {
					return invalid("updateSource must be one of: auto, official, cn")
				}
				return invalid(fmt.Sprintf("Invalid %s '%v'. Expected %s.", field.key, raw, field.expected))
			}
			*field.target = str(raw)
		}
	}
	if raw, ok := patch["autoRetryMax"]; ok {
		n := number(raw)
		if math.IsNaN(n) || n < MinRetryMax || n > MaxRetryMax {
			return invalid(fmt.Sprintf("autoRetryMax must be an integer between %d and %d.", MinRetryMax, MaxRetryMax))
		}
		s.AutoRetryMax = int(n)
	}
	for _, field := range []struct {
		key    string
		target *bool
	}{
		{"deliveryTestGateEnabled", &s.DeliveryTestGateEnabled},
		{"integrityGuardEnabled", &s.IntegrityGuardEnabled},
		{"strictDeliveryMode", &s.StrictDeliveryMode},
		{"reproBeforeFixEnabled", &s.ReproBeforeFixEnabled},
		{"antiBloatGuardEnabled", &s.AntiBloatGuardEnabled},
		{"plainExplainReminderEnabled", &s.PlainExplainReminderEnabled},
		{"confirmRequirementsEnabled", &s.ConfirmRequirementsEnabled},
		{"externalReviewEnabled", &s.ExternalReviewEnabled},
		{"boostAfterPlanApproval", &s.BoostAfterPlanApproval},
		{"requireExplicitSubagents", &s.RequireExplicitSubagents},
		{"prePlanReviewEnabled", &s.PrePlanReviewEnabled},
		{"freePlanReviewEnabled", &s.FreePlanReviewEnabled},
		{"freeFallbackEnabled", &s.FreeFallbackEnabled},
		{"planFallbackEnabled", &s.PlanFallbackEnabled},
		{"autoUpdateCheck", &s.AutoUpdateCheck},
		{"autoUpdateInstall", &s.AutoUpdateInstall},
	} {
		if raw, ok := patch[field.key]; ok {
			value, valid := raw.(bool)
			if !valid {
				return invalid(field.key + " must be a boolean")
			}
			*field.target = value
		}
	}
	if raw, ok := patch["deliveryTestCommand"]; ok {
		value, valid := raw.(string)
		if !valid {
			return &Error{Status: 400, Code: "invalid_type", Message: "deliveryTestCommand must be a string"}
		}
		check := command.Inspect(value)
		if !check.OK {
			return &Error{Status: 400, Code: check.ErrorCode, Message: check.Error}
		}
		s.DeliveryTestCommand = check.Normalized
	}
	if _, explicit := patch["autoUpdateCheck"]; !explicit && patch["autoUpdateInstall"] == true {
		s.AutoUpdateCheck = true
	}
	if b, ok := patch["configuredByUser"].(bool); ok {
		s.ConfiguredByUser = b
	} else if markConfigured {
		s.ConfiguredByUser = true
		s.OnboardingShown = true
	}
	if b, ok := patch["onboardingShown"].(bool); ok {
		s.OnboardingShown = b
	}
	if patch["resetStats"] == true {
		s.Stats = Stats{}
	}
	return nil
}
