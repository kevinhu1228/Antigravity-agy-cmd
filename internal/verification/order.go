// Package verification binds tool dispatches and terminal receipts to the
// package, command and edit they can actually prove. It executes no commands.
// Public ledger objects retain unknown fields for round trips through old state.
package verification

import (
	"cmp"
	"maps"
	"math"
	"slices"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

type Object = p.Object

func raw(v any) string { s, _ := v.(string); return s }
func clone(v any) Object {
	d := p.Obj(v)
	if d == nil {
		return Object{}
	}
	return maps.Clone(d)
}
func stringsOf(v any) []string {
	if x, ok := v.([]string); ok {
		return x
	}
	l := p.List(v)
	out := make([]string, 0, len(l))
	for _, item := range l {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}
func keys(d Object) []string    { return slices.Sorted(maps.Keys(d)) }
func index(v any) (int64, bool) { n, ok := p.Number(v); return n, ok && n >= 0 && n <= 1<<53-1 }
func clock(v any) float64 {
	if n, ok := p.Number(v); ok && n > 0 {
		return float64(n)
	}
	if f, ok := v.(float64); ok && f > 0 && !math.IsInf(f, 0) {
		return f
	}
	return 0
}

// DeliveryEventOrder retains both clocks. The inline substep orders a verify
// against its own apply_edits, never against a different same-time batch.
func DeliveryEventOrder(ev Object) Object {
	out := Object{"stepIdx": nil, "ts": nil, "sub": 0}
	if idx, ok := index(ev["stepIdx"]); ok {
		out["stepIdx"] = idx
	}
	if clock(ev["ts"]) > 0 {
		out["ts"] = ev["ts"]
	}
	if ev["tool"] == "apply_edits:verify" {
		out["sub"] = 1
	}
	if n, ok := index(ev["minVerifyStep"]); ok {
		out["minVerifyStep"] = n
	}
	if id := ev["inlineBatch"]; id != nil && id != "" && id != false {
		out["inlineBatch"] = id
	}
	return out
}
func asOrder(v any) Object {
	if o := p.Obj(v); o != nil {
		return o
	}
	n, ok := index(v)
	if !ok {
		return nil
	}
	// Legacy offsets within one millisecond don't encode causal order.
	if n >= 1e14 {
		return Object{"stepIdx": nil, "ts": n / 1000, "sub": 0}
	}
	return Object{"stepIdx": n, "ts": nil, "sub": 0}
}
func deliverySub(order Object) int { return p.Int(order["sub"]) }

// CompareDeliveryOrder returns false for incomparable events. Callers must
// distinguish "unknown" from an indexed tie.
func CompareDeliveryOrder(left, right any) (int, bool) {
	a, b := asOrder(left), asOrder(right)
	i, ai := index(a["stepIdx"])
	j, bi := index(b["stepIdx"])
	ta, tb := clock(a["ts"]), clock(b["ts"])
	if ai && bi {
		if i != j {
			return cmp.Compare(i, j), true
		}
		if c := cmp.Compare(deliverySub(a), deliverySub(b)); c != 0 {
			return c, true
		}
		if ta != 0 && tb != 0 {
			return cmp.Compare(ta, tb), true
		}
		return 0, true
	}
	if ta == 0 || tb == 0 {
		return 0, false
	}
	if ta != tb {
		return cmp.Compare(ta, tb), true
	}
	if sameBatch(a, b) && deliverySub(a) != deliverySub(b) {
		return cmp.Compare(deliverySub(a), deliverySub(b)), true
	}
	return 0, false
}
func sameBatch(a, b Object) bool {
	if id := raw(a["inlineBatch"]); id != "" {
		return id == raw(b["inlineBatch"])
	}
	i, ai := index(a["inlineBatch"])
	j, bi := index(b["inlineBatch"])
	return ai && bi && i > 0 && i == j
}
func DeliveryEditOrders(scope Object) []Object {
	if list := p.Objects(scope["editOrders"]); len(list) > 0 {
		return list
	}
	if single := asOrder(p.Pick(scope, "editOrder", "editStep")); single != nil {
		return []Object{single}
	}
	return []Object{}
}
func sameOrder(a, b Object) bool {
	i, ai := index(a["stepIdx"])
	j, bi := index(b["stepIdx"])
	return p.Int(a["minVerifyStep"], -1) == p.Int(b["minVerifyStep"], -1) && ai == bi && (!ai || i == j) && clock(a["ts"]) == clock(b["ts"]) && deliverySub(a) == deliverySub(b) &&
		(a["inlineBatch"] == nil && b["inlineBatch"] == nil || sameBatch(a, b))
}

// A later host index can have an earlier clock. Keep every edit that a
// future unindexed OR indexed receipt may still need to cover.
func dominates(a, b Object) bool {
	_, ai := index(a["stepIdx"])
	_, bi := index(b["stepIdx"])
	if ai != bi || p.Int(a["minVerifyStep"], -1) < p.Int(b["minVerifyStep"], -1) {
		return false
	}
	c, ok := CompareDeliveryOrder(a, b)
	if !ok || c < 0 {
		return false
	}
	ta, tb := clock(a["ts"]), clock(b["ts"])
	return !ai || ta == 0 || tb > 0 && ta >= tb
}
func addBoundary(existing []Object, order Object) ([]Object, bool) {
	for _, old := range existing {
		if sameOrder(old, order) || dominates(old, order) {
			return existing, false
		}
	}
	out := make([]Object, 0, len(existing)+1)
	for _, old := range existing {
		if !dominates(order, old) {
			out = append(out, old)
		}
	}
	return append(out, order), true
}
func setBoundary(scope, order Object, orders []Object) {
	delete(scope, "editStep")
	scope["editOrder"] = order
	if len(orders) > 1 {
		scope["editOrders"] = orders
	} else {
		delete(scope, "editOrders")
	}
}

func covers(receipt Object, edits []Object) bool {
	order := asOrder(p.Pick(receipt, "order", "step"))
	for _, edit := range edits {
		// Unindexed edits recovered after lock contention need a fresh
		// indexed check or the verification paired with the write itself.
		if minStep, ok := index(edit["minVerifyStep"]); ok && receipt["passed"] == true && !sameBatch(order, edit) {
			if step, indexed := index(order["stepIdx"]); !indexed || step < minStep {
				return false
			}
		}
		if c, ok := CompareDeliveryOrder(order, edit); !ok || c < 0 {
			return false
		}
	}
	return true
}
func frontier(receipt Object) []Object {
	ord := asOrder(p.Pick(receipt, "order", "step"))
	if ord == nil {
		return nil
	}
	return append([]Object{{"order": ord, "passed": receipt["passed"] == true}}, p.Objects(receipt["otherReceipts"])...)
}

// Replayed callbacks for one host step are not reruns, even when received
// at different times. Failures need independent index and clock boundaries.
// Passes supersede older passes so stale evidence cannot veto a later failure.
func supersedes(a, b Object) bool {
	oa, ob := asOrder(a["order"]), asOrder(b["order"])
	passA, passB := a["passed"] == true, b["passed"] == true
	if sameOrder(oa, ob) {
		return !passA || passB
	}
	if !passA && !passB {
		return dominates(oa, ob)
	}
	i, ai := index(oa["stepIdx"])
	j, bi := index(ob["stepIdx"])
	if passA != passB && ai && bi && i == j {
		return !passA
	}
	c, ok := CompareDeliveryOrder(oa, ob)
	return ok && (c > 0 || c == 0 && passA == passB)
}

func mergeReceipt(current, candidate Object) Object {
	records := frontier(current)
	changed := false
	for _, r := range frontier(candidate) {
		if slices.ContainsFunc(records, func(prior Object) bool { return supersedes(prior, r) }) {
			continue
		}
		changed = true
		records = slices.DeleteFunc(records, func(old Object) bool { return supersedes(r, old) })
		records = append(records, r)
	}
	if !changed {
		return current
	}
	ret := clone(candidate)
	delete(ret, "step")
	delete(ret, "otherReceipts")
	maps.Copy(ret, records[0])
	if len(records) > 1 {
		ret["otherReceipts"] = records[1:]
	}
	return ret
}

const (
	passed  = "passed"
	failed  = "failed"
	pending = "pending"
)

func receiptStatus(receipt Object, edits []Object) string {
	pass, unknown := false, false
	for _, r := range frontier(receipt) {
		if covers(r, edits) {
			if r["passed"] != true {
				return failed
			}
			pass = true
		} else if r["passed"] != true && !slices.ContainsFunc(edits, func(edit Object) bool {
			c, ok := CompareDeliveryOrder(edit, r["order"])
			return ok && c > 0
		}) {
			unknown = true
		}
	}
	if pass && !unknown {
		return passed
	}
	return pending
}
