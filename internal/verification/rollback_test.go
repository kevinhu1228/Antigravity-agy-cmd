package verification

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// A v2.18.4 rollback cannot interpret new optional fields. Its own evaluator
// must still demand at least the unresolved checks, never grant a stale pass.
func TestRollbackReadsCompactStateConservatively(t *testing.T) {
	root := t.TempDir()
	const cmd = "npm test"
	a, b := filepath.Join(root, "a"), filepath.Join(root, "b")
	edit := func(step int, dir string) Object {
		ev := eventEdit(step, 30, dir, cmd, "node")
		p.Objects(p.At(ev, "deliveryEvidence", "edited"))[0]["root"] = root
		return ev
	}
	// Same clock, different host steps. The root check covers A only.
	events := []Object{edit(1, a), eventCheck(2, 30, root, cmd, true), edit(3, b)}
	state := AdvanceDeliveryGate(newGate(), events, cmd)
	carried := CarryDeliveryGateAcrossCompact(state, cmd, 50)
	carried = CarryDeliveryGateAcrossCompact(p.Parse([]byte(asJSON(t, carried))), cmd, 60)
	checkEqual(t, EvaluateDeliveryGateStatus(carried, cmd), EvaluateDeliveryGateStatus(state, cmd))
	plan := CarryPlanAcrossCompact(Object{"key": "turn:1", "delegationProhibited": true, "wroteSource": true, "scopes": Object{
		a: Object{"editStep": 10, "declared": cmd, "checks": Object{cmd: Object{"step": 11, "passed": false}}},
		b: Object{"editStep": 14, "declared": cmd, "checks": Object{cmd: Object{"step": 13, "passed": true}}},
	}})
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("rollback compatibility requires Node")
	}
	run := exec.CommandContext(t.Context(), node, "--input-type=module", "-e", `
import assert from "node:assert/strict";
import fs from "node:fs";
import { advanceDeliveryGate, evaluateDeliveryGateStatus, advancePlan, pendingPlanChecks } from "../../hooks/lib/plan-verification.mjs";
const {gate, plan, rerun, cmd, b} = JSON.parse(fs.readFileSync(0,"utf8"));
const status = evaluateDeliveryGateStatus(gate,cmd);
assert.equal(status.allPassed,false);
assert.ok(status.pendingChecks.some(check=>check.dir===b));
assert.equal(evaluateDeliveryGateStatus(advanceDeliveryGate(gate,[rerun],cmd),cmd).allPassed,true);
const pending = pendingPlanChecks(plan);
assert.equal(pending.length,2);
assert.equal(pending.filter(row=>row.failed).length,1);
const tests = pending.map(({dir},stepIdx)=>({
  kind:"cmd", terminal:true, stepIdx, planEvidence:{key:plan.key,checked:{scope:dir,command:cmd}}
}));
const next = advancePlan(plan,tests);
assert.equal(next.delegationProhibited,true);
assert.equal(pendingPlanChecks(next).length,0);
`)
	for _, key := range []string{"SystemRoot", "WINDIR", "PATH"} {
		if value := os.Getenv(key); value != "" {
			run.Env = append(run.Env, key+"="+value)
		}
	}
	for _, key := range []string{"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR", "AGY_CMD_STATE_DIR", "ANTIGRAVITY_CONFIG_DIR"} {
		run.Env = append(run.Env, key+"="+root)
	}
	run.Stdin = strings.NewReader(asJSON(t, Object{"gate": carried, "plan": plan, "rerun": eventCheck(1, 62, root, cmd, true), "cmd": cmd, "b": b}))
	if output, err := run.CombinedOutput(); err != nil {
		t.Fatalf("legacy runtime: %v\n%s", err, output)
	}
}
