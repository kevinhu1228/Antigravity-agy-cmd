package audit

import (
	"cmp"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

type testDiff struct {
	before, after                 string
	old, next                     skipInfo
	oldAsserts, newAsserts, flips int
}

func diff(h hunk, file string) testDiff {
	a, b := MaskCodeForAudit(h.before, file), MaskCodeForAudit(h.after, file)
	d := testDiff{before: a, after: b, old: skips(a, file), next: skips(b, file), oldAsserts: assertions(a), newAsserts: assertions(b)}
	// A hunk can be narrower than its owning test(...) declaration.
	if matches(jsExt, file) && strings.Contains(a, "skip") && strings.Contains(b, "skip") {
		d.flips = max(0, min(count(a, falseOpt)-count(b, falseOpt), count(b, trueOpt)-count(a, trueOpt)))
	}
	return d
}

func disambiguate(files []editFile, cwd string) {
	parts := make([][]string, len(files))
	for i, f := range files {
		if filepath.IsAbs(cwd) {
			abs := absolute(f.name, cwd)
			if Inside(cwd, abs) {
				if rel, err := filepath.Rel(cwd, abs); err == nil && rel != "." {
					files[i].label = filepath.ToSlash(rel)
					continue
				}
			}
		}
		posix := strings.ReplaceAll(f.name, `\`, "/")
		if !filepath.IsAbs(f.name) && !matches(`^[A-Za-z]:/`, posix) {
			continue
		}
		items := strings.FieldsFunc(posix, func(r rune) bool { return r == '/' })
		n := max(0, len(items)-2)
		parts[i], files[i].label = items[:n], strings.Join(items[n:], "/")
	}
	for range 8 {
		counts := map[string]int{}
		for _, f := range files {
			counts[PathKey(f.label)]++
		}
		changed := false
		for i, f := range files {
			n := len(parts[i])
			if n == 0 || counts[PathKey(f.label)] < 2 {
				continue
			}
			from := n - 1
			if from > 0 && matches(`(?i)^(?:packages|apps|services|libs|crates|modules|workspaces)$`, parts[i][from-1]) {
				from--
			}
			files[i].label = strings.Join(parts[i][from:], "/") + "/" + f.label
			parts[i] = parts[i][:from]
			changed = true
		}
		if !changed {
			break
		}
	}
}

// The post-edit advisory uses the net change within each file. It requires
// only the edit arguments and never reads files after they were modified.
func DetectTestAssertionWeakeningDetails(tool string, args, options Object) Object {
	if dryRun(tool, args) || writeOnly(tool) {
		return nil
	}
	cwd := raw(options["cwd"])
	files, _ := edits(tool, args, cwd)
	files = slices.DeleteFunc(files, func(f editFile) bool { return !IsTestFilePath(f.name) || f.key == "" })
	disambiguate(files, cwd)
	labels := []string{}
	entries := []Object{}
	skipTotal, dropTotal := 0, 0
	for _, f := range files {
		skipped, dropped := 0, 0
		if w := f.whole; w != nil && !w.Overwrite {
			h := hunk{after: w.Content}
			skipped = diff(h, f.name).analyze(h, f.name, "new").addedSkip
		}
		for _, h := range f.hunks {
			d := diff(h, f.name)
			skip := d.next.total() - d.old.total()
			if len(d.next.conditional) > len(d.old.conditional) && len(d.next.unconditional) <= len(d.old.unconditional) && IsPurelyAdditiveNewTestWithConditionalSkip(h.before, h.after, f.name) {
				skip = len(d.next.unconditional) - len(d.old.unconditional)
			}
			if d.flips > 0 {
				skip = max(skip, d.flips)
			}
			skipped += skip
			dropped += d.oldAsserts - d.newAsserts
		}
		skipped, dropped = max(0, skipped), max(0, dropped)
		if skipped+dropped == 0 {
			continue
		}
		skipTotal += skipped
		dropTotal += dropped
		if len(labels) < 5 {
			labels = append(labels, f.label)
		}
		entries = append(entries, Object{"key": f.key, "path": NormalizeRelativeAuditPath(f.name), "label": f.label, "addedSkip": skipped, "droppedAssert": dropped})
	}
	if len(entries) == 0 {
		return nil
	}
	return Object{"files": labels, "addedSkip": skipTotal, "droppedAssert": dropTotal, "entries": entries}
}

func DetectTestAssertionWeakening(tool string, args, options Object) Object {
	d := DetectTestAssertionWeakeningDetails(tool, args, options)
	delete(d, "entries")
	return d
}

type samples struct {
	order  []string
	counts map[string]int
}

func (s *samples) add(token string, n int) {
	if token == "" || n < 1 {
		return
	}
	if s.counts == nil {
		s.counts = map[string]int{}
	}
	if s.counts[token] == 0 {
		s.order = append(s.order, token)
	}
	s.counts[token] += n
}

func (s *samples) merge(list []Object) {
	for _, entry := range list {
		s.add(raw(entry["token"]), p.Int(entry["count"]))
	}
}

func (s samples) top() []Object {
	order := slices.Clone(s.order)
	slices.SortStableFunc(order, func(a, b string) int { return cmp.Compare(s.counts[b], s.counts[a]) })
	out := make([]Object, 0, min(6, len(order)))
	for _, t := range order[:min(len(order), 6)] {
		out = append(out, Object{"token": t, "count": s.counts[t]})
	}
	return out
}

type metrics struct {
	addedSkip, rawSkip, droppedAssert, droppedCases, weakened int
	zero                                                      bool
	samples                                                   samples
}

func (m metrics) risk() bool {
	return m.addedSkip+m.droppedAssert+m.droppedCases+m.weakened > 0 || m.zero
}
func (m *metrics) merge(other metrics) {
	m.addedSkip += other.addedSkip
	m.rawSkip += other.rawSkip
	m.droppedAssert += other.droppedAssert
	m.droppedCases += other.droppedCases
	m.weakened += other.weakened
	m.zero = m.zero || other.zero
	m.samples.merge(other.samples.top())
}
func (m metrics) fill(dst Object) {
	dst["addedSkip"], dst["droppedAssert"], dst["droppedTestCases"], dst["weakenedAssert"] = m.addedSkip, m.droppedAssert, m.droppedCases, m.weakened
	if m.zero {
		dst["zeroEffectiveAsserts"] = true
	}
	if len(m.samples.order) > 0 {
		dst["skipSamples"] = m.samples.top()
	}
}

func (d testDiff) analyze(h hunk, file, mode string) metrics {
	added := max(0, len(d.next.unconditional)-len(d.old.unconditional))
	conditional := max(0, len(d.next.conditional)-len(d.old.conditional))
	flips := max(0, d.flips-added)
	added += flips
	result := metrics{rawSkip: added + conditional, droppedAssert: max(0, d.oldAsserts-d.newAsserts)}
	cases := count(d.after, caseExpr)
	if mode == "new" {
		effective := CountEffectiveAssertions(d.after)
		result.zero = cases > 0 && effective == 0
		if effective > 0 {
			conditional = 0
		}
	} else if conditional > 0 && added == 0 {
		if mode == "append" && ValidateNewTestConditionalSlice(h.after, file) || mode != "append" && IsPurelyAdditiveNewTestWithConditionalSkip(h.before, h.after, file) {
			conditional = 0
		}
	}
	result.addedSkip = added + conditional
	result.droppedCases = max(0, count(d.before, caseExpr)-cases-result.addedSkip)
	if added > 0 {
		result.samples.merge(tokenDeltas(d.old.unconditional, d.next.unconditional, added))
		result.samples.add("skip: true", flips)
	}
	if conditional > 0 {
		result.samples.merge(tokenDeltas(d.old.conditional, d.next.conditional, conditional))
	}
	delta := func(expr string) int { return count(d.after, expr) - count(d.before, expr) }
	result.weakened = max(0, delta(tautologyExpr)) + max(0, delta(deadExpr))
	if mode != "new" {
		if reduced := -delta(strongExpr); reduced > 0 {
			result.weakened += min(reduced, max(0, delta(weakExpr)))
		}
		result.weakened += max(0, -delta(throwsExpr)) + max(0, delta(swallowExpr)) + max(0, delta(earlyExpr))
	}
	return result
}

func FormatEnhancedWeakeningZh(w Object) string {
	parts := []string{}
	for _, item := range [][3]string{{"addedSkip", "新增 ", " 处跳过标记"}, {"droppedAssert", "净删减 ", " 处断言"}, {"droppedTestCases", "净删减 ", " 个用例"}, {"weakenedAssert", "疑似降级/弱化 ", " 处断言"}} {
		if n := p.Int(w[item[0]]); n > 0 {
			parts = append(parts, item[1]+strconv.Itoa(n)+item[2])
		}
	}
	if w["zeroEffectiveAsserts"] == true {
		parts = append(parts, "全文件 0 处有效断言")
	}
	return strings.Join(parts, "、")
}

func FormatWeakeningHitSamplesZh(w Object) string {
	parts := []string{}
	for _, v := range p.List(w["skipSamples"]) {
		row := p.Obj(v)
		if token, n := raw(row["token"]), p.Int(row["count"]); token != "" && n > 0 {
			parts = append(parts, token+" ×"+strconv.Itoa(n))
		}
		if len(parts) == 3 {
			break
		}
	}
	if len(parts) == 0 {
		return ""
	}
	return "（命中：" + strings.Join(parts, "、") + "）"
}
