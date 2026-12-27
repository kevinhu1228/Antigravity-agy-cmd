// Package replay exposes pure decisions only to a test binary. It has no
// import path in the release program. See scripts/native/replay.mjs.
package replay

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	"github.com/zou172866/Antigravity-agy-cmd/internal/hook"
	"github.com/zou172866/Antigravity-agy-cmd/internal/policy"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

type obj = protocol.Object
type request struct {
	Cwd  string `json:"cwd"`
	Name string `json:"name"`
	Args []any  `json:"args"`
	Now  int64  `json:"nowMs"`
}

func (r request) arg(i int) any {
	if len(r.Args) > i {
		return r.Args[i]
	}
	return nil
}
func (r request) str(i int) string { s, _ := r.arg(i).(string); return s }
func (r request) object(i int) obj { return protocol.Obj(r.arg(i)) }
func (r request) env(i int) func() {
	var keys []string
	if d := r.object(i); d != nil {
		for _, k := range []string{"AGY_CMD_SESSION_LOCK_WAIT_MS", "AGY_CMD_SETTINGS_LOCK_WAIT_MS", "AGY_CMD_DIAGNOSTICS_LOCK_WAIT_MS", "AGY_CMD_UI_ONLY", "AGY_CMD_STATE_DIR", "PLUGIN_DATA", "ANTIGRAVITY_GEMINI_DIR", "ANTIGRAVITY_CONFIG_DIR", "GEMINI_CONFIG_DIR", "GEMINI_HOME", "ANTIGRAVITY_PARENT_CONVERSATION_ID", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_SWARM_WORKER", "ANTIGRAVITY_SUBAGENT", "ANTIGRAVITY_VERSION", "ANTIGRAVITY_HOST_VERSION"} {
			_ = os.Setenv(k, protocol.Str(d[k]))
			keys = append(keys, k)
		}
	}
	return func() {
		for _, k := range keys {
			_ = os.Unsetenv(k)
		}
	}
}

func (r request) run(t *testing.T) any {
	s, p, o := r.str(0), r.object(0), r.object(1)
	if v, ok := r.intent(); ok {
		return v
	}
	if v, ok := r.verification(); ok {
		return v
	}
	if v, ok := r.transcript(); ok {
		return v
	}
	switch r.Name {
	case "runSessionStart", "runPreInvocation", "runPreToolUse", "runPostToolUse", "runStop":
		root := r.Cwd
		if root == "" {
			t.Fatal("missing isolated plugin root")
		}
		return hook.Run(strings.TrimPrefix(r.Name, "run"), root, protocol.Maybe(r.arg(0)), time.UnixMilli(int64(protocol.Int(r.arg(2), int(r.Now)))))
	case "reconcileEventsWithTranscript":
		return evidence.Reconcile(r.objects(0), r.object(1), r.object(2))
	case "collectTurnIntegrityFacts":
		return evidence.Integrity(r.objects(0), int64(protocol.Int(r.arg(1))), protocol.Int(r.arg(2), -1), r.str(3))
	case "collectActiveTestWeakening":
		return evidence.Weakening(r.objects(0), int64(protocol.Int(r.arg(1))), r.arg(2) == true, protocol.Int(r.arg(3), -1))
	case "evaluatePreToolUse", "evaluateStop", "evaluatePreInvocation":
		opts := r.object(3)
		if opts == nil {
			opts = obj{}
		}
		if opts["nowMs"] == nil {
			opts["nowMs"] = r.Now
		}
		opts["retryCLI"] = strings.TrimSuffix(hook.CLIStatus(r.Cwd), "--status") + "--auto-retry 5"
		ctx := policy.New(p, r.objects(1), r.object(2), opts)
		if r.Name == "evaluatePreInvocation" {
			return ctx.BeforeInvocation()
		}
		if r.Name == "evaluateStop" {
			return ctx.Stop()
		}
		return ctx.BeforeTool()
	case "analyzeEventMetrics":
		return evidence.Analyze(r.objects(0), int64(protocol.Int(r.arg(1))), protocol.Int(r.arg(2), -1))
	case "classifyToolEvents":
		return evidence.Classify(p, int64(protocol.Int(r.arg(1), int(r.Now))), r.object(2))
	case "detectHardFakeGreenCommand", "detectFakeGreenTestCommand":
		hit := command.Mask(s)
		if hit.Reason == "" || r.Name == "detectHardFakeGreenCommand" && !hit.Hard {
			return nil
		}
		if r.Name == "detectHardFakeGreenCommand" {
			return obj{"reason": hit.Reason, "match": hit.Match}
		}
		return hit
	case "isFilteredTestSubsetCommand":
		return command.Filtered(s)
	case "isReadOnlyInspectCommand":
		return command.ReadOnly(s)
	case "hasVerifyCommand":
		return command.Verify(s)
	case "parseStrictAndChain":
		return command.Strict(s, o["allowPowerShellFailFast"] == true, o["allowSafePreVerifySetup"] == true)
	case "peelLeadingCdSegments":
		d, b, n, u := command.Peel(s, r.str(1))
		return obj{"dir": d, "rest": b, "peeled": n, "unsafe": u}
	case "collapseUnquotedWhitespace":
		return command.CollapseWhitespace(s)
	case "normalizeCustomSegment":
		return command.Normalize(s)
	case "unwrapCliFilterCommand":
		return command.Unwrap(s).Executed
	case "isTrackableToolPayload":
		return protocol.ToolOf(p).Trackable()
	case "normalizeBareTool":
		return protocol.NormalizeTool(s, r.arg(1))
	case "resolveConversationId":
		defer r.env(1)()
		return protocol.Conversation(p)
	case "sanitizeConversationId":
		return protocol.Key(s)
	case "sanitizeSnippet":
		return textutil.Snippet(s, protocol.Int(r.arg(1), 40))
	case "unwrapUserRequestText":
		return protocol.UserText(s)
	case "extractActiveSlashCommands":
		found := protocol.Slash(s)
		names := []string{}
		for name := range found {
			names = append(names, name)
		}
		return obj{"$set": names}
	case "parseCompactSlashCommand":
		return protocol.Compact(s)
	case "isCompactSlashCommand":
		return protocol.Compact(s).Requested
	case "isSubagentPayload":
		defer r.env(1)()
		return protocol.Worker(p)
	case "detectHostSurface":
		return protocol.Surface(p)
	case "resolveHostSlashCapability":
		return protocol.Capability(p, r.str(1))
	case "classifyModelTier":
		return protocol.Model(s)
	case "isDowngradedLightModel":
		return protocol.Downgraded(s, protocol.Str(o["activeModel"]), protocol.Str(o["settingsModel"]))
	case "resolveSameLowTarget":
		return protocol.SameLow(s, r.str(1))
	}
	t.Fatalf("unknown replay function %q", r.Name)
	return nil
}
func TestReplay(t *testing.T) {
	if os.Getenv("AGY_CMD_REPLAY_BIN") == "" {
		t.Skip("run by scripts/native/replay.mjs")
	}
	in := json.NewDecoder(os.Stdin)
	for in.More() {
		var r request
		if e := in.Decode(&r); e != nil {
			t.Fatal(e)
		}
		fromJS(r.Args)
		if e := json.NewEncoder(os.Stdout).Encode(obj{"ok": true, "result": r.run(t)}); e != nil {
			t.Fatal(e)
		}
	}
}
