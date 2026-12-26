package replay

import (
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

func (r request) verification() (any, bool) {
	switch r.Name {
	case "deliveryEventOrder":
		return v.DeliveryEventOrder(r.object(0)), true
	case "deliveryEditOrders":
		return v.DeliveryEditOrders(r.object(0)), true
	case "planPreferences":
		return v.PlanPreferences(r.str(0)), true
	case "skipsPrePlanReview":
		return v.SkipsPrePlanReview(r.str(0)), true
	case "requestedProjectCheck":
		return v.RequestedProjectCheck(r.str(0), r.arg(1)), true
	case "resolveToolWorkspaceContext":
		return v.ResolveToolWorkspaceContext(r.object(0), r.object(1), r.object(2)["fallbackToHostCwd"] == true), true
	case "normalizeRunChecksLabel":
		return v.NormalizeRunChecksLabel(r.str(0)), true
	case "resolveCommandPackageDir":
		return v.ResolveCommandPackageDir(r.str(0), r.str(1), r.str(2), r.arg(3)), true
	case "planToolEvidence":
		return v.PlanToolEvidence(r.object(0), r.str(1), r.object(2), r.object(3), r.str(4)), true
	case "advancePlan":
		return v.AdvancePlan(r.object(0), r.arg(1)), true
	case "pendingPlanChecks":
		return v.PendingPlanChecks(r.object(0)), true
	case "resolveExecutedSegments":
		return v.ResolveExecutedSegments(r.str(0), r.str(1)), true
	case "normalizeCanonicalToFamily":
		return v.NormalizeCanonicalToFamily(r.str(0)), true
	case "resolveVerifyFamily":
		return v.ResolveVerifyFamily(r.str(0), r.str(1)), true
	case "expandCompositePackageScriptKeys":
		return v.ExpandCompositePackageScriptKeys(r.str(0), r.str(1)), true
	case "extractVerifyScopes":
		return v.ExtractVerifyScopes(r.str(0), r.str(1), r.str(2), r.arg(3), r.str(4)), true
	case "autoCheckCanonicalKey":
		return v.AutoCheckCanonicalKey(r.str(0)), true
	case "detectDeliveryProject":
		return v.DetectDeliveryProject(r.str(0), r.str(1), nil, r.str(3)), true
	case "matchesCustomCheckCommand":
		return v.MatchesCustomCheckCommand(r.str(0), r.str(1)), true
	case "deliveryGateToolEvidence":
		return v.DeliveryGateToolEvidence(r.object(0), r.str(1), r.object(2), r.object(3), r.str(4), r.str(5)), true
	case "advanceDeliveryGate":
		return v.AdvanceDeliveryGate(r.object(0), r.arg(1), r.str(2)), true
	case "evaluateDeliveryGateStatus":
		return v.EvaluateDeliveryGateStatus(r.object(0), r.str(1)), true
	case "applyEditReceipt":
		return v.ApplyEditReceipt(r.object(0), r.object(1), r.arg(2) == true, r.str(3), r.object(4)), true
	case "compareDeliveryOrder":
		diff, ok := v.CompareDeliveryOrder(r.arg(0), r.arg(1))
		if !ok {
			return nil, true
		}
		return diff, true
	case "carryDeliveryGateAcrossCompact":
		now := r.Now
		if len(r.Args) > 2 {
			now, _ = protocol.Number(r.arg(2))
		}
		return v.CarryDeliveryGateAcrossCompact(r.object(0), r.str(1), now), true
	}
	return nil, false
}
