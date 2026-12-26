package audit

import (
	"path/filepath"
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

type conditionalSkip struct {
	token, kind string
	index       int
}

type skipInfo struct {
	unconditional, conditional []string
	hits                       []conditionalSkip
}

func (s *skipInfo) add(token string) { s.unconditional = append(s.unconditional, token) }
func (s *skipInfo) guard(token, kind string, index int) {
	s.conditional = append(s.conditional, token)
	s.hits = append(s.hits, conditionalSkip{token, kind, index})
}
func (s skipInfo) total() int { return len(s.unconditional) + len(s.conditional) }

func (s *skipInfo) js(code string) {
	const method = `\b(it|test|describe|suite|context|specify)(?:\s*\.\s*(?:concurrent|sequential|serial|failing|only))*\s*\.\s*`
	for _, m := range re(method+`(skip|todo|fixme)\s*(?:\(|\.\s*(?:each|for)\b)`).FindAllStringSubmatch(code, -1) {
		s.add(m[1] + "." + m[2])
	}
	for _, m := range re(method+`skipIf\s*\(`).FindAllStringSubmatchIndex(code, -1) {
		token := code[m[2]:m[3]] + ".skipIf"
		cond := conditionArgument(balancedArgs(code, m[1]-1), false)
		switch constCondition(cond, "js", false) {
		case always:
			s.add(token + "(true)")
		case runtimeCondition:
			s.guard(token, "decl", m[0])
		}
	}
	for _, m := range re(`\b(xit|xtest|xdescribe|xcontext|xspecify)\s*\(`).FindAllStringSubmatch(code, -1) {
		s.add(m[1])
	}
	if strings.Contains(code, "skip") && strings.Contains(code, "true") {
		const opt = `\b(?:test|it|describe|suite)(?:\s*\.\s*(?:only|concurrent|sequential|serial))?\s*\(\s*(?:([^;{}()]*?),\s*)?\{([^;{}]*?)\bskip\s*:\s*true\b`
		for _, m := range re(opt).FindAllStringSubmatch(code, -1) {
			if textutil.Len(m[1]) <= 240 && textutil.Len(m[2]) <= 240 {
				s.add("{ skip: true }")
			}
		}
	}
}

func (s *skipInfo) py(code string) {
	for _, m := range re(`@\s*pytest\.mark\.(skip|xfail)\b`).FindAllStringSubmatch(code, -1) {
		s.add("@pytest.mark." + m[1])
	}
	for _, expr := range []string{`@\s*pytest\.mark\.skipif\b`, `@\s*unittest\.skip(If|Unless)?\b`} {
		for _, m := range re(expr).FindAllStringSubmatchIndex(code, -1) {
			token := "@pytest.mark.skipif"
			invert := false
			if len(m) > 2 {
				if m[2] < 0 {
					s.add("@unittest.skip")
					continue
				}
				token = "@unittest.skip" + code[m[2]:m[3]]
				invert = code[m[2]:m[3]] == "Unless"
			}
			cond := ""
			if open := re(`^\s*\(`).FindStringIndex(code[m[1]:]); open != nil {
				cond = conditionArgument(balancedArgs(code, m[1]+open[1]-1), true)
			}
			switch constCondition(cond, "py", invert) {
			case always:
				if invert {
					s.add(token + "(False)")
				} else {
					s.add(token + "(True)")
				}
			case runtimeCondition:
				s.guard(token, "decorator", m[0])
			}
		}
	}
}

func (s *skipInfo) calls(code, lang, pattern string) {
	cursor := guardCursor{code: code, lang: lang}
	for _, m := range re(pattern).FindAllStringSubmatchIndex(code, -1) {
		token := code[m[2]:m[3]]
		if cursor.guarded(m[0]) {
			s.guard("if→"+token, "call", m[0])
		} else {
			s.add(token)
		}
	}
}

func skips(code, file string) skipInfo {
	result := skipInfo{unconditional: []string{}, conditional: []string{}}
	if code == "" {
		return result
	}
	ext := strings.ToLower(filepath.Ext(cleanPath(file)))
	js := ext == "" || matches(jsExt, ext)
	if js || p.OneOf(ext, ".rb", ".dart", ".ex", ".exs") {
		result.js(code)
	}
	if js {
		result.calls(code, "js", `\b(t\.skip)\s*\(`)
	}
	if ext == "" || ext == ".py" {
		result.py(code)
		result.calls(code, "py", `\b(pytest\.skip|self\.skipTest)\s*\(`)
	}
	if ext == "" || ext == ".go" {
		result.calls(code, "go", `\b([tb]\.Skip(?:f|Now)?)\s*\(`)
	}
	if ext == "" || ext == ".rs" {
		for range re(`#\[\s*ignore\b`).FindAllStringIndex(code, -1) {
			result.add("#[ignore]")
		}
	}
	if p.OneOf(ext, "", ".java", ".kt") {
		for _, m := range re(`@(Disabled|Ignore)\b`).FindAllString(code, -1) {
			result.add(m)
		}
	}
	if ext == "" || ext == ".cs" {
		for _, m := range re(`\[\s*(Ignore\b|Fact\s*\(\s*Skip\s*=)`).FindAllStringSubmatch(code, -1) {
			if strings.HasPrefix(m[1], "Fact") {
				result.add("[Fact(Skip=...)]")
			} else {
				result.add("[Ignore]")
			}
		}
	}
	return result
}

func AnalyzeSkipMarkers(masked, file string) Object {
	s := skips(masked, file)
	hits := make([]Object, 0, len(s.hits))
	last, pos := 0, 0
	for _, m := range s.hits {
		if m.index < last {
			last, pos = 0, 0
		}
		pos += textutil.Len(masked[last:m.index])
		last = m.index
		hits = append(hits, Object{"token": m.token, "kind": m.kind, "index": pos})
	}
	return Object{"unconditionalCount": len(s.unconditional), "conditionalCount": len(s.conditional), "totalCount": s.total(), "unconditionalTokens": s.unconditional, "conditionalTokens": s.conditional, "conditionalMatches": hits}
}

func ComputeSkipTokenDeltas(before, after any, limit ...int) []Object {
	return tokenDeltas(asStrings(before), asStrings(after), limit...)
}

func tokenDeltas(before, after []string, limit ...int) []Object {
	counts := make(map[string]int)
	for _, t := range before {
		counts[t]--
	}
	for _, t := range after {
		counts[t]++
	}
	remaining := len(after)
	if len(limit) > 0 {
		remaining = limit[0]
	}
	deltas := []Object{}
	for _, t := range after {
		if remaining <= 0 {
			break
		}
		if n := min(remaining, counts[t]); n > 0 {
			deltas = append(deltas, Object{"token": t, "count": n})
			remaining -= n
			delete(counts, t)
		}
	}
	return deltas
}
