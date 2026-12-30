package verification

import (
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

type evidenceContext struct {
	ws    *WorkspaceContext
	cwd   string
	cache map[string]Object
}

func contextFor(state, args, payload Object, delivery bool) *evidenceContext {
	if p.Str(state["key"]) == "" {
		return nil
	}
	w := ResolveToolWorkspaceContext(args, payload, delivery)
	if w == nil {
		return nil
	}
	cwd := w.Cwd
	if w.CwdAmbiguous {
		cwd = ""
	}
	return &evidenceContext{w, cwd, map[string]Object{}}
}

type entry struct{ cmd, dir, label string }

func toolEntries(tool string, args Object, cmd, cwd string) []entry {
	var entries []entry
	switch tool {
	case "run_command":
		if cmd != "" {
			entries = append(entries, entry{cmd, cwd, ""})
		}
	case "run_checks":
		for _, rawItem := range p.List(audit.Decoded(args["commands"])) {
			item := p.Obj(rawItem)
			s := raw(rawItem)
			if item != nil {
				s = raw(item["command"])
			}
			if s == "" {
				continue
			}
			dir := cwd
			if arg := p.Pick(item, "cwd", "Cwd"); raw(arg) != "" {
				dir = location(arg, cwd)
			}
			label := NormalizeRunChecksLabel(p.First(item["name"], s))
			entries = append(entries, entry{s, dir, label})
		}
	case "apply_edits":
		item := p.Obj(args["verify"])
		s := raw(args["verify"])
		if item != nil {
			s = raw(item["command"])
		}
		dir := cwd
		if raw(item["cwd"]) != "" {
			dir = location(item["cwd"], cwd)
		}
		if s != "" {
			entries = append(entries, entry{s, dir, ""})
		}
	}
	return entries
}

func (c *evidenceContext) planTarget(dir string, requested Object) bool {
	root := c.ws.FindRoot(dir)
	if root == "" {
		return false
	}
	pkg := projectFor(dir, root, c.cache, "", true)
	if pkg == nil {
		pkg = requested
	}
	return pkg != nil && audit.PathKey(raw(pkg["scope"])) == audit.PathKey(dir)
}

func PlanToolEvidence(plan Object, tool string, args, payload Object, cmd string) Object {
	c := contextFor(plan, args, payload, false)
	if c == nil {
		return nil
	}
	out := c.writes(plan, tool, args, false, false)
	entries := toolEntries(tool, args, cmd, c.cwd)
	requested := p.Obj(plan["requested"])
	var checked Object
	if len(entries) == 1 && !command.FakeGreen(entries[0].cmd) {
		first := entries[0]
		if normalized := planCheck(first.cmd); normalized != "" && c.planTarget(first.dir, requested) {
			checked = Object{"scope": first.dir, "command": normalized}
		}
	}
	segments := []Object{}
	seen := map[string]bool{}
	for i, e := range entries {
		segs := executedSegments(e.cmd, e.dir)
		chain := len(entries) > 1 || len(segs) > 1
		for _, s := range segs {
			if command.FakeGreen(s.cmd) {
				continue
			}
			key := singlePlanCheck(s.cmd)
			if key == "" || !c.planTarget(s.dir, requested) {
				continue
			}
			id := audit.PathKey(s.dir) + "\x00" + key + "\x00" + e.label
			if seen[id] {
				continue
			}
			seen[id] = true
			seg := Object{"scope": s.dir, "command": key}
			if len(entries) > 1 && e.label != "" {
				seg["checkLabel"] = e.label
				if i != len(segments) {
					seg["checkIndex"] = i
				}
			}
			if chain {
				seg["isChain"] = true
			}
			segments = append(segments, seg)
		}
	}
	if checked == nil && len(segments) == 1 && segments[0]["isChain"] != true {
		checked = segments[0]
	}
	if out["wroteSource"] != true && checked == nil && len(segments) == 0 {
		return nil
	}
	out["checked"] = nil
	if checked != nil {
		out["checked"] = checked
	}
	if len(segments) > 0 {
		out["checkedSegments"] = segments
	}
	return out
}

type commandGroup struct {
	dir, root string
	commands  []string
}

func (c *evidenceContext) groups(segs []executed) []commandGroup {
	groups := []commandGroup{}
	byKey := map[string]int{}
	for _, s := range segs {
		root := c.ws.FindRoot(s.dir)
		if root == "" || command.FakeGreen(s.cmd) {
			continue
		}
		key := audit.PathKey(s.dir)
		idx, ok := byKey[key]
		if !ok {
			idx = len(groups)
			byKey[key] = idx
			groups = append(groups, commandGroup{dir: s.dir, root: root})
		}
		groups[idx].commands = append(groups[idx].commands, s.cmd)
	}
	return groups
}

// A direct node --test receipt covers npm test only when that exact test
// script is declared. Grouping by run directory prevents a monorepo root or
// a sibling package from lending its script definition to the receipt.
func (c *evidenceContext) groupEvidence(g commandGroup, trackCustom, chain bool, label string) Object {
	pkg := DetectDeliveryProject(g.dir, g.root, c.cache, "")
	autoKeys, segments := []string{}, []string{}
	var covered coverage
	if audit.PathKey(raw(pkg["scope"])) == audit.PathKey(g.dir) {
		for _, s := range g.commands {
			autoKeys = addUnique(autoKeys, AutoCheckCanonicalKey(s), 16)
		}
		if pkg["directNodeTest"] == true && slices.Contains(autoKeys, "node:--test") {
			autoKeys = addUnique(autoKeys, "node:test", 17)
		}
		for _, s := range g.commands {
			cov := expand(g.dir, s)
			for _, key := range cov.autoKeys {
				if !slices.Contains(autoKeys, key) {
					covered.autoKeys = addUnique(covered.autoKeys, key, 12)
				}
				if pkg["directNodeTest"] == true && key == "node:--test" && !slices.Contains(autoKeys, "node:test") {
					covered.autoKeys = addUnique(covered.autoKeys, "node:test", 12)
				}
			}
			for _, f := range cov.families {
				covered.families = addUnique(covered.families, f, 12)
			}
			if trackCustom {
				for _, s := range cov.segments {
					covered.segments = addUnique(covered.segments, s, 12)
				}
			}
		}
	}
	if trackCustom {
		for _, s := range g.commands {
			if key := command.Normalize(s); key != "" {
				segments = append(segments, key)
			}
		}
	}
	if len(autoKeys)+len(covered.autoKeys)+len(segments)+len(covered.segments) == 0 {
		return nil
	}
	result := Object{"runDir": g.dir, "root": g.root, "autoKey": "", "segments": segments}
	if len(autoKeys) == 1 {
		result["autoKey"] = autoKeys[0]
	}
	if len(autoKeys) > 0 {
		result["autoKeys"] = autoKeys
	}
	if len(covered.autoKeys) > 0 {
		result["coveredAutoKeys"] = covered.autoKeys
	}
	if len(covered.families) > 0 {
		result["coveredFamilies"] = covered.families
	}
	if len(covered.segments) > 0 {
		result["coveredSegments"] = covered.segments
	}
	if chain {
		result["isChain"] = true
	}
	if label != "" {
		result["checkLabel"] = label
	}
	return result
}

func DeliveryGateToolEvidence(gate Object, tool string, args, payload Object, cmd, custom string) Object {
	c := contextFor(gate, args, payload, true)
	if c == nil {
		return nil
	}
	check := command.Inspect(custom)
	trackCustom := check.OK && (!check.Empty || strings.Contains(raw(p.At(gate, "requested", "command")), "&&"))
	out := c.writes(gate, tool, args, true, !check.Empty)
	entries := toolEntries(tool, args, cmd, c.cwd)
	checked := []Object{}
	for i, e := range entries {
		segs := executedSegments(e.cmd, e.dir)
		chain := len(segs) > 1 || tool != "run_checks" && len(entries) > 1
		for _, g := range c.groups(segs) {
			if item := c.groupEvidence(g, trackCustom, chain, e.label); item != nil {
				if tool == "run_checks" && i != len(checked) {
					item["checkIndex"] = i
				}
				checked = append(checked, item)
			}
		}
	}
	if out["wroteSource"] != true && len(checked) == 0 {
		return nil
	}
	out["checked"] = checked
	return out
}
