package transcript

import (
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	planWriteTool  = `(?i)\b(?:write_file|write_to_file)\b`
	planBadge      = `\[agy-cmd\s*→\s*/plan\s*审批\]`
	inlineHeading  = `(?i)(?:^|\n)[ \t]*#{1,3}[ \t]*(?:\*\*)?(?:(?:实施计划|修改方案|变更方案)(?:$|[\r\n\s:：\-—–(（\[【*])|(?:Implementation Plan|Proposed Plan)\b)`
	structuredPlan = `(?i)<!--\s*agy-cmd:awaiting-(?:plan-approval|user-input)\s*-->`
)

func (sc *scanner) observeModel(step Object) {
	v, t := sc.v, &sc.turn
	if model := protocol.First(step["model"], protocol.At(step, "metadata", "model")); model != "" {
		v["latestModel"] = model
		switch protocol.Model(model).Tier {
		case "orchestrator":
			v["orchestratorDetectedInTail"] = true
		case "premium":
			t.premium = true
		case "mid_flash":
			t.mid = true
		}
		if t.premium && t.mid {
			v["orchestratorDetectedInTail"] = true
		}
	}
	tokens := func(name string) int {
		if step[name] != nil {
			return index(step[name])
		}
		return index(protocol.At(step, "usage", name))
	}
	in, cache := tokens("input_tokens"), tokens("cache_read_tokens")
	if in >= 0 || cache >= 0 {
		v["latestContextTokens"] = max(0, in) + max(0, cache)
	}
}

type callSummary struct {
	ask, swarm bool
	feedback   Object
	label      string
}

func (sc *scanner) calls(e Entry, calls []any) callSummary {
	v, t := sc.v, &sc.turn
	t.pending = nil
	t.teardown, t.hasWrite, t.planWrite = false, false, false
	var res callSummary
	for _, value := range calls {
		c := protocol.Obj(value)
		name := protocol.Str(c["name"])
		switch name {
		case "ask_question":
			increase(v, "askQuestionCountSinceUserInput")
			res.ask = true
		case "send_message", "invoke_subagent":
			t.queue(c, len(calls) > 1, e, v)
		default:
			switch {
			case protocol.OneOf(strings.ToLower(name), "swarm", "post_board", "post_message", "read_board", "swarm_wait"):
				res.swarm = true
				if strings.EqualFold(name, "swarm") && protocol.OneOf(strings.ToLower(protocol.Str(protocol.Maybe(c["args"])["action"])), "kill", "status") {
					t.teardown = true
				}
			case textutil.Match(planWriteTool, name):
				t.hasWrite = true
				args := protocol.Maybe(c["args"])
				path := strings.Trim(protocol.Field(args, "Path", "path", "TargetFile", "targetFile", "filePath"), "\"'")
				if textutil.Match(`(?i)[\\/]\.system_generated[\\/]swarm[\\/]plan\.json$`, path) {
					res.swarm = true
				}
				rawMeta := protocol.Pick(args, "ArtifactMetadata", "artifactMetadata")
				meta := protocol.Maybe(rawMeta)
				if len(meta) > 0 || !protocol.OneOf(protocol.Str(rawMeta), "", "null", "{}", `""`) || textutil.Match(`(?i)implementation[_ -]?plan|plan\.md|[\\/]brain[\\/]`, path) {
					t.planWrite = true
				}
				if res.feedback == nil && protocol.Pick(meta, "RequestFeedback", "requestFeedback") == true && (textutil.Match(PlanPath, path) || protocol.Pick(meta, "ArtifactType", "artifactType") == "IMPLEMENTATION_PLAN") {
					res.feedback = args
					res.label = artifact(path, true)
				}
			}
		}
	}
	if res.swarm {
		v["swarmLifecycle"] = "active"
		sc.mark("SwarmActivity", e.Key())
	}
	return res
}
func (sc *scanner) recordPlan(info callSummary, content string) {
	v, t := sc.v, &sc.turn
	v["latestPlanPromptKey"] = t.key
	if !t.revision || v["planRequest"] == "" {
		v["planRequest"], v["planRequestStepKey"], v["planRequestRef"] = v["latestUserInput"], v["latestUserInputKey"], v["latestUserInputRef"]
	}
	v["invokedResearchBeforePlan"] = len(t.reviews) > 0 || t.revision && v["invokedResearchBeforePlan"] == true
	if info.feedback != nil {
		t.artifact = true
		if text := protocol.Pick(info.feedback, "Content", "content", "CodeContent", "codeContent"); text != nil {
			content = raw(text)
		}
		v["planArtifactLabel"], v["planCheckText"] = info.label, textutil.Tail(content, 4096)
	} else if !t.artifact {
		v["planArtifactLabel"], v["planCheckText"] = "", textutil.Tail(content, 4096)
	} else if v["planCheckText"] == "" && strings.TrimSpace(content) != "" {
		v["planCheckText"] = textutil.Tail(content, 4096)
	}
	v["hasPlanSpec"] = v["planArtifactLabel"] != "" || protocol.Str(v["planCheckText"]) != ""
}
func (sc *scanner) planner(e Entry) {
	v, t, step := sc.v, &sc.turn, e.Step
	t.planner, t.key = step, e.Key()
	v["hasPlannerResponseSinceUserInput"] = true
	sc.observeModel(step)
	if t.rateErrors > 0 && (sc.lastIndex < 0 || t.rateIndex < 0 || sc.lastIndex > t.rateIndex) {
		t.recovered = true
	}
	content := raw(step["content"])
	if strings.TrimSpace(content) != "" {
		v["latestPlannerText"] = textutil.Tail(content, 2000)
	}
	if reason := GoalEnd(content); reason != "" {
		v["goalLifecycle"], v["latestGoalEndReason"], v["hasUserInputAfterGoalEnd"] = "ended", reason, false
		sc.mark("GoalEnd", t.key)
	}
	calls := protocol.List(protocol.Pick(step, "tool_calls", "toolCalls"))
	info := sc.calls(e, calls)
	structured := step["awaiting_user_approval"] == true || step["awaitingUserApproval"] == true || protocol.At(step, "metadata", "awaitingUserApproval") == true || protocol.At(step, "metadata", "waitingForUser") == true || textutil.Match(structuredPlan, content)
	inline := v["latestPlanModeDenial"] != nil && len(calls) == 0 && textutil.Match(inlineHeading, content)
	show := structured || inline || textutil.Match(`^\s*(?:\*\*)?`+planBadge, content)
	// A progress update after RequestFeedback does not consume the
	// outstanding artifact. A question or execution call starts a new phase.
	quiet := t.artifact && v["awaitingPlanReply"] == true && !slices.ContainsFunc(calls, func(x any) bool {
		return !protocol.OneOf(protocol.Str(protocol.Obj(x)["name"]), "read_file", "view_file", "update_steps", "list_dir")
	})
	if len(calls) > 0 && !quiet || show {
		v["awaitingPlanReply"] = !info.ask && (show || info.feedback != nil)
		if v["awaitingPlanReply"] == true {
			sc.recordPlan(info, content)
		}
	}
	badge := textutil.Match(planBadge, content)
	v["danglingAskQuestion"] = nil
	if len(calls) == 0 && v["awaitingPlanReply"] != true && !badge {
		if reason := dangling(content, t.grill || protocol.Int(v["askQuestionCountSinceUserInput"]) > 0); reason != "" {
			v["danglingAskQuestion"] = Object{"stepKey": t.key, "stepIdx": refIndex(sc.lastIndex), "reason": reason}
		}
	}
	switch {
	case v["danglingAskQuestion"] != nil:
		v["awaitingUserApprovalOrQuestion"] = false
	case info.ask || t.planWrite || structured || inline || badge || textutil.Match(grillBadge, content):
		v["awaitingUserApprovalOrQuestion"] = true
	case len(calls) > 0 && !quiet:
		v["awaitingUserApprovalOrQuestion"] = false
	}
	if len(calls) > 0 {
		v["latestUserPermissionDenial"] = nil
	}
}
