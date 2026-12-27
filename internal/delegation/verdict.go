package delegation

import (
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	none    = `(?i)^(?:none|无|暂无|n/a|null|0|无阻断|无遗漏|无缺口|—|-)$`
	section = `(?i)^[ \t]*(?:#{1,6}\s*|[-*•]\s*)?(?:\*\*)?(Verdict|(?:Plan|Requirement)\s+Reconciliation|Blocking|Missing\s+Evidence|Assumptions & Edge Cases|Summary)(?:\*\*)?\s*(?:[:：]\s*(.*))?$`
	omitted = `(?i)(?:[:：|—–-]\s*(?:遗漏|偏离原方案|偏离|未实现|(?:missing|omitted|deviated)\b)|(?:^|[\s(（[【,:：|—–-])(?:遗漏|偏离原方案|未实现)(?:$|[\s)）\]】,。.;；(（]))`
)

func plain(s string) string { return strings.TrimSpace(textutil.RE(`[*\x60]`).ReplaceAllString(s, "")) }

func finding(rows []string) string {
	for _, line := range rows {
		clean := strings.TrimSpace(strings.TrimRight(strings.TrimLeft(line, "-*•0123456789.) \t\x60"), "*\x60"))
		if clean != "" && !textutil.Match(none, clean) && !textutil.Match(`(?i)^(?:none|无)\s*(?:[（(].*[)）])?$`, clean) {
			return line
		}
	}
	return ""
}
func omission(rows []string) string {
	for _, line := range rows {
		s := plain(line)
		if !textutil.Match(none, s) && !textutil.Match(`已实现\s*[|/]\s*遗漏|无遗漏|0\s*遗漏|无偏离|未发现遗漏`, s) && textutil.Match(omitted, s) {
			return s
		}
	}
	return ""
}
func decision(raw string) string {
	switch {
	case textutil.Match(`(?i)需修复|需修订|不通过|未能?通过|fail(?:ed)?|fix_required|changes?\s+requested|rejected|\bnot\s+(?:pass(?:ed)?|approved|ok)\b`, raw):
		return "fix_required"
	case textutil.Match(`(?i)证据不足|insufficient(?:_|\s+)evidence|inconclusive|unverified|\b(?:conditional|partial|pending|in progress|not yet|so far|checking)\b|有条件|部分通过|未完成|暂未`, raw):
		return "insufficient_evidence"
	case textutil.Match(`(?i)(?:^|[\s\p{P}])通过(?:[\s\p{P}]|$)|\b(?:pass(?:ed)?|approved|ok)\b`, raw):
		return "pass"
	}
	return "unknown"
}

// A verdict is valid only in a labeled review. An explicit blocker or missing
// evidence wins over an optimistic headline.
func Verdict(reply string) Object {
	parts := map[string][]string{}
	current := ""
	for line := range strings.SplitSeq(reply, "\n") {
		if m := textutil.RE(section).FindStringSubmatch(line); m != nil {
			current = strings.ToLower(strings.Fields(m[1])[0])
			if current == "requirement" {
				current = "plan"
			}
			line = m[2]
		}
		if current == "" {
			continue
		}
		if clean := strings.TrimSpace(line); clean != "" {
			parts[current] = append(parts[current], clean)
		} else if len(parts[current]) > 0 && (current == "verdict" || current == "blocking" || current == "missing") {
			current = ""
		}
	}
	raw := ""
	if v := parts["verdict"]; len(v) > 0 {
		raw = plain(v[0])
	}
	status := decision(raw)
	missing, block, gap := omission(parts["plan"]), finding(parts["blocking"]), finding(parts["missing"])
	good := status == "pass"
	if good || status == "unknown" {
		if missing != "" || block != "" {
			status = "fix_required"
		} else if gap != "" {
			status = "insufficient_evidence"
		}
	}
	if raw == "" && strings.TrimSpace(reply) != "" {
		raw = status
	}
	notes := []string{}
	if missing != "" {
		notes = append(notes, "遗漏/偏离："+missing)
	}
	if block != "" {
		notes = append(notes, "阻断项："+block)
	}
	if len(notes) == 0 && gap != "" {
		notes = append(notes, "缺测证据："+gap)
	}
	return Object{"status": status, "verdictRaw": raw, "hasOmission": missing != "", "hasBlocking": block != "", "hasMissingEvidence": gap != "", "contradictoryPass": good && status != "pass", "summary": textutil.Snippet(strings.Join(notes, "；"), 180)}
}
