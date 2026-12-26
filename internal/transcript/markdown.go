package transcript

import (
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

// Only planner prose can finish a goal or expose a missing question. Ignore
// examples in quoted blocks, fences, indented blocks and inline code spans.
func prose(text string, last bool) string {
	var lines []string
	var fence string
	raw := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	for i, line := range raw {
		quoted := false
		for {
			m := textutil.RE(`^[ \t]{0,3}>[ \t]?`).FindString(line)
			if m == "" {
				break
			}
			line = line[len(m):]
			quoted = true
		}
		if quoted && !last {
			continue
		}
		if fence != "" {
			end := strings.TrimSpace(line)
			if strings.HasPrefix(end, fence) && strings.Trim(end, fence[:1]) == "" {
				fence = ""
			}
			continue
		}
		if strings.HasPrefix(line, "    ") || strings.HasPrefix(line, "\t") {
			continue
		}
		if m := textutil.RE(`^(?:[ \t]*(?:[-*+]|\d+[.)])[ \t]+)?[ \t]*(\x60{3,}|~{3,})(.*)$`).FindStringSubmatch(line); m != nil && (m[1][0] == '~' || !strings.Contains(m[2], "\x60")) {
			fence = m[1]
			continue
		}
		if !last || i == len(raw)-1 {
			lines = append(lines, line)
		}
	}
	content := strings.Join(lines, "\n")
	if !strings.Contains(content, "\x60") {
		return content
	}
	paragraphs := strings.Split(content, "\n\n")
	for i, s := range paragraphs {
		var out strings.Builder
		for len(s) > 0 {
			start := strings.IndexByte(s, '\x60')
			if start < 0 {
				out.WriteString(s)
				break
			}
			out.WriteString(s[:start])
			s = s[start:]
			n := len(s) - len(strings.TrimLeft(s, "\x60"))
			s = s[n:]
			found := false
			for pos := 0; pos < len(s); {
				j := strings.IndexByte(s[pos:], '\x60')
				if j < 0 {
					break
				}
				pos += j
				k := len(s) - len(strings.TrimLeft(s[pos:], "\x60"))
				if k-pos == n {
					out.WriteByte(' ')
					s = s[k:]
					found = true
					break
				}
				pos = k
			}
			if !found {
				out.WriteString(strings.Repeat("\x60", n))
			}
		}
		paragraphs[i] = out.String()
	}
	return strings.Join(paragraphs, "\n\n")
}

func GoalEnd(s string) string {
	if !strings.Contains(s, "GOAL_") {
		return ""
	}
	clean := prose(s, false)
	reason := ""
	for _, m := range textutil.RE(`<!--\s*GOAL_(COMPLETE|CANCELLED)\s*-->`).FindAllStringSubmatchIndex(clean, -1) {
		if m[0] == 0 || clean[m[0]-1] != '\\' {
			reason = strings.ToLower(clean[m[2]:m[3]])
		}
	}
	return reason
}

const grillBadge = `\[agy-cmd\s*→\s*/grill-me\s*追问\]`

func dangling(s string, grill bool) string {
	s = strings.TrimSpace(s)
	if !textutil.Match(`[:：][*_]*$`, s) {
		return ""
	}
	line := strings.TrimRight(strings.TrimSpace(prose(s, true)), "*_")
	if !textutil.Match(`[:：]$`, line) || textutil.Match(`(?i)(?:\b(?:https?|ftp|file|sidecar|[a-z])|://\S*|\b[a-z]:[\\/]\S*):$`, line) {
		return ""
	}
	cue := textutil.Match(`(?i)问题|拍板|确认|对齐|方向|选项|选择|边界|细节|节点|范围|粒度|力度|偏好|取舍|决策|卡片|选完|敲定|\b(?:questions?|options?|choices?|clarif(?:y|ying|ications?)|confirm(?:ation)?|decide|choose)\b`, line)
	if !cue && textutil.Match(`^[*_]*[\w.+-]+[:：]$`, line) {
		return ""
	}
	if first, _, _ := strings.Cut(s, "\n"); textutil.Match(grillBadge, first) {
		return "badge_colon"
	}
	if grill || textutil.Match(`(?i)/grill-me(?:[^\w-]|$)`, s[strings.LastIndexByte(s, '\n')+1:]) {
		return "grill_colon"
	}
	if cue {
		return "leadin_colon"
	}
	return ""
}
