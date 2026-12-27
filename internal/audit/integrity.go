package audit

import (
	"slices"
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

type integrity struct {
	existing, created, config, entries []Object
	totals                             metrics
	incomplete                         bool
}

type summary struct {
	added, removed, before, after, asserts, cases int
}

func (s summary) object() Object {
	return Object{"addedLines": s.added, "removedLines": s.removed, "beforeAsserts": s.before, "afterAsserts": s.after, "addedAsserts": s.asserts, "addedCases": s.cases}
}

func (f editFile) entry() Object { return Object{"key": f.key, "path": f.label, "label": f.label} }
func (f editFile) entryAt(mode, abs string) Object {
	row := f.entry()
	row["writeMode"] = mode
	if abs != "" {
		row["absPath"] = abs
	}
	return row
}

func (r *integrity) record(f editFile, mode string, m metrics, reasons []string) {
	if m.risk() {
		row := f.entryAt(mode, "")
		m.fill(row)
		r.entries = append(r.entries, row)
		r.totals.merge(m)
	}
	if len(reasons) > 0 {
		row := f.entry()
		row["reasons"] = reasons
		r.config = append(r.config, row)
	}
}

func (r *integrity) result() Object {
	out := Object{"weakening": nil, "configTampering": r.config, "existingTestFiles": r.existing, "newTestFiles": r.created, "coverageIncomplete": r.incomplete}
	if r.totals.risk() {
		files := []string{}
		for _, entry := range r.entries[:min(len(r.entries), 5)] {
			files = append(files, raw(entry["label"]))
		}
		w := Object{"files": files, "entries": r.entries}
		r.totals.fill(w)
		out["weakening"] = w
	}
	return out
}

func (r *integrity) edit(f editFile, cwd string) {
	if IsExamplePath(f.name) {
		return
	}
	test, config := IsTestFilePath(f.name), matches(configExpr, f.name)
	if !test && !config {
		return
	}
	var reasons []string
	var m metrics
	var stats summary
	safe := len(f.hunks) > 0
	hunks := make([]Object, 0, len(f.hunks))
	for _, h := range f.hunks {
		if test {
			d := diff(h, f.name)
			evidence := d.analyze(h, f.name, "edit")
			m.merge(evidence)
			plus, minus := changedLines(h)
			stats.added += plus
			stats.removed += minus
			stats.before += d.oldAsserts
			stats.after += d.newAsserts
			addition := checkAddition(h, f.name, evidence)
			safe = safe && addition.safe()
			stats.asserts += addition.asserts
			stats.cases += addition.cases
			hunks = append(hunks, Object{"before": h.before, "after": h.after, "strictlyAdditiveSafe": addition.safe()})
		}
		if config {
			for _, reason := range configTampering(f.name, h) {
				if !slices.Contains(reasons, reason) {
					reasons = append(reasons, reason)
				}
			}
		}
	}
	if test {
		row := f.entryAt("edit", absolute(f.name, cwd))
		row["strictlyAdditiveSafe"] = safe && !m.risk() && m.rawSkip == 0 && len(reasons) == 0
		row["_hunks"], row["summary"] = hunks, stats.object()
		r.existing = append(r.existing, row)
	}
	r.record(f, "edit", m, reasons)
}

func hashLines(lines []string) []string {
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		if s := strings.TrimSpace(line); s != "" {
			out = append(out, p.Digest(s, 16))
		}
	}
	return out
}

func (r *integrity) write(file, after string, overwrite, appendMode bool, options Object, cwd string) bool {
	if file == "" || IsExamplePath(file) {
		return false
	}
	test, config := IsTestFilePath(file), matches(configExpr, file)
	if !test && !config {
		return false
	}
	abs, root, allowed := resolve(file, cwd, options["workspaceRoots"])
	checked := options["allowDiskRead"] == true && allowed && abs != ""
	var disk baseline
	if checked {
		disk = readBaseline(abs, root, MaxAuditFileReadBytes)
	}
	mode := "new"
	if appendMode {
		mode = "append"
	} else if disk.exists || overwrite && !checked {
		mode = "overwrite"
	}
	readable := mode != "overwrite" || checked && !disk.tooLarge && !disk.unreadable
	r.incomplete = r.incomplete || disk.tooLarge || disk.unreadable || !readable
	f := editFile{name: file, key: CanonicalTestFileKey(file, cwd), label: NormalizeRelativeAuditPath(file)}
	h := hunk{after: after}
	// An appended chunk must never be compared against the full prior file.
	if mode == "overwrite" && readable {
		h.before = disk.text
	}
	var reasons []string
	if config && readable && mode != "new" {
		reasons = configTampering(file, h)
	}
	var m metrics
	if test {
		var stats summary
		safe := false
		if readable {
			d := diff(h, file)
			m = d.analyze(h, file, mode)
			stats.before, stats.after = d.oldAsserts, d.newAsserts
			stats.asserts, stats.cases = max(0, d.newAsserts-d.oldAsserts), count(d.after, caseExpr)
			stats.added, stats.removed = changedLines(h)
			if mode == "append" {
				stats.removed = 0
				safe = !r.incomplete && !m.risk() && m.rawSkip == 0 && additive(after, file, false).safe()
			}
		} else {
			code := MaskCodeForAudit(after, file)
			stats.after, stats.cases = assertions(code), count(code, caseExpr)
		}
		row := f.entryAt(mode, abs)
		if disk.exists || mode == "overwrite" && overwrite {
			if mode == "append" {
				if hashes := hashLines(normalizedLines(after)); len(hashes) > 0 {
					row["_pureAddedBlocks"] = []any{hashes}
				}
			}
			row["strictlyAdditiveSafe"], row["summary"] = safe, stats.object()
			r.existing = append(r.existing, row)
		} else if mode == "new" {
			r.created = append(r.created, row)
		}
	}
	r.record(f, mode, m, reasons)
	return true
}

// AnalyzeEditIntegrity keeps pre-write baseline reads opt-in. Hunk comparisons
// are deterministic and require no disk access. _hunks are transient input to
// the session baseline tracker and must not be copied into durable events.
func AnalyzeEditIntegrity(tool string, args, options Object) Object {
	if dryRun(tool, args) {
		return nil
	}
	cwd := raw(options["cwd"])
	r := integrity{existing: []Object{}, created: []Object{}, config: []Object{}}
	if writeOnly(tool) {
		text, ok := content(args)
		if !ok || !r.write(target(args), text, args["Overwrite"] == true || args["overwrite"] == true, args["Append"] == true || args["append"] == true, options, cwd) {
			return nil
		}
	} else {
		files, ok := edits(tool, args, cwd)
		if !ok {
			return nil
		}
		for _, file := range files {
			if w := file.whole; w != nil {
				r.write(file.name, w.Content, w.Overwrite, false, options, cwd)
			} else {
				r.edit(file, cwd)
			}
		}
	}
	return r.result()
}
