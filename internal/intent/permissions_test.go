package intent

import (
	"strings"
	"testing"
)

// Quoted examples describe a policy. They do not change a real session ban
// or authorize the light-worker exception in a different policy branch.
func TestQuotedExamplesDoNotAuthorizeWorkers(t *testing.T) {
	for _, msg := range []string{
		"例如用户说『允许调用子智能体』",
		"示例：“允许调用子智能体”。",
		"原文『允许调用子智能体』只是一句引述",
		"示例：「本轮允许调用子智能体，允许派发子代理。」",
		"“允许调用子智能体”只是一句引述。",
		"比如用户说「禁止调用子智能体」时怎么处理",
		"For example: \"allow subagents\".",
		"Example: 'allow sub-agents'.",
		"示例：\x60调用 Flash 子代理\x60",
	} {
		if delta := ResolveSubagentPolicyDelta(msg); delta != "" {
			t.Errorf("policy(%q)=%q, want no change", msg, delta)
		}
		if AllowsSubagents(msg) || ExplicitlyRequestsLightSelf(msg) {
			t.Errorf("quoted instruction authorized a worker: %q", msg)
		}
		signals := DeriveTurnSignals(msg, nil)
		if signals["subagentPolicyDelta"] != nil || signals["requestsLightSelf"] == true || signals["forbidsSubagents"] == true || signals["declinesDelegation"] == true {
			t.Errorf("unexpected turn signal for %q: %v", msg, signals)
		}
	}
}

func TestActualDirectivesOutsideQuotesStillApply(t *testing.T) {
	for _, msg := range []string{
		"示例：“禁止调用子智能体”。现在允许调用子智能体。",
		"用户说「禁止调用子智能体」现在允许调用子智能体",
		"原文『允许调用子智能体』只是一句引述，但现在我允许调用子智能体。",
		"刚才禁止委派，引用“禁止调用子智能体”。" + strings.Repeat("请看实现细节。", 100) + "现在允许调用子智能体。",
		"For example: \"do not call subagents\". Now allow subagents.",
	} {
		if delta := ResolveSubagentPolicyDelta(msg); delta != "allow" {
			t.Errorf("actual permission ignored: %q: %q", msg, delta)
		}
		if sig := DeriveTurnSignals(msg, nil); sig["subagentPolicyDelta"] != "allow" || sig["declinesDelegation"] == true {
			t.Fatal(sig)
		}
	}
	for _, msg := range []string{
		"示例：“允许调用子智能体”。仍然禁止调用子智能体。",
		"引用『允许调用子智能体』现在禁止调用子智能体",
		"禁止调用子智能体。原文『允许调用子智能体』只是一句引述。",
		"我说的是真实要求，禁止调用子智能体",
	} {
		if delta := ResolveSubagentPolicyDelta(msg); delta != "forbid" {
			t.Errorf("ban lost in %q: %q", msg, delta)
		}
	}
}
