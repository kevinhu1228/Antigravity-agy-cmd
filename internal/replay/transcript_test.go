package replay

import (
	"encoding/json"
	"slices"
	"strconv"

	"github.com/zou172866/Antigravity-agy-cmd/internal/delegation"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

func (r request) source(preloaded any) transcript.Source {
	if preloaded != nil {
		var w transcript.Window
		data, _ := json.Marshal(preloaded)
		if json.Unmarshal(data, &w) == nil && w.Entries != nil {
			return transcript.Source{Path: r.str(0), Tail: w}
		}
	}
	return transcript.Read(r.str(0), "", "", r.Now, true)
}

func (r request) transcript() (any, bool) {
	s, p, o := r.str(0), r.object(0), r.object(1)
	switch r.Name {
	case "inspectTranscriptTail":
		v := r.source(o["preloadedTailRaw"]).Inspect(protocol.Str(o["idleConversationId"]))
		for _, k := range []string{"stepsByIndex", "plannerKeyByStepIdx", "taskResultsByStepIdx"} {
			m := protocol.Obj(v[k])
			keys := []int{}
			for key := range m {
				n, _ := strconv.Atoi(key)
				keys = append(keys, n)
			}
			slices.Sort(keys)
			pairs := [][]any{}
			for _, i := range keys {
				pairs = append(pairs, []any{i, m[strconv.Itoa(i)]})
			}
			v[k] = obj{"$map": pairs}
		}
		return v, true
	case "isSubagentTranscript", "inspectSubagentTranscript", "resolveWorkerTranscriptIdentity":
		var dir, id string
		if r.Name == "resolveWorkerTranscriptIdentity" {
			dir, id = protocol.Str(o["stateDir"]), protocol.Str(o["convId"])
		}
		withTail := o["includeTailRaw"] == true
		src := transcript.Read(s, dir, id, int64(protocol.Int(o["nowMs"], int(r.Now))), withTail)
		if r.Name == "isSubagentTranscript" {
			return src.Worker, true
		}
		d := obj{"status": src.Status, "source": src.Source, "isSubagent": src.Worker, "rolledPastWindow": src.Rolled}
		if withTail && protocol.OneOf(src.Source, "main_user_input", "fork_window_gap", "swarm_worker_tail", "unmatched") && src.Tail.Status != "missing" {
			d["_tailRaw"] = src.Tail
		}
		return d, true
	case "findTranscriptStep":
		return r.source(r.object(2)["preloadedTailRaw"]).Tail.Find(protocol.Int(r.arg(1), -1)), true
	case "stripTranscriptStepHeaders":
		return transcript.Headers(s), true
	case "extractModelFromSettingsChange":
		return transcript.SettingsModel(s), true
	case "extractGoalEndReason":
		return transcript.GoalEnd(s), true
	case "extractApprovedPlanArtifactLabel":
		return transcript.ApprovedLabel(s), true
	case "isHostRateLimitErrorStep":
		return transcript.RateLimited(p), true
	case "isPlanRevisionFeedback":
		return transcript.Revision(s, o["followsPlan"] == true), true
	case "confirmsPlanReply":
		return transcript.Confirms(s), true
	case "classifyPlanReply":
		return transcript.PlanReply(s, o["followsPlan"] == true, o["hasApprovedNotice"] == true), true
	case "buildHostGroundTruthBlock":
		return delegation.GroundTruth(p), true
	case "parseResearchVerdict":
		return delegation.Verdict(s), true
	}
	return nil, false
}
