package verification

import (
	"cmp"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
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

// Keep the original path for display, folding old Windows aliases into one
// edit watermark and one receipt per command.
func planScopes(value any) Object {
	items := p.Obj(value)
	out := Object{}
	for _, dir := range keys(items) {
		key := audit.PathKey(dir)
		item := p.Obj(items[dir])
		if item == nil {
			continue
		}
		prev := p.Obj(out[key])
		if prev == nil {
			scope := clone(item)
			if key != dir && scope["dir"] == nil {
				scope["dir"] = dir
			}
			out[key] = scope
			continue
		}
		if n, ok := index(item["editStep"]); ok {
			if old, set := index(prev["editStep"]); !set || n >= old {
				prev["editStep"], prev["declared"] = item["editStep"], item["declared"]
			}
		}
		checks := clone(prev["checks"])
		for cmd, v := range p.Obj(item["checks"]) {
			checks[cmd] = mergePlanCheck(p.Obj(checks[cmd]), p.Obj(v))
		}
		prev["checks"] = checks
	}
	return out
}

// A carried failure predates step zero. Within the current timeline a
// failure wins a same-step conflict in either callback order.
func mergePlanCheck(old, next Object) Object {
	n, ok := index(old["step"])
	step, valid := index(next["step"])
	if !valid {
		return old
	}
	if ok && (n > step || n == step && old["carriedAcrossCompact"] != true && (old["passed"] == false || next["carriedAcrossCompact"] == true)) {
		return old
	}
	if old["known"] == true && next["known"] != true {
		next = clone(next)
		next["known"] = true
	}
	return next
}

func recordPlanCheck(scopes, check Object, step int64, failed bool) {
	dir, cmd := raw(check["scope"]), raw(check["command"])
	if dir == "" || cmd == "" || failed && check["isChain"] == true {
		return
	}
	key := audit.PathKey(dir)
	scope := clone(scopes[key])
	if key != dir && scope["dir"] == nil {
		scope["dir"] = dir
	}
	checks := clone(scope["checks"])
	checks[cmd] = mergePlanCheck(p.Obj(checks[cmd]), Object{"step": step, "passed": !failed, "known": !failed})
	scope["checks"] = checks
	scopes[key] = scope
}

func AdvancePlan(plan Object, events any) Object {
	if plan == nil {
		return nil
	}
	out := clone(plan)
	scopes := planScopes(plan["scopes"])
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
				key := audit.PathKey(dir)
				scope := clone(scopes[key])
				if key != dir && scope["dir"] == nil {
					scope["dir"] = dir
				}
				if n, ok := index(scope["editStep"]); !ok || n <= step {
					scope["editStep"] = step
					scope["declared"] = edit["command"]
					scopes[key] = scope
				}
			}
		}
		if !terminal(ev) {
			continue
		}
		if receipt := p.Obj(data["checked"]); receipt != nil && ev["emptyFamilies"] == nil {
			recordPlanCheck(scopes, receipt, step, ev["failed"] == true)
		}
		result := classifyRun(ev)
		for i, item := range p.Objects(data["checkedSegments"]) {
			pass, known := result.result(item)
			if !known || emptyCheck(ev, item, i) {
				continue
			}
			if pass && ev["emptyFamilies"] != nil && EmptyFamily(ev, item, i, ResolveVerifyFamily(raw(item["command"]), "")) {
				continue
			}
			recordPlanCheck(scopes, item, step, !pass)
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
	scopes := planScopes(plan["scopes"])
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
		key := planCheck(cmd)
		receipt := p.Obj(checks[key])
		idx, known := index(receipt["step"])
		recent := known && idx >= step
		if recent && receipt["passed"] == true {
			continue
		}
		failed := recent
		if parts := strings.Split(key, " && "); len(parts) > 1 {
			if recent {
				step = idx
			}
			var missing []string
			for _, part := range parts {
				r := p.Obj(checks[part])
				if n, ok := index(r["step"]); ok && n >= step {
					if r["passed"] == true {
						continue
					}
					failed = true
				}
				missing = append(missing, part)
			}
			if len(missing) == 0 {
				continue
			}
			if len(missing) < len(parts) {
				cmd = strings.Join(missing, " && ")
			}
		}
		out = append(out, Object{"dir": p.First(scope["dir"], dir), "command": cmd, "failed": failed})
	}
	return out
}
