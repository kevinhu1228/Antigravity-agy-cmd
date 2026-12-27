package policy_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/policy"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// Exercise the same JSON boundary as two independent hook processes.
func nextSnapshot(t *testing.T, result p.Object) p.Object {
	t.Helper()
	b, err := json.Marshal(result["nextState"])
	state := p.Parse(b)
	if err != nil || state == nil {
		t.Fatalf("missing or invalid state after %v: %v", result["reasonCode"], err)
	}
	return state
}

func injectedText(result p.Object) string {
	return p.Str(p.At(result, "injectStep", "systemMessage", "systemMessage"))
}

const approvalNotice = "Comments on artifact URI: file:///tmp/implementation_plan.md\n" +
	"The user has approved this document.\n<USER_REQUEST></USER_REQUEST>"

func TestExplicitSubagentsKeepReviewPending(t *testing.T) {
	settings := p.Object{"requireExplicitSubagents": true, "planTier": "paid", "boostEnabled": true,
		"boostAfterPlanApproval": true, "strictDeliveryMode": true, "prePlanReviewEnabled": true, "lightExecutorMode": "auto"}
	opts := p.Object{"nowMs": 2000, "settings": settings, "transcriptTail": p.Object{"latestModel": "Gemini Hydrogen (High)", "latestContextTokens": 381100}}
	const work = "重构 src/pay.ts 和 src/cart.ts 并补单测"
	for _, msg := range []string{work, approvalNotice, "修复并发竞态和死锁"} {
		result := policy.New(p.Object{"lastUserInput": msg, "invocationNum": 0, "initialNumSteps": 4}, nil, nil, opts).BeforeInvocation()
		if strings.Contains(injectedText(result), "invoke_subagent") || p.At(result, "nextState", "sessionForbidsSubagents") == true {
			t.Fatal(msg, result["reasonCode"], injectedText(result))
		}
	}
	edits := []p.Object{}
	for i, file := range []string{"src/pay.ts", "src/cart.ts"} {
		edits = append(edits, p.Object{"ts": 1000 + i, "stepIdx": i + 1, "kind": "edit", "files": []string{file}, "editPaths": []string{file}, "applied": true})
	}
	state := p.Object{"userTurnCount": 1, "lastTurnStartTs": 900}
	stop := policy.New(p.Object{"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "lastUserInput": work}, edits, state, opts).Stop()
	review := p.Obj(p.At(stop, "nextState", "strictReview"))
	if stop["verificationStatus"] != "insufficient_evidence" || review["reviewCompleted"] != false || review["delegationProhibited"] == true ||
		!strings.Contains(p.Str(stop["reason"]), "人工待审") || strings.Contains(p.Str(stop["reason"]), "invoke_subagent") {
		t.Fatal(stop["reasonCode"], stop["reason"], review)
	}
}

func TestApprovalFlowPriority(t *testing.T) {
	const (
		swarm   = "获批执行轨 [agy-cmd → /swarm]"
		premium = "Gemini 4 Neon (High)"
		light   = "approved_plan_light_executor"
	)
	for _, tc := range []struct {
		name, tier, surface, plan, model, target string
		boost                                    bool
		code, directive                          string
	}{
		{"swarm", "paid", "app", swarm, premium, "flash", false, "approved_plan_multi_agent", ""},
		{"workflow", "paid", "app", "[agy-cmd → /run-workflow]", premium, "flash", true, "approved_plan_multi_agent", ""},
		{"boost beats light", "paid", "ide", swarm, premium, "flash_lite", true, "approved_plan_boost", "TypeName='DeepCoder'"},
		{"negated swarm", "paid", "app", "不走 " + swarm, premium, "flash_lite", false, light, "Model='flash_lite'"},
		{"free", "free", "app", swarm, premium, "flash", true, light, "Model='flash'"},
		{"same family", "free", "app", "", premium, "same_low", false, light, "Gemini Neon (Low)"},
		{"no low variant", "free", "app", "", "Claude Opus", "same_low", false, "light_executor_same_low_unsupported_fallback", "Finish in main session"},
		{"no spread", "paid", "app", "", "Gemini Neon (Low)", "same_low", false, "light_executor_skip_no_spread", ""},
		{"orchestrator", "paid", "app", "", "Orchestrator", "flash", false, "light_executor_skip_orchestrator", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			settings := p.Object{"planTier": tc.tier, "boostEnabled": true, "boostAfterPlanApproval": tc.boost,
				"lightExecutorMode": "plan_approved", "lightExecutorModel": tc.target, "deliveryTestGateEnabled": true, "deliveryTestCommand": "npm test"}
			tail := p.Object{"latestModel": tc.model, "planCheckText": tc.plan, "latestPlanPromptKey": "step:2",
				"latestUserInputKey": "step:3", "latestUserInput": approvalNotice}
			opts := p.Object{"nowMs": 1000, "settings": settings, "transcriptTail": tail}
			input := p.Object{"hostSurface": tc.surface, "lastUserInput": approvalNotice, "invocationNum": 0, "initialNumSteps": 4}
			got := policy.New(input, nil, nil, opts).BeforeInvocation()
			text := injectedText(got)
			if got["reasonCode"] != tc.code || !strings.Contains(text, tc.directive) || (tc.directive == "") != (got["injectStep"] == nil) {
				t.Fatalf("want %s with %q, got %s %q", tc.code, tc.directive, got["reasonCode"], text)
			}
			state := nextSnapshot(t, got)
			if tc.code == light {
				for _, token := range []string{"TypeName='self'", "Workspace='inherit'", "OWNS", "DONE_WHEN", "MAX_RETRIES=2", `"npm test"`} {
					if !strings.Contains(text, token) {
						t.Errorf("missing brief requirement %q", token)
					}
				}
				plan := p.Obj(state["freePlan"])
				if tc.tier == "free" && (plan["lightExecutorSuggested"] != true || plan["lightExecutorDispatched"] != false) {
					t.Fatal("unexpected dispatch status before a worker launch")
				}
			} else if strings.Contains(text, "TypeName='self'") {
				t.Fatal("conflicting self dispatch")
			}
			input["initialNumSteps"] = 7
			replay := policy.New(input, nil, state, opts).BeforeInvocation()
			if count := p.Int(p.At(replay, "nextState", "userTurnCount")); replay["injectStep"] != nil || count != 1 {
				t.Fatalf("same approval replayed on wakeup: %v, turns=%d", replay["reasonCode"], count)
			}
		})
	}
}

func TestApprovalFlowModelLockDuringExecution(t *testing.T) {
	const task = "请先规划重构 src/auth.mjs 和 src/account.mjs，锁定当前窗口模型"
	for _, mode := range []string{"plan_approved", "auto"} {
		t.Run(mode, func(t *testing.T) {
			tail := p.Object{"latestModel": "Gemini 4 Neon (High)", "launchedLightExecutorIds": []string{"old-worker"}}
			opts := p.Object{"settings": p.Object{"lightExecutorMode": mode}, "transcriptTail": tail}
			var state p.Object
			turn := func(input, key string, steps int) {
				t.Helper()
				tail["latestUserInput"], tail["latestUserInputKey"] = input, key
				request := p.Object{"lastUserInput": input, "invocationNum": 0, "initialNumSteps": steps}
				state = nextSnapshot(t, policy.New(request, nil, state, opts).BeforeInvocation())
			}
			turn(task, "step:0", 1)
			tail["latestPlanPromptKey"] = "step:1"
			turn(approvalNotice, "step:2", 3)
			if p.At(state, "freePlan", "modelSwitchProhibited") != true || len(p.List(state["lightExecWorkerIds"])) != 1 {
				t.Fatal("approval lost the model constraint or worker identity")
			}
			check := func(name string, args p.Object, want string) {
				t.Helper()
				call := p.Object{"toolCall": p.Object{"name": name, "args": args}}
				if got := policy.New(call, nil, state, opts).BeforeTool()["decision"]; got != want {
					t.Errorf("%s %v: got %v, want %s", name, args, got, want)
				}
			}
			light := p.Object{"TypeName": "self", "Model": "flash"}
			reuse := p.Object{"Recipient": "old-worker", "Message": "继续完成实现"}
			check("invoke_subagent", light, "deny")
			check("send_message", reuse, "deny")
			check("invoke_subagent", p.Object{"TypeName": "research"}, "allow")
			check("invoke_subagent", p.Object{"TypeName": "self", "Model": "inherit"}, "allow")
			turn("新任务，请使用 flash 子智能体重构 src/index.mjs 和 src/io.mjs", "step:6", 7)
			check("invoke_subagent", light, "allow")
			check("send_message", reuse, "allow")
		})
	}
}

func TestApprovalFlowDelayedTranscript(t *testing.T) {
	settings := p.Object{"prePlanReviewEnabled": true, "lightExecutorMode": "plan_approved"}
	tail := p.Object{"latestPlanPromptKey": "step:1", "latestUserInput": "重构订单模块", "latestUserInputKey": "step:0",
		"latestModel": "Gemini Neon (High)", "awaitingUserApprovalOrQuestion": true}
	opts := p.Object{"settings": settings, "transcriptTail": tail}
	input := p.Object{"lastUserInput": approvalNotice, "initialNumSteps": 2, "invocationNum": 0}
	first := policy.New(input, nil, nil, opts).BeforeInvocation()
	if first["reasonCode"] != "approved_plan_light_executor" || strings.Count(injectedText(first), "TypeName='research'") != 1 {
		t.Fatalf("approval missing the first cold review: %s %q", first["reasonCode"], injectedText(first))
	}
	// The same click is flushed to the transcript after the direct callback.
	tail["latestUserInput"], tail["latestUserInputKey"], tail["awaitingUserApprovalOrQuestion"] = approvalNotice, "step:2", false
	input["lastUserInput"], input["initialNumSteps"] = "", 5
	wake := policy.New(input, nil, nextSnapshot(t, first), opts).BeforeInvocation()
	state := nextSnapshot(t, wake)
	if wake["injectStep"] != nil || state["lastPrePlanReviewedPromptKey"] != "step:1" {
		t.Fatalf("duplicate approval or missing review receipt on wakeup: %v", wake["reasonCode"])
	}
	input["lastUserInput"], input["initialNumSteps"] = "/compact", 6
	reset := policy.New(input, nil, state, opts).BeforeInvocation()
	resetState := p.Obj(reset["nextState"])
	if reset["reasonCode"] != "compact_reset" || resetState["lastPrePlanReviewedPromptKey"] != "" || resetState["lastPrePlanReviewTurn"] != 0 {
		t.Fatal("stale review identity survived compaction")
	}
}

func TestApprovalFlowColdReviewAndInheritance(t *testing.T) {
	const task = "重构 src/routes.mjs、src/parser.mjs 和 src/store.mjs，先出方案给我审批"
	for _, tc := range []struct {
		suffix, restriction string
		cold, self          bool
	}{
		{"", "", true, true},
		{"，这次跳过计划审查", "", false, true},
		{"，禁止调用子智能体", "delegationProhibited", false, false},
		{"，锁定当前窗口模型", "modelSwitchProhibited", true, false},
	} {
		t.Run(p.First(tc.suffix, "default"), func(t *testing.T) {
			settings := p.Object{"prePlanReviewEnabled": true, "lightExecutorMode": "plan_approved", "lightExecutorModel": "flash"}
			request := task + tc.suffix
			tail := p.Object{"latestUserInput": request, "latestUserInputKey": "step:0", "latestModel": "Gemini Neon (High)"}
			opts := p.Object{"nowMs": 1000, "settings": settings, "transcriptTail": tail}
			input := p.Object{"invocationNum": 0, "initialNumSteps": 1, "lastUserInput": request}
			draft := policy.New(input, nil, nil, opts).BeforeInvocation()
			if (draft["reasonCode"] == "pre_plan_cold_review") != tc.cold || strings.Contains(injectedText(draft), "TypeName='research'") != tc.cold {
				t.Fatalf("unexpected cold review decision: %s", draft["reasonCode"])
			}
			state := nextSnapshot(t, draft)
			input["invocationNum"] = 1
			if again := policy.New(input, nil, state, opts).BeforeInvocation(); again["injectStep"] != nil {
				t.Fatalf("repeated draft action: %s", again["reasonCode"])
			}
			tail["awaitingUserApprovalOrQuestion"] = true
			waiting := policy.New(p.Object{"terminationReason": "NO_TOOL_CALL", "fullyIdle": true}, nil, state, opts).Stop()
			if waiting["decision"] != "allow" || waiting["reasonCode"] != "awaiting_user_input" {
				t.Fatalf("overrode approval wait: %s", waiting["reasonCode"])
			}
			tail["awaitingUserApprovalOrQuestion"] = false
			tail["latestUserInputKey"], tail["latestUserInput"], tail["latestPlanPromptKey"] = "step:4", approvalNotice, "step:3"
			input["invocationNum"], input["initialNumSteps"], input["lastUserInput"] = 0, 5, approvalNotice
			approved := policy.New(input, nil, nextSnapshot(t, waiting), opts).BeforeInvocation()
			text := injectedText(approved)
			if strings.Contains(text, "TypeName='self'") != tc.self || strings.Contains(text, "TypeName='research'") {
				t.Fatalf("approved plan lost inherited preferences: %s %q", approved["reasonCode"], text)
			}
			if tc.restriction != "" && p.At(approved, "nextState", "freePlan", tc.restriction) != true {
				t.Errorf("missing saved restriction %s", tc.restriction)
			}
		})
	}
}
