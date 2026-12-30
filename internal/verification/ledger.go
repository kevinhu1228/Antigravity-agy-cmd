package verification

import (
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func obligationKey(edit Object) string {
	return p.First(AutoCheckCanonicalKey(raw(edit["command"])), edit["family"], "default")
}

// A legacy scope may carry a descriptor rather than a command string.
// Read its display text for matching and notices, without rewriting the state.
func declaredCommand(scope Object) string {
	return p.First(scope["declared"], p.At(scope, "declared", "display"))
}

// Older state used "python:test" for two incompatible runners. Retain the
// edits under the declared runner, without granting it an ambiguous pass.
func normalizedObligations(v any) (Object, bool) {
	items := p.Obj(v)
	result := Object{}
	changed := false
	for _, key := range keys(items) {
		item := p.Obj(items[key])
		if item == nil {
			changed = true
			continue
		}
		target := key
		if cmd := declaredCommand(item); cmd != "" {
			target = p.First(AutoCheckCanonicalKey(cmd), item["family"], key)
		} else if key == "python:test" {
			target = p.First(item["family"], "python")
		}
		if target != key {
			changed = true
		}
		prev := p.Obj(result[target])
		if prev == nil {
			result[target] = item
			continue
		}
		merged := clone(prev)
		merged["family"] = p.First(prev["family"], item["family"])
		merged["declared"] = p.First(declaredCommand(prev), declaredCommand(item))
		boundaries := DeliveryEditOrders(prev)
		for _, o := range DeliveryEditOrders(item) {
			boundaries, _ = addBoundary(boundaries, o)
		}
		if len(boundaries) > 0 {
			setBoundary(merged, boundaries[len(boundaries)-1], boundaries)
		}
		result[target] = merged
	}
	return result, changed
}

func recordEdit(scopes, edit, order Object) {
	dir := raw(edit["scope"])
	if dir == "" {
		return
	}
	key := audit.PathKey(dir)
	old := p.Obj(scopes[key])
	edits, scopeChanged := addBoundary(DeliveryEditOrders(old), order)
	obs, normalized := normalizedObligations(old["obligations"])
	obKey := obligationKey(edit)
	prior := p.Obj(obs[obKey])
	obEdits, obChanged := addBoundary(DeliveryEditOrders(prior), order)
	cmd, family := raw(edit["command"]), raw(edit["family"])
	update := normalized || obChanged || prior == nil || declaredCommand(prior) != cmd || raw(prior["family"]) != family
	if !scopeChanged && !update {
		return
	}
	scope := clone(old)
	scope["dir"] = dir
	if root, ok := edit["root"]; ok {
		scope["root"] = root
	} else {
		delete(scope, "root")
	}
	scope["obligations"] = obs
	if scopeChanged {
		setBoundary(scope, order, edits)
		scope["declared"] = cmd
		scope["family"] = family
	}
	if update {
		ob := clone(prior)
		ob["family"] = family
		ob["declared"] = cmd
		obOrder := p.Obj(prior["editOrder"])
		if obChanged || obOrder == nil {
			obOrder = order
		}
		setBoundary(ob, obOrder, obEdits)
		obs[obKey] = ob
	}
	scopes[key] = scope
}

func labelSet(v any) map[string]bool {
	items := stringsOf(v)
	if len(items) == 0 {
		return nil
	}
	out := map[string]bool{}
	for _, label := range items {
		out[NormalizeRunChecksLabel(label)] = true
	}
	return out
}

// Two packages may use the same label and command. Keep their rows distinct.
func emptyCheck(ev, item Object, index int) bool {
	return p.Int(ev["emptyChecks"])&(1<<uint(p.Int(item["checkIndex"], index))) != 0
}

// EmptyFamily reports whether this row ran another check successfully
// but no tests in the specified family. A chain can span several scopes.
func EmptyFamily(ev, item Object, index int, family string) bool {
	if ev["emptyFamilies"] == nil {
		return false
	}
	if ev["tool"] != "run_checks" || len(p.List(ev["checkMeta"])) <= 1 {
		index = 0
	} else {
		index = p.Int(item["checkIndex"], index)
	}
	return p.Int(p.At(ev, "emptyFamilies", family))&(1<<uint(index)) != 0
}

type runResult struct {
	failed, checks             bool
	passedLabels, failedLabels map[string]bool
}

func classifyRun(ev Object) runResult {
	r := runResult{failed: ev["failed"] == true, checks: ev["tool"] == "run_checks"}
	if r.failed && r.checks {
		r.passedLabels = labelSet(ev["passedLabels"])
		r.failedLabels = labelSet(ev["failedLabels"])
	}
	return r
}

// A failed short-circuit chain doesn't identify which command failed. A
// mixed run_checks batch may prove a pass only via an unambiguous label.
func (r runResult) result(item Object) (pass, decidable bool) {
	if !r.failed {
		return true, true
	}
	label := raw(item["checkLabel"])
	if r.checks && label != "" && (r.passedLabels != nil || r.failedLabels != nil) {
		label = NormalizeRunChecksLabel(label)
		good, bad := r.passedLabels[label], r.failedLabels[label]
		if good == bad {
			return false, false
		}
		if good {
			return true, true
		}
	}
	return false, item["isChain"] != true
}

func chainFor(gate Object, spec command.Check) command.Check {
	if spec.Empty {
		if requested := raw(p.At(gate, "requested", "command")); strings.Contains(requested, "&&") {
			return command.Inspect(requested)
		}
	}
	return spec
}

type gateLedger struct {
	scopes, receipts Object
	active           map[string]bool
	progress         []Object
	changed          bool
}

func (g *gateLedger) progressAt(order Object) {
	next, changed := addBoundary(g.progress, order)
	if changed {
		g.changed = true
		g.progress = next
	}
}

func (g *gateLedger) recordChecks(data, ev, order Object) {
	result := classifyRun(ev)
	for i, item := range p.Objects(data["checked"]) {
		dir := raw(item["runDir"])
		if dir == "" || emptyCheck(ev, item, i) {
			continue
		}
		key := audit.PathKey(dir)
		pass, decidable := result.result(item)
		autoKeys := stringsOf(item["autoKeys"])
		if len(autoKeys) == 0 && raw(item["autoKey"]) != "" {
			autoKeys = []string{raw(item["autoKey"])}
		}
		if derived := stringsOf(item["coveredAutoKeys"]); pass && len(derived) > 0 {
			autoKeys = slices.Concat(autoKeys, derived)
		}
		filterEmpty := pass && ev["emptyFamilies"] != nil
		if filterEmpty {
			autoKeys = slices.DeleteFunc(slices.Clone(autoKeys), func(key string) bool {
				return EmptyFamily(ev, item, i, NormalizeCanonicalToFamily(key))
			})
		}
		if len(autoKeys) > 0 {
			g.progressAt(order)
			if decidable {
				scope := clone(g.scopes[key])
				checks := clone(scope["autoChecks"])
				for _, k := range autoKeys {
					if k != "" {
						checks[k] = mergeReceipt(p.Obj(checks[k]), Object{"order": order, "passed": pass})
					}
				}
				scope["autoChecks"] = checks
				scope["dir"] = p.First(scope["dir"], dir)
				g.scopes[key] = scope
			}
		}
		if len(g.active) == 0 {
			continue
		}
		segments := stringsOf(item["segments"])
		if derived := stringsOf(item["coveredSegments"]); pass && len(derived) > 0 {
			segments = slices.Concat(segments, derived)
		}
		for _, segment := range segments {
			if segment == "" || filterEmpty && EmptyFamily(ev, item, i, ResolveVerifyFamily(segment, "")) {
				continue
			}
			if g.active[segment] {
				g.progressAt(order)
			}
			if !decidable {
				continue
			}
			id := key + "\x00" + segment
			receipt := Object{"runDir": dir, "root": raw(item["root"]), "segKey": segment, "order": order, "passed": pass}
			g.receipts[id] = mergeReceipt(p.Obj(g.receipts[id]), receipt)
		}
	}
}

func (g *gateLedger) trim(spec command.Check) {
	const limit = 32
	if len(g.receipts) <= limit {
		return
	}
	// The cache limit applies to spare receipts. Do not evict evidence that
	// can decide a current obligation, even across a large monorepo.
	required := make(map[string]bool)
	for key, value := range g.scopes {
		scope := p.Obj(value)
		if len(DeliveryEditOrders(scope)) == 0 {
			continue
		}
		dir, root := p.First(scope["dir"], key), raw(scope["root"])
		for id := range segmentTargets(spec, dir, root) {
			required[id] = true
			required[id+"\x00"+audit.PathKey(dir)] = true
		}
	}
	ids := keys(g.receipts)
	ids = slices.DeleteFunc(ids, func(id string) bool { return required[id] })
	slices.SortStableFunc(ids, func(i, j string) int {
		a, b := p.Obj(g.receipts[i]), p.Obj(g.receipts[j])
		activeA, activeB := g.active[raw(a["segKey"])], g.active[raw(b["segKey"])]
		if activeA != activeB {
			if activeA {
				return -1
			}
			return 1
		}
		return displayOrder(asOrder(p.Pick(b, "order", "step")), asOrder(p.Pick(a, "order", "step")))
	})
	drop := min(len(ids), len(g.receipts)-limit)
	for _, id := range ids[len(ids)-drop:] {
		delete(g.receipts, id)
	}
}

func AdvanceDeliveryGate(gate Object, events any, custom string) Object {
	if gate == nil {
		return nil
	}
	result := clone(gate)
	ledger := gateLedger{
		scopes: clone(gate["scopes"]), receipts: clone(gate["customReceipts"]), active: map[string]bool{},
		progress: p.Objects(gate["progressOrders"]),
	}
	if gate["progressOrders"] == nil {
		if last := asOrder(gate["lastProgressStep"]); last != nil {
			ledger.progress = []Object{last}
		}
	}
	spec := chainFor(gate, command.Inspect(custom))
	if spec.OK {
		for _, seg := range spec.Segments {
			ledger.active[seg.Key] = true
		}
	}
	for _, ev := range p.Objects(events) {
		data := p.Obj(ev["deliveryEvidence"])
		if !eligible(ev, data, gate) {
			continue
		}
		order := DeliveryEventOrder(ev)
		if ev["kind"] == "edit" {
			updateUnattributed(result, data, ev)
		}
		if sourceWritten(ev, data) {
			result["wroteSource"] = true
			ledger.progressAt(order)
			for _, edit := range p.Objects(data["edited"]) {
				recordEdit(ledger.scopes, edit, order)
			}
		}
		if terminal(ev) {
			ledger.recordChecks(data, ev, order)
		}
	}
	ledger.trim(spec)
	result["scopes"] = ledger.scopes
	result["customReceipts"] = ledger.receipts
	if ledger.changed {
		result["progressOrders"] = ledger.progress
		delete(result, "lastProgressStep")
		result["consecutiveNoTestNudges"] = 0
	}
	return result
}
