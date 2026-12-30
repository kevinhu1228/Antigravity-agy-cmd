package panel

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

	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
)

func isolate(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	for _, key := range []string{"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR"} {
		t.Setenv(key, dir)
	}
	for _, pair := range os.Environ() {
		key, _, _ := strings.Cut(pair, "=")
		if strings.HasPrefix(key, "AGY_") || strings.HasPrefix(key, "ANTIGRAVITY_") || strings.HasPrefix(key, "GEMINI_") || strings.HasPrefix(key, "SIDECAR_") || key == "PLUGIN_DATA" || key == "PLUGIN_ROOT" {
			t.Setenv(key, "")
		}
	}
	root, state := filepath.Join(dir, "config", "plugins", "agy-cmd"), filepath.Join(dir, "state")
	writeFile(t, filepath.Join(root, "plugin.json"), `{"name":"agy-cmd","version":"2.18.4"}`)
	t.Setenv("AGY_CMD_STATE_DIR", state)
	return root, state
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestResumeKeepsJournalAndCheckpointsIntact(t *testing.T) {
	_, dir := isolate(t)
	prefix := filepath.Join(dir, "sessions", "a")
	const cp = `{"through":"last","pending":["late.jsonl"]}`
	const line = `{"eventId":"last","kind":"cmd","cmd":"npm test","failed":true,"isVerify":true}`
	writeFile(t, prefix+".state.json", `{"swarmActive":true,"lastUserInput":"private","rev":"4","journalCheckpoint":`+cp+`,"journalGap":true}`)
	writeFile(t, prefix+".events.jsonl", line+"\n")
	late := filepath.Join(prefix+".pending", "late.jsonl")
	writeFile(t, late, line+"\n")
	if err := resume(dir, "a"); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{prefix + ".events.jsonl", late} {
		if data, err := os.ReadFile(file); err != nil || string(data) != line+"\n" {
			t.Errorf("resume touched receipts: %s (%v)", file, err)
		}
	}
	b, err := os.ReadFile(prefix + ".state.json")
	var obj object
	if err != nil || json.Unmarshal(b, &obj) != nil {
		t.Fatal("unreadable resume", err)
	}
	expected := object{}
	if json.Unmarshal([]byte(cp), &expected) != nil || !reflect.DeepEqual(obj["journalCheckpoint"], expected) ||
		obj["journalGap"] != true || obj["swarmActive"] != false || obj["lastUserInputHash"] == nil ||
		obj["rev"] != float64(5) || bytes.Contains(b, []byte("private")) {
		t.Fatalf("unsafe resume: %s", b)
	}
}

func seedSession(t *testing.T, state, id string) {
	t.Helper()
	writeFile(t, filepath.Join(state, "sessions", id+".state.json"), `{
  "version":1,"rev":6,"userTurnCount":4,"turnAutoRetries":2,"debugTurnStreak":3,
  "swarmActive":true,"goalActive":true,"turnUnattendedGoal":true,"boostDetected":true,
  "swarmLastActivityStep":9,"swarmClearedAfterKey":"__manual__","goalLastStartKey":"goal-5",
  "lastInitialNumSteps":10,"goalClearedAtStep":12,"sessionForbidsSubagents":true,
  "lastTurnSignals":{"leadingGoal":true,"leadingSwarm":true,"leadingAutonomy":true,"activeSlash":["goal","plan","swarm"]},
  "lastStopOutcome":{"decision":"allow","verificationStatus":"failed","exitReason":"review_retry_exhausted","ts":17123},
  "deliveryGate":{"required":true},"unknownField":"keep"
 }`)
}

func TestPanelStopReasons(t *testing.T) {
	for reason, hint := range map[string]string{
		"host_rate_limit_or_runaway":             "限流",
		"user_denied_tool_permission":            "拒绝",
		"native_goal_ended":                      "/goal 已结束",
		"dangling_grill_me_missing_ask_question": "补发提问卡片",
		"dangling_ask_already_retried":           "不再重试",
		"future_host_reason":                     "future_host_reason",
	} {
		got := stopOutcome(object{"exitReason": reason}).(object)
		if got["exitReason"] != reason || !strings.Contains(got["exitReasonZh"].(string), hint) {
			t.Errorf("%s: %v", reason, got)
		}
	}
}

func TestNodeStateParity(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("differential tests require Node 20+")
	}
	root, state := isolate(t)
	seedSession(t, state, "conv-123456789")
	writeFile(t, filepath.Join(state, "settings.json"), `{"version":3,"planTier":"paid","boostEnabled":true,"strictDeliveryMode":true,"autoUpdateInstall":true,"stats":{"totalAutoRetries":4},"lightExecutorMode":"plan_approved","lightExecutorModel":"same_low","autoUpdateState":{"lastAutoUpdatedVersion":"2.18.4","lastAutoUpdatedFrom":"2.17.9"}}`)
	t.Setenv("AGY_CMD_DISABLE_AUTO_UPDATE_CHECK", "1")
	js := exec.Command("node", "--input-type=module", "-e", `
 import {buildPanelStatePayload} from "../../sidecars/panel/api-handler.mjs";
 const [root,state]=process.argv.slice(1);
 console.log(JSON.stringify(buildPanelStatePayload(state,"conv-123456789",{markStarTriggered:false,pluginRoot:root})));
 `, root, state)
	out, err := js.CombinedOutput()
	if err != nil {
		t.Fatalf("Node: %v %s", err, out)
	}
	var baseline, got object
	if err = json.Unmarshal(out, &baseline); err != nil {
		t.Fatal(err)
	}
	status, payload := DispatchFor(root)("/api/state", object{"conversationId": "conv-123456789"}, state, false)
	raw, _ := json.Marshal(payload)
	if err = json.Unmarshal(raw, &got); err != nil || status != 200 {
		t.Fatalf("native: %v %d", err, status)
	}
	for key, v := range baseline {
		if !reflect.DeepEqual(got[key], v) {
			t.Errorf("%s: Go=%+v Node=%+v", key, got[key], v)
		}
	}
	if len(got) != len(baseline) {
		t.Errorf("field count Go=%d Node=%d", len(got), len(baseline))
	}
	if settings.Read(state).StarPrompt.TriggeredAt != nil {
		t.Fatal("read-only state triggered prompt")
	}
}

func TestResumeWatermarksAndSettings(t *testing.T) {
	root, state := isolate(t)
	dispatch := DispatchFor(root)
	seedSession(t, state, "sample")
	code, payload := dispatch("/api/resume-normal-session", object{"conversationId": " sample "}, state, false)
	if code != 200 || payload["ok"] != true {
		t.Fatalf("%d %+v", code, payload)
	}
	s, err := store.New(state, "sample").Read()
	if err != nil {
		t.Fatal(err)
	}
	expected := object{"rev": 7, "manualResumePending": true, "swarmActive": false, "swarmClearedAtStep": float64(10), "swarmClearedAfterKey": "step:10", "goalActive": false, "goalClearedAtStep": float64(12), "goalClearedAfterKey": "goal-5", "turnUnattendedGoal": false, "boostDetected": false, "sessionForbidsSubagents": true, "unknownField": "keep"}
	for key, v := range expected {
		if s[key] != v {
			t.Errorf("%s: %#v want %#v", key, s[key], v)
		}
	}
	signals := s["lastTurnSignals"].(object)
	if !reflect.DeepEqual(signals["activeSlash"], []any{"plan"}) || signals["leadingGoal"] != false || signals["leadingSwarm"] != false || signals["leadingAutonomy"] != false {
		t.Fatal(signals)
	}
	if _, ok := s["deliveryGate"]; !ok {
		t.Error("lost delivery obligation")
	}
	for _, sample := range []struct {
		route   string
		payload object
		status  int
	}{
		{"/api/settings", object{"planTier": "paid", "strictDeliveryMode": true, "requireExplicitSubagents": true}, 200},
		{"/api/settings", object{"requireExplicitSubagents": "false"}, 400},
		{"/api/settings", object{"lightExecutorModel": "invalid"}, 400},
		{"/api/settings", object{"deliveryTestCommand": "npm test; echo ok"}, 400},
		{"/api/dismiss-onboarding", object{}, 200},
		{"/api/star-prompt", object{"state": "pending"}, 400},
		{"/api/star-prompt", object{"state": "dismissed", "__proto__": true}, 400},
		{"/api/star-prompt", object{"state": "copied_cli"}, 200},
		{"/api/star-prompt", object{"state": "clicked"}, 200},
		{"/api/resume-normal-session", object{}, 400},
		{"/api/resume-normal-session", object{"conversationId": "x", "foo": false}, 400},
		{"/api/reset-diagnostics", object{"extra": true}, 400},
		{"/api/reset-diagnostics", object{}, 200},
		{"/api/not-found", object{}, 404},
	} {
		code, body := dispatch(sample.route, sample.payload, state, false)
		if code != sample.status || body["ok"] != (code < 400) {
			t.Fatalf("%s: %d %+v", sample.route, code, body)
		}
	}
	saved := settings.Read(state)
	if !saved.RequireExplicitSubagents || !saved.BoostEnabled || !saved.StrictDeliveryMode || !saved.GateEnabled() || saved.DeliveryTestGateEnabled || saved.StarPrompt.State != "copied_cli" {
		t.Fatal(saved)
	}
}

func TestLockSafety(t *testing.T) {
	root, state := isolate(t)
	dispatch := DispatchFor(root)
	seedSession(t, state, "busy")
	t.Setenv("AGY_CMD_SESSION_LOCK_WAIT_MS", "10")
	t.Setenv("AGY_CMD_SETTINGS_LOCK_WAIT_MS", "10")
	for _, test := range []struct{ lock, route, code string }{
		{".settings.lock", "/api/settings", "SETTINGS_LOCK_TIMEOUT"},
		{"sessions/busy.lock", "/api/resume-normal-session", "SESSION_LOCK_TIMEOUT"},
	} {
		path := filepath.Join(state, test.lock)
		data := fmt.Sprintf(`{"pid":%d,"token":"keep"}`, os.Getpid())
		writeFile(t, path, data)
		code, body := dispatch(test.route, object{"conversationId": "busy"}, state, false)
		if code != 503 || body["code"] != test.code || body["retryable"] != true {
			t.Errorf("%s: %d %v", test.route, code, body)
		}
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, []byte(data)) {
			t.Fatalf("lock modified %v", err)
		}
	}
	if _, err := os.Stat(filepath.Join(state, "settings.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("uncommitted settings file")
	}
}

func TestConcurrentStateSnapshot(t *testing.T) {
	root, state := isolate(t)
	dispatch := DispatchFor(root)
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if code, body := dispatch("/api/state", object{}, state, false); code != 200 || body["ok"] != true {
				t.Error(code, body)
			}
		}()
	}
	wg.Wait()
}

func TestEmptySelectionCannotResumeStartupConversation(t *testing.T) {
	root, state := isolate(t)
	seedSession(t, state, "original")
	m := management{root: root, dir: state, conversation: "original"}
	if _, body := m.dispatch("/api/state", object{}, false); body["activeSession"] == nil {
		t.Fatal("initial state did not use the bound session")
	}
	for _, value := range []any{"", "  ", nil, []any{}} {
		data := object{"conversationId": value}
		if code, body := m.dispatch("/api/state", data, false); code != 200 || body["activeSession"] != nil {
			t.Errorf("explicit empty selection fell back to startup: %v", value)
		}
		if code, _ := m.dispatch("/api/resume-normal-session", data, false); code != 400 {
			t.Errorf("resume on empty selection: %d", code)
		}
	}
	if code, _ := m.dispatch("/api/resume-normal-session", object{}, false); code != 400 {
		t.Errorf("resume without explicit selection: %d", code)
	}
	s, err := store.New(state, "original").Read()
	if err != nil || s["rev"] != 6 || s["swarmActive"] != true {
		t.Fatal("changed the wrong session", err, s["rev"])
	}
}
