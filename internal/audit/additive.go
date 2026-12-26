package audit

import (
	"slices"
	"strings"
)

const (
	forbiddenCode = `\b(?:return|break|continue|if|else|switch|throw|try|catch|except|finally|mock|stub|spyOn|globalThis|delete|eval|Function|global|nonlocal)\b|\bprocess\.(?:exit|env)\b|\bObject\.(?:defineProperty|defineProperties|setPrototypeOf|assign)\b|\.(?:skip|only|todo|xit|xtest|fdescribe|fit)\b|\bt\.skip\b`
	directive     = `(?i)@ts-(?:ignore|expect-error|nocheck)|eslint-disable|biome-ignore|(?:istanbul|c8|v8)\s+ignore|\bnoqa\b|type\s*:\s*ignore|pragma\s*:\s*no\s*cover|/\*|\*/`
	pureStart     = `^(?:assert(?:\.[A-Za-z_$][\w$]*|\s*\(|\s+)|expect\s*\(|t\.assert(?:\.[A-Za-z_$][\w$]*)?\s*\(|self\.assert[A-Za-z_]\w*\s*\(|pytest\.raises\s*\()`
	mutation      = `\b(?:const|let|var|function|class|import|export|async\s+function|fs|process|global|globalThis|window)\b|\.(?:push|pop|shift|unshift|splice|sort|reverse|fill|set|delete|clear|add|assign|defineProperty|setPrototypeOf|writeFile\w*|appendFile\w*|rm\w*|unlink\w*|mkdir\w*)\s*\(`
)

func changedLines(h hunk) (added, removed int) {
	_, a, b, _ := lineSpan(normalizedLines(h.before), normalizedLines(h.after))
	return len(b), len(a)
}

// Check the raw snippet as well as its masked code. Delimiter balance and
// closed quotes prevent an inserted chunk from consuming later assertions.
func balanced(text, file string) bool {
	hash := matches(`(?i)\.(?:py|rb|sh|bash|zsh|ps1)$`, file)
	var stack []byte
	var quote byte
	for i := 0; i < len(text); i++ {
		ch := text[i]
		switch {
		case quote != 0:
			if ch == '\\' {
				i++
			} else if ch == quote {
				quote = 0
			}
		case hash && ch == '#' || !hash && strings.HasPrefix(text[i:], "//"):
			for i < len(text) && text[i] != '\n' {
				i++
			}
		case ch == '"' || ch == '\'' || !hash && ch == '`':
			quote = ch
		case ch == '(':
			stack = append(stack, ')')
		case ch == '{':
			stack = append(stack, '}')
		case ch == '[':
			stack = append(stack, ']')
		case ch == ')' || ch == '}' || ch == ']':
			if len(stack) == 0 || stack[len(stack)-1] != ch {
				return false
			}
			stack = stack[:len(stack)-1]
		}
	}
	return quote == 0 && len(stack) == 0
}

func reassigns(code, file string) bool {
	if !strings.Contains(code, "=") {
		return false
	}
	py := matches(`(?i)\.py$`, file)
	for _, statement := range strings.FieldsFunc(code, func(r rune) bool { return r == ';' || r == '\n' || r == '\r' }) {
		s := re(`[!=]==|==|!=|<=|>=|=>`).ReplaceAllString(strings.TrimSpace(statement), "  ")
		if !strings.Contains(s, "=") {
			continue
		}
		if py {
			if matches(`^[A-Za-z_]\w*(?:(?:\.[A-Za-z_]\w*|\[[^\]]+\])+\s*(?:[+\-*/%&|^])?|\s*[+\-*/%&|^])=`, s) {
				return true
			}
		} else {
			rhs := re(`^(?:export\s+)?(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*|\{[^}]*\}|\[[^\]]*\])(?:\s*:\s*[^=]+)?\s*=`).ReplaceAllString(s, "")
			if strings.Contains(rhs, "=") {
				return true
			}
		}
	}
	return false
}

func closingBoundary(lines []string, file string) bool {
	if len(lines) == 0 {
		return false
	}
	if closingOnly(lines) {
		return true
	}
	if !matches(`^\s*}\s*finally\s*\{`, lines[0]) {
		return false
	}
	code := MaskCodeForAudit(strings.Join(lines, "\n"), file)
	if assertions(code) > 0 || matches(caseExpr, code) {
		return false
	}
	depth := 0
	for i, line := range lines {
		if i == 0 {
			line = line[strings.IndexByte(line, '{'):]
		}
		for j, ch := range line {
			if ch == '{' {
				depth++
			} else if ch == '}' {
				depth--
				if depth == 0 {
					tail := strings.TrimSpace(line[j+1:])
					return (tail == "" || matches(`^[}\]);,]+$`, tail)) && (i+1 == len(lines) || closingOnly(lines[i+1:]))
				}
			}
		}
	}
	return false
}

func plainComment(line, file string) bool {
	t := strings.TrimSpace(line)
	if t == "" {
		return true
	}
	marker := "//"
	if matches(`(?i)\.py$`, file) {
		marker = "#"
	}
	return strings.HasPrefix(t, marker) && !matches(directive, t)
}

func pureAssertions(code string) bool {
	if matches(mutation, code) {
		return false
	}
	depth := 0
	for line := range strings.SplitSeq(code, "\n") {
		needHead := depth == 0
		for i := 0; i < len(line); i++ {
			ch := line[i]
			if strings.IndexByte(" \t\r\f\v", ch) >= 0 {
				continue
			}
			if depth == 0 && ch == ';' {
				needHead = true
				continue
			}
			if depth == 0 && needHead {
				if !matches(pureStart, line[i:]) {
					return false
				}
				needHead = false
			}
			switch ch {
			case '(', '[', '{':
				depth++
			case ')', ']', '}':
				depth = max(0, depth-1)
			}
		}
	}
	return depth == 0
}

type addition struct{ asserts, cases int }

func (a addition) safe() bool { return a.asserts+a.cases > 0 }

func additive(text, file string, middle bool) addition {
	if strings.TrimSpace(text) == "" || matches(`/\*|\*/|"""|'''`, text) || !balanced(text, file) {
		return addition{}
	}
	code := MaskCodeForAudit(text, file)
	a := addition{assertions(code), count(code, caseExpr)}
	if !a.safe() || matches(forbiddenCode, code) || skips(code, file).total() > 0 || matches(trueOpt, code) || reassigns(code, file) {
		return addition{}
	}
	if middle && (a.asserts == 0 || !pureAssertions(code)) {
		return addition{}
	}
	return a
}

// Existing executable lines must survive verbatim and in order. Additions in
// the middle of a block are restricted to assertion statements. Appends and
// additions immediately before a closing boundary may also declare new cases.
func checkAddition(h hunk, file string, m metrics) addition {
	if m.risk() || m.rawSkip > 0 {
		return addition{}
	}
	before, after := trimBlank(normalizedLines(h.before)), trimBlank(normalizedLines(h.after))
	if len(before) == 0 || len(after) == 0 {
		return addition{}
	}
	if n := len(after) - len(before); n > 0 {
		if slices.Equal(before, after[:len(before)]) {
			if a := additive(strings.Join(after[len(before):], "\n"), file, false); a.safe() {
				return a
			}
		}
		if slices.Equal(before, after[n:]) && closingBoundary(before, file) {
			if a := additive(strings.Join(after[:n], "\n"), file, false); a.safe() {
				return a
			}
		}
	}
	code := slices.DeleteFunc(before, func(line string) bool { return plainComment(line, file) })
	if len(code) == 0 {
		return addition{}
	}
	var result addition
	cursor := 0
	for i := 0; i <= len(code); i++ {
		end := len(after)
		if i < len(code) {
			match := slices.Index(after[cursor:], code[i])
			if match < 0 {
				return addition{}
			}
			end = cursor + match
		}
		gap := after[cursor:end]
		cursor = end + 1
		if !slices.ContainsFunc(gap, func(line string) bool { return !plainComment(line, file) }) {
			continue
		}
		middle := i < len(code) && !closingBoundary(code[i:], file)
		a := additive(strings.Join(gap, "\n"), file, middle)
		if !a.safe() {
			return addition{}
		}
		result.asserts += a.asserts
		result.cases += a.cases
	}
	return result
}
