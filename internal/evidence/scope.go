package evidence

import (
	"path/filepath"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

type position struct {
	step, row, minVerifyStep int
	ts                       int64
	late                     bool
	tool, batch              string
}

func pos(ev Object, i int) position {
	ts, _ := p.Number(ev["ts"])
	if ts == 0 {
		ts = int64(i + 1)
	}
	return position{row: i, minVerifyStep: p.Int(ev["minVerifyStep"]), step: p.Int(Step(ev["stepIdx"]), -1), ts: ts, late: ev["lateReceipt"] == true, tool: p.Str(ev["tool"]), batch: p.Str(ev["inlineBatch"])}
}
func nullable(i int) any {
	if i < 0 {
		return nil
	}
	return i
}
func (x position) inTurn(floor position) bool {
	if floor.step >= 0 && x.step >= 0 {
		return x.step > floor.step
	}
	return floor.ts <= 0 || x.ts >= floor.ts
}
func (x position) before(y position) bool {
	if x.step >= 0 && y.step >= 0 {
		return x.step < y.step
	}
	return x.ts < y.ts
}

// A pass must be strictly later than the failure. Only an apply_edits
// verification has a proven sub-step following its own write.
func (x position) after(y position) bool {
	if x.step >= 0 && y.step >= 0 {
		if x.step != y.step {
			return x.step > y.step
		}
		return x.tool == "apply_edits:verify" && y.tool == "apply_edits"
	}
	if x.batch != "" && x.batch == y.batch && x.tool == "apply_edits:verify" && y.tool == "apply_edits" {
		return true
	}
	return !x.late && !y.late && x.ts > y.ts
}

// An unnumbered spill becomes visible at merge. An ordinary indexed run
// recorded after that point can cover the write. An earlier result in the
// main file cannot, even when its callback carried a larger timestamp.
func (x position) afterEdit(edit position) bool {
	return x.after(edit) || edit.late && edit.step < 0 && x.step >= edit.minVerifyStep && !x.late && x.row > edit.row && x.ts > edit.ts
}

func commandArgs(cmd string) []string {
	return command.RunnerWords(command.Clean(cmd))
}

func cmdKey(args []string, dir string) string {
	words := make([]string, 0, len(args))
	for _, word := range args {
		if word == "" {
			continue
		}
		if len(words) == 0 {
			word = textutil.RE(`(?i)\.(?:exe|cmd|bat)$`).ReplaceAllString(word, "")
		} else if !strings.HasPrefix(word, "-") && textutil.Match(`(?i)[\\/]|\.(?:[cm]?[jt]sx?|py|go|rs|sh|ps1)$|::`, word) {
			file, suffix, ok := strings.Cut(word, "::")
			if file != "" {
				if filepath.IsAbs(file) || textutil.Match(`^[a-zA-Z]:`, file) {
					file = filepath.Clean(file)
				} else if filepath.IsAbs(dir) {
					file = filepath.Join(dir, file)
				}
			}
			word = textutil.RE(`[\\/]+`).ReplaceAllString(file, "/")
			if ok {
				word += "::" + suffix
			}
		}
		words = append(words, strings.ToLower(word))
	}
	return strings.Join(words, " ")
}
func dirKey(s string) string {
	return command.PathKey(strings.TrimRight(textutil.RE(`[\\/]+`).ReplaceAllString(strings.TrimSpace(s), "/"), "/"))
}
func inside(a, b string) bool { return a != "" && b != "" && strings.HasPrefix(b, a+"/") }

type scope struct {
	dir, key, cmd, command, raw, canonical, family string
	full, fake                                     bool
	covered                                        []string
}

func newScope(dir, cmd, hint string, subset, fake bool, covered []string) scope {
	if hint == "" && !subset {
		hint = v.AutoCheckCanonicalKey(cmd)
	}
	args := commandArgs(cmd)
	return scope{dir, dirKey(dir), cmd, cmdKey(args, dir), cmdKey(args, ""), hint, v.ResolveVerifyFamily(cmd, hint), !subset, fake, covered}
}

// Human-readable command snippets are deliberately short. Distinguish
// otherwise identical prefixes without persisting the rest of the command.
func commandSnippet(d Object, key, raw string, limit int) string {
	snippet := textutil.Snippet(raw, limit)
	if strings.HasSuffix(snippet, "…") {
		d[key] = p.Digest(command.CollapseWhitespace(raw), 24)
		// A batch displays labels. Only its rows hold commands.
		if d["tool"] != "run_checks" {
			var mode commandResult
			flag(d, "noTestMode", mode.emptyRun(raw, "", 0))
		}
	}
	return snippet
}
func commandID(d Object) string {
	if key := p.Str(d["cmdFingerprint"]); key != "" {
		return "#" + key
	}
	return cmdKey(commandArgs(p.Str(d["cmd"])), "")
}
func fingerprint(sc scope, d Object) scope {
	// A complete parsed segment is more specific than the wrapper display.
	if !strings.HasSuffix(sc.cmd, "…") {
		return sc
	}
	if key := p.Str(d["cmdFingerprint"]); key != "" {
		sc.command, sc.raw = "#"+key, "#"+key
	}
	return sc
}
func scopes(ev Object, only []string) []scope {
	base, dir := p.Str(ev["cmd"]), p.Str(ev["runDir"])
	fake := ev["isFakeGreen"] == true || ev["wrapperConflict"] == true
	failed := ev["failed"] == true
	var result []scope
	success := !failed || only != nil
	add := func(s scope, item Object, i int) {
		// A canonical key already identifies a single check. Its display
		// can include flags belonging to a different command in the chain.
		if success && (v.EmptyFamily(ev, item, i, s.family) || s.canonical == "" && s.family == "go:test" && goCompileOrList(s.cmd)) {
			return
		}
		result = append(result, fingerprint(s, item))
	}
	// Batch rows and inline checks can be chains themselves. Resolve cd
	// from the original working directory, never from its final package.
	addCommand := func(item Object, i int, cwd, cmd string, subset, fake bool) {
		if success && strings.Contains(cmd, "&&") && !strings.HasSuffix(cmd, "…") {
			if parts := v.ResolveExecutedSegments(cmd, p.First(item["chainDir"], dir)); len(parts) > 1 {
				for _, part := range parts {
					raw := p.Str(part["raw"])
					if command.Verify(raw) {
						add(newScope(p.Str(part["runDir"]), raw, "", command.Filtered(raw), fake, nil), item, i)
					}
				}
				return
			}
		}
		add(newScope(cwd, cmd, "", subset, fake, nil), item, i)
	}
	if checks := p.Objects(ev["checkMeta"]); ev["tool"] == "run_checks" && len(checks) > 0 {
		empty := p.Int(ev["emptyChecks"])
		if !success {
			empty = 0 // A reported failure is still authoritative.
			only = p.TrimmedStrings(ev["failedLabels"])
		}
		labels := map[string]bool{}
		for _, x := range only {
			labels[v.NormalizeRunChecksLabel(x)] = true
		}
		for i, d := range checks {
			if empty&(1<<i) != 0 || p.Int(d["ro"]) == 1 || p.Int(d["v"]) == 0 ||
				len(labels) > 0 && !labels[v.NormalizeRunChecksLabel(p.Str(d["l"]))] {
				continue
			}
			cmd := p.First(d["c"], d["l"], base)
			addCommand(d, i, p.First(d["d"], dir), cmd, p.Int(d["sub"]) != 0, p.Int(d["fg"]) == 1 || fake)
		}
		if len(result) > 0 || len(labels) > 0 || empty != 0 {
			return result
		}
	}
	subset := ev["isFilteredSubset"] == true || command.Filtered(base)
	if checked := p.Objects(p.At(ev, "deliveryEvidence", "checked")); len(checked) > 0 {
		for i, d := range checked {
			if failed && d["isChain"] == true {
				continue
			}
			keys := p.TrimmedStrings(d["autoKeys"])
			if len(keys) == 0 {
				keys = []string{p.Str(d["autoKey"])}
			}
			var covered []string
			if !failed {
				covered = p.TrimmedStrings(d["coveredFamilies"])
			}
			for _, key := range keys {
				add(newScope(p.First(d["runDir"], dir), p.First(base, key), key, subset, fake, covered), ev, i)
			}
		}
		return result
	}
	if explicit := p.Objects(ev["verifyScopes"]); len(explicit) > 0 {
		if failed && ev["isVerifyChain"] == true {
			return nil
		}
		for _, d := range explicit {
			cmd := p.First(d["c"], base)
			var covered []string
			if !failed {
				covered = p.TrimmedStrings(d["cov"])
			}
			add(newScope(p.First(d["d"], dir), cmd, "", d["sub"] == true || p.Int(d["sub"]) == 1 || command.Filtered(cmd), d["fg"] == true || p.Int(d["fg"]) == 1 || fake, covered), ev, 0)
		}
		return result
	}
	addCommand(ev, 0, dir, base, subset, fake)
	return result
}

type failure struct {
	scope
	position
	missing, carried bool
}

// A /compact boundary changes the host step numbering. Keep the original
// scope and display text while starting a new local comparison clock.
func restoreFailure(d Object) failure {
	s := scope{
		dir: p.Str(d["dir"]), key: p.Str(d["dirKey"]), cmd: p.Str(d["cmd"]),
		command: p.Str(d["cmdKey"]), raw: p.Str(d["rawCmdKey"]),
		canonical: p.Str(d["canonical"]), family: p.Str(d["family"]), full: d["isFullSuite"] == true,
	}
	return failure{scope: s, position: position{step: -1}, missing: d["missingTargetError"] == true, carried: true}
}
func (f failure) inTurn(floor position) bool { return f.carried || f.position.inTurn(floor) }

func (f failure) identity() string {
	label := "sub:" + f.command
	if f.full {
		label = p.First(f.family, f.canonical, f.command)
	}
	return f.key + "\x00" + label
}
func (f failure) document() Object {
	return Object{"dir": f.dir, "dirKey": f.key, "cmd": f.cmd, "cmdKey": f.command, "rawCmdKey": f.raw, "canonical": f.canonical, "family": f.family, "isFullSuite": f.full, "missingTargetError": f.missing, "ts": f.ts, "stepIdx": nullable(f.step)}
}

// Resolve a failed test only with a covering command at a valid boundary.
// A missing-target invocation is the sole exception to the same-dir rule.
func (f failure) coveredBy(pass scope, at position, edits map[string][]position) bool {
	if pass.fake || f.full && !pass.full || !at.after(f.position) {
		return false
	}
	wrongDir := f.key != "" && pass.key != f.key
	sameCommand := f.raw != "" && pass.raw == f.raw
	if wrongDir && (!f.missing || pass.key == "" || !sameCommand && !(inside(f.key, pass.key) && pass.full)) {
		return false
	}
	for key, editsAt := range edits {
		if key != "" && key != f.key && key != pass.key && !inside(key, f.key) && !inside(f.key, key) && !inside(key, pass.key) && !inside(pass.key, key) {
			continue
		}
		for _, edit := range editsAt {
			if !at.afterEdit(edit) {
				return false
			}
		}
	}
	need, got := p.First(f.family, f.canonical), p.First(pass.family, pass.canonical)
	if need != got && !slices.Contains(pass.covered, need) {
		return false
	}
	if (!pass.full || need == "" && got == "") && f.command != "" && pass.command != "" && pass.command != f.command && !(wrongDir && sameCommand) {
		return false
	}
	return true
}
