package audit

import (
	"maps"
	"os"
	"slices"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func stubTarget(file string) bool {
	return IsSourcePath(file) && !IsExamplePath(file) && !IsTestFilePath(file)
}
func usableBase(base Object) bool {
	return base != nil && base["tooLarge"] != true && base["unreadable"] != true
}

func CaptureFileStubBaseline(file string, limit ...int) Object {
	size := MaxAuditFileReadBytes
	if len(limit) > 0 {
		size = limit[0]
	}
	return stubBaseline(file, readBaseline(file, "", size))
}

func stubBaseline(file string, disk baseline) Object {
	counts := Object{}
	c := countStubs(disk.text, file)
	for kind, n := range c.counts {
		if n > 0 {
			counts[stubNames[kind].id] = n
		}
	}
	return Object{"existed": disk.exists, "tooLarge": disk.tooLarge, "unreadable": disk.unreadable, "counts": counts, "todoCount": c.todos}
}

func CaptureEditToolStubBaselines(tool string, args, existing Object, cwd string, roots any) Object {
	if existing == nil {
		existing = Object{}
	}
	next, changed := existing, false
	capture := func(file string) {
		if len(next) >= 24 || !stubTarget(file) {
			return
		}
		key := CanonicalTestFileKey(file, cwd)
		if _, ok := next[key]; key == "" || ok {
			return
		}
		abs, root, allowed := resolve(file, cwd, roots)
		if !allowed || abs == "" {
			return
		}
		if !changed {
			next = maps.Clone(existing)
			changed = true
		}
		next[key] = stubBaseline(abs, readBaseline(abs, root, MaxAuditFileReadBytes))
	}
	if !dryRun(tool, args) {
		if tool == "apply_edits" {
			for _, edit := range p.List(Decoded(args["edits"])) {
				if len(next) >= 24 {
					break
				}
				capture(cleanPath(raw(Decoded(p.Obj(edit)["path"]))))
			}
		} else {
			capture(target(args))
		}
	}
	return Object{"baselines": next, "changed": changed}
}

type stubDelta struct {
	addOrder, removeOrder []int
	changes               [stubKinds]int
	todos                 int
}

// Cancel added and removed markers by kind across all hunks in this file.
// A TODO is advisory, so track positive per-hunk changes independently.
func (d *stubDelta) compare(before, after stubCount) {
	for kind, n := range after.counts {
		change := n - before.counts[kind]
		if change > 0 && !slices.Contains(d.addOrder, kind) {
			d.addOrder = append(d.addOrder, kind)
		}
		if change < 0 && !slices.Contains(d.removeOrder, kind) {
			d.removeOrder = append(d.removeOrder, kind)
		}
		d.changes[kind] += change
	}
	d.todos += max(0, after.todos-before.todos)
}

func (d stubDelta) entry(f editFile, overwrite bool) Object {
	added, removed := []Object{}, []Object{}
	for _, kind := range d.addOrder {
		if n := d.changes[kind]; n > 0 {
			added = append(added, stubHit(kind, n, false))
		}
	}
	for _, kind := range d.removeOrder {
		if n := d.changes[kind]; n < 0 {
			removed = append(removed, stubHit(kind, -n, overwrite))
		}
	}
	if len(added)+len(removed)+d.todos == 0 {
		return nil
	}
	row := f.entry()
	row["rawFile"], row["execStubs"], row["removedExecStubs"], row["todoCount"] = f.name, added, removed, d.todos
	return row
}

func stubSummary(entries []Object, missing bool) Object {
	execFiles, todoFiles := []string{}, []string{}
	exec, todo := 0, 0
	removed := false
	for _, row := range entries {
		label := raw(row["label"])
		hits := p.List(row["execStubs"])
		if len(hits) > 0 && len(execFiles) < 5 {
			execFiles = append(execFiles, label)
		}
		for _, hit := range hits {
			exec += p.Int(p.Obj(hit)["count"])
		}
		if n := p.Int(row["todoCount"]); n > 0 {
			todo += n
			if len(todoFiles) < 5 {
				todoFiles = append(todoFiles, label)
			}
		}
		removed = removed || len(p.List(row["removedExecStubs"])) > 0
	}
	if !missing && !removed && exec+todo == 0 {
		return nil
	}
	result := Object{"execFiles": execFiles, "todoFiles": todoFiles, "totalExec": exec, "totalTodo": todo, "entries": entries}
	if missing {
		result["baselineMissing"] = true
	}
	return result
}

func DetectStubPlaceholdersDetails(tool string, args, options Object) Object {
	if dryRun(tool, args) {
		return nil
	}
	cwd := raw(options["cwd"])
	entries := []Object{}
	var files []editFile
	if writeOnly(tool) {
		name := target(args)
		text, ok := content(args)
		if !ok || text == "" {
			return nil
		}
		files = []editFile{{name: name, key: CanonicalTestFileKey(name, cwd), label: NormalizeRelativeAuditPath(name),
			whole: &WholeFileEdit{text, args["Overwrite"] == true || args["overwrite"] == true}}}
	} else {
		files, _ = edits(tool, args, cwd)
	}
	missing := false
	for _, f := range files {
		if !stubTarget(f.name) {
			continue
		}
		var d stubDelta
		overwrite := false
		if w := f.whole; w != nil {
			base := p.Obj(p.At(options, "turnStubBaselines", f.key))
			appendMode := writeOnly(tool) && (args["Append"] == true || args["append"] == true)
			overwrite = !appendMode && (w.Overwrite || base["existed"] == true)
			after := countStubs(w.Content, f.name)
			var before stubCount
			if overwrite {
				// A historical stub cannot be attributed without a baseline.
				if !usableBase(base) {
					missing = missing || len(after.hits()) > 0
					continue
				}
				before.todos = p.Int(base["todoCount"])
				for kind, details := range stubNames {
					before.counts[kind] = p.Int(p.At(base, "counts", details.id))
				}
			}
			d.compare(before, after)
		} else {
			for _, h := range f.hunks {
				d.compare(countStubs(h.before, f.name), countStubs(h.after, f.name))
			}
		}
		if entry := d.entry(f, overwrite); entry != nil {
			if abs := absolute(f.name, cwd); abs != "" {
				entry["absPath"] = abs
			}
			entries = append(entries, entry)
		}
	}
	return stubSummary(entries, missing)
}

func FilterStubsByAppliedFiles(stubs, partial Object, cwd string) Object {
	if stubs == nil || partial["isPartial"] != true {
		return stubs
	}
	return stubSummary(confirmed(stubs["entries"], partial, cwd), false)
}

func VerifyActiveExecStubsOnDisk(entries any, cwd string, roots any, baselines Object) []Object {
	active := []Object{}
	for _, value := range p.List(entries) {
		row := p.Obj(value)
		hits := p.List(row["execStubs"])
		if len(hits) == 0 {
			continue
		}
		abs, root, allowed := resolve(p.Field(row, "absPath", "rawFile", "path"), cwd, roots)
		if !allowed || abs == "" {
			active = append(active, row)
			continue
		}
		disk := readBaseline(abs, root, MaxStubRecheckBytes)
		if !disk.exists {
			if _, err := os.Stat(cwd); err != nil {
				active = append(active, row)
			}
			continue
		}
		if disk.tooLarge || disk.unreadable {
			active = append(active, row)
			continue
		}
		counts := countStubs(disk.text, abs)
		base := p.Obj(baselines[raw(row["key"])])
		remaining := []Object{}
		for _, v := range hits {
			hit := p.Obj(v)
			for kind, details := range stubNames {
				if details.id != hit["id"] {
					continue
				}
				excess := counts.counts[kind]
				if usableBase(base) {
					excess -= p.Int(p.At(base, "counts", details.id))
				}
				if excess > 0 {
					live := maps.Clone(hit)
					live["count"] = min(excess, p.Int(hit["count"]))
					remaining = append(remaining, live)
				}
			}
		}
		if len(remaining) > 0 {
			live := maps.Clone(row)
			live["execStubs"] = remaining
			active = append(active, live)
		}
	}
	return active
}
