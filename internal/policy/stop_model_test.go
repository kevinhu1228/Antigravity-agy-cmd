package policy_test

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/policy"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

type stopObject = map[string]any

// Dispatch order: S (old pass) or U (old pass without a step), E (edit),
// F (failure), X (masked command), P (real rerun), W (new edit), Q (subset),
// B (other package), R (fresh full rerun). The trace lists arrival order.
//
// The v2.18.4 scoped ledger rejects a stale pass once a newer edit was
// observed. In FPW, F was settled before W. For the other five permutations,
// the pair is not yet settled when W arrives and only R can close F.
func failureOpen(trace string) bool {
	f, p, w := strings.IndexByte(trace, 'F'), strings.IndexByte(trace, 'P'), strings.IndexByte(trace, 'W')
	if f < 0 || strings.Contains(trace, "R") {
		return false
	}
	if w < 0 {
		return p < 0
	}
	return !(f < p && p < w)
}

func stopSpec(trace string, gate, gap bool) (status string, retries int) {
	// With the gate active W creates a fresh testing obligation, even
	// when the scoped failure is preserved in the historical metrics.
	if failureOpen(trace) && !(gate && strings.Contains(trace, "W")) {
		return "failed", 1
	}
	if strings.Contains(trace, "R") || strings.Contains(trace, "P") && !strings.Contains(trace, "W") {
		if gap {
			return "insufficient_evidence", 0
		}
		return "passed", 0
	}
	// Missing tests alone cost a retry only with the delivery gate enabled.
	if gate {
		retries = 1
	}
	if gap || strings.Contains(trace, "U") || !gate && strings.ContainsAny(trace, "XQB") {
		return "insufficient_evidence", retries
	}
	return "not_run", retries
}

func stopReceipts(trace, root string) []stopObject {
	rows := make([]stopObject, 0, len(trace))
	index := map[rune]int{'S': 9, 'E': 10, 'F': 11, 'X': 12, 'P': 13, 'W': 14, 'Q': 15, 'B': 16, 'R': 17}
	for i, code := range trace {
		// Callback timestamps intentionally need not track the host step.
		at := 100 + i
		proof := stopObject{"key": "turn:1"}
		if code == 'E' || code == 'W' {
			proof["wroteSource"] = true
			proof["edited"] = []stopObject{{"scope": root, "root": root, "command": "npm test", "family": "node"}}
			rows = append(rows, stopObject{"kind": "edit", "stepIdx": index[code], "ts": at, "applied": true, "editCwd": root,
				"files": []string{"app.mjs"}, "deliveryEvidence": proof})
			continue
		}
		dir := root
		if code == 'B' {
			dir = filepath.Join(filepath.Dir(root), "pkg-b")
		}
		proof["checked"] = []stopObject{{"runDir": dir, "root": dir, "autoKey": "node:test", "segments": []string{"npm test"}}}
		row := stopObject{"kind": "cmd", "tool": "run_command", "cmd": "npm test", "runDir": dir, "ts": at,
			"isVerify": true, "terminal": true, "failed": code == 'F', "isFakeGreen": code == 'X', "deliveryEvidence": proof}
		if code == 'Q' {
			row["cmd"], row["isFilteredSubset"] = "npm test -- -t subset_only", true
			delete(row, "deliveryEvidence")
		}
		if step, ok := index[code]; ok {
			row["stepIdx"] = step
		}
		if code == 'U' || code == 'S' {
			row["lateReceipt"] = true
		}
		rows = append(rows, row)
	}
	return rows
}

// With the gate disabled the real PostToolUse omits its delivery evidence.
// Omit the setting as well, so the default policy is under test.
func stopInput(trace, root string, gate, gap bool) ([]stopObject, stopObject) {
	events := stopReceipts(trace, root)
	cfg := stopObject{"nowMs": 200, "journalGap": gap}
	if gate {
		cfg["settings"] = stopObject{
			"deliveryTestGateEnabled": true, "autoRetryMode": "count", "autoRetryMax": 3,
			"planTier": "paid", "autoRetryScope": "all_failures",
		}
	} else {
		for _, row := range events {
			delete(row, "deliveryEvidence")
		}
	}
	return events, cfg
}

func checkStopTrace(t *testing.T, trace, root string, gate, gap bool, mismatches map[string]int) {
	want, retries := stopSpec(trace, gate, gap)
	events, cfg := stopInput(trace, root, gate, gap)
	state := stopObject{"userTurnCount": 1, "sessionForbidsSubagents": true}
	for n := 1; n <= 3; n++ {
		request := stopObject{"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "executionNum": n, "cwd": root}
		out := policy.New(request, events, state, cfg).Stop()
		state, _ = out["nextState"].(stopObject)
		// The delivery gate and generic status can hide bugs in each other.
		// Check the outstanding obligation independently of the Stop decision.
		metrics, _ := out["metrics"].(stopObject)
		open, ok := metrics["turnUnresolvedVerifyFailures"].([]stopObject)
		wantFailure := failureOpen(trace)
		if !ok || !wantFailure && len(open) != 0 || wantFailure &&
			(len(open) != 1 || open[0]["dir"] != root || open[0]["cmd"] != "npm test" || open[0]["isFullSuite"] != true || open[0]["stepIdx"] != 11) {
			t.Fatalf("arrivals=%q gate=%t gap=%t Stop=%d status=%s want=%s outstanding=%v", trace, gate, gap, n, out["verificationStatus"], want, open)
		}
		decision := "allow"
		if retries > 0 && n == 1 {
			decision = "continue"
		}
		if out["decision"] != decision || out["verificationStatus"] != want || state["turnAutoRetries"] != retries ||
			state["sessionForbidsSubagents"] != true || retries > 0 && n > 1 && out["reasonCode"] != "no_progress_guard" {
			diff := fmt.Sprintf("got %v/%v retries=%v ban=%v reason=%v, want %s/%s retries=%d ban=true",
				out["decision"], out["verificationStatus"], state["turnAutoRetries"], state["sessionForbidsSubagents"], out["reasonCode"], decision, want, retries)
			mismatches[diff]++
			if mismatches[diff] == 1 {
				t.Errorf("shortest arrivals=%q gate=%t gap=%t Stop=%d %s", trace, gate, gap, n, diff)
			}
		}
	}
}

func TestBoundedStopModel(t *testing.T) {
	boundedStopModel(t, true)
}

func TestBoundedStopDefaults(t *testing.T) {
	boundedStopModel(t, false)
}

func boundedStopModel(t *testing.T, gate bool) {
	root := t.TempDir()
	// Require E. S and U are mutually exclusive. Each receipt occurs at most
	// once. Explore all subsets and their permutations, shortest traces first.
	traces, checked := []string{""}, 0
	mismatches := map[string]int{}
	for len(traces) > 0 {
		var longer []string
		for _, trace := range traces {
			if strings.Contains(trace, "E") {
				for _, gap := range []bool{false, true} {
					checkStopTrace(t, trace, root, gate, gap, mismatches)
					checked++
				}
			}
			for _, code := range "ESUFXP" {
				if strings.ContainsRune(trace, code) || (code == 'S' || code == 'U') && strings.ContainsAny(trace, "SU") {
					continue
				}
				longer = append(longer, trace+string(code))
			}
		}
		traces = longer
	}
	if checked != 946 {
		t.Fatalf("unexpected search size %d", checked)
	}
	t.Logf("checked %d histories, %d Stop calls", checked, 3*checked)
	if len(mismatches) > 0 {
		t.Log("violations by type", mismatches)
	}
}

// Enumerate every callback order for a new edit after a pass, a resolved
// failure followed by another edit, and partial or unrelated reruns.
func TestBoundedStopCoverage(t *testing.T) {
	root := filepath.Join(t.TempDir(), "pkg-a")
	mismatches := map[string]int{}
	checked := 0
	var visit func(string, string)
	visit = func(trace, remaining string) {
		if len(remaining) > 0 {
			for i, c := range remaining {
				visit(trace+string(c), remaining[:i]+remaining[i+1:])
			}
			return
		}
		for _, gate := range []bool{false, true} {
			for _, gap := range []bool{false, true} {
				checkStopTrace(t, trace, root, gate, gap, mismatches)
				checked++
			}
		}
	}
	for _, commands := range []string{"EQ", "EB", "EQR", "EBR", "EPQ", "EPB", "EPW", "FPW", "EFQ", "EFB", "EPWR", "FPWR", "EFQR", "EFBR", "EFQB", "EFQBR"} {
		visit("", commands)
	}
	if checked != 1168 {
		t.Fatalf("unexpected search size %d", checked)
	}
	t.Logf("checked %d histories, %d Stop calls", checked, 3*checked)
}

func TestStopSavedPassInvalidation(t *testing.T) {
	root := t.TempDir()
	// EPW and FPW used to report a stale pass with the gate off. Verify
	// both the return value and the snapshot restored by the next process.
	for _, history := range []string{"EPWR", "FPWR"} {
		for _, gate := range []bool{false, true} {
			state := stopObject{"userTurnCount": 1, "sessionForbidsSubagents": true}
			for n := 2; n <= len(history); n++ {
				trace := history[:n]
				events, cfg := stopInput(trace, root, gate, false)
				request := stopObject{"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "executionNum": n - 1, "cwd": root}
				out := policy.New(request, events, state, cfg).Stop()
				data, err := json.Marshal(out["nextState"])
				if err != nil {
					t.Fatal(err)
				}
				state = nil
				if err := json.Unmarshal(data, &state); err != nil {
					t.Fatal(err)
				}
				saved, _ := state["lastStopOutcome"].(stopObject)
				status, decision := "passed", "allow"
				if strings.HasSuffix(trace, "W") {
					status = "not_run"
					if gate {
						decision = "continue"
					}
				}
				if out["verificationStatus"] != status || out["decision"] != decision || saved["verificationStatus"] != status ||
					saved["decision"] != decision || state["sessionForbidsSubagents"] != true {
					t.Fatalf("gate=%t arrivals=%q expected %s/%s saved=%v", gate, trace, decision, status, saved)
				}
			}
		}
	}
}

func TestGateRetransmittedEditDoesNotDebit(t *testing.T) {
	root := t.TempDir()
	events, cfg := stopInput("EEW", root, true, false)
	body := stopObject{"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "cwd": root}
	state := stopObject{"userTurnCount": 1}
	for i, want := range []string{"continue", "allow", "continue"} {
		out := policy.New(body, events[:i+1], state, cfg).Stop()
		state = out["nextState"].(stopObject)
		if out["decision"] != want || out["verificationStatus"] == "passed" || state["turnAutoRetries"] != 1+i/2 {
			t.Errorf("event %d got %s/%v retries=%v", i, out["decision"], out["reasonCode"], state["turnAutoRetries"])
		}
	}
}

func TestStopLateEditNeedsANewRun(t *testing.T) {
	root := t.TempDir()
	body := stopObject{"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "cwd": root}
	for _, gate := range []bool{true, false} {
		for _, custom := range []string{"", "npm test"} {
			if !gate && custom != "" {
				continue
			}
			for _, rerun := range []string{"", "P", "R"} {
				events, cfg := stopInput("PE"+rerun, root, gate, false)
				if gate {
					cfg["settings"].(stopObject)["deliveryTestCommand"] = custom
				}
				events[1]["stepIdx"], events[1]["lateReceipt"], events[1]["ts"] = nil, true, 99
				state := stopObject{"userTurnCount": 1}
				if gate {
					first := policy.New(body, events[:1], state, cfg).Stop()
					state = first["nextState"].(stopObject)
				}
				for i := 0; i < 2; i++ {
					out := policy.New(body, events, state, cfg).Stop()
					state = out["nextState"].(stopObject)
					want := rerun == "R"
					if (out["verificationStatus"] == "passed") != want {
						t.Errorf("gate=%t custom=%q rerun=%q replay=%d Stop=%s", gate, custom, rerun, i, out["verificationStatus"])
					}
					if gate {
						status := v.EvaluateDeliveryGateStatus(state["deliveryGate"].(stopObject), custom)
						if (status["allPassed"] == true) != want || !want && len(status["pendingChecks"].([]stopObject)) == 0 {
							t.Errorf("gate=%t custom=%q rerun=%q replay=%d gate result=%v", gate, custom, rerun, i, status)
						}
					}
				}
			}
		}
	}
}
