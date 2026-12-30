// Package settings implements the v3 on-disk settings contract shared by
// hooks, CLI, the sidecar and MCP. Normalization is intentionally tolerant
// of old files. Explicit writes are validated separately under the file lock.
package settings

import (
	"encoding/hex"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
)

const (
	Version            = 3
	MinRetryMax        = 1
	DefaultRetryMax    = 3
	MaxRetryMax        = 50
	MaxDeliveryCommand = 240
	RepositoryURL      = "https://github.com/zou172866/Antigravity-agy-cmd"
)

type Settings struct {
	Version                 int             `json:"version"`
	PlanTier                string          `json:"planTier"`
	BoostEnabled            bool            `json:"boostEnabled"`
	BoostAfterPlanApproval  bool            `json:"boostAfterPlanApproval"`
	PrePlanReviewEnabled    bool            `json:"prePlanReviewEnabled"`
	FreePlanReviewEnabled   bool            `json:"freePlanReviewEnabled"`
	LightExecutorMode       string          `json:"lightExecutorMode"`
	LightExecutorModel      string          `json:"lightExecutorModel"`
	AutoRetryMode           string          `json:"autoRetryMode"`
	AutoRetryMax            int             `json:"autoRetryMax"`
	AutoRetryScope          string          `json:"autoRetryScope"`
	DeliveryTestGateEnabled bool            `json:"deliveryTestGateEnabled"`
	DeliveryTestCommand     string          `json:"deliveryTestCommand"`
	IntegrityGuardEnabled   bool            `json:"integrityGuardEnabled"`
	StrictDeliveryMode      bool            `json:"strictDeliveryMode"`
	ReproBeforeFixEnabled       bool            `json:"reproBeforeFixEnabled"`
	AntiBloatGuardEnabled       bool            `json:"antiBloatGuardEnabled"`
	PlainExplainReminderEnabled bool            `json:"plainExplainReminderEnabled"`
	ConfirmRequirementsEnabled  bool            `json:"confirmRequirementsEnabled"`
	ExternalReviewEnabled       bool            `json:"externalReviewEnabled"`
	ExternalReviewer            string          `json:"externalReviewer"`
	ExternalReviewEffort        string          `json:"externalReviewEffort"`
	FreeFallbackEnabled         bool            `json:"freeFallbackEnabled"`
	PlanFallbackEnabled     bool            `json:"planFallbackEnabled"`
	AutoUpdateCheck         bool            `json:"autoUpdateCheck"`
	AutoUpdateInstall       bool            `json:"autoUpdateInstall"`
	UpdateSource            string          `json:"updateSource"`
	AutoUpdateState         AutoUpdateState `json:"autoUpdateState"`
	ConfiguredByUser        bool            `json:"configuredByUser"`
	OnboardingShown         bool            `json:"onboardingShown"`
	Stats                   Stats           `json:"stats"`
	StarPrompt              StarPrompt      `json:"starPrompt"`
	UpdatedAt               string          `json:"updatedAt"`

	// This restriction leaves the user's individual routing preferences intact.
	RequireExplicitSubagents bool `json:"requireExplicitSubagents"`
}

type Stats struct {
	TotalAutoRetries    int    `json:"totalAutoRetries"`
	LastAutoRetryAt     string `json:"lastAutoRetryAt"`
	LastAutoRetryConvID string `json:"lastAutoRetryConvId"`
}

type StarPrompt struct {
	State                string  `json:"state"`
	TriggeredAt          *string `json:"triggeredAt"`
	ResolvedAt           *string `json:"resolvedAt"`
	MilestoneAutoRetries int     `json:"milestoneAutoRetries"`
}

type AutoUpdateState struct {
	LastAutoUpdatedVersion   string `json:"lastAutoUpdatedVersion"`
	LastAutoUpdatedFrom      string `json:"lastAutoUpdatedFrom"`
	LastAutoUpdatedAt        string `json:"lastAutoUpdatedAt"`
	LastAutoUpdatedURL       string `json:"lastAutoUpdatedUrl"`
	LastAutoUpdatedAssetName string `json:"lastAutoUpdatedAssetName"`
	LastAutoUpdatedSHA256    string `json:"lastAutoUpdatedSha256"`
	FailedVersion            string `json:"failedVersion"`
	FailedReason             string `json:"failedReason"`
	FailedAt                 string `json:"failedAt"`
}

func Default() Settings {
	return Settings{
		Version: Version, PlanTier: "free", LightExecutorMode: "off", LightExecutorModel: "flash",
		AutoRetryMode: "count", AutoRetryMax: DefaultRetryMax, AutoRetryScope: "smart",
		IntegrityGuardEnabled: true, ExternalReviewer: "auto", ExternalReviewEffort: "max", FreeFallbackEnabled: true, PlanFallbackEnabled: true,
		AutoUpdateCheck: true, UpdateSource: "auto", StarPrompt: StarPrompt{State: "pending"},
	}
}

func str(v any) string { s, _ := v.(string); return s }

func choice(v any, fallback string, allowed ...string) string {
	if s := str(v); slices.Contains(allowed, s) {
		return s
	}
	return fallback
}

// The v3 writer historically accepted numbers encoded as strings and clamped
// the retry count. Preserve zero and null independently from a missing key.
func number(v any) float64 {
	switch n := v.(type) {
	case nil:
		return 0
	case bool:
		if n {
			return 1
		}
		return 0
	case int:
		return float64(n)
	case float64:
		if !math.IsInf(n, 0) {
			return n
		}
	case string:
		n = strings.TrimSpace(n)
		if n == "" {
			return 0
		}
		if f, err := strconv.ParseFloat(n, 64); err == nil && !math.IsInf(f, 0) {
			return f
		}
	}
	return math.NaN()
}

func count(v any) int {
	if n := number(v); n > 0 {
		return max(0, int(n))
	}
	return 0
}

// JS length limits are measured in UTF-16 code units, including the
// supplementary characters common in human-entered commands and titles.
func bounded(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for i, r := range s {
		n -= utf16.RuneLen(r)
		if n < 0 {
			return s[:i]
		}
	}
	return s
}

func cleanCommand(s string) string {
	if s == "" {
		return ""
	}
	s = strings.Map(func(r rune) rune {
		if (r < 32 && r != '\t') || r == 127 {
			return ' '
		}
		return r
	}, s)
	return bounded(command.CollapseWhitespace(s), MaxDeliveryCommand)
}

func normalizeAutoState(raw map[string]any) AutoUpdateState {
	get := func(k string, n int) string { return bounded(strings.TrimSpace(str(raw[k])), n) }
	url := get("lastAutoUpdatedUrl", 256)
	if !strings.HasPrefix(url, RepositoryURL+"/releases/") {
		url = ""
	}
	digest := strings.ToLower(get("lastAutoUpdatedSha256", 64))
	if _, err := hex.DecodeString(digest); len(digest) != 64 || err != nil {
		digest = ""
	}
	return AutoUpdateState{
		LastAutoUpdatedVersion: get("lastAutoUpdatedVersion", 32),
		LastAutoUpdatedFrom:    get("lastAutoUpdatedFrom", 32),
		LastAutoUpdatedAt:      get("lastAutoUpdatedAt", 64),
		LastAutoUpdatedURL:     url, LastAutoUpdatedAssetName: get("lastAutoUpdatedAssetName", 96), LastAutoUpdatedSHA256: digest,
		FailedVersion: get("failedVersion", 32), FailedReason: get("failedReason", 64), FailedAt: get("failedAt", 64),
	}
}

func normalizeStar(raw any) StarPrompt {
	if text, ok := raw.(string); ok {
		if err := json.Unmarshal([]byte(text), &raw); err != nil {
			raw = nil
		}
	}
	star, _ := raw.(map[string]any)
	if nested, ok := star["starPrompt"]; ok {
		star, _ = nested.(map[string]any)
	}
	stamp := func(key string) *string {
		s := strings.TrimSpace(str(star[key]))
		if s == "" || bounded(s, 64) != s {
			return nil
		}
		return &s
	}
	return StarPrompt{
		State:       choice(star["state"], "pending", "clicked", "dismissed", "copied_cli"),
		TriggeredAt: stamp("triggeredAt"), ResolvedAt: stamp("resolvedAt"), MilestoneAutoRetries: count(star["milestoneAutoRetries"]),
	}
}

func Normalize(raw map[string]any) Settings {
	s := Default()
	version, exists := raw["version"]
	v := number(version)
	s.PlanTier = choice(raw["planTier"], "free", "paid")
	s.BoostEnabled = s.PlanTier == "paid" && raw["boostEnabled"] == true
	s.BoostAfterPlanApproval = (!exists || v >= Version) && raw["boostAfterPlanApproval"] == true
	s.RequireExplicitSubagents = raw["requireExplicitSubagents"] == true
	s.PrePlanReviewEnabled = raw["prePlanReviewEnabled"] == true
	s.FreePlanReviewEnabled = raw["freePlanReviewEnabled"] == true
	s.LightExecutorMode = choice(raw["lightExecutorMode"], s.LightExecutorMode, "auto", "plan_approved")
	s.LightExecutorModel = choice(raw["lightExecutorModel"], s.LightExecutorModel, "same_low", "flash_lite")
	s.AutoRetryMode = choice(raw["autoRetryMode"], s.AutoRetryMode, "off", "infinite")
	if value, ok := raw["autoRetryMax"]; ok {
		if n := number(value); !math.IsNaN(n) {
			s.AutoRetryMax = int(max(float64(MinRetryMax), min(float64(MaxRetryMax), n)))
		}
	}
	s.AutoRetryScope = choice(raw["autoRetryScope"], s.AutoRetryScope, "all_failures", "goal_only")
	if v == 1 && raw["configuredByUser"] == false && s.AutoRetryScope == "goal_only" {
		s.AutoRetryScope = "smart"
	}
	s.DeliveryTestGateEnabled = raw["deliveryTestGateEnabled"] == true
	s.DeliveryTestCommand = cleanCommand(str(raw["deliveryTestCommand"]))
	s.IntegrityGuardEnabled = raw["integrityGuardEnabled"] != false
	s.StrictDeliveryMode = raw["strictDeliveryMode"] == true
	s.ReproBeforeFixEnabled = raw["reproBeforeFixEnabled"] == true
	s.AntiBloatGuardEnabled = raw["antiBloatGuardEnabled"] == true
	s.PlainExplainReminderEnabled = raw["plainExplainReminderEnabled"] == true
	s.ConfirmRequirementsEnabled = raw["confirmRequirementsEnabled"] == true
	s.ExternalReviewEnabled = raw["externalReviewEnabled"] == true
	s.ExternalReviewer = choice(raw["externalReviewer"], s.ExternalReviewer, "codex", "claude", "orca")
	s.ExternalReviewEffort = choice(raw["externalReviewEffort"], s.ExternalReviewEffort, "default", "codex_63_ultra")
	s.FreeFallbackEnabled = raw["freeFallbackEnabled"] != false
	s.PlanFallbackEnabled = raw["planFallbackEnabled"] != false
	s.AutoUpdateCheck = raw["autoUpdateCheck"] != false
	s.AutoUpdateInstall = raw["autoUpdateInstall"] == true
	s.UpdateSource = choice(raw["updateSource"], s.UpdateSource, "official", "cn")
	auto, _ := raw["autoUpdateState"].(map[string]any)
	s.AutoUpdateState = normalizeAutoState(auto)
	s.ConfiguredByUser = raw["configuredByUser"] == true
	s.OnboardingShown = raw["onboardingShown"] == true
	stats, _ := raw["stats"].(map[string]any)
	s.Stats = Stats{TotalAutoRetries: count(stats["totalAutoRetries"]), LastAutoRetryAt: str(stats["lastAutoRetryAt"]), LastAutoRetryConvID: str(stats["lastAutoRetryConvId"])}
	s.StarPrompt = normalizeStar(raw["starPrompt"])
	s.UpdatedAt = str(raw["updatedAt"])
	return s
}
