package delegation

import (
	"fmt"
	"maps"
	"path"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	reviewStart  = "[agy-cmd Host-Verified Review Ground Truth]"
	reviewEnd    = "[/agy-cmd Host-Verified Review Ground Truth]"
	reviewIntro  = reviewStart + "\n"
	requestLine  = "\nOriginal User Request:\n"
	reviewFormat = `
Mandatory output format (exact keys):
Verdict: 通过 | 需修复 | 证据不足
Requirement Reconciliation:
- <clause>: 已实现 | 遗漏 | 偏离原方案 (<path:line>)
Blocking: <repo-relative path:line or missing clause, or None>
Missing Evidence: <missing verify cmds, or None>
` + reviewEnd
	reviewBytes = 3200
)

func cleanPrompt(prompt string) string {
	if prompt == "" {
		return ""
	}
	start := `(?is)\s*` + regexp.QuoteMeta(reviewStart)
	prompt = textutil.RE(start+`.*?`+regexp.QuoteMeta(reviewEnd)+`\s*`).ReplaceAllString(prompt, "\n")
	prompt = textutil.RE(start+`.*$`).ReplaceAllString(prompt, "")
	return strings.TrimRightFunc(prompt, unicode.IsSpace)
}

func Overwrite(args any, text string) Object {
	req := Parse(args)
	if text == "" || !req.Has("research") {
		return nil
	}
	entries := slices.Clone(req.Entries)
	for i, item := range req.Items {
		if item.Role != "research" {
			continue
		}
		k, prompt := item.PromptKey(), text
		base, _ := item.Raw[k].(string)
		if base = cleanPrompt(base); base != "" {
			prompt = base + "\n\n" + text
		}
		if req.Kind() == "flat" {
			return Object{k: prompt}
		}
		next := maps.Clone(item.Raw)
		next[k] = prompt
		entries[i] = next
	}
	return Object{req.ArrayKey: entries}
}

func clip(s string, budget int) string {
	if budget <= 0 {
		return ""
	}
	if len(s) <= budget {
		return s
	}
	for budget > 0 && !utf8.RuneStart(s[budget]) {
		budget--
	}
	return strings.TrimRightFunc(s[:budget], unicode.IsSpace)
}
func shortPath(s string, n int) string {
	if len(s) <= n {
		return s
	}
	base := path.Base(strings.ReplaceAll(s, `\`, "/"))
	if len(base)+4 <= n {
		return ".../" + base
	}
	return clip(s, max(8, n-3)) + "..."
}
func filesLine(v any, budget int) string {
	files := []string{}
	seen := map[string]bool{}
	for _, value := range protocol.List(v) {
		if s := protocol.Str(value); s != "" && !seen[s] {
			seen[s] = true
			files = append(files, s)
		}
	}
	n := len(files)
	title := fmt.Sprintf("Host-Recorded Edited Files (%d): ", n)
	if n == 0 {
		return clip(title+"(none recorded in main thread; verify via read/search)", budget)
	}
	suffix := func(count int) string {
		if count == 0 {
			return ""
		}
		return fmt.Sprintf(" (+%d more omitted)", count)
	}
	room := max(48, budget-len(title))
	shown := []string{}
	for i, file := range files {
		available := room - len(suffix(n-i-1))
		if i > 0 {
			available -= 2
			if available < 16 {
				break
			}
		}
		item := shortPath(file, max(24, min(180, available)))
		if len(item) > available {
			if i == 0 {
				shown = append(shown, shortPath(file, max(16, available)))
			}
			break
		}
		shown = append(shown, item)
		room -= len(item)
		if i > 0 {
			room -= 2
		}
	}
	s := title + strings.Join(shown, ", ") + suffix(n-len(shown))
	if len(s) > budget {
		return title + fmt.Sprintf("(%d files omitted for budget)", n)
	}
	return s
}
func metaLines(d Object, label string, budget int) string {
	pieces := []string{}
	if d["hasApprovedPlanSpec"] == true {
		pieces = append(pieces, "Approved Plan: "+label+" (verify directly via read_file)")
	}
	index := len(pieces)
	pieces = append(pieces, filesLine(d["editedFiles"], min(720, budget*56/100)))
	for _, field := range []struct {
		k, title string
		limit    int
	}{
		{"verificationSummary", "Host-Recorded Verification: ", 280},
		{"testWeakeningSummary", "Flagged Test/Config Audit: ", 220},
		{"stubSummary", "Flagged Executable Stubs: ", 180},
		{"todoSummary", "Flagged New TODO Comments: ", 160},
	} {
		if text := protocol.Str(d[field.k]); text != "" {
			room := field.limit - len(field.title)
			value := textutil.Snippet(text, room)
			if len(value) > room {
				value = clip(value, room) + "..."
			}
			pieces = append(pieces, field.title+value)
		}
	}
	size := func() int { return len(strings.Join(pieces, "\n")) }
	if size() > budget {
		pieces[index] = filesLine(d["editedFiles"], max(96, budget-size()+len(pieces[index])))
	}
	for len(pieces) > index+1 && size() > budget {
		pieces = pieces[:len(pieces)-1]
	}
	return strings.Join(pieces, "\n")
}

// GroundTruth budgets UTF-8 bytes rather than characters. Give the review
// format, verification metadata and explicit loss warning priority over prose.
func GroundTruth(d Object) Object {
	request := strings.ReplaceAll(protocol.Str(d["originalRequest"]), "\r\n", "\n")
	if request == "" {
		request = "(unavailable in hook payload)"
		if d["requestRecoveryFailed"] == true {
			request = "(unavailable — original request could not be recovered/verified from transcript; do NOT mark Verdict: 通过 without verified requirements, return 证据不足)"
		}
	}
	label := shortPath(protocol.First(d["planArtifactLabel"], "implementation_plan.md"), 160)
	available := reviewBytes - len(reviewIntro+requestLine+reviewFormat)
	meta := metaLines(d, label, min(1350, available*48/100))
	room := available - len(meta)
	truncated := len(request) > room
	if truncated {
		location := "完整上下文/源码"
		if protocol.Str(d["planArtifactLabel"]) != "" {
			location = "获批计划 " + label
		}
		notice := "\n[原始需求已截断，完整条款请直接 read_file 读取" + location + "；未核实尾部条款不得判 通过]"
		request = clip(request, room-len(notice)) + notice
	}
	text := reviewIntro + meta + requestLine + request + reviewFormat
	return Object{"text": text, "truncated": truncated, "bytes": len(text)}
}
