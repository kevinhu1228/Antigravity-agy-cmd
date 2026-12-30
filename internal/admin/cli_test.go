package admin

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
)

type harness struct {
	t                  *testing.T
	source, cfg, state string
}

func tempCLI(t *testing.T) harness {
	t.Helper()
	dir := t.TempDir()
	for _, key := range []string{"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR"} {
		t.Setenv(key, dir)
	}
	for _, key := range []string{"AGY_CMD_STATE_DIR", "AGY_CMD_SETTINGS_LOCK_WAIT_MS", "AGY_CMD_UPDATE_LOCK_WAIT_MS", "PLUGIN_DATA", "GEMINI_HOME", "GEMINI_CONFIG_DIR", "ANTIGRAVITY_CONFIG_DIR", "ANTIGRAVITY_GEMINI_DIR"} {
		t.Setenv(key, "")
	}
	t.Setenv("AGY_CMD_SETTINGS_LOCK_WAIT_MS", "50")
	t.Setenv("AGY_CMD_UPDATE_LOCK_WAIT_MS", "50")
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	return harness{t, root, filepath.Join(dir, "配置 space"), filepath.Join(dir, "state")}
}

func (h harness) args(args []string) []string {
	return append([]string{"--config-dir", h.cfg, "--state-dir", h.state}, args...)
}

func (h harness) invoke(status int, args ...string) string {
	h.t.Helper()
	var out, errOut bytes.Buffer
	code := Run(h.source, h.args(args), &out, &errOut)
	if code != status {
		h.t.Fatalf("args %v, want %d, got %d: %s %s", args, status, code, out.String(), errOut.String())
	}
	if status == 0 && errOut.Len() != 0 {
		h.t.Errorf("unexpected stderr %s", errOut.String())
	}
	return out.String()
}

func (h harness) json(status int, args ...string) map[string]any {
	h.t.Helper()
	text := h.invoke(status, append(args, "--json")...)
	var result map[string]any
	if err := json.Unmarshal([]byte(text), &result); err != nil {
		h.t.Fatalf("bad json %v %s", err, text)
	}
	return result
}

func write(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestNodeCLIParity(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("differential tests need Node 20+")
	}
	h := tempCLI(t)
	cli := filepath.Join(h.source, "skills", "agy-cmd", "scripts", "setup-auto-router.mjs")
	cases := [][]string{
		{}, {"--help"}, {"--status", "--tier"}, {"--status=abc"}, {"--sync-check", "--json"}, {"--status", "--json"}, {"--tier", "--json"},
		{"--auto-retry", "--json"}, {"--auto-retry=-1", "--boost", "bad"}, {"--plan-tier", "free", "--boost=on"}, {"--auto-retry", "-2"}, {"--auto-retry", "bad"},
		{"--light-executor-model", "xhigh"}, {"--delivery-test-cmd", "--status"}, {"constructor"}, {"--pre-plan-review", "on", "--nonexistent"}, {"--integrity-guard=on", "--strict-delivery=off", "--json"}, {"--repro-before-fix=on", "--anti-bloat-guard=off", "--json"}, {"--repro-before-fix", "bad"},
	}
	for _, args := range cases {
		file := filepath.Join(h.state, "settings.json")
		initial := "\ufeff" + `{"version":3,"planTier":"paid","boostEnabled":false,"deliveryTestCommand":"npm test && go test ./...","stats":{"totalAutoRetries":2},"starPrompt":{"state":"copied_cli"}}`
		write(t, file, initial)
		var original, originalErr bytes.Buffer
		child := exec.Command(node, append([]string{cli}, h.args(args)...)...)
		child.Stdout = &original
		child.Stderr = &originalErr
		child.Run()
		if child.ProcessState == nil {
			t.Fatal("node did not start")
		}
		write(t, file, initial)
		var out, errOut bytes.Buffer
		code := Run(h.source, h.args(args), &out, &errOut)
		if code != child.ProcessState.ExitCode() || errOut.String() != originalErr.String() {
			t.Errorf("args=%v: exit %d/%d stderr: %s vs %s", args, code, child.ProcessState.ExitCode(), errOut.String(), originalErr.String())
		}
		if out.String() == original.String() {
			continue
		}
		// The public Python shim compares these success responses byte for byte.
		if code == 0 && (args[0] == "--tier" || args[0] == "--status") {
			t.Errorf("args=%v: CLI JSON changed: %q vs %q", args, out.String(), original.String())
			continue
		}
		var want, got map[string]any
		if json.Unmarshal(original.Bytes(), &want) != nil || json.Unmarshal(out.Bytes(), &got) != nil {
			t.Errorf("args=%v: stdout %q vs %q", args, out.String(), original.String())
			continue
		}
		for _, response := range []map[string]any{want, got} {
			if settings, ok := response["settings"].(map[string]any); ok {
				delete(settings, "updatedAt")
			}
		}
		if !reflect.DeepEqual(want, got) {
			t.Errorf("args=%v: %v vs %v", args, got, want)
		}
	}
}

func TestAllSettingsFlags(t *testing.T) {
	h := tempCLI(t)
	got := h.json(0, "--auto-retry", "5", "--retry-scope", "goal_only", "--plan-tier", "paid", "--boost", "off",
		"--boost-after-plan-approval", "on", "--pre-plan-review", "on", "--free-plan-review", "on", "--light-executor", "plan_approved",
		"--light-executor-model", "same_low", "--delivery-test-gate", "on", "--delivery-test-cmd", "  npm run typecheck  &&  npm test  ",
		"--free-fallback", "off", "--plan-fallback", "off", "--auto-update-check", "off", "--auto-update-install", "off", "--update-source", "cn", "--strict-delivery", "on", "--integrity-guard=off", "--repro-before-fix", "on", "--anti-bloat-guard=on",
		"--confirm-requirements", "on", "--external-review=on", "--external-reviewer", "claude", "--external-review-effort", "default")
	s := got["settings"].(map[string]any)
	fields := map[string]any{"autoRetryMode": "count", "autoRetryMax": float64(5), "autoRetryScope": "goal_only", "planTier": "paid", "boostEnabled": false, "boostAfterPlanApproval": true, "prePlanReviewEnabled": true, "freePlanReviewEnabled": true, "lightExecutorMode": "plan_approved", "lightExecutorModel": "same_low", "deliveryTestGateEnabled": true, "deliveryTestCommand": "npm run typecheck && npm test", "freeFallbackEnabled": false, "planFallbackEnabled": false, "autoUpdateCheck": false, "autoUpdateInstall": false, "updateSource": "cn", "strictDeliveryMode": true, "integrityGuardEnabled": false, "reproBeforeFixEnabled": true, "antiBloatGuardEnabled": true, "confirmRequirementsEnabled": true, "externalReviewEnabled": true, "externalReviewer": "claude", "externalReviewEffort": "default", "onboardingShown": true, "configuredByUser": true}
	for key, want := range fields {
		if s[key] != want {
			t.Errorf("%s=%v, want %v", key, s[key], want)
		}
	}
	path := filepath.Join(h.state, "settings.json")
	before := read(t, path)
	for _, args := range [][]string{{"--auto-retry", "51"}, {"--plan-tier", "free", "--boost", "on"}, {"--delivery-test-cmd", "npm test; whoami"}, {"--delivery-test-cmd", "npm test\nwhoami"}} {
		h.invoke(1, args...)
		if read(t, path) != before {
			t.Fatalf("invalid command changed file: %v", args)
		}
	}
	if sum := summary(settings.Default()); !strings.Contains(sum, "缺陷先复现=关闭 | 反过度设计=关闭 | 动工前复述=关闭 | 外部跨模型复核=关闭") {
		t.Fatalf("unexpected default summary: %s", sum)
	}
	onS := settings.Default()
	onS.ReproBeforeFixEnabled, onS.AntiBloatGuardEnabled, onS.ConfirmRequirementsEnabled, onS.ExternalReviewEnabled, onS.ExternalReviewer = true, true, true, true, "codex"
	if sum := summary(onS); !strings.Contains(sum, "缺陷先复现=开启（新主会话） | 反过度设计=开启（新主会话） | 动工前复述=开启（新主会话） | 外部跨模型复核=开启（codex·最高思考，新主会话）") {
		t.Fatalf("unexpected enabled summary: %s", sum)
	}
	onS.RequireExplicitSubagents = true
	if sum := summary(onS); !strings.Contains(sum, "外部跨模型复核=已暂停（受禁派工限制，codex·最高思考）") {
		t.Fatalf("unexpected paused summary: %s", sum)
	}
	onS.RequireExplicitSubagents = false
	onS.ExternalReviewEffort = "codex_63_ultra"
	if sum := summary(onS); !strings.Contains(sum, "外部跨模型复核=开启（codex·Codex 6.3 Ultra，新主会话）") {
		t.Fatalf("unexpected codex_63_ultra summary: %s", sum)
	}
	s = h.json(0, "--reset-stats", "--plan-tier", "free", "--auto-retry", "-1", "--auto-update-install", "on", "--delivery-test-cmd=")["settings"].(map[string]any)
	if s["deliveryTestCommand"] != "" || s["autoRetryMode"] != "infinite" || s["autoUpdateCheck"] != true || s["boostEnabled"] != false {
		t.Fatal(s)
	}
	lock := filepath.Join(h.state, ".settings.lock")
	write(t, lock, fmt.Sprintf(`{"pid":%d,"token":"keep"}`, os.Getpid()))
	if v := h.json(3, "--auto-retry", "3"); v["code"] != "SETTINGS_LOCK_TIMEOUT" || v["retryable"] != true {
		t.Fatal(v)
	}
	if err := os.Remove(lock); err != nil {
		t.Fatal(err)
	}
	write(t, path, "{broken")
	if v := h.json(2, "--auto-retry", "3"); v["code"] != "SETTINGS_CORRUPT" || read(t, path) != "{broken" {
		t.Fatal(v)
	}
}

func TestInstallLifecycle(t *testing.T) {
	h := tempCLI(t)
	t.Setenv("PATH", h.cfg) // A status probe must not contact a real gh installation.
	config := filepath.Join(h.cfg, "config.json")
	write(t, config, `{"plugins":{"agy-dart":{"enabled":true},"agy-cmd":{"custom":"leave"}},"other":9007199254740995}`)
	p := filepath.Join(h.cfg, "plugins", "agy-cmd")
	if v := h.json(0, "--install"); v["mode"] != "plugin" || v["syncedBundle"] != true {
		t.Fatal(v)
	}
	if _, err := os.Stat(filepath.Join(h.state, "settings.json")); !os.IsNotExist(err) {
		t.Errorf("fresh install initialized settings: %v", err)
	}
	for _, key := range []string{"agy-dart", "custom", "9007199254740995"} {
		if !strings.Contains(read(t, config), key) {
			t.Fatalf("lost config: %s", key)
		}
	}
	if v := h.json(0, "--sync-check"); v["ok"] != true {
		t.Fatal(v)
	}
	if status := h.invoke(0, "--status"); !strings.Contains(status, "安装后重要提醒") || !strings.Contains(status, "sidecar://agy-cmd/panel/") || strings.Contains(status, "gh api") {
		t.Fatal(status)
	}
	write(t, filepath.Join(p, "rules", "mine.local.md"), "keep")
	write(t, filepath.Join(p, "obsolete"), "old")
	write(t, filepath.Join(h.state, "settings.json"), `{"version":2,"planTier":"paid","boostEnabled":true,"boostAfterPlanApproval":true,"starPrompt":{"state":"clicked"}}`)
	h.json(0, "--install")
	if _, err := os.Stat(filepath.Join(p, "obsolete")); !os.IsNotExist(err) {
		t.Errorf("obsolete not cleared %v", err)
	}
	if read(t, filepath.Join(p, "rules", "mine.local.md")) != "keep" {
		t.Fatal("lost local rules")
	}
	if raw := read(t, filepath.Join(h.state, "settings.json")); !strings.Contains(raw, `"version": 3`) || !strings.Contains(raw, `"boostAfterPlanApproval": false`) || !strings.Contains(raw, "clicked") {
		t.Fatal(raw)
	}
	copy := h
	copy.source = p
	rule := filepath.Join(p, "rules", "AGENTS.md")
	original := read(t, rule)
	write(t, rule, original+"x")
	copy.json(2, "--sync-check")
	copy.json(0, "--install")
	if read(t, rule) != original {
		t.Error("in-place repair failed")
	}
	copy.json(0, "--sync-check")
	if v := h.json(0, "--remove"); v["enabled"] != false {
		t.Fatal(v)
	}
	if v := h.json(0, "--status"); v["enabled"] != false || v["ok"] != false {
		t.Fatal(v)
	}
	write(t, config, "{broken")
	h.invoke(1, "--remove")
	if read(t, config) != "{broken" {
		t.Fatal("overwrote bad config")
	}
	const malformed = `{"plugins":["other-plugin"]}`
	write(t, config, malformed)
	h.invoke(1, "--remove")
	if read(t, config) != malformed {
		t.Fatal("overwrote other plugin settings")
	}
}

func TestStandaloneReceiptAndMigration(t *testing.T) {
	h := tempCLI(t)
	skill := filepath.Join(h.cfg, "skills", "agy-cmd")
	h.json(1, "--standalone", "--sync-check")
	write(t, filepath.Join(skill, "private.md"), "keep me")
	h.json(0, "--install", "--standalone")
	h.json(0, "--sync-check", "--standalone")
	if v := h.json(0, "--tier"); v["mode"] != "standalone" {
		t.Fatal(v)
	}
	stale := filepath.Join(skill, "references", "workflow-playbook.md")
	write(t, stale, "edited")
	h.json(2, "--sync-check", "--standalone")
	got := h.json(0, "--install")
	if !reflect.DeepEqual(got["preservedLegacySkillFiles"], []any{"private.md", "references/workflow-playbook.md"}) {
		t.Fatalf("backup %v", got)
	}
	backup := got["legacySkillBackupDir"].(string)
	if read(t, filepath.Join(backup, "private.md")) != "keep me" || read(t, filepath.Join(backup, "references", "workflow-playbook.md")) != "edited" {
		t.Fatal("user files lost")
	}
	if _, err := os.Stat(skill); !os.IsNotExist(err) {
		t.Errorf("standalone duplicate %v", err)
	}
	h.json(0, "--sync-check")
}

func TestInstallInvalidConfigIsNotHostOwnership(t *testing.T) {
	h := tempCLI(t)
	config := filepath.Join(h.cfg, "config.json")
	plugin := filepath.Join(h.cfg, "plugins", "agy-cmd")
	for _, raw := range []string{"{broken", "null", "[]", `{"plugins":["another-plugin"]}`} {
		write(t, config, raw)
		var out, errOut bytes.Buffer
		if got := Run(h.source, h.args([]string{"--install", "--json"}), &out, &errOut); got != 1 ||
			out.Len() != 0 || !strings.Contains(errOut.String(), "config.json") {
			t.Fatalf("bad config %q: exit %d, out %s, err %s", raw, got, out.String(), errOut.String())
		}
		if read(t, config) != raw || exists(plugin) {
			t.Fatalf("install wrote to a broken config or its plugin directory: %q", raw)
		}
	}
	// A real host-owned slot must remain a transaction refusal.
	write(t, config, `{"plugins":{"agy-cmd":{"installedFrom":"host"}}}`)
	if v := h.json(2, "--install"); v["reason"] != "managedByHost" || exists(plugin) {
		t.Fatal(v)
	}
}

func TestExplicitConfigProtectsHostSlotWithOtherPluginRoot(t *testing.T) {
	h := tempCLI(t)
	t.Setenv("AGY_CMD_PLUGINS_DIR", t.TempDir())
	cfg := filepath.Join(h.cfg, "config.json")
	plugin := filepath.Join(h.cfg, "plugins", "agy-cmd")
	raw := `{"plugins":{"agy-cmd":{"installedFrom":"host"}}}`
	write(t, cfg, raw)
	if v := h.json(2, "--install"); v["reason"] != "managedByHost" || exists(plugin) || read(t, cfg) != raw {
		t.Fatal("explicit target must retain host ownership", v)
	}
}

func TestReinstallNeverCleansConfiguredState(t *testing.T) {
	h := tempCLI(t)
	h.json(0, "--install")
	plugin := filepath.Join(h.cfg, "plugins", "agy-cmd")
	h.state = filepath.Join(plugin, "data")
	snapshot := filepath.Join(h.state, "sessions", "main.state.json")
	const state = `{"version":1,"sessionForbidsSubagents":true}`
	write(t, snapshot, state)
	var out, errOut bytes.Buffer
	status := Run(h.source, h.args([]string{"--install", "--json"}), &out, &errOut)
	if !isFile(snapshot) || read(t, snapshot) != state {
		t.Fatal("reinstall removed the user session")
	}
	if status != 2 || !strings.Contains(out.String(), "pathConflict") || !strings.Contains(out.String(), "--state-dir") {
		t.Fatalf("refusal needs actionable guidance: %d %s %s", status, out.String(), errOut.String())
	}
	h.state = plugin
	h.json(2, "--install")
}

func TestConfigAliasAndNestedLink(t *testing.T) {
	h := tempCLI(t)
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("uses Node's Windows junction fixture")
	}
	link := func(target, alias string) {
		t.Helper()
		const create = `require('node:fs').symlinkSync(process.argv[1],process.argv[2],process.platform==='win32'?'junction':'dir')`
		if output, err := exec.Command(node, "-e", create, target, alias).CombinedOutput(); err != nil {
			t.Fatalf("link fixture: %v %s", err, output)
		}
	}
	h.json(0, "--install")
	alias := h
	alias.cfg = filepath.Join(filepath.Dir(h.cfg), "linked-config")
	link(h.cfg, alias.cfg)
	for _, flag := range []string{"--sync-check", "--status"} {
		if got := alias.json(0, flag); got["ok"] != true {
			t.Fatal(got)
		}
	}

	// The config directory may point to the user's chosen install root. A
	// nested hooks directory must not redirect the executable outside it.
	plugin := filepath.Join(h.cfg, "plugins", "agy-cmd")
	hooks := filepath.Join(plugin, "hooks")
	outside := filepath.Join(filepath.Dir(h.cfg), "outside")
	if err := os.Rename(hooks, outside); err != nil {
		t.Fatal(err)
	}
	link(outside, hooks)
	if issues := strings.Join(checkHooks(plugin), "\n"); !strings.Contains(issues, "越界") {
		t.Fatalf("external hooks accepted: %v", issues)
	}
	alias.json(2, "--sync-check")
	if err := os.MkdirAll(filepath.Join(h.cfg, "skills"), 0700); err != nil {
		t.Fatal(err)
	}
	link(outside, filepath.Join(h.cfg, "skills", "agy-cmd"))
	if _, err := destination(filepath.Join(h.cfg, "skills", "agy-cmd"), "SKILL.md"); err == nil {
		t.Fatal("standalone writes followed a linked skill")
	}
}

func TestUntrustedDestinations(t *testing.T) {
	h := tempCLI(t)
	p := filepath.Join(h.cfg, "plugins", "agy-cmd")
	head := filepath.Join(p, ".git", "HEAD")
	write(t, head, "ref: refs/heads/main\n")
	if v := h.json(2, "--install"); v["reason"] != "gitCheckout" || !strings.Contains(read(t, head), "main") {
		t.Fatal(v)
	}
	h = tempCLI(t)
	if err := os.MkdirAll(filepath.Join(h.cfg, "plugins", "agy-cmd", "README.md"), 0700); err != nil {
		t.Fatal(err)
	}
	if v := h.json(2, "--install"); v["reason"] != "pathConflict" {
		t.Fatal(v)
	}
}
