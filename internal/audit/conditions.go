package audit

import (
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// Conditions are read from masked code. The classifier recognizes only
// literal booleans and a small bounded set of unary operations.
type condition uint8

const (
	runtimeCondition condition = iota
	always
	inert
)

func balancedArgs(s string, open int) string {
	if open < 0 || open >= len(s) || s[open] != '(' {
		return ""
	}
	depth := 0
	for i := open; i < min(len(s), open+512); i++ {
		switch s[i] {
		case '(', '[', '{':
			depth++
		case ')', ']', '}':
			depth--
			if depth == 0 {
				if s[i] == ')' {
					return s[open+1 : i]
				}
				return ""
			}
		}
	}
	return ""
}

func conditionArgument(args string, kw bool) string {
	depth, start := 0, 0
	first := ""
	for i := 0; i <= len(args); i++ {
		if i == len(args) || args[i] == ',' && depth == 0 {
			part := strings.TrimSpace(args[start:i])
			if !kw {
				return part
			}
			if m := re(`(?s)^condition\s*=\s*(.+)$`).FindStringSubmatch(part); m != nil {
				return strings.TrimSpace(m[1])
			}
			if start == 0 && !matches(`^[A-Za-z_]\w*\s*=(?:$|[^=])`, part) {
				first = part
			}
			start = i + 1
			continue
		}
		switch args[i] {
		case '(', '[', '{':
			depth++
		case ')', ']', '}':
			depth = max(0, depth-1)
		}
	}
	return first
}

func constCondition(s, lang string, invert bool) condition {
	for depth := 0; depth <= 8; depth++ {
		s = strings.TrimSpace(s)
		for len(s) > 1 && s[0] == '(' && s[len(s)-1] == ')' && len(balancedArgs(s, 0)) == len(s)-2 {
			s = strings.TrimSpace(s[1 : len(s)-1])
		}
		if s == "" {
			return runtimeCondition
		}
		if lang == "py" && matches(`^not[\s(]`, s) {
			s, invert = s[3:], !invert
			continue
		}
		if lang != "py" && s[0] == '!' && !strings.HasPrefix(s, "!=") {
			s, invert = s[1:], !invert
			continue
		}
		var yes, no bool
		switch lang {
		case "py":
			yes = p.OneOf(s, "True", "1")
			no = p.OneOf(s, "False", "0", "None", `""`, "''")
		case "go":
			yes = s == "true"
			no = s == "false"
		default:
			yes = p.OneOf(s, "true", "1") || matches(`^(?:"\s+"|'\s+'|\x60\s+\x60)$`, s)
			no = p.OneOf(s, "false", "0", "null", "undefined", `""`, "''", "\x60\x60")
		}
		if !yes && !no {
			return runtimeCondition
		}
		if yes != invert {
			return always
		}
		return inert
	}
	return runtimeCondition
}

func indent(line string) int {
	n := 0
	for _, c := range line {
		switch c {
		case ' ':
			n++
		case '\t':
			n += 4
		default:
			return n
		}
	}
	return n
}

func optionalDependency(spec string) bool {
	spec = re(`\s+as\s+[A-Za-z_]\w*\s*$`).ReplaceAllString(strings.TrimSpace(spec), "")
	if len(spec) > 1 && spec[0] == '(' && spec[len(spec)-1] == ')' {
		spec = spec[1 : len(spec)-1]
	}
	found := false
	for name := range strings.SplitSeq(spec, ",") {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		if !p.OneOf(name, "ImportError", "ModuleNotFoundError", "FileNotFoundError") {
			return false
		}
		found = true
	}
	return found
}

func pyGuard(line string) (bool, bool) {
	if m := re(`^(?:if|elif)\s+(.+?)\s*:\s*$`).FindStringSubmatch(line); m != nil {
		return constCondition(m[1], "py", false) == runtimeCondition, true
	}
	if m := re(`^except(?:\s+([^:]+))?\s*:\s*$`).FindStringSubmatch(line); m != nil {
		return optionalDependency(m[1]), true
	}
	return false, false
}

func pyMultiline(lines []string, i int, s string) (bool, bool) {
	if !strings.HasSuffix(s, ":") {
		if !matches(`^(?:if|elif)\s+.+`, s) {
			return false, false
		}
		for j := i + 1; j < len(lines) && j <= i+12; j++ {
			t := strings.TrimSpace(lines[j])
			if t == "" {
				continue
			}
			s += " " + t
			if strings.HasSuffix(t, ":") {
				return pyGuard(s)
			}
		}
	} else if !matches(`^(?:else|try|finally|except|with|for|while|match|case)\b`, s) {
		for j := i - 1; j >= 0 && j >= i-12; j-- {
			t := strings.TrimSpace(lines[j])
			if t == "" {
				continue
			}
			s = t + " " + s
			if matches(`^(?:if|elif)\s+`, s) {
				return pyGuard(s)
			}
			if matches(`^(?:async\s+)?def\s+|^class\s+|^(?:except|try|for|while|with)\b`, t) {
				break
			}
		}
	}
	return false, false
}

func pythonGuarded(lines []string, before string) bool {
	if ok, known := pyGuard(strings.TrimSpace(before)); known {
		return ok
	}
	level := indent(before)
	for i := len(lines) - 1; i >= 0 && level > 0; i-- {
		s := strings.TrimSpace(lines[i])
		n := indent(lines[i])
		if s == "" || n >= level {
			continue
		}
		level = n
		if matches(`^(?:async\s+)?def\s+|^class\s+`, s) {
			return false
		}
		if ok, known := pyGuard(s); known {
			return ok
		}
		if ok, known := pyMultiline(lines, i, s); known {
			return ok
		}
		if matches(`^else\s*:$`, s) {
			for j := i - 1; j >= 0; j-- {
				t := strings.TrimSpace(lines[j])
				if t == "" {
					continue
				}
				up := indent(lines[j])
				if up < n {
					break
				}
				if up == n {
					if matches(`^(?:if|elif)\s+.*:$`, t) {
						ok, _ := pyGuard(t)
						return ok
					}
					if matches(`^(?:try|for|while)\b`, t) {
						return false
					}
				}
			}
			return false
		}
	}
	return false
}

func jsIf(prefix string) (string, bool) {
	if !strings.HasSuffix(prefix, ")") {
		return "", false
	}
	depth := 0
	for i := len(prefix) - 1; i >= 0; i-- {
		switch prefix[i] {
		case ')':
			depth++
		case '(':
			depth--
			if depth == 0 {
				return prefix[i+1 : len(prefix)-1], matches(`\bif\s*$`, prefix[:i])
			}
		}
	}
	return "", false
}

func braceCondition(before, lang string) bool {
	head := strings.TrimRight(before[max(0, len(before)-260):], " \r\n\t")
	if matches(`\belse$`, head) {
		prefix := strings.TrimSpace(re(`\belse\s*$`).ReplaceAllString(before, ""))
		if !strings.HasSuffix(prefix, "}") {
			return false
		}
		depth := 0
		start := -1
		for i := len(prefix) - 1; i >= 0; i-- {
			if prefix[i] == '}' {
				depth++
			} else if prefix[i] == '{' {
				depth--
				if depth == 0 {
					start = i
					break
				}
			}
		}
		if start < 0 {
			return false
		}
		head = strings.TrimRight(prefix[max(0, start-260):start], " \r\n\t")
	}
	if lang == "go" {
		m := re(`(?s)(?:^|[;{\n])\s*if\s+(.+?)\s*$`).FindStringSubmatch(head)
		return m != nil && constCondition(m[1], lang, false) == runtimeCondition
	}
	expr, ok := jsIf(head)
	return ok && constCondition(expr, lang, false) == runtimeCondition
}

// Calls arrive in source order, so the current line and containing block
// are found in one pass even on files with many skip calls.
type guardCursor struct {
	code, lang   string
	offset, line int
	lines        []string
	braces       []int
}

func (g *guardCursor) guarded(at int) bool {
	for ; g.offset < at; g.offset++ {
		switch g.code[g.offset] {
		case '\n':
			if g.lang == "py" {
				g.lines = append(g.lines, g.code[g.line:g.offset])
			}
			g.line = g.offset + 1
		case '{':
			g.braces = append(g.braces, g.offset)
		case '}':
			if len(g.braces) > 0 {
				g.braces = g.braces[:len(g.braces)-1]
			}
		}
	}
	before := g.code[g.line:at]
	if g.lang == "py" {
		return pythonGuarded(g.lines, before)
	}
	if g.lang == "js" {
		if expr, ok := jsIf(strings.TrimRight(before, " \t\r")); ok {
			return constCondition(expr, "js", false) == runtimeCondition
		}
	}
	return len(g.braces) > 0 && braceCondition(g.code[:g.braces[len(g.braces)-1]], g.lang)
}
