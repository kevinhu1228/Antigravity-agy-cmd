package transcript

import (
	"encoding/json"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

// These are the original public adapter fields. The reducer keeps protocol
// state local to one tail read. Only the caller chooses what to persist.
func emptyView() Object {
	v := Object{
		"stepsByIndex": Object{}, "plannerKeyByStepIdx": Object{}, "taskResultsByStepIdx": Object{}, "userInputsByKey": Object{},
		"researchDispatchesSinceUserInput": []Object{}, "launchedLightExecutorIds": []string{},
		"selfDispatchStatus": "none", "swarmLifecycle": "none", "goalLifecycle": "none",
	}
	for _, k := range strings.Fields("latestPlanModeDenial latestUserPermissionDenial latestUserInputRef planRequestRef latestResearchInvokeStep latestResearchReply previousFlash currentFlash lastFlushedStepIndex latestSwarmActivityStep latestSwarmEndStep latestGoalStartStep latestGoalEndStep danglingAskQuestion") {
		v[k] = nil
	}
	for _, k := range strings.Fields("latestUserInput latestUserInputKey latestPlanPromptKey planRequest planRequestStepKey planCheckText planArtifactLabel latestResearchInvokeKey latestPlannerText latestSwarmActivityKey latestSwarmEndKey latestGoalStartKey latestGoalStartInput latestGoalEndKey latestGoalEndReason latestModel latestSettingsModel") {
		v[k] = ""
	}
	for _, k := range strings.Fields("hasPlanSpec invokedResearchBeforePlan awaitingPlanReply latestInputFollowsPlan hasPlannerResponseSinceUserInput hasBgTaskCompletionSinceUserInput hasLaunchedExecutor invokedSelfSubagentSinceUserInput invokedNonResearchSubagentSinceUserInput hasSubagentReplySinceUserInput trailingHostIdleWakeupOnly hasSwarmActivity hasUserInputAfterGoalEnd tailRolledOverWithoutUserInput awaitingUserApprovalOrQuestion hostRateLimitStop orchestratorDetectedInTail sawCompactInTail hasNonCompactUserInputAfterCompact truncated") {
		v[k] = false
	}
	for _, k := range []string{"researchInvokeCountSinceUserInput", "askQuestionCountSinceUserInput", "latestContextTokens", "nonCompactUserInputsAfterCompact"} {
		v[k] = 0
	}
	return v
}

type scanner struct {
	v           Object
	turn        turn
	keys        []string
	unknown     int
	lastIndex   int
	clean, idle bool
}
type turn struct {
	dispatches
	planner                                                  Object
	key                                                      string
	grill, revision, teardown, artifact, hasWrite, planWrite bool
	premium, mid                                             bool
	rateErrors, rateIndex                                    int
	recovered                                                bool
}

func raw(v any) string            { x, _ := v.(string); return x }
func increase(d Object, k string) { d[k] = protocol.Int(d[k]) + 1 }
func (s Source) Inspect(idleID string) Object {
	sc := scanner{v: emptyView(), lastIndex: -1, clean: !s.Tail.Truncated}
	v := sc.v
	v["truncated"] = s.Tail.Truncated
	for _, e := range s.Tail.Entries {
		sc.accept(e)
	}
	sc.turn.publish(v)
	v["hostRateLimitStop"] = sc.turn.rateErrors > 1 || sc.turn.rateErrors > 0 && !sc.turn.recovered
	v["hasSwarmActivity"] = v["swarmLifecycle"] == "active"
	v["tailRolledOverWithoutUserInput"] = s.Tail.Truncated && s.Tail.FileSize > 0 && v["latestUserInputKey"] == ""
	v["lastFlushedStepIndex"] = refIndex(sc.lastIndex)
	v["adapter"] = sc.adapter(s.Tail)
	if len(s.Tail.Entries) > 0 {
		sc.idleBoundary(s, idleID)
	}
	return v
}
func (sc *scanner) adapter(w Window) Object {
	v := sc.v
	status := w.Status
	if status == "" {
		status = "missing"
	}
	if sc.unknown > 0 && sc.unknown == len(w.Entries) {
		status = "malformed"
	}
	unknown := protocol.OneOf(status, "unreadable", "malformed", "truncated_empty")
	state := func(confirmed, unsure bool) string {
		if unknown || unsure {
			return "unknown"
		}
		if confirmed {
			return "confirmed"
		}
		return "not_applicable"
	}
	bg := len(protocol.Obj(v["taskResultsByStepIdx"])) > 0
	flags := Object{
		"planApproval": state(v["latestPlanModeDenial"] != nil || v["latestInputFollowsPlan"] == true || v["awaitingUserApprovalOrQuestion"] == true, v["tailRolledOverWithoutUserInput"] == true),
		"bgTasks":      state(bg || v["hasBgTaskCompletionSinceUserInput"] == true, false),
		"swarm":        state(v["swarmLifecycle"] != "none", false),
		// Keep usable steps, but a torn line may conceal a later failure.
		"toolReceipts": state(bg || len(protocol.Obj(v["stepsByIndex"])) > 0, w.Malformed > 0),
	}
	return Object{"schemaVersion": 1, "readStatus": status, "malformedLines": w.Malformed, "unknownStepTypes": sc.unknown, "states": flags}
}
func (sc *scanner) idleBoundary(s Source, id string) {
	v := sc.v
	clean := sc.clean && s.Tail.Malformed == 0
	ts := sc.turn.planner["created_at"]
	ids := []string{}
	if clean && id != "" {
		ids = pendingIdle(s.Path, id, stamp(ts))
	}
	v["pendingIdleIds"], v["idlePlannerBoundary"] = ids, ""
	v["trailingHostIdleWakeupOnly"] = clean && sc.idle && ids != nil
	if clean && ids != nil && !sc.idle && sc.lastIndex >= 0 && stamp(ts) > 0 {
		data, _ := json.Marshal([]any{filepath.Dir(s.Path), sc.lastIndex, ts})
		v["idlePlannerBoundary"] = string(data)
	}
}
func (sc *scanner) accept(e Entry) {
	step := e.Step
	k := raw(step["type"])
	i := index(step["step_index"])
	if k == "PLANNER_RESPONSE" {
		sc.clean, sc.idle = true, false
	} else if idleNotice(step) {
		sc.idle = true
		if i >= 0 && sc.lastIndex >= 0 && i != sc.lastIndex+1 {
			sc.clean = false
		}
	} else {
		sc.clean = false
	}
	sc.lastIndex = i
	switch k {
	case "USER_INPUT":
		sc.user(e)
	case "PLANNER_RESPONSE":
		sc.planner(e)
	case "SYSTEM_MESSAGE":
		sc.system(e)
	case "GENERIC":
		sc.generic(e)
	case "ERROR_MESSAGE":
		sc.v["danglingAskQuestion"] = nil
		if RateLimited(step) {
			sc.turn.rateErrors++
			sc.turn.rateIndex = i
			sc.turn.recovered = false
		}
	case "TOOL_CALL", "TOOL_RESULT", "THINKING", "METADATA", "":
	default:
		sc.unknown++
	}
}
func (sc *scanner) user(e Entry) {
	v := sc.v
	txt := raw(e.Step["content"])
	follows := v["awaitingPlanReply"] == true
	previous := sc.turn.flash(v)
	if previous != nil || !follows || len(sc.turn.jobs) > 0 {
		v["previousFlash"] = previous
	}
	// Light execution identities outlive one user turn. They suppress duplicate
	// reviews, but never count as a launch or a confirmed reply on a later turn.
	sc.turn = turn{revision: follows && (Revision(txt, true) || textutil.Match(`第\s*[0-9一二三四五六七八九十]+\s*(?:步|条|点|项|节)`, protocol.UserText(txt))), dispatches: dispatches{lightIDs: sc.turn.lightIDs}}
	v["latestInputFollowsPlan"], v["awaitingPlanReply"] = follows, false
	if !follows {
		v["invokedResearchBeforePlan"], v["planArtifactLabel"], v["hasPlanSpec"] = false, "", false
	}
	key := e.Key()
	if ts := protocol.Str(e.Step["created_at"]); sc.lastIndex < 0 && ts != "" {
		key = "ts:" + ts + "@" + strconv.FormatInt(e.Offset, 10)
	}
	v["latestUserInputKey"] = key
	for _, k := range []string{"hasPlannerResponseSinceUserInput", "hasBgTaskCompletionSinceUserInput", "awaitingUserApprovalOrQuestion"} {
		v[k] = false
	}
	for _, k := range []string{"latestPlanModeDenial", "latestUserPermissionDenial", "latestResearchReply", "latestResearchInvokeStep", "danglingAskQuestion"} {
		v[k] = nil
	}
	v["latestPlannerText"], v["latestResearchInvokeKey"], v["askQuestionCountSinceUserInput"] = "", "", 0
	if strings.TrimSpace(txt) == "" {
		return
	}
	v["latestUserInput"], v["latestUserInputRef"] = txt, Object{"stepKey": key, "stepIdx": refIndex(sc.lastIndex), "byteOffset": e.Offset}
	inputs := protocol.Obj(v["userInputsByKey"])
	if !slices.Contains(sc.keys, key) {
		sc.keys = append(sc.keys, key)
		if len(sc.keys) > 16 {
			delete(inputs, sc.keys[0])
			sc.keys = sc.keys[1:]
		}
	}
	inputs[key] = txt
	if model := SettingsModel(txt); model != "" {
		v["latestSettingsModel"], v["latestModel"] = model, model
		v["orchestratorDetectedInTail"] = protocol.Model(model).Tier == "orchestrator"
	}
	req := protocol.UserText(txt)
	sc.turn.grill = protocol.Slash(req)["grill-me"]
	sc.lifecycle(req, e.Key())
}
func (sc *scanner) mark(event, key string) {
	sc.v["latest"+event+"Key"] = key
	sc.v["latest"+event+"Step"] = refIndex(sc.lastIndex)
}
func (sc *scanner) lifecycle(text, key string) {
	v := sc.v
	if protocol.Compact(text).Requested {
		sc.mark("SwarmEnd", key)
		v["previousFlash"], v["swarmLifecycle"], v["goalLifecycle"] = nil, "none", "none"
		v["latestGoalStartKey"], v["latestGoalStartStep"], v["latestGoalStartInput"] = "", nil, ""
		v["latestGoalEndKey"], v["latestGoalEndStep"], v["latestGoalEndReason"] = "", nil, ""
		v["hasUserInputAfterGoalEnd"], v["latestContextTokens"] = false, 0
		v["sawCompactInTail"], v["hasNonCompactUserInputAfterCompact"], v["nonCompactUserInputsAfterCompact"] = true, false, 0
		return
	}
	if v["sawCompactInTail"] == true {
		increase(v, "nonCompactUserInputsAfterCompact")
		v["hasNonCompactUserInputAfterCompact"] = true
	}
	normal := Resume(text)
	if textutil.Match(`(?i)^/swarm(?:$|\s)`, text) {
		v["swarmLifecycle"] = "active"
		sc.mark("SwarmActivity", key)
	} else if normal {
		sc.swarmEnd(key)
	}
	if textutil.Match(`(?i)^/goal(?:$|\s)`, text) {
		v["goalLifecycle"], v["latestGoalStartInput"], v["hasUserInputAfterGoalEnd"] = "active", text, false
		sc.mark("GoalStart", key)
	} else if normal && (v["goalLifecycle"] == "active" || v["truncated"] == true) {
		v["goalLifecycle"], v["latestGoalEndReason"], v["hasUserInputAfterGoalEnd"] = "ended", "cancelled", true
		sc.mark("GoalEnd", key)
	} else if v["goalLifecycle"] == "ended" {
		v["hasUserInputAfterGoalEnd"] = true
	}
}
func (sc *scanner) swarmEnd(key string) {
	sc.v["swarmLifecycle"] = "ended"
	sc.mark("SwarmEnd", key)
	sc.turn.teardown = false
}
