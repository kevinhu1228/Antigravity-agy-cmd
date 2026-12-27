package verification

import (
	"math"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// Host step indexes restart after /compact. Place old edits strictly below
// carried receipts and all carried evidence strictly before the new clock.
type compactClock struct{ editCap, receiptCap float64 }

func (c compactClock) resetOrder(order Object) Object {
	next := clone(order)
	next["stepIdx"] = nil
	delete(next, "minVerifyStep") // The old host step range no longer exists.
	if c.editCap == 0 {
		// Plan checks only use step indexes. Keep the partial write's
		// original clock as diagnostics; it cannot authorize a rerun.
		return next
	}
	ts := clock(order["ts"])
	if ts == 0 || ts > c.editCap {
		ts = c.editCap
	}
	next["ts"] = ts
	return next
}
func (c compactClock) resetWrites(records []Object) []Object {
	writes := make([]Object, 0, len(records))
	for _, record := range records {
		item := clone(record)
		if order := p.Obj(item["order"]); order != nil {
			item["order"] = c.resetOrder(order)
		}
		writes = append(writes, item)
	}
	return writes
}

func (c compactClock) resetEdits(scope Object) Object {
	out := clone(scope)
	delete(out, "editStep")
	if ord := p.Obj(scope["editOrder"]); ord != nil {
		out["editOrder"] = c.resetOrder(ord)
	} else if _, ok := index(scope["editStep"]); ok {
		out["editOrder"] = c.resetOrder(Object{"sub": 0})
	}
	if orders := p.Objects(scope["editOrders"]); len(orders) > 0 {
		next := make([]Object, 0, len(orders))
		for _, o := range orders {
			next = append(next, c.resetOrder(o))
		}
		out["editOrders"] = next
	}
	return out
}

func bestPassTime(receipt Object, edits []Object) float64 {
	ts := 0.0
	for _, record := range frontier(receipt) {
		if record["passed"] == true && covers(record, edits) {
			ts = math.Max(ts, clock(p.At(record, "order", "ts")))
		}
	}
	return ts
}
func maxEditTime(edits []Object) float64 {
	ts := 0.0
	for _, order := range edits {
		ts = math.Max(ts, clock(order["ts"]))
	}
	return ts
}
func (c compactClock) receipt(after, original float64, pass bool) Object {
	if after == 0 {
		after = c.editCap
	}
	if original == 0 || !pass {
		original = c.receiptCap
	}
	ts := min(c.receiptCap, max(after+1, original))
	return Object{"order": Object{"stepIdx": nil, "sub": 0, "ts": ts}, "passed": pass}
}

func (c compactClock) scope(scope Object, requested string) Object {
	next := c.resetEdits(scope)
	delete(next, "compactPasses")
	obs, _ := normalizedObligations(scope["obligations"])
	carried := Object{}
	for key, val := range obs {
		carried[key] = c.resetEdits(p.Obj(val))
	}
	if len(carried) > 0 {
		next["obligations"] = carried
	}
	checks := Object{}
	for key, v := range p.Obj(scope["autoChecks"]) {
		if key == "" || key == "python:test" {
			continue
		}
		receipt := p.Obj(v)
		var original, updated []Object
		switch {
		case requested != "" && !strings.Contains(requested, "&&"):
			if AutoCheckCanonicalKey(requested) == key {
				original = DeliveryEditOrders(scope)
				updated = DeliveryEditOrders(next)
			}
		case len(obs) > 0:
			for k, val := range obs {
				ob := p.Obj(val)
				if AutoCheckCanonicalKey(declaredCommand(ob)) == key {
					original = append(original, DeliveryEditOrders(ob)...)
					updated = append(updated, DeliveryEditOrders(p.Obj(carried[k]))...)
				}
			}
		case AutoCheckCanonicalKey(declaredCommand(scope)) == key:
			original = DeliveryEditOrders(scope)
			updated = DeliveryEditOrders(next)
		}
		if len(original) == 0 {
			continue
		}
		status := receiptStatus(receipt, original)
		if status == pending {
			continue
		}
		// Keep a known failure as a failure. Losing it here can let a sibling
		// pass mask a failed obligation when the compacted turn is resumed.
		checks[key] = c.receipt(maxEditTime(updated), bestPassTime(receipt, original), status == passed)
	}
	next["autoChecks"] = checks
	return next
}

func (c compactClock) customReceipts(spec command.Check, items, scopes, carried Object) Object {
	out := Object{}
	if !spec.OK || spec.Empty {
		return out
	}
	shared := map[string]map[string]Object{}
	targets := map[string]int{}
	// Resolve each segment against the original clocks before resetting them.
	// A single root check may have passed for one edited package, failed for
	// another and run too early to cover a third.
	for key, val := range carried {
		scope := p.Obj(scopes[key])
		edits := DeliveryEditOrders(scope)
		if len(edits) == 0 {
			continue
		}
		dir, root := p.First(scope["dir"], key), raw(scope["root"])
		for id := range segmentTargets(spec, dir, root) {
			targets[id]++
		}
		after := maxEditTime(DeliveryEditOrders(p.Obj(val)))
		receipts := receiptsForScope(items, scope)
		ids := keys(receipts)
		for _, seg := range spec.Segments {
			best := segmentReceipt(receipts, ids, seg, dir, root)
			status := receiptStatus(best, edits)
			if status == pending {
				continue
			}
			r := c.receipt(after, bestPassTime(best, edits), status == passed)
			r["runDir"], r["segKey"], r["root"] = best["runDir"], seg.Key, raw(best["root"])
			runDir := audit.PathKey(raw(best["runDir"]))
			id := runDir + "\x00" + seg.Key
			if shared[id] == nil {
				shared[id] = map[string]Object{}
			}
			shared[id][key] = r
		}
	}
	for id, records := range shared {
		storeCompactReceipt(out, carried, id, records, targets[id])
	}
	return out
}

// Retain a uniform verdict once. Split only when resetting the clocks would
// extend it to a package it could not cover.
func storeCompactReceipt(out, carried Object, id string, records map[string]Object, targets int) {
	var first Object
	uniform := len(records) == targets
	for _, r := range records {
		if first == nil {
			first = r
		}
		uniform = uniform && r["passed"] == first["passed"] && sameOrder(p.Obj(r["order"]), p.Obj(first["order"]))
	}
	if uniform {
		out[id] = first
		return
	}
	for key, r := range records {
		scope := p.Obj(carried[key])
		dir := audit.PathKey(p.First(scope["dir"], key))
		if r["passed"] == true {
			// v2.18.4 ignores new scope qualifiers on global receipts.
			// Keep partial passes local so a rollback asks for a rerun.
			local := p.Obj(scope["compactPasses"])
			if local == nil {
				local = Object{}
				scope["compactPasses"] = local
			}
			local[id+"\x00"+dir] = r
			continue
		}
		// A failure must stay visible even in the legacy global ledger.
		r["compactScope"] = dir
		out[id+"\x00"+dir] = r
	}
}

func CarryDeliveryGateAcrossCompact(gate Object, custom string, nowMs int64) Object {
	if gate["wroteSource"] != true && len(p.Objects(gate["unattributedWrites"])) == 0 {
		return nil
	}
	spec := command.Inspect(custom)
	status := statusOf(gate, custom, spec)
	if status.output()["allPassed"] == true {
		return nil
	}
	c := compactClock{editCap: float64(max(3, nowMs) - 2), receiptCap: float64(max(3, nowMs) - 1)}
	dirty := map[string]bool{}
	for _, list := range [][]Object{status.pending, status.failed, status.untested} {
		for _, item := range list {
			if dir := raw(item["dir"]); dir != "" {
				dirty[dir] = true
			}
		}
	}
	scopes := p.Obj(gate["scopes"])
	carried := Object{}
	for key, item := range scopes {
		scope := p.Obj(item)
		if scope == nil {
			continue
		}
		dir := p.First(scope["dir"], key)
		if spec.Empty && len(dirty) > 0 && !dirty[dir] && !dirty[key] {
			continue
		}
		carried[key] = c.scope(scope, requestedForDir(gate, dir))
	}
	next := clone(gate)
	next["carriedAcrossCompact"] = true
	next["noCmdNoticed"] = false
	next["lastProgressStep"] = -1
	next["progressOrders"] = []Object{}
	next["consecutiveNoTestNudges"] = 0
	next["scopes"] = carried
	next["customReceipts"] = c.customReceipts(chainFor(gate, spec), p.Obj(gate["customReceipts"]), scopes, carried)
	if gate["unattributedWrites"] != nil {
		next["unattributedWrites"] = c.resetWrites(status.unknown)
	}
	return next
}

// CarryPlanAcrossCompact keeps only unresolved tests from an approved plan.
// Zero is a valid legacy watermark. Never copy an old pass to that watermark:
// a result from before an edit would become indistinguishable from a rerun.
func CarryPlanAcrossCompact(plan Object) Object {
	if plan == nil || plan["reviewOnly"] == true || plan["skipCheck"] == true {
		return nil
	}
	pending := PendingPlanChecks(plan)
	unknown := p.Objects(plan["unattributedWrites"])
	if len(pending) == 0 && len(unknown) == 0 {
		return nil
	}
	next := clone(plan)
	next["carriedAcrossCompact"] = true
	next["reminded"] = false
	scopes := Object{}
	prior := planScopes(plan["scopes"])
	for _, item := range pending {
		dir, cmd := audit.PathKey(raw(item["dir"])), raw(item["command"])
		scope := clone(prior[dir])
		scope["editStep"] = 0
		scope["declared"] = cmd
		checks := Object{}
		if item["failed"] == true {
			key := planCheck(cmd)
			old := clone(p.At(scope, "checks", key))
			old["step"], old["passed"], old["carriedAcrossCompact"] = 0, false, true
			checks[key] = old
		}
		scope["checks"] = checks
		scopes[dir] = scope
	}
	next["scopes"] = scopes
	if len(unknown) > 0 {
		next["unattributedWrites"] = compactClock{}.resetWrites(unknown)
	}
	return next
}
