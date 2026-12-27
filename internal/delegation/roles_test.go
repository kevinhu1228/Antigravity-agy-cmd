package delegation

import (
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestReviewFindingsWin(t *testing.T) {
	for _, c := range []struct {
		body, status string
		conflict     bool
	}{
		{"Verdict: pass\nBlocking: none\nMissing Evidence: 无", "pass", false},
		{"Verdict: pass\nBlocking:\n- 移除测试", "fix_required", true},
		{"**Verdict**: approved\nPlan Reconciliation: A - 未实现", "fix_required", true},
		{"Verdict: 通过\nMissing Evidence: 未测", "insufficient_evidence", true},
		{"Verdict: 通过。\nBlocking: None\n\n总结", "pass", false},
		{"Verdict: 通过（无阻断）\nMissing Evidence: 无\n\nAll tests pass", "pass", false},
		{"Verdict: 通过。\nRequirement Reconciliation:\n- A：已实现\n\n- B：遗漏（边界）", "fix_required", true},
		{"Verdict: 未能通过", "fix_required", false},
		{"Verdict: 不通过", "fix_required", false},
		{"随便说的 pass", "unknown", false},
	} {
		v := Verdict(c.body)
		if v["status"] != c.status || v["contradictoryPass"] != c.conflict {
			t.Error(c, v)
		}
	}
}
func TestNegativeAndIncompleteReview(t *testing.T) {
	for _, text := range []string{
		"Verdict: not passed", "Verdict: not approved", "Verdict: conditional pass",
		"Verdict: ok so far, checking tests", "Verdict: 部分通过",
		"Verdict: Pass\n## Blocking\n- 主线程锁丢失\n## Missing Evidence\n- 未跑单测",
		"Verdict: Pass\nBlocking: None\n- 新增回归",
	} {
		if v := Verdict(text); v["status"] == "pass" {
			t.Errorf("%q: %+v", text, v)
		}
	}
}
func TestRolePositions(t *testing.T) {
	req := Parse(protocol.Object{"Subagents": `[null,{"typeName":"research"},{"TypeName":"\"self\"","Model":"flash"}]`})
	if len(req.Items) != 3 || !req.Items[2].Light("", "") || req.Kind() != "batch" || req.Indices("research")[0] != 1 {
		t.Fatal(req)
	}
	if !Parse(Object{"TypeName": "research"}).Has("research") {
		t.Fatal("flat role")
	}
	if Parse(Object{"TypeName": "self", "Subagents": "invalid"}).Has("self") {
		t.Fatal("malformed batch")
	}
}
