package audit

import (
	"path/filepath"
	"sort"
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

const (
	throwStub = iota
	raiseStub
	rustStub
	panicStub
	emptyStub
	stubKinds
)

var stubNames = [stubKinds]struct{ id, label string }{
	{"throw_not_implemented", "throw not-implemented/TODO stub"},
	{"raise_not_implemented", "raise NotImplementedError"},
	{"rust_todo_macro", "todo!()/unimplemented!()"},
	{"go_panic_stub", `panic("not implemented")`},
	{"empty_todo_body", "empty TODO function body"},
}

func stubHit(kind, count int, removedFromBaseline bool) Object {
	details := stubNames[kind]
	if removedFromBaseline {
		details.label = details.id
	}
	return Object{"id": details.id, "label": details.label, "count": count}
}

type stubCount struct {
	counts [stubKinds]int
	todos  int
}

func (s stubCount) hits() []Object {
	result := []Object{}
	for kind, n := range s.counts {
		if n > 0 {
			result = append(result, stubHit(kind, n, false))
		}
	}
	return result
}

func literalArg(text string) string {
	text = strings.TrimLeft(text, " \t\r\n")
	if len(text) == 0 || strings.IndexByte("'\x60\"", text[0]) < 0 {
		return ""
	}
	quote := text[0]
	var arg strings.Builder
	for i := 1; i < len(text); i++ {
		ch := text[i]
		if ch == '\n' || ch == '\r' {
			return ""
		}
		if ch == quote {
			return arg.String()
		}
		if ch == '\\' && quote != '`' {
			i++
			if i >= len(text) {
				return ""
			}
			ch = text[i]
		}
		arg.WriteByte(ch)
	}
	return ""
}

// Split Python source once and locate candidate lines by their byte offsets.
type pythonSource struct {
	lines  []string
	starts []int
}

func sourceLines(text string) pythonSource {
	lines := strings.Split(text, "\n")
	starts := make([]int, len(lines))
	for i := 1; i < len(lines); i++ {
		starts[i] = starts[i-1] + len(lines[i-1]) + 1
	}
	return pythonSource{lines, starts}
}

func (src pythonSource) abstract(offset int) bool {
	at := sort.Search(len(src.starts), func(i int) bool { return src.starts[i] > offset }) - 1
	if at < 1 {
		return false
	}
	level := indent(src.lines[at])
	for i := at - 1; i >= 0 && level > 0; i-- {
		raw := src.lines[i]
		t := strings.TrimSpace(raw)
		if t == "" || t[0] == '#' || indent(raw) >= level {
			continue
		}
		if matches(`^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(`, t) {
			return src.decorated(i, indent(raw)) || src.abstractClass(i, indent(raw))
		}
		if matches(`^class\s+`, t) {
			return false
		}
		// Closing signature lines share the function header's indentation.
		if strings.IndexByte(")]}", t[0]) < 0 {
			level = indent(raw)
		}
	}
	return false
}

func (src pythonSource) decorated(def, level int) bool {
	depth := 0
	for i := def - 1; i >= 0; i-- {
		t := strings.TrimSpace(src.lines[i])
		if t == "" || t[0] == '#' {
			continue
		}
		n := indent(src.lines[i])
		if depth > 0 || !(n == level && t[0] == '@') {
			if depth == 0 && (n < level || !strings.HasSuffix(t, ")")) {
				break
			}
			for j := len(t) - 1; j >= 0; j-- {
				if t[j] == ')' {
					depth++
				} else if t[j] == '(' {
					depth = max(0, depth-1)
				}
			}
			if depth > 0 {
				continue
			}
			if n != level || t[0] != '@' {
				break
			}
		}
		if matches(`^@(?:(?:abc\.)?abstractmethod|(?:typing\.)?overload)\b`, t) {
			return true
		}
	}
	return false
}

func (src pythonSource) abstractClass(def, level int) bool {
	if level == 0 {
		return false
	}
	for i := def - 1; i >= 0; i-- {
		t := strings.TrimSpace(src.lines[i])
		n := indent(src.lines[i])
		if t == "" || t[0] == '#' || n >= level {
			continue
		}
		if matches(`^class\s+[A-Za-z_]\w*`, t) {
			end := i
			for end < def-1 && !strings.Contains(src.lines[end], ":") {
				end++
			}
			header := strings.TrimSpace(strings.Join(src.lines[i:end+1], " "))
			m := re(`^class\s+[A-Za-z_]\w*\s*\(([^)]*)\)\s*:`).FindStringSubmatch(header)
			return m != nil && matches(`\b(?:ABC|ABCMeta|Protocol)\b`, m[1])
		}
		if n == 0 {
			break
		}
	}
	return false
}

func emptyTODO(text, file string) bool {
	found := false
	maskAligned(text, file, func(c string) {
		if matches(`(?i)TODO|FIXME|暂未实现|待实现|placeholder|stub`, c) {
			found = true
		}
	})
	return found
}

// Match only executable tokens. Literal messages are inspected in the raw
// source at aligned call offsets, never by searching comments or UI strings.
func countStubs(text, file string) stubCount {
	var result stubCount
	ext := strings.ToLower(filepath.Ext(cleanPath(file)))
	if text == "" || ext == ".pyi" {
		return result
	}
	code := maskAligned(text, file, func(comment string) {
		if matches(`(?i)\b(?:TODO|FIXME|XXX|HACK)\b|待实现|暂未实现|占位实现|stub\s+only|先简单返回`, comment) {
			result.todos++
		}
	})
	for _, m := range re(`\bthrow\s+new\s+((?:[A-Za-z_$][\w$]*)?Error)\s*\(`).FindAllStringSubmatchIndex(code, -1) {
		if code[m[2]:m[3]] == "NotImplementedError" || matches(`(?i)not\s+implemented|unimplemented|todo|stub|placeholder|暂未实现|待实现`, literalArg(text[m[1]:])) {
			result.counts[throwStub]++
		}
	}
	var py pythonSource
	if ext == ".py" {
		py = sourceLines(text)
	}
	for _, m := range re(`\braise\s+NotImplementedError\b`).FindAllStringIndex(code, -1) {
		if ext != ".py" || !py.abstract(m[0]) {
			result.counts[raiseStub]++
		}
	}
	result.counts[rustStub] = count(code, `\b(?:todo|unimplemented)!\s*\(`)
	for _, m := range re(`\bpanic\s*\(`).FindAllStringIndex(code, -1) {
		if matches(`(?i)not\s+implemented|unimplemented|todo|stub`, literalArg(text[m[1]:])) {
			result.counts[panicStub]++
		}
	}
	if ext == ".py" {
		for _, m := range re(`(?m):\s*\r?\n(?:[ \t]*\r?\n)*[ \t]+(?:pass|\.\.\.)\s*$`).FindAllStringIndex(code, -1) {
			if py.abstract(m[1] - 1) {
				continue
			}
			end := m[1]
			for end < len(text) && text[end] != '\n' {
				end++
			}
			if emptyTODO(text[m[0]:end], file) {
				result.counts[emptyStub]++
			}
		}
	} else if !p.OneOf(ext, ".rb", ".ex", ".exs", ".sh", ".ps1") {
		for _, m := range re(`\)\s*\{\s*\}`).FindAllStringIndex(code, -1) {
			start := m[0] + strings.IndexByte(text[m[0]:m[1]], '{') + 1
			if emptyTODO(text[start:m[1]-1], file) {
				result.counts[emptyStub]++
			}
		}
	}
	return result
}

func CountExecStubsInText(text, file string) []Object { return countStubs(text, file).hits() }
