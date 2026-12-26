package verification

import (
	"maps"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

type gateStatus struct {
	pending, failed, untested []Object
	unknown                   []Object
	invalid                   Object
	seen                      map[string]bool
}

func (s *gateStatus) output() Object {
	obj := Object{
		"pendingChecks": s.pending, "failedChecks": s.failed, "untestedScopes": s.untested,
		"unattributedWrites": s.unknown, "invalidCustomCommand": nil,
		"allPassed": s.invalid == nil && len(s.pending)+len(s.failed)+len(s.unknown) == 0,
	}
	if s.invalid != nil {
		obj["invalidCustomCommand"] = s.invalid
	}
	return obj
}
func (s *gateStatus) report(dir, cmd, status string, custom bool, ob Object) {
	if status == passed {
		return
	}
	if custom {
		key := status + "\x00" + audit.PathKey(dir) + "\x00" + cmd
		if s.seen[key] {
			return
		}
		s.seen[key] = true
	}
	item := Object{"dir": dir, "command": cmd, "failed": status == failed, "isCustom": custom}
	if ob != nil {
		item["family"] = raw(ob["family"])
	}
	if status == failed {
		s.failed = append(s.failed, item)
	} else {
		s.pending = append(s.pending, item)
	}
}
func requestedForDir(gate Object, dir string) string {
	req := p.Obj(gate["requested"])
	if audit.PathKey(raw(req["scope"])) == audit.PathKey(dir) {
		return raw(req["command"])
	}
	return ""
}

// A cd segment pins exactly one directory. Otherwise, an edited package or
// its enclosing workspace root may prove the configured command.
func segmentDirs(seg command.Segment, dir, root string) [2]string {
	if seg.SubDir != "" {
		return [2]string{audit.PathKey(location(seg.SubDir, p.First(root, dir)))}
	}
	dirs := [2]string{audit.PathKey(dir)}
	if root != "" && root != dir && audit.Inside(root, dir) {
		dirs[1] = audit.PathKey(root)
	}
	return dirs
}

// The same directory can be an edited package and another package's root.
func segmentTargets(spec command.Check, dir, root string) map[string]bool {
	targets := map[string]bool{}
	for _, seg := range spec.Segments {
		for _, target := range segmentDirs(seg, dir, root) {
			if target != "" {
				targets[target+"\x00"+seg.Key] = true
			}
		}
	}
	return targets
}

func receiptsForScope(items, scope Object) Object {
	local := p.Obj(scope["compactPasses"])
	if len(local) == 0 {
		return items
	}
	receipts := clone(items)
	maps.Copy(receipts, local)
	return receipts
}

func segmentReceipt(receipts Object, ids []string, seg command.Segment, dir, root string) Object {
	dirs := segmentDirs(seg, dir, root)
	var best Object
	for _, id := range ids {
		r := p.Obj(receipts[id])
		if raw(r["segKey"]) != seg.Key {
			continue
		}
		if scope := raw(r["compactScope"]); scope != "" && scope != audit.PathKey(dir) {
			continue
		}
		key := audit.PathKey(raw(r["runDir"]))
		if key != "" && (key == dirs[0] || key == dirs[1]) {
			best = mergeReceipt(best, r)
		}
	}
	return best
}

func (s *gateStatus) checkChain(spec command.Check, receipts Object, dir, root string, edits []Object, custom bool) {
	labels := map[string][]string{}
	hasSubDir := map[string]bool{}
	ids := keys(receipts)
	for _, seg := range spec.Segments {
		best := segmentReceipt(receipts, ids, seg, dir, root)
		status := receiptStatus(best, edits)
		if status == passed {
			continue
		}
		labels[status] = append(labels[status], seg.Raw)
		if seg.SubDir != "" {
			hasSubDir[status] = true
		}
	}
	for _, status := range []string{failed, pending} {
		parts := labels[status]
		if len(parts) == 0 {
			continue
		}
		label := strings.Join(parts, " && ")
		if len(parts) == len(spec.Segments) {
			label = spec.Normalized
		}
		target := dir
		if custom && hasSubDir[status] && root != "" {
			target = root
		}
		s.report(target, label, status, custom, nil)
	}
}
func (s *gateStatus) checkDeclared(scope Object, dir, cmd string, edits []Object, ob Object) {
	key := AutoCheckCanonicalKey(cmd)
	var receipt Object
	if key != "" {
		receipt = p.Obj(p.At(scope, "autoChecks", key))
	}
	s.report(dir, cmd, receiptStatus(receipt, edits), false, ob)
}
func (s *gateStatus) checkScope(gate, scope Object, key string, custom command.Check) {
	edits := DeliveryEditOrders(scope)
	if len(edits) == 0 {
		return
	}
	dir, root := p.First(scope["dir"], key), raw(scope["root"])
	receipts := receiptsForScope(p.Obj(gate["customReceipts"]), scope)
	if !custom.Empty {
		s.checkChain(custom, receipts, dir, root, edits, true)
		return
	}
	if req := requestedForDir(gate, dir); req != "" {
		if strings.Contains(req, "&&") {
			if spec := command.Inspect(req); spec.OK && !spec.Empty {
				s.checkChain(spec, receipts, dir, root, edits, false)
				return
			}
		}
		s.checkDeclared(scope, dir, req, edits, nil)
		return
	}
	obligations, _ := normalizedObligations(scope["obligations"])
	if len(obligations) == 0 {
		if cmd := declaredCommand(scope); cmd != "" {
			s.checkDeclared(scope, dir, cmd, edits, nil)
		} else {
			s.untested = append(s.untested, Object{"dir": dir, "family": raw(scope["family"])})
		}
		return
	}
	var unavailable []Object
	declared := false
	for _, k := range orderedKeys(obligations, "", p.Obj(scope["autoChecks"])) {
		ob := p.Obj(obligations[k])
		orders := DeliveryEditOrders(ob)
		if len(orders) == 0 {
			continue
		}
		if cmd := declaredCommand(ob); cmd != "" {
			declared = true
			s.checkDeclared(scope, dir, cmd, orders, ob)
		} else {
			unavailable = append(unavailable, Object{"dir": dir, "family": raw(ob["family"])})
		}
	}
	if !declared {
		s.untested = append(s.untested, unavailable...)
	}
}

// A broken custom check blocks the gate. Silently substituting an automatic
// command could grant delivery without running the check the user requested.
func statusOf(gate Object, custom string, spec command.Check) gateStatus {
	s := gateStatus{pending: []Object{}, failed: []Object{}, untested: []Object{}, unknown: p.Objects(gate["unattributedWrites"]), seen: map[string]bool{}}
	if !spec.OK && !spec.Empty {
		s.invalid = Object{"raw": p.First(spec.Normalized, custom), "errorCode": spec.ErrorCode, "error": spec.Error}
		return s
	}
	if gate["wroteSource"] == true {
		scopes := p.Obj(gate["scopes"])
		for _, key := range orderedKeys(scopes, "") {
			s.checkScope(gate, p.Obj(scopes[key]), key, spec)
		}
	}
	return s
}

func EvaluateDeliveryGateStatus(gate Object, custom string) Object {
	s := statusOf(gate, custom, command.Inspect(custom))
	return s.output()
}
