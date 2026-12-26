package evidence

import (
	"encoding/base64"
	"regexp"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func payload(tool string, args Object, body string) Object {
	return Object{"toolCall": Object{"name": tool, "args": args}, "toolResponse": body}
}
func TestBackgroundAndPlanEvent(t *testing.T) {
	e := Classify(payload("run_command", Object{"CommandLine": "npm test"}, "Tool is running as a background task with task id: worker/task-77"), 5, nil)
	if len(e) != 1 || e[0]["stepIdx"] != 77 || e[0]["pending"] != true || e[0]["isVerify"] != true {
		t.Error(e)
	}
	d := payload("write_file", Object{"Path": "implementation_plan.md"}, "")
	d["error"] = "Only read-only tools supported"
	e = Classify(d, 10, nil)
	if len(e) != 1 || e[0]["failed"] != true || e[0]["planModeWriteBlocked"] != true {
		t.Error(e)
	}
	d = payload("run_command", Object{"CommandLine": "npm test"}, "")
	d["error"] = "Tool call denied by pre-tool hook: ask"
	if got := Classify(d, 10, nil); len(got) != 0 {
		t.Error(got)
	}
}

func TestUngatedInlineVerifyKeepsBatchIdentity(t *testing.T) {
	d := payload("apply_edits", Object{"edits": []Object{{"path": "a.go"}}, "verify": "go test ./..."}, "1 file written\nVerify [PASS]")
	delete(d, "stepIdx")
	delete(d, "step_idx")
	rows := Classify(d, 50, nil)
	if len(rows) != 2 || rows[0]["inlineBatch"] == nil || rows[0]["inlineBatch"] != rows[1]["inlineBatch"] {
		t.Fatal("unindexed inline verify lost its batch", rows)
	}
}
func TestInlineBatchAndPartialPaths(t *testing.T) {
	args := Object{"edits": []Object{{"path": "a.go"}, {"path": "b.go"}}, "verify": "go test ./..."}
	d := payload("apply_edits", args, "Partial edit applied (1/2 file(s) written)\nApplied:\n- a.go: updated\n\nVerify [FAIL]")
	e := Classify(d, 15, nil)
	if len(e) != 2 || e[0]["failed"] != false || len(p.List(e[0]["editPaths"])) != 1 || e[1]["failed"] != true || e[1]["terminal"] != true {
		t.Fatal(e)
	}
	args["dryRun"] = true
	if len(Classify(d, 15, nil)) != 0 {
		t.Error("dry-run write counted")
	}
}
func TestWrapperConflictNeverClearsFailure(t *testing.T) {
	b := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	for _, s := range []string{"node cli-filter.mjs ", "agy-dart.exe cli-filter "} {
		cmd := s + "--b64 " + b("npm test") + " --orig-b64 " + b("rg missing")
		for _, exit := range []string{"0", "1"} {
			d := payload("run_command", Object{"CommandLine": cmd}, "Command exited with code "+exit+".")
			e := Classify(d, 50, nil)
			if len(e) != 1 || e[0]["isBenignSearchCmd"] == true || e[0]["isFakeGreen"] != true || e[0]["failed"] != (exit == "1") {
				t.Fatal(e)
			}
		}
	}
}
func TestEmptyStepPending(t *testing.T) {
	d := payload("run_command", Object{"CommandLine": "npm test"}, "")
	d["stepIdx"], d["transcriptPath"] = "42", "fixture"
	e := Classify(d, 55, nil)
	if len(e) != 1 || e[0]["pending"] != true || e[0]["terminal"] == true {
		t.Error(e)
	}
	e = Classify(d, 55, Object{"transcriptStep": Object{"type": "GENERIC", "content": "Command exited with code 1."}})
	if len(e) != 1 || e[0]["failed"] != true || e[0]["terminal"] != true {
		t.Error(e)
	}
}
func TestInlineGroupIdentifier(t *testing.T) {
	valid := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	if id := batchID(); !valid.MatchString(id) || batchID() == id {
		t.Errorf("bad batch %q", id)
	}
}
