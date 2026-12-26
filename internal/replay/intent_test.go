package replay

import (
	v "github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func (r request) intent() (any, bool) {
	switch r.Name {
	case "confirmsPlan":
		return v.ConfirmsPlan(r.str(0)), true
	case "countDistinctFileRefs":
		return v.CountDistinctFileRefs(r.str(0)), true
	case "deriveTurnSignals":
		return v.DeriveTurnSignals(r.str(0), r.arg(1)), true
	case "detectCompactConversationRequest":
		return v.DetectCompactConversationRequest(r.str(0)), true
	case "evaluateLightExecutorGate":
		return v.EvaluateLightExecutorGate(r.object(0)), true
	case "extractProseForIntent":
		return v.ExtractProseForIntent(r.str(0), r.object(1)["full"] == true), true
	case "hasCodeEditTaskSignal":
		return v.HasCodeEditTaskSignal(r.str(0)), true
	case "hasDirectFixOrChangeIntent":
		return v.HasDirectFixOrChangeIntent(r.str(0)), true
	case "hasExplicitNoEditIntent":
		return v.HasExplicitNoEditIntent(r.str(0)), true
	case "hasFreshTranscriptGoalActivity":
		return v.HasFreshTranscriptGoalActivity(r.object(0), r.object(1)), true
	case "hasFreshTranscriptSwarmActivity":
		return v.HasFreshTranscriptSwarmActivity(r.object(0), r.object(1)), true
	case "hasSubstantiveExecutionIntent":
		return v.HasSubstantiveExecutionIntent(r.str(0)), true
	case "hashText":
		return v.HashText(r.str(0)), true
	case "hashUserInput":
		return v.HashUserInput(r.str(0)), true
	case "isHostSwarmEndedPayload":
		return v.IsHostSwarmEndedPayload(r.object(0)), true
	case "isTranscriptGoalEnded":
		return v.IsTranscriptGoalEnded(r.object(0)), true
	case "isTranscriptUserTurnAfterGoalEnd":
		return v.IsTranscriptUserTurnAfterGoalEnd(r.object(0)), true
	case "isTranscriptUserTurnAfterSwarmEnd":
		return v.IsTranscriptUserTurnAfterSwarmEnd(r.object(0)), true
	case "mergeMonotonicClearPosition":
		return v.MergeMonotonicClearPosition(r.str(0), r.arg(1), r.str(2), r.arg(3)), true
	case "parseLeadingAuthorizedSlashCommand":
		return v.ParseLeadingAuthorizedSlashCommand(r.str(0)), true
	case "requestsMigration":
		return v.RequestsMigration(r.str(0)), true
	case "requestsUnattendedGoal":
		return v.RequestsUnattendedGoal(r.str(0)), true
	case "sanitizeProseForDebugIntent":
		return v.SanitizeProseForDebugIntent(r.str(0)), true
	case "classifyPrePlanColdReviewSuppression":
		return v.ClassifyPrePlanColdReviewSuppression(r.object(0)), true
	case "shouldTriggerPrePlanColdReview":
		return v.ShouldTriggerPrePlanColdReview(r.object(0)), true
	case "flashContinuationId":
		return v.FlashContinuationID(r.object(0), r.str(1)), true
	case "resolveSubagentPolicyDelta":
		delta := v.ResolveSubagentPolicyDelta(r.str(0))
		if delta == "" {
			return nil, true
		}
		return delta, true
	case "parseNonNegInt":
		n, ok := v.ParseNonNegInt(r.arg(0))
		if !ok {
			return nil, true
		}
		return n, true
	case "resolvePendingPlanApprovalState":
		started, _ := protocol.Number(r.arg(3))
		return v.ResolvePendingPlanApprovalState(r.str(0), r.object(1), r.object(2), started, r.arg(4) == true), true
	}
	return nil, false
}
