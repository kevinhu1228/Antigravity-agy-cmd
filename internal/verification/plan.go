package verification

import (
	"cmp"
	"slices"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func eligible(ev, data, state Object) bool {
	key := raw(state["key"])
	return data != nil && key != "" && raw(data["key"]) == key && ev["pending"] != true && ev["backgroundRunning"] != true
}
func sourceWritten(ev, data Object) bool {
	return ev["kind"] == "edit" && ev["applied"] == true && ev["failed"] != true && ev["hasArtifactMeta"] != true && ev["looksLikePlanPath"] != true && data["wroteSource"] == true
}
func terminal(ev Object) bool {
	return ev["kind"] == "cmd" && ev["terminal"] == true && ev["isFakeGreen"] != true
}

func recordPlanCheck(scopes, check Object, step int64, failed bool) {
	dir, cmd := raw(check["scope"]), raw(check["command"])
	if dir == "" || cmd == "" || failed && check["isChain"] == true {
		return
	}
	prev := p.Obj(scopes[dir])
	old := p.Obj(p.At(prev, "checks", cmd))
	// A carried failure predates every step on the reset host timeline,
	// including step zero. Conflicting callbacks on this timeline stay red.
	if n, ok := index(old["step"]); ok && (n > step || n == step && old["passed"] == false && old["carriedAcrossCompact"] != true) {
		return
	}
	scope := clone(prev)
	checks := clone(scope["checks"])
	checks[cmd] = Object{"step": step, "passed": !failed, "known": !failed || old["known"] == true}
	scope["checks"] = checks
	scopes[dir] = scope
}

func AdvancePlan(plan Object, events any) Object {
	if plan == nil {
		return nil
	}
	out := clone(plan)
	scopes := clone(plan["scopes"])
	out["scopes"] = scopes
	for _, ev := range p.Objects(events) {
		data := p.Obj(ev["planEvidence"])
		if !eligible(ev, data, plan) {
			continue
		}
		if ev["kind"] == "edit" {
			updateUnattributed(out, data, ev)
		}
		step, ok := index(ev["stepIdx"])
		if !ok {
			continue
		}
		if sourceWritten(ev, data) {
			out["wroteSource"] = true
			for _, edit := range p.Objects(data["edited"]) {
				dir := raw(edit["scope"])
				if dir == "" {
					continue
				}
				scope := clone(scopes[dir])
				if n, ok := index(scope["editStep"]); !ok || n <= step {
					scope["editStep"] = step
					scope["declared"] = edit["command"]
					scopes[dir] = scope
				}
			}
		}
		if terminal(ev) {
			if receipt := p.Obj(data["checked"]); receipt != nil {
				recordPlanCheck(scopes, receipt, step, ev["failed"] == true)
			}
			for _, item := range p.Objects(data["checkedSegments"]) {
				recordPlanCheck(scopes, item, step, ev["failed"] == true)
			}
		}
	}
	return out
}

// Presentation needs a total order, even when two receipts are incomparable.
// This order is never evidence that a check covered an edit.
func displayOrder(a, b Object) int {
	i, ai := index(a["stepIdx"])
	j, bi := index(b["stepIdx"])
	if ai != bi {
		if ai {
			return -1
		}
		return 1
	}
	if ai && i != j {
		return cmp.Compare(i, j)
	}
	return cmp.Compare(clock(a["ts"]), clock(b["ts"]))
}

// JS used insertion order. With map-backed state, use the earliest known
// edit or check for a scope, then a stable key for ties.
func orderedKeys(items Object, orderField string, checks ...Object) []string {
	list := keys(items)
	if len(list) < 2 {
		return list
	}
	order := make(map[string]Object, len(items))
	for _, key := range list {
		item := p.Obj(items[key])
		if orderField != "" {
			order[key] = asOrder(item[orderField])
			continue
		}
		if edits := DeliveryEditOrders(item); len(edits) > 0 {
			order[key] = edits[0]
		}
		if len(checks) > 0 {
			receipt := p.Obj(checks[0][key])
			if prior := asOrder(p.Pick(receipt, "order", "step")); prior != nil && displayOrder(prior, order[key]) < 0 {
				order[key] = prior
			}
		}
	}
	slices.SortStableFunc(list, func(a, b string) int {
		return displayOrder(order[a], order[b])
	})
	return list
}
func PendingPlanChecks(plan Object) []Object {
	out := []Object{}
	scopes := p.Obj(plan["scopes"])
	for _, dir := range orderedKeys(scopes, "editStep") {
		scope := p.Obj(scopes[dir])
		step, ok := index(scope["editStep"])
		if !ok {
			continue
		}
		checks := p.Obj(scope["checks"])
		cmd := declaredCommand(scope)
		if cmd == "" {
			for _, name := range orderedKeys(checks, "step") {
				if p.At(checks, name, "known") == true {
					cmd = name
					break
				}
			}
		}
		if cmd == "" {
			continue
		}
		receipt := p.Obj(checks[planCheck(cmd)])
		idx, known := index(receipt["step"])
		recent := known && idx >= step
		if recent && receipt["passed"] == true {
			continue
		}
		out = append(out, Object{"dir": dir, "command": cmd, "failed": recent})
	}
	return out
}
