package audit

import (
	"cmp"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

const (
	maxFiles       = 16
	maxBlocks      = 12
	maxHashes      = 600
	maxTotalHashes = 2400
)

func safeStep(v any) any {
	if n, ok := p.Number(v); ok && n >= 0 && n <= 1<<53-1 {
		return n
	}
	return nil
}

func cloneBaseline(state Object) Object {
	next := Object{}
	for key, item := range state {
		entry := p.Obj(item)
		if key == "" || entry == nil {
			continue
		}
		blocks := []Object{}
		for _, v := range p.List(entry["blocks"]) {
			b := p.Obj(v)
			hashes := []string{}
			for _, x := range p.List(b["hashes"]) {
				if h := raw(x); h != "" {
					hashes = append(hashes, h)
				}
				if len(hashes) == maxHashes {
					break
				}
			}
			if len(hashes) > 0 {
				blocks = append(blocks, Object{"hashes": hashes, "stepIdx": safeStep(b["stepIdx"]), "ts": p.Int(b["ts"])})
			}
		}
		next[key] = Object{"createdNew": entry["createdNew"] == true, "scopeDir": raw(entry["scopeDir"]), "recordedStep": safeStep(entry["recordedStep"]), "recordedTs": p.Int(entry["recordedTs"]), "blocks": blocks}
	}
	return next
}

func limitBaseline(next Object, keys []string) {
	if len(keys) > maxFiles {
		byAge := slices.Clone(keys)
		slices.SortStableFunc(byAge, func(a, b string) int {
			return cmp.Compare(p.Int(p.At(next, a, "recordedTs")), p.Int(p.At(next, b, "recordedTs")))
		})
		for _, key := range byAge[:len(byAge)-maxFiles] {
			delete(next, key)
		}
	}
	total := 0
	for _, value := range next {
		entry := p.Obj(value)
		blocks := entry["blocks"].([]Object)
		blocks = blocks[max(0, len(blocks)-maxBlocks):]
		entry["blocks"] = blocks
		for _, block := range blocks {
			hashes := block["hashes"].([]string)
			hashes = hashes[:min(len(hashes), maxHashes)]
			block["hashes"] = hashes
			total += len(hashes)
		}
	}
	for total > maxTotalHashes {
		key := ""
		var oldest int
		for _, k := range keys {
			blocks, _ := p.At(next, k, "blocks").([]Object)
			if len(blocks) == 0 {
				continue
			}
			if ts := p.Int(blocks[0]["ts"]); key == "" || ts < oldest {
				oldest, key = ts, k
			}
		}
		if key == "" {
			break
		}
		entry := p.Obj(next[key])
		blocks := entry["blocks"].([]Object)
		total -= len(blocks[0]["hashes"].([]string))
		entry["blocks"] = blocks[1:]
		if len(blocks) == 1 && entry["createdNew"] != true {
			delete(next, key)
		}
	}
}

// RecordUnbaselinedTestEdits stores only hashes for genuinely inserted code.
// A subsequent edit reshapes an existing block without refreshing its age.
func RecordUnbaselinedTestEdits(base, integrity, options Object) Object {
	if integrity == nil {
		return Object{"map": base, "changed": false}
	}
	next := cloneBaseline(base)
	roots := workspaceRoots(options["workspaceRoots"])
	stamp := safeStep(options["stepIdx"])
	now, ok := p.Number(options["nowMs"])
	if !ok {
		now = time.Now().UnixMilli()
	}
	// The JSON representation has no reliable map iteration order in Go.
	// Stable keys break timestamp ties; new entries retain request order.
	keys := slices.Sorted(maps.Keys(next))
	ensure := func(file Object) Object {
		key := raw(file["key"])
		if entry := p.Obj(next[key]); entry != nil {
			return entry
		}
		scope := scopeFor(raw(file["absPath"]), roots)
		row := Object{"createdNew": false, "scopeDir": scope, "recordedStep": stamp, "recordedTs": now, "blocks": []Object{}}
		keys = append(keys, key)
		next[key] = row
		return row
	}
	changed := false
	for _, value := range p.List(integrity["newTestFiles"]) {
		file := p.Obj(value)
		if raw(file["key"]) == "" {
			continue
		}
		entry := ensure(file)
		entry["createdNew"], entry["recordedStep"], entry["recordedTs"] = true, stamp, now
		changed = true
	}
	updated := p.Obj(options["updatedBlocksByKey"])
	for key, v := range updated {
		entry := p.Obj(next[key])
		if entry == nil || p.List(v) == nil {
			continue
		}
		blocks := []Object{}
		for _, row := range p.List(v) {
			item := maps.Clone(p.Obj(row))
			if item == nil {
				continue
			}
			item["hashes"] = asStrings(item["hashes"])
			blocks = append(blocks, item)
		}
		entry["blocks"] = blocks
		changed = true
	}
	for _, v := range p.List(integrity["existingTestFiles"]) {
		file := p.Obj(v)
		key := raw(file["key"])
		if _, exists := updated[key]; key == "" || exists || p.At(next, key, "createdNew") == true {
			continue
		}
		add := func(hashes []string) {
			if len(hashes) == 0 {
				return
			}
			entry := ensure(file)
			entry["blocks"] = append(entry["blocks"].([]Object), Object{"hashes": hashes, "stepIdx": stamp, "ts": now})
			changed = true
		}
		switch file["writeMode"] {
		case "append":
			for _, hashes := range p.List(file["_pureAddedBlocks"]) {
				add(asStrings(hashes))
			}
		case "edit":
			for _, row := range p.List(file["_hunks"]) {
				h := p.Obj(row)
				for _, hashes := range ExtractPurelyAddedTestBlocks(raw(h["before"]), raw(h["after"])) {
					add(hashes)
				}
			}
		}
	}
	if changed {
		limitBaseline(next, keys)
	}
	return Object{"map": next, "changed": changed}
}

type verification struct {
	step     any
	ts       int
	scopes   []string
	filtered bool
	command  string
}

func evidence(ev Object, roots []string) verification {
	cmd := raw(ev["cmd"])
	result := verification{step: safeStep(ev["stepIdx"]), ts: p.Int(ev["ts"]), filtered: ev["isFilteredSubset"] == true || command.Filtered(cmd)}
	dirs := []string{}
	commands := []string{cmd}
	for _, value := range p.List(ev["verifyScopes"]) {
		scope := p.Obj(value)
		if dir := raw(scope["d"]); dir != "" {
			dirs = append(dirs, dir)
		}
		commands = append(commands, raw(scope["c"]))
	}
	if len(dirs) == 0 {
		for _, value := range p.List(p.At(ev, "deliveryEvidence", "checked")) {
			if dir := raw(p.Obj(value)["runDir"]); dir != "" {
				dirs = append(dirs, dir)
			}
		}
	}
	if len(dirs) == 0 {
		dirs = append(dirs, raw(ev["runDir"]))
	}
	for _, dir := range dirs {
		if filepath.IsAbs(dir) {
			scope := scopeFor(dir, roots)
			if scope == "" {
				scope = filepath.Clean(dir)
			}
			result.scopes = append(result.scopes, scope)
		}
	}
	result.command = strings.ToLower(strings.Join(commands, " "))
	return result
}

func (v verification) graduates(key, scope string, step any, ts int) bool {
	if v.step != nil && step != nil {
		if p.Int(v.step) <= p.Int(step) {
			return false
		}
	} else if v.ts <= ts {
		return false
	}
	if scope != "" && len(v.scopes) > 0 && !slices.ContainsFunc(v.scopes, func(dir string) bool { return Inside(dir, scope) || Inside(scope, dir) }) {
		return false
	}
	return !v.filtered || strings.Contains(v.command, strings.ToLower(filepath.Base(key)))
}

// A terminal, trusted, later verification graduates only matching scopes.
// A failed or aborted write removes just its own provisional credit.
func PruneGraduatedUnbaselinedTests(base Object, events, roots any) Object {
	next := cloneBaseline(base)
	if len(next) == 0 {
		return next
	}
	allowed := workspaceRoots(roots)
	aborted := map[any]bool{}
	var passed []verification
	for _, value := range p.List(events) {
		ev := p.Obj(value)
		if ev["kind"] == "edit" && (ev["failed"] == true || ev["abortedNoWrite"] == true) {
			if step := safeStep(ev["stepIdx"]); step != nil {
				aborted[step] = true
			}
		}
		if ev["kind"] == "cmd" && ev["isVerify"] == true && ev["terminal"] != false && ev["failed"] != true && ev["pending"] != true && ev["evidenceUnknown"] != true && ev["isFakeGreen"] != true && ev["isReadOnlyCmd"] != true && ev["backgroundRunning"] != true {
			passed = append(passed, evidence(ev, allowed))
		}
	}
	for key, value := range next {
		entry := p.Obj(value)
		graduated := func(step, ts any) bool {
			return aborted[step] || slices.ContainsFunc(passed, func(v verification) bool { return v.graduates(key, raw(entry["scopeDir"]), step, p.Int(ts)) })
		}
		if entry["createdNew"] == true && graduated(entry["recordedStep"], entry["recordedTs"]) {
			entry["createdNew"] = false
		}
		blocks := slices.DeleteFunc(entry["blocks"].([]Object), func(b Object) bool { return graduated(b["stepIdx"], b["ts"]) })
		if len(blocks) == 0 && entry["createdNew"] != true {
			delete(next, key)
		} else {
			entry["blocks"] = blocks
		}
	}
	return next
}
