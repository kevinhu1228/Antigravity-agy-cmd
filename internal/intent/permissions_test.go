package intent

import (
	"strings"
	"testing"
)

// Examples and questions describe a policy. They do not change a session ban
// or authorize the light-worker exception in a different policy branch.
func TestExamplesAndQuestionsDoNotAuthorizeWorkers(t *testing.T) {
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
		"可以调用子智能体吗？",
		"现在允许调用子智能体吗",
		"可以调用子智能体吗?先说说费用",
		"Can we enable subagents?",
		"现在禁止调用子智能体吗？",
		"How do I use Flash?",
		"请帮忙检查。如何使用 Flash",
		"解释一下什么是 Boost 并且如何使用 Flash",
		"请解释为什么禁止调用子智能体并且允许调用子智能体",
		"请解释下面两段：\n“禁止调用子代理”\n“允许调用子代理”",
		"请解释这段文本：“修复。允许调用子智能体。”",
		"请解释“设置”允许调用子智能体的原因。",
		"请解释这个示例：“设置”允许调用子代理",
		"请解释‘例子。允许调用子代理。’后为什么禁止使用子代理",
		"请解释这句话：“执行。”是如何允许调用子智能体",
		"为什么“执行。编译。”禁止调用子代理",
		`Please explain this text: "Fix it. Allow subagents."`,
		"请解释 `config.go` 中的“修复。允许调用子智能体。”",
		"请解释为什么“https://example.test/api?q=1”允许调用子代理",
		"可以使用 Flash，还是只支持当前模型？",
		"Can we enable subagents, or is this disabled?",
		"现在是否可以调用子智能体，先解释一下",
		"如果允许调用子智能体，会多用多少额度？",
		"假如允许调用子智能体，额度怎么算？",
		"如要允许调用子智能体，我应该改配置吗？",
		"如果允许调用子智能体，src/a.test.js 会受影响吗？",
		"If we enable subagents, does v1.2 still work?",
		"如果禁止调用子智能体，会更省额度吗？",
		"If we enable subagents, how many calls would that cost?",
	} {
		if delta := ResolveSubagentPolicyDelta(msg); delta != "" {
			t.Errorf("policy(%q)=%q, want no change", msg, delta)
		}
		if AllowsSubagents(msg) || ExplicitlyRequestsLightSelf(msg) {
			t.Errorf("non-directive authorized a worker: %q", msg)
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
		"先看日志。请解释这句话：“修复。禁止调用子智能体。”现在允许调用子智能体。",
		"请解释下面两段：\n“允许调用子代理”\n“禁止调用子代理”\n现在允许调用子代理。",
		"请解释这段话：“权限。”允许调用子代理。",
		"请解释‘启动。’是如何失败的然后允许调用子代理。",
		"用户说「禁止调用子智能体」现在允许调用子智能体",
		"原文『允许调用子智能体』只是一句引述，但现在我允许调用子智能体。",
		"刚才禁止委派，引用“禁止调用子智能体”。" + strings.Repeat("请看实现细节。", 100) + "现在允许调用子智能体。",
		"For example: \"do not call subagents\". Now allow subagents.",
		"Do not call subagents. Allow subagents.",
		"可以调用子智能体吗？现在允许调用子智能体。",
		"现在可以调用子智能体，先说说情况。",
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
		"禁止调用子智能体。现在允许调用子智能体吗？",
		"请解释下面两段：\n“允许调用子代理”\n“禁止调用子代理”是本轮要求。",
		"请说明这个选择：\n“设置。允许调用子代理。”\n\n“禁止调用子代理”",
		"请解释“默认配置”\n我的真实要求是“请先检查，禁止调用子智能体。”",
		"请解释“默认配置”\n“禁止调用子智能体，保持当前模型”是本轮必须执行的要求。",
		"请解释‘日志。’后禁止调用子代理并告诉我如何允许调用子代理",
		"请解释“报错”无论如何禁止调用子代理。",
		"禁止调用子智能体，为什么还在派？",
		"禁止调用子智能体检查 https://example.test/search?q=1",
		"请解释失败原因并且不要用子代理",
		"为什么失败，还是不要用子代理了。请检查原因？",
	} {
		if delta := ResolveSubagentPolicyDelta(msg); delta != "forbid" {
			t.Errorf("ban lost in %q: %q", msg, delta)
		}
		if sig := DeriveTurnSignals(msg, nil); sig["subagentPolicyDelta"] != "forbid" {
			t.Errorf("ban lost after normalization: %q", msg)
		}
	}
}
