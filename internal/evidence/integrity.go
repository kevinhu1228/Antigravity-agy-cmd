package evidence

import (
	"fmt"
	"maps"
	"path/filepath"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// Ordered entries keep the first-seen file order used by bounded review
// prompts. Removing a specific stub offsets that stub only, never other files.
type ledger[T any] struct {
	list []string
	data map[string]T
}

func (s *ledger[T]) set(key string, val T) {
	if s.data == nil {
		s.data = map[string]T{}
	}
	if _, ok := s.data[key]; !ok {
		s.list = append(s.list, key)
	}
	s.data[key] = val
}
func (s *ledger[T]) remove(key string) {
	if i := slices.Index(s.list, key); i >= 0 {
		s.list = slices.Delete(s.list, i, i+1)
	}
	delete(s.data, key)
}
func (s *ledger[T]) values() []T {
	vals := make([]T, 0, len(s.list))
	for _, k := range s.list {
		vals = append(vals, s.data[k])
	}
	return vals
}
func recordFile(s *ledger[string], name, cwd string) {
	key := p.First(audit.CanonicalTestFileKey(name, cwd), name)
	old := s.data[key]
	if old == "" || filepath.IsAbs(old) && !filepath.IsAbs(name) {
		s.set(key, name)
	}
}
func recordStub(stubs, todos *ledger[Object], entry Object) {
	key := p.Str(entry["key"])
	if key == "" {
		return
	}
	if n := p.Int(entry["todoCount"]); n > 0 {
		todos.set(key, Object{"key": key, "label": entry["label"], "count": p.Int(todos.data[key]["count"]) + n})
	}
	added, removed := p.Objects(entry["execStubs"]), p.Objects(entry["removedExecStubs"])
	if len(added)+len(removed) == 0 {
		return
	}
	prev := stubs.data[key]
	var active ledger[Object]
	for _, item := range p.Objects(prev["execStubs"]) {
		active.set(p.Str(item["id"]), maps.Clone(item))
	}
	for _, item := range added {
		id := p.Str(item["id"])
		active.set(id, Object{"id": id, "label": item["label"], "count": p.Int(active.data[id]["count"]) + p.Int(item["count"])})
	}
	for _, item := range removed {
		id := p.Str(item["id"])
		old := active.data[id]
		if old == nil {
			continue
		}
		if n := p.Int(old["count"]) - p.Int(item["count"]); n <= 0 {
			active.remove(id)
		} else {
			old["count"] = n
		}
	}
	if len(active.list) == 0 {
		stubs.remove(key)
		return
	}
	if prev == nil {
		prev = maps.Clone(entry)
	}
	prev["execStubs"] = active.values()
	stubs.set(key, prev)
}

type editRequirement struct {
	dir string
	at  position
}

type editSummary struct {
	required              []editRequirement
	files, source         ledger[string]
	stubs, todos          ledger[Object]
	config                []Object
	stepped               position
	latest, unstepped     int64
	missing, unattributed bool
}

func (s *editSummary) accept(ev Object, cwd string, at position) {
	cwd = p.First(ev["editCwd"], cwd)
	paths := p.TrimmedStrings(ev["editPaths"])
	if len(paths) == 0 {
		paths = p.TrimmedStrings(ev["files"])
	}
	partial := p.Obj(ev["partialReceipt"])
	applied := matchPaths(paths, partial, cwd)
	before := len(s.required)
	touched := p.At(ev, "deliveryEvidence", "wroteSource") == true || p.At(ev, "planEvidence", "wroteSource") == true
	for _, name := range applied {
		if name == "(edited file)" {
			continue
		}
		recordFile(&s.files, name, cwd)
		if substantive(name) {
			recordFile(&s.source, name, cwd)
			if s.required != nil {
				if !filepath.IsAbs(name) && cwd != "" {
					name = filepath.Join(cwd, name)
				}
				dir := cwd
				if filepath.IsAbs(name) {
					dir = filepath.Dir(name)
				}
				s.required = append(s.required, editRequirement{dirKey(dir), at})
			}
			touched = true
		}
	}
	unknown := partial["isPartial"] == true && (p.List(partial["appliedFiles"]) == nil || p.Int(partial["writtenCount"]) > len(applied))
	if unknown {
		requested := p.TrimmedStrings(ev["attemptedEditPaths"])
		if len(requested) == 0 {
			requested = paths
		}
		if !slices.ContainsFunc(requested, func(f string) bool { return f != "(edited file)" }) || slices.ContainsFunc(requested, substantive) {
			s.unattributed, touched = true, true
		}
	} else if len(paths) == 0 {
		touched = true
	}
	if touched {
		if s.required != nil && len(s.required) == before {
			s.required = append(s.required, editRequirement{dirKey(cwd), at})
		}
		if at.step < 0 {
			s.unstepped = max(s.unstepped, at.ts)
		} else if s.stepped.step < at.step || s.stepped.step == at.step && s.stepped.ts < at.ts {
			s.stepped = at
		}
		s.latest = max(s.latest, at.ts)
	}
	for _, x := range p.Objects(ev["configTampering"]) {
		if p.Str(x["label"]) != "" {
			s.config = append(s.config, x)
		}
	}
	if p.At(ev, "stubAudit", "baselineMissing") == true {
		s.missing = true
	}
	for _, item := range p.Objects(p.At(ev, "stubAudit", "entries")) {
		recordStub(&s.stubs, &s.todos, item)
	}
}

// Check each source change against a terminal result for its directory.
// The latest test may be partial even if a prior full test is still valid.
func (s *editSummary) incomplete(events []Object, floor position) bool {
	for i := len(events) - 1; i >= 0 && len(s.required) > 0; i-- {
		ev := events[i]
		if !verificationPass(ev) {
			continue
		}
		at := pos(ev, i)
		if !at.inTurn(floor) {
			continue
		}
		for _, pass := range scopes(ev, nil) {
			if !pass.full || pass.fake {
				continue
			}
			s.required = slices.DeleteFunc(s.required, func(edit editRequirement) bool {
				related := edit.dir == "" || pass.key == "" || edit.dir == pass.key || inside(pass.key, edit.dir) || inside(edit.dir, pass.key)
				return related && at.afterEdit(edit.at)
			})
		}
	}
	return len(s.required) > 0
}

func Integrity(events []Object, floorTs int64, floorStep int, cwd string) Object {
	facts, _ := AssessIntegrity(events, floorTs, floorStep, cwd, false)
	return facts
}

// AssessIntegrity additionally reports partial coverage for the default
// display and review paths. An enabled delivery gate uses its own ledger.
func AssessIntegrity(events []Object, floorTs int64, floorStep int, cwd string, checkCoverage bool) (Object, bool) {
	floor := position{step: floorStep, ts: floorTs}
	s := editSummary{stepped: position{step: -1}, config: []Object{}}
	if checkCoverage {
		s.required = []editRequirement{}
	}
	shell, fake := false, false
	for i, d := range events {
		if d["pending"] == true || d["backgroundRunning"] == true {
			continue
		}
		at := pos(d, i)
		if !at.inTurn(floor) || at.ts < floorTs {
			continue
		}
		if d["kind"] == "cmd" {
			shell = shell || d["isMutatingShell"] == true
			fake = fake || d["isFakeGreen"] == true
		} else if d["kind"] == "edit" && !aborted(d) && !artifact(d) {
			s.accept(d, cwd, at)
		}
	}
	var stepped Object
	if s.stepped.step >= 0 {
		stepped = Object{"ts": s.stepped.ts, "stepIdx": s.stepped.step}
	}
	todo := s.todos.values()
	sig := make([]string, 0, len(todo))
	for _, d := range todo {
		sig = append(sig, fmt.Sprintf("%v:%v", d["label"], d["count"]))
	}
	slices.Sort(sig)
	return Object{"editedFiles": s.files.values(), "sourceEditedFiles": s.source.values(), "latestSourceEditStep": nullable(s.stepped.step), "latestSourceEditTs": s.latest,
		"sourceEditWatermarks": Object{"stepped": stepped, "unsteppedTs": s.unstepped}, "execStubEntries": s.stubs.values(), "todoEntries": todo, "todoSig": strings.Join(sig, ","),
		"configTampering": s.config, "hasMutatingShellCmd": shell, "sawFakeGreenCmd": fake, "hasMissingStubBaseline": s.missing, "hasUnattributedPartialWrite": s.unattributed}, s.incomplete(events, floor)
}

func Weakening(events []Object, floorTs int64, delivery bool, floorStep int) Object {
	floor := position{step: floorStep, ts: floorTs}
	active := false
	var last int64
	files := []string{}
	n := 0
	fields := []string{"addedSkip", "droppedAssert", "droppedTestCases", "weakenedAssert"}
	var counts [5]int
	for i, d := range events {
		if d["pending"] == true || d["backgroundRunning"] == true {
			continue
		}
		at := pos(d, i)
		in := at.inTurn(floor) && at.ts >= floorTs
		if d["kind"] == "cmd" {
			if d["isReadOnlyCmd"] == true || d["isBenignSearchCmd"] == true || d["isVerify"] != true {
				continue
			}
			if d["failed"] == true {
				active = true
			} else if !in && d["isFakeGreen"] != true && d["terminal"] != false && d["evidenceUnknown"] != true && d["lateReceipt"] != true {
				active = false
			}
			continue
		}
		w := p.Obj(d["testWeakening"])
		if d["kind"] != "edit" || d["failed"] == true || !in || w == nil || !delivery && !active {
			continue
		}
		if w["zeroEffectiveAsserts"] != true && !slices.ContainsFunc(fields, func(k string) bool { return p.Int(w[k]) > 0 }) {
			continue
		}
		for i, k := range fields {
			counts[i] += p.Int(w[k])
		}
		if w["zeroEffectiveAsserts"] == true {
			counts[4] = 1
		}
		last = max(last, at.ts)
		n++
		for _, f := range p.TrimmedStrings(w["files"]) {
			if len(files) < 5 && !slices.Contains(files, f) {
				files = append(files, f)
			}
		}
	}
	if n == 0 {
		return nil
	}
	sig := fmt.Sprintf("%d:%d:%d:%d:%d:%d:%d:%s", n, last, counts[0], counts[1], counts[2], counts[3], counts[4], strings.Join(files, ","))
	out := Object{"files": files, "sig": sig}
	for i, k := range fields {
		if i < 2 || counts[i] > 0 {
			out[k] = counts[i]
		}
	}
	flag(out, "zeroEffectiveAsserts", counts[4] == 1)
	return out
}
