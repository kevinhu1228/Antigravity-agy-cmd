package evidence

import (
	"cmp"
	"fmt"
	"path/filepath"
	"slices"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

type editPath struct{ path, label, dir string }
type metrics struct {
	floor, lastVerify, lastFailure              position
	lastEvent, lastPass                         int64
	blocked                                     Object
	lastCommand, lastPlanner, phase             string
	consecutive, oscillations                   int
	verifyFailed, sawFailure, hasEdit, mutating bool
	edits                                       map[string][]position
	planners                                    map[string]bool
	dirty                                       []editPath
	changed                                     map[string]int
	hot                                         []string
	counts                                      map[string]int
	failed                                      map[string]bool
	failures                                    []failure
}

func aborted(d Object) bool {
	return d["failed"] == true || d["abortedNoWrite"] == true ||
		p.At(d, "partialReceipt", "isPartial") == true && p.Int(p.At(d, "partialReceipt", "writtenCount"), -1) == 0
}
func artifact(d Object) bool { return d["hasArtifactMeta"] == true || d["looksLikePlanPath"] == true }
func substantive(s string) bool {
	return s != "" && s != "(edited file)" && (audit.IsSourcePath(s) || v.IsRuntimeConfig(s))
}
func editsByPlanner(events []Object) map[string]bool {
	out := map[string]bool{}
	for _, ev := range events {
		key := p.Str(ev["plannerStepKey"])
		if ev["kind"] != "edit" || key == "" {
			continue
		}
		if aborted(ev) {
			if !out[key] {
				out[key] = false
			}
		} else if !artifact(ev) {
			out[key] = true
		}
	}
	return out
}
func (m *metrics) markDir(dir string, at position) {
	key := dirKey(dir)
	// Do not discard an indexed frontier for an unrelated timestamp or
	// vice versa. Keep the highest known index and latest time.
	previous := m.edits[key]
	for i, prior := range previous {
		if (prior.step >= 0) == (at.step >= 0) && prior.late == at.late {
			if !at.before(prior) {
				previous[i] = at
			}
			return
		}
	}
	m.edits[key] = append(previous, at)
}
func (m *metrics) recordEdit(ev Object, at position) {
	if aborted(ev) || artifact(ev) {
		return
	}
	entries := p.Objects(p.At(ev, "deliveryEvidence", "edited"))
	cwd := p.Str(ev["editCwd"])
	if len(entries) > 0 {
		for _, d := range entries {
			if scope := p.Str(d["scope"]); scope != "" {
				m.markDir(scope, at)
			}
		}
		cwd = p.First(cwd, entries[0]["scope"])
	} else if cwd != "" {
		m.markDir(cwd, at)
	} else {
		for _, name := range p.TrimmedStrings(ev["editPaths"]) {
			if filepath.IsAbs(name) {
				m.markDir(filepath.Dir(name), at)
			}
		}
	}
	if !at.inTurn(m.floor) {
		return
	}
	m.hasEdit = true
	paths := p.TrimmedStrings(ev["editPaths"])
	if len(paths) == 0 {
		paths = p.TrimmedStrings(ev["files"])
	}
	for _, name := range paths {
		if !substantive(name) {
			continue
		}
		dir := cwd
		if filepath.IsAbs(name) {
			dir = filepath.Dir(name)
		} else if filepath.IsAbs(cwd) {
			dir = filepath.Dir(filepath.Join(cwd, name))
		}
		item := editPath{name, p.First(shortFile(name), name), dirKey(dir)}
		key := command.PathKey(name)
		if i, ok := m.changed[key]; ok {
			m.dirty[i] = item
		} else {
			m.changed[key] = len(m.dirty)
			m.dirty = append(m.dirty, item)
		}
	}
}
func (m *metrics) clearEdits() { m.dirty = m.dirty[:0]; clear(m.changed) }
func (m *metrics) firstRed(dir string) bool {
	if m.oscillations != 0 || m.sawFailure || len(m.dirty) == 0 {
		return false
	}
	for _, edit := range m.dirty {
		if !audit.IsTestFilePath(edit.path) || dir != "" && edit.dir != "" && edit.dir != dir && !inside(dir, edit.dir) && !inside(edit.dir, dir) {
			return false
		}
	}
	return true
}
func (m *metrics) cycle(phase string) {
	if m.phase == "compile" && phase == "runtime" && m.oscillations > 0 {
		m.oscillations = 0
		m.hot = nil
		clear(m.counts)
	}
	m.oscillations++
	for _, file := range m.dirty {
		if m.counts[file.label] == 0 {
			m.hot = append(m.hot, file.label)
		}
		m.counts[file.label]++
	}
	m.clearEdits()
}
func (m *metrics) fail(ev Object, at position) {
	key := p.Str(ev["plannerStepKey"])
	success, hadEdit := m.planners[key]
	abortedOnly, same := hadEdit && !success, key != "" && key == m.lastPlanner
	if !abortedOnly {
		if !same {
			m.consecutive++
		}
		m.lastPlanner = key
	}
	verify := ev["isVerify"] == true
	if at.ts >= m.lastFailure.ts {
		m.lastFailure, m.verifyFailed = at, verify
	}
	if name := p.Str(ev["cmd"]); name != "" {
		m.lastCommand = name
	}
	phase := p.First(ev["failurePhase"], "unknown")
	if !abortedOnly {
		if verify && m.firstRed(dirKey(p.Str(ev["runDir"]))) {
			m.clearEdits()
		} else if len(m.dirty) > 0 {
			m.cycle(phase)
		}
		if !same || m.phase != "compile" {
			m.phase = phase
		}
	}
	if verify {
		m.sawFailure = true
	}
}
func (m *metrics) recordFailure(ev Object, at position) {
	for _, s := range scopes(ev, nil) {
		f := failure{scope: s, position: at, missing: ev["missingTargetError"] == true}
		id := f.identity()
		i := slices.IndexFunc(m.failures, func(prior failure) bool { return prior.identity() == id })
		if i < 0 {
			m.failures = append(m.failures, f)
		} else if !at.before(m.failures[i].position) {
			m.failures[i] = f
		}
	}
}
func (m *metrics) cover(ev Object, at position, labels []string) {
	if len(m.failures) == 0 {
		return
	}
	passed := scopes(ev, labels)
	m.failures = slices.DeleteFunc(m.failures, func(f failure) bool {
		return slices.ContainsFunc(passed, func(s scope) bool { return f.coveredBy(s, at, m.edits) })
	})
}
func (m *metrics) latestOpen() *failure {
	var open *failure
	for i := range m.failures {
		f := &m.failures[i]
		if f.inTurn(m.floor) && (open == nil || f.ts > open.ts) {
			open = f
		}
	}
	return open
}
func (m *metrics) reset() {
	m.consecutive, m.verifyFailed, m.lastPlanner, m.phase = 0, false, "", ""
}
func (m *metrics) pass(at position, verify bool) {
	if !at.inTurn(m.floor) {
		if len(m.failures) == 0 {
			m.lastPass = max(m.lastPass, at.ts)
			clear(m.failed)
		}
		return
	}
	if open := m.latestOpen(); open != nil {
		m.lastCommand = p.First(open.cmd, m.lastCommand)
		m.verifyFailed = true
		m.consecutive = max(1, m.consecutive)
		return
	}
	m.lastPass = max(m.lastPass, at.ts)
	if verify && (m.lastVerify.ts == 0 || at.after(m.lastVerify)) {
		m.lastVerify = at
	}
	m.reset()
	m.oscillations = 0
	m.clearEdits()
	m.hot = nil
	clear(m.counts)
	clear(m.failed)
}

func passedLabels(ev Object) []string {
	failed := map[string]bool{}
	for _, s := range p.TrimmedStrings(ev["failedLabels"]) {
		failed[v.NormalizeRunChecksLabel(s)] = true
	}
	labels := p.TrimmedStrings(ev["passedLabels"])
	return slices.DeleteFunc(labels, func(s string) bool { return failed[v.NormalizeRunChecksLabel(s)] })
}
func (m *metrics) recordCommand(ev Object, at position) {
	if ev["isReadOnlyCmd"] == true || ev["backgroundRunning"] == true {
		return
	}
	inTurn := at.inTurn(m.floor)
	if inTurn && ev["isMutatingShell"] == true {
		m.mutating = true
	}
	key := commandID(ev)
	terminal := ev["pending"] != true && ev["evidenceUnknown"] != true && ev["terminal"] != false && ev["wrapperConflict"] != true
	verify := ev["isVerify"] == true
	if ev["failed"] == true {
		if ev["tool"] == "run_checks" && terminal {
			if good := passedLabels(ev); len(good) > 0 {
				m.cover(ev, at, good)
			}
		}
		if key != "" {
			m.failed[key] = true
		}
		if verify {
			m.recordFailure(ev, at)
		}
		if inTurn {
			m.fail(ev, at)
		}
		return
	}
	if !terminal || ev["isFakeGreen"] == true {
		return
	}
	if verify || m.failed[key] {
		if verify {
			m.cover(ev, at, nil)
		}
		m.pass(at, verify)
	} else if inTurn && m.latestOpen() == nil {
		m.reset()
	}
}

func verificationPass(ev Object) bool {
	return ev["kind"] == "cmd" && ev["isVerify"] == true && ev["failed"] != true && ev["pending"] != true &&
		ev["terminal"] != false && ev["isFakeGreen"] != true && ev["wrapperConflict"] != true && ev["backgroundRunning"] != true && ev["evidenceUnknown"] != true && ev["isReadOnlyCmd"] != true
}

// The OS can deliver PostToolUse for an earlier failing step after a
// later rerun. Only revisit terminal passes with a provably higher step.
// Keep journal order for planner cycles, edit boundaries and retry debits.
func (m *metrics) revisit(events []Object) {
	if len(m.failures) == 0 {
		return
	}
	minStep := -1
	for _, f := range m.failures {
		if f.step >= 0 && (minStep == -1 || f.step < minStep) {
			minStep = f.step
		}
	}
	if minStep < 0 {
		return
	}
	for i, ev := range events {
		if !verificationPass(ev) {
			continue
		}
		at := pos(ev, i)
		if at.step <= minStep {
			continue
		}
		n := len(m.failures)
		m.cover(ev, at, nil)
		if n != len(m.failures) && at.step > m.lastFailure.step && m.lastFailure.step >= 0 {
			m.pass(at, true)
		}
		if len(m.failures) == 0 {
			return
		}
	}
}
func (m *metrics) document() Object {
	slices.SortStableFunc(m.hot, func(a, b string) int { return cmp.Compare(m.counts[b], m.counts[a]) })
	files := []string{}
	for _, f := range m.hot {
		if f != "(edited file)" {
			files = append(files, f)
		}
		if len(files) >= 2 {
			break
		}
	}
	slices.SortStableFunc(m.failures, func(a, b failure) int { return cmp.Compare(b.ts, a.ts) })
	unresolved, turn := []Object{}, []Object{}
	for _, f := range m.failures {
		d := f.document()
		unresolved = append(unresolved, d)
		if f.inTurn(m.floor) {
			turn = append(turn, d)
		}
	}
	return Object{
		"consecutiveCmdFailures": m.consecutive, "editFailOscillations": m.oscillations, "hasUntestedEditAfterFailure": m.lastFailure.ts > 0 && len(m.dirty) > 0,
		"latestPassTs": m.lastPass, "latestVerifyPassTs": m.lastVerify.ts, "latestVerifyPassStep": nullable(m.lastVerify.step),
		"latestFailureTs": m.lastFailure.ts, "latestFailureStep": nullable(m.lastFailure.step), "latestEventTs": m.lastEvent,
		"latestPlanModeBlock": m.blocked, "lastFailureCmd": m.lastCommand, "hasTurnEdit": m.hasEdit,
		"lastFailureIsVerify": m.verifyFailed, "topOscillatingFiles": files, "unresolvedVerifyFailures": unresolved,
		"turnUnresolvedVerifyFailures": turn, "hasMutatingShellCmd": m.mutating,
	}
}

// Analyze models test/edit cycles per planner turn. Full and filtered suites
// keep separate outstanding failures until a covering terminal result arrives.
func Analyze(events []Object, floorTs int64, floorStep int) Object {
	return AnalyzeTurn(events, floorTs, floorStep, nil)
}

// AnalyzeTurn restores only actual unmet verification requirements. Previous
// oscillation streaks, retry debits and user prose cannot cross compact.
func AnalyzeTurn(events []Object, floorTs int64, floorStep int, carry Object) Object {
	m := metrics{floor: position{step: floorStep, ts: floorTs}, lastVerify: position{step: -1}, lastFailure: position{step: -1}, planners: editsByPlanner(events), edits: map[string][]position{}, counts: map[string]int{}, failed: map[string]bool{}, changed: map[string]int{}}
	if carry["active"] == true {
		for _, row := range p.Objects(carry["failures"]) {
			m.failures = append(m.failures, restoreFailure(row))
		}
	}
	for i, ev := range events {
		if ev == nil {
			continue
		}
		at := pos(ev, i)
		m.lastEvent = max(m.lastEvent, at.ts)
		switch {
		case ev["planModeWriteBlocked"] == true:
			step := ev["stepIdx"]
			if step == nil {
				step = i
			}
			m.blocked = Object{"idx": i, "ts": at.ts, "stepIdx": ev["stepIdx"], "key": fmt.Sprintf("%d:%v", at.ts, step)}
		case ev["kind"] == "edit":
			m.recordEdit(ev, at)
		case ev["kind"] == "cmd":
			m.recordCommand(ev, at)
		}
	}
	m.revisit(events)
	return m.document()
}
