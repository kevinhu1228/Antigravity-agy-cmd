package settings

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func seed(t *testing.T, dir, text string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestReadMigrateAndWrite(t *testing.T) {
	dir := t.TempDir()
	if got := Read(dir); !reflect.DeepEqual(got, Default()) || got.PlanTier != "free" || got.BoostEnabled || !got.IntegrityGuardEnabled || got.GateEnabled() || got.AutoUpdateInstall || got.ReproBeforeFixEnabled || got.AntiBloatGuardEnabled || got.PlainExplainReminderEnabled {
		t.Fatalf("unsafe defaults %+v", got)
	}
	for _, tc := range []struct {
		source, scope string
		boost         bool
	}{
		{`{"version":1,"configuredByUser":false,"autoRetryScope":"goal_only","boostAfterPlanApproval":true}`, "smart", false},
		{`{"version":1,"configuredByUser":true,"autoRetryScope":"goal_only","boostAfterPlanApproval":true}`, "goal_only", false},
		{`{"version":2,"boostAfterPlanApproval":true}`, "smart", false},
		{`{"boostAfterPlanApproval":true}`, "smart", false},
		{`{"version":3,"boostAfterPlanApproval":true}`, "smart", true},
	} {
		seed(t, dir, "\ufeff"+tc.source)
		got, err := ReadStrict(dir)
		if err != nil || got.Version != 3 || got.AutoRetryScope != tc.scope || got.BoostAfterPlanApproval != tc.boost {
			t.Fatalf("%s: %+v %v", tc.source, got, err)
		}
		if err := Migrate(dir); err != nil {
			t.Fatal(err)
		}
		if reread := Read(dir); !reflect.DeepEqual(reread, got) {
			t.Fatalf("after migration: %+v; expected %+v", reread, got)
		}
	}
	seed(t, dir, `{"version":3,"planTier":"paid","boostEnabled":true,"stats":{"totalAutoRetries":"11"},"starPrompt":{"state":"copied_cli"}}`)
	got, err := Update(dir, map[string]any{"strictDeliveryMode": true, "deliveryTestCommand": "  npm   test &&  go test   './foo   bar' "}, true)
	if err != nil || !got.BoostEnabled || !got.GateEnabled() || got.DeliveryTestGateEnabled || got.Stats.TotalAutoRetries != 11 || got.StarPrompt.State != "copied_cli" || !got.OnboardingShown || got.DeliveryTestCommand != "npm test && go test './foo   bar'" {
		t.Fatalf("after patch: %+v %v", got, err)
	}
}

func TestRequireExplicitSubagents(t *testing.T) {
	dir := t.TempDir()
	seed(t, dir, `{"version":3,"lightExecutorMode":"auto","freePlanReviewEnabled":true,"strictDeliveryMode":true}`)
	if Read(dir).RequireExplicitSubagents || Normalize(map[string]any{"requireExplicitSubagents": "true"}).RequireExplicitSubagents {
		t.Fatal("expected missing and non-boolean settings to default off")
	}
	for _, enabled := range []bool{true, false} {
		if _, err := Update(dir, map[string]any{"requireExplicitSubagents": enabled}, true); err != nil {
			t.Fatal(err)
		}
		got := Read(dir)
		if got.RequireExplicitSubagents != enabled || got.LightExecutorMode != "auto" || !got.FreePlanReviewEnabled || !got.StrictDeliveryMode {
			t.Fatal(got)
		}
	}
}

func TestDisciplineSwitches(t *testing.T) {
	dir := t.TempDir()
	for _, raw := range []string{
		`{"version":1}`,
		`{"version":2,"reproBeforeFixEnabled":"true","antiBloatGuardEnabled":1,"plainExplainReminderEnabled":"yes","confirmRequirementsEnabled":"yes","externalReviewEnabled":1,"externalReviewer":"unknown","externalReviewEffort":"ultra"}`,
		`{"version":3,"reproBeforeFixEnabled":null,"antiBloatGuardEnabled":"on","plainExplainReminderEnabled":1,"confirmRequirementsEnabled":null,"externalReviewEnabled":"true","externalReviewer":123,"externalReviewEffort":9}`,
	} {
		seed(t, dir, raw)
		got := Read(dir)
		if got.ReproBeforeFixEnabled || got.AntiBloatGuardEnabled || got.PlainExplainReminderEnabled || got.ConfirmRequirementsEnabled || got.ExternalReviewEnabled || got.ExternalReviewer != "auto" || got.ExternalReviewEffort != "max" {
			t.Fatalf("%s: expected all switches off, reviewer=auto, effort=max, got %+v", raw, got)
		}
	}
	seed(t, dir, `{"version":3,"planTier":"free","boostEnabled":false}`)
	for _, tc := range []struct {
		patch                                  map[string]any
		repro, anti, plain, confirm, extReview bool
		reviewer, effort                       string
	}{
		{map[string]any{"reproBeforeFixEnabled": true}, true, false, false, false, false, "auto", "max"},
		{map[string]any{"antiBloatGuardEnabled": true}, true, true, false, false, false, "auto", "max"},
		{map[string]any{"plainExplainReminderEnabled": true}, true, true, true, false, false, "auto", "max"},
		{map[string]any{"confirmRequirementsEnabled": true}, true, true, true, true, false, "auto", "max"},
		{map[string]any{"externalReviewEnabled": true, "externalReviewer": "codex", "externalReviewEffort": "default"}, true, true, true, true, true, "codex", "default"},
		{map[string]any{"externalReviewer": "codex", "externalReviewEffort": "codex_63_ultra"}, true, true, true, true, true, "codex", "codex_63_ultra"},
		{map[string]any{"externalReviewer": "claude", "externalReviewEffort": "max"}, true, true, true, true, true, "claude", "max"},
		{map[string]any{"externalReviewer": "orca"}, true, true, true, true, true, "orca", "max"},
		{map[string]any{"reproBeforeFixEnabled": false}, false, true, true, true, true, "orca", "max"},
		{map[string]any{"antiBloatGuardEnabled": false}, false, false, true, true, true, "orca", "max"},
		{map[string]any{"plainExplainReminderEnabled": false}, false, false, false, true, true, "orca", "max"},
		{map[string]any{"confirmRequirementsEnabled": false, "externalReviewEnabled": false, "externalReviewer": "auto", "externalReviewEffort": "max"}, false, false, false, false, false, "auto", "max"},
	} {
		got, err := Update(dir, tc.patch, true)
		if err != nil || got.ReproBeforeFixEnabled != tc.repro || got.AntiBloatGuardEnabled != tc.anti || got.PlainExplainReminderEnabled != tc.plain || got.ConfirmRequirementsEnabled != tc.confirm || got.ExternalReviewEnabled != tc.extReview || got.ExternalReviewer != tc.reviewer || got.ExternalReviewEffort != tc.effort || got.PlanTier != "free" || got.BoostEnabled {
			t.Fatalf("patch %+v: %+v %v", tc.patch, got, err)
		}
	}
	before := Read(dir)
	for _, bad := range []map[string]any{
		{"reproBeforeFixEnabled": "on"}, {"antiBloatGuardEnabled": 1}, {"plainExplainReminderEnabled": "true"},
		{"reproBeforeFixEnabled": nil}, {"confirmRequirementsEnabled": "on"}, {"externalReviewEnabled": 1},
		{"externalReviewer": "gemini"}, {"externalReviewer": 123}, {"externalReviewer": nil},
		{"externalReviewEffort": "ultra"}, {"externalReviewEffort": 1}, {"externalReviewEffort": nil},
	} {
		_, err := Update(dir, bad, true)
		var issue *Error
		if !errors.As(err, &issue) || issue.Status != 400 || !reflect.DeepEqual(before, Read(dir)) {
			t.Fatalf("bad %+v: err=%v, settings mutated", bad, err)
		}
	}
}

func TestConflictsAndValidation(t *testing.T) {
	dir := t.TempDir()
	for _, tc := range []struct {
		patch        map[string]any
		tier         string
		boost, check bool
	}{
		{map[string]any{"planTier": "paid"}, "paid", true, true},
		{map[string]any{"boostEnabled": false, "autoUpdateCheck": false}, "paid", false, false},
		{map[string]any{"planTier": "paid", "autoUpdateInstall": true}, "paid", false, true},
		{map[string]any{"planTier": "free", "boostEnabled": true, "autoUpdateCheck": false, "autoUpdateInstall": true}, "free", false, false},
		{map[string]any{"boostEnabled": true}, "paid", true, false},
	} {
		got, err := Update(dir, tc.patch, false)
		if err != nil || got.PlanTier != tc.tier || got.BoostEnabled != tc.boost || got.ConfiguredByUser || got.AutoUpdateCheck != tc.check {
			t.Fatalf("patch %+v: %+v %v", tc.patch, got, err)
		}
	}
	initial := Read(dir)
	for _, patch := range []map[string]any{nil, {"autoRetryMax": 51}, {"planTier": "free", "boostEnabled": 1}, {"strictDeliveryMode": "on"}, {"lightExecutorModel": "high"}, {"deliveryTestCommand": "npm test\r\necho ok"}, {"deliveryTestCommand": false}, {"deliveryTestCommand": strings.Repeat("x", 241)}} {
		_, err := Update(dir, patch, true)
		var issue *Error
		if !errors.As(err, &issue) || issue.Status != 400 || !reflect.DeepEqual(initial, Read(dir)) {
			t.Fatalf("%+v: %v, changed file or invalid status", patch, err)
		}
	}
}

func TestCorruptAndLocked(t *testing.T) {
	dir := t.TempDir()
	for _, raw := range []string{"\ufeff", "[]", "null", "{invalid", `{"autoRetryMax":4}{}`} {
		seed(t, dir, raw)
		if got := Read(dir); !reflect.DeepEqual(got, Default()) {
			t.Errorf("unsafe fallback %+v", got)
		}
		_, err := Update(dir, map[string]any{"planTier": "paid"}, true)
		var issue *Error
		disk, readErr := os.ReadFile(filepath.Join(dir, "settings.json"))
		if !errors.As(err, &issue) || issue.Code != "SETTINGS_CORRUPT" || issue.Status != 409 || issue.Retryable || string(disk) != raw || readErr != nil {
			t.Fatalf("corrupt %q: %v %v %s", raw, err, readErr, disk)
		}
	}
	t.Setenv("AGY_CMD_SETTINGS_LOCK_WAIT_MS", "10")
	lock := filepath.Join(dir, ".settings.lock")
	original := fmt.Sprintf(`{"token":"holder","pid":%d}`, os.Getpid())
	if err := os.WriteFile(lock, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := Update(dir, map[string]any{"autoRetryMax": 5}, true)
	var issue *Error
	disk, readErr := os.ReadFile(lock)
	if !errors.As(err, &issue) || issue.Code != "SETTINGS_LOCK_TIMEOUT" || !issue.Retryable || issue.Status != 503 || string(disk) != original || readErr != nil {
		t.Fatalf("held lock %v %v %s", err, readErr, disk)
	}
}

func TestStatsAndTerminalStar(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("AGY_CMD_SETTINGS_LOCK_WAIT_MS", "4000")
	const workers = 10
	var group sync.WaitGroup
	for i := 0; i < workers; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			if err := RecordRetry(dir, strings.Repeat("c", 64)); err != nil {
				t.Error(err)
			}
		}()
	}
	group.Wait()
	got := Read(dir)
	if got.Stats.TotalAutoRetries != workers || len(got.Stats.LastAutoRetryConvID) != 36 || got.ConfiguredByUser {
		t.Fatalf("retry lost: %+v", got)
	}
	eval := EvaluateStar(dir, got, false)
	if eval["shouldShow"] != true || eval["triggeredAt"] != nil || Read(dir).StarPrompt.TriggeredAt != nil {
		t.Fatalf("read-only mutation: %+v", eval)
	}
	eval = EvaluateStar(dir, got, true)
	if eval["triggeredAt"] == nil || eval["milestoneAutoRetries"] != workers || Read(dir).ConfiguredByUser {
		t.Fatalf("missing trigger: %+v", eval)
	}
	if _, err := SetStar(dir, "copied_cli"); err != nil {
		t.Fatal(err)
	}
	if _, err := Update(dir, map[string]any{"resetStats": true}, true); err != nil {
		t.Fatal(err)
	}
	second, err := SetStar(dir, "clicked")
	if err != nil || second["alreadyResolved"] != true || Read(dir).StarPrompt.State != "copied_cli" || Read(dir).Stats.TotalAutoRetries != 0 {
		t.Fatalf("terminal overwritten: %+v %v", second, err)
	}
}

func TestRecordRetryUsesStopTimestamp(t *testing.T) {
	dir := t.TempDir()
	seed(t, dir, `{"version":3,"updatedAt":"earlier","stats":{"totalAutoRetries":7}}`)
	const now = "2026-12-26T12:11:00.001Z"
	if err := RecordRetry(dir, "session-a", now); err != nil {
		t.Fatal(err)
	}
	s := Read(dir)
	if s.UpdatedAt != "earlier" || s.Stats != (Stats{TotalAutoRetries: 8, LastAutoRetryAt: now, LastAutoRetryConvID: "session-a"}) {
		t.Fatalf("retry time diverged from Stop or changed settings: %+v", s)
	}
	if err := RecordRetry(dir, "session-b"); err != nil {
		t.Fatal(err)
	}
	if stats := Read(dir).Stats; stats.TotalAutoRetries != 9 || stats.LastAutoRetryAt == "" || stats.LastAutoRetryConvID != "session-b" {
		t.Fatal(stats)
	}
}

func TestClaimOnboardingOnce(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("AGY_CMD_SETTINGS_LOCK_WAIT_MS", "4000")
	const clients = 10
	claims := make(chan bool, clients)
	for i := 0; i < clients; i++ {
		go func() {
			claimed, err := ClaimOnboarding(dir, "2026-12-26T12:11:00.000Z")
			if err != nil {
				t.Error(err)
			}
			claims <- claimed
		}()
	}
	n := 0
	for i := 0; i < clients; i++ {
		if <-claims {
			n++
		}
	}
	s := Read(dir)
	if n != 1 || !s.OnboardingShown || s.ConfiguredByUser || s.UpdatedAt != "2026-12-26T12:11:00.000Z" {
		t.Fatalf("%d claims %+v", n, s)
	}
	if claimed, err := ClaimOnboarding(dir, "different"); err != nil || claimed || !reflect.DeepEqual(s, Read(dir)) {
		t.Fatalf("rewritten: %v %v", claimed, err)
	}
	seed(t, dir, `{"configuredByUser":true,"onboardingShown":false}`)
	if claimed, err := ClaimOnboarding(dir, ""); claimed || err != nil || Read(dir).OnboardingShown {
		t.Fatalf("configured: %v %v", claimed, err)
	}
}

func TestNodeSettingsParity(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("differential tests require Node 20+")
	}
	cases := []map[string]any{
		{"requireExplicitSubagents": true, "freePlanReviewEnabled": true}, {"requireExplicitSubagents": "true"},
		{"reproBeforeFixEnabled": true}, {"antiBloatGuardEnabled": true}, {"plainExplainReminderEnabled": true},
		{"version": 3, "reproBeforeFixEnabled": true, "antiBloatGuardEnabled": true, "plainExplainReminderEnabled": true},
		{"version": 2, "reproBeforeFixEnabled": "true", "antiBloatGuardEnabled": 1, "plainExplainReminderEnabled": "on"},
		{"version": 2, "reproBeforeFixEnabled": true, "antiBloatGuardEnabled": nil},
		{}, {"version": nil, "autoRetryMax": nil, "autoRetryScope": "goal_only", "boostAfterPlanApproval": true},
		{"version": "1", "configuredByUser": false, "autoRetryScope": "goal_only", "deliveryTestGateEnabled": true, "deliveryTestCommand": "  npm run test && go test ./... "},
		{"planTier": "paid", "boostEnabled": true, "boostAfterPlanApproval": true, "autoRetryMode": "infinite", "autoRetryMax": 800, "strictDeliveryMode": true, "lightExecutorMode": "plan_approved", "lightExecutorModel": "same_low", "prePlanReviewEnabled": true, "freePlanReviewEnabled": true},
		{"boostEnabled": true, "autoRetryMode": "off", "integrityGuardEnabled": false, "autoUpdateState": map[string]any{"lastAutoUpdatedUrl": "https://example.com/bad", "failedAt": " yesterday "}, "stats": map[string]any{"totalAutoRetries": "5.4"}, "starPrompt": `{"state":"copied_cli","triggeredAt":" abc ","milestoneAutoRetries":4}`},
		{"version": 3, "lightExecutorMode": "auto", "autoRetryMode": nil, "autoRetryScope": "all_failures", "autoRetryMax": "3.4", "deliveryTestCommand": " npm \ntest   'x  y'\x00  ", "starPrompt": map[string]any{"state": "bad", "triggeredAt": false, "resolvedAt": strings.Repeat("a", 78)}},
	}
	prompts := []string{"这次不用重试", "最多重试 五十 次", "retry up to 123 times", "把cmd自动重试次数改成2次", "无限次自动重试", "retry until all pass", "Do not retry", "这次重试 0 次", "重试 十七 次", "普通任务"}
	input, _ := json.Marshal([]any{cases, prompts})
	cmd := exec.Command("node", "--input-type=module", "-e", `
 import fs from "node:fs";
 import * as s from "../../hooks/lib/settings.mjs";
 const [cases,prompts]=JSON.parse(fs.readFileSync(0,"utf8"));
 console.log(JSON.stringify([cases.map(c=>[s.normalizeSettings(c),s.formatRetrySummaryZh(c),s.formatDeliveryGateSummaryZh(c),s.formatIntegrityGuardSummaryZh(c),s.formatStrictDeliverySummaryZh(c),s.formatLightExecutorSummaryZh(c),s.formatPrePlanReviewSummaryZh(c),s.formatPlanReviewSummaryZh(c)]),prompts.map(s.parseTurnRetryOverride)]));
 `)
	cmd.Stdin = bytes.NewReader(input)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, output)
	}
	var normalized, overrides []any
	for _, raw := range cases {
		s := Normalize(raw)
		normalized = append(normalized, []any{s, s.RetrySummary(), s.DeliverySummary(), s.IntegritySummary(), s.StrictSummary(), s.LightSummary(), s.PrePlanSummary(), s.ReviewSummary()})
	}
	for _, prompt := range prompts {
		overrides = append(overrides, ParseRetryOverride(prompt))
	}
	ours, _ := json.Marshal([]any{normalized, overrides})
	var a, b [][]any
	if json.Unmarshal(ours, &a) != nil || json.Unmarshal(output, &b) != nil {
		t.Fatalf("bad output %s %s", ours, output)
	}
	for i := range a {
		for j := range a[i] {
			if !reflect.DeepEqual(a[i][j], b[i][j]) {
				t.Errorf("case %d/%d: Go %#v; Node %#v", i, j, a[i][j], b[i][j])
			}
		}
	}
}
