package audit

import (
	"slices"
	"strings"
)

const (
	caseExpr      = `(?m)(?:^|[;{\n])\s*(?:it|test|specify)(?:\s*\.\s*(?:concurrent|sequential|serial|failing|only|each|for|skipIf|runIf))*\s*\(|(?:^|\n)\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]+\s*\(|(?:^|\n)\s*func\s+Test[A-Za-z0-9_]+\s*\(|#\[\s*test\s*\]|@\s*Test\b|\[\s*(?:Fact|Theory|Test(?:Method)?)\b`
	assertExpr    = `(?m)\bassert(?:\.[A-Za-z_$][\w$]*)?\s*\(|((?:^|[;:])\s*assert\s+)|\bexpect\s*\(|\bassert(?:_[a-z_]+)?!\s*\(|\bassert_[a-z_]+\s*\(|\bself\.assert[A-Z]\w*\s*\(|\b[tb]\.(?:Error|Fatal|Fail)(?:f|Now)?\s*\(|\b(?:require|assert)\.[A-Z]\w*\s*\(|\bAssert\.[A-Z]\w*\s*\(`
	throwsExpr    = `\bassert\.(?:throws|rejects|doesNotThrow|doesNotReject)\s*\(|\.(?:toThrow|toThrowError)\s*\(|\brejects\s*\.\s*toThrow|\bpytest\.raises\s*\(|\bself\.assertRaises(?:Regex)?\s*\(|#\[\s*should_panic\b|\bAssert\.Throws(?:Async)?\b`
	extraExpr     = `\bpytest\.(?:warns|fail)\s*\(|\bself\.(?:fail|assertWarns)\s*\(`
	tautologyExpr = `(?m)\bassert(?:\.ok)?\s*\(\s*(?:true|1)\s*(?:,|\))|\bexpect\s*\(\s*(?:true|1)\s*\)\s*\.\s*(?:toBe|toEqual|toBeTruthy)\s*\(\s*(?:true|1)?\s*\)|(?:^|[;:\n])\s*assert\s+True\b|\bself\.assertTrue\s*\(\s*True\s*\)|\bassert!\s*\(\s*true\s*\)`
	deadExpr      = `\bif\s*\(\s*(?:false|0|null|undefined)\s*\)`
	strongExpr    = `\.(?:deepStrictEqual|deepEqual|strictEqual|equal|notEqual|notStrictEqual|notDeepStrictEqual|match|toEqual|toStrictEqual|toBe|toMatchObject|toContainEqual|toMatch|toHaveBeenCalledWith|toHaveBeenLastCalledWith)\s*\(|\bself\.assert(?:Equal|DictEqual|ListEqual|SequenceEqual|SetEqual|Regex|CountEqual)\s*\(|\b(?:assert_eq|assert_ne)!\s*\(|\b(?:require|assert)\.(?:Equal|Exactly|JSONEq|ElementsMatch)\s*\(|\bAssert\.(?:Equal|StrictEqual|AreEqual)\s*\(`
	weakExpr      = `\.(?:toBeDefined|toBeTruthy|toBeInstanceOf|ok)\s*\(|\bassert\.ok\s*\(|\bassert\s+[^\n;]{1,80}\bis\s+not\s+None\b|\bself\.assert(?:True|IsNotNone|IsInstance)\s*\(|\btypeof\s+[A-Za-z_$][\w$.]*\s*===`
	swallowExpr   = `\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|\bexcept(?:\s+[^:\n]+)?\s*:\s*(?:\r?\n[ \t]+)?pass\b`
	earlyExpr     = `(?m)^[ \t]*return\s*;\s*$`
	falseOpt      = `(?m)(?:^|[{,\s])skip\s*:\s*false\b`
	trueOpt       = `(?m)(?:^|[{,\s])skip\s*:\s*true\b`
)

func count(code, pattern string) int {
	if code == "" {
		return 0
	}
	return len(re(pattern).FindAllStringIndex(code, -1))
}

func assertions(code string) int {
	if code == "" {
		return 0
	}
	n := 0
	for _, m := range re(assertExpr).FindAllStringSubmatchIndex(code, -1) {
		if m[2] >= 0 && m[1] < len(code) && code[m[1]] == '=' {
			continue
		}
		n++
	}
	return n
}

func CountEffectiveAssertions(code string) int {
	return max(0, assertions(code)-count(code, tautologyExpr)) + count(code, throwsExpr) + count(code, extraExpr)
}

func ValidateNewTestConditionalSlice(added, file string, prepend ...bool) bool {
	if strings.TrimSpace(added) == "" || len(prepend) > 0 && prepend[0] && matches(`/\*|\*/|"""|'''`, added) {
		return false
	}
	code := MaskCodeForAudit(added, file)
	if matches(deadExpr, code) || matches(tautologyExpr, code) {
		return false
	}
	info := skips(code, file)
	if len(info.unconditional) > 0 || len(info.conditional) == 0 || CountEffectiveAssertions(code) == 0 {
		return false
	}
	cases := re(caseExpr).FindAllStringIndex(code, -1)
	if len(cases) == 0 {
		return false
	}
	first, last := cases[0][0], cases[len(cases)-1][0]
	if matches(`(?i)\.py$`, file) {
		for _, c := range re(`(?:^|\n)\s*class\s+Test[A-Za-z0-9_]*\b`).FindAllStringIndex(code, -1) {
			last = max(last, c[0])
		}
	}
	// A guarded call before the first new test would belong to an old test.
	// A hanging decorator could disable the next existing declaration.
	for _, hit := range info.hits {
		if hit.kind == "call" && hit.index < first || hit.kind == "decorator" && hit.index > last {
			return false
		}
	}
	return true
}

func normalizedLines(s string) []string {
	return strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
}

func trimBlank(lines []string) []string {
	for len(lines) > 0 && strings.TrimSpace(lines[0]) == "" {
		lines = lines[1:]
	}
	for len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

func closingOnly(lines []string) bool {
	if len(lines) == 0 {
		return false
	}
	for _, line := range lines {
		if !matches(`^\s*[}\]);,]+\s*$`, line) {
			return false
		}
	}
	return true
}

func IsPurelyAdditiveNewTestWithConditionalSkip(before, after, file string) bool {
	b, a := trimBlank(normalizedLines(before)), trimBlank(normalizedLines(after))
	if len(b) == 0 || len(a) <= len(b) {
		return false
	}
	if slices.Equal(b, a[:len(b)]) && ValidateNewTestConditionalSlice(strings.Join(a[len(b):], "\n"), file) {
		return true
	}
	boundary := len(a) - len(b)
	return slices.Equal(b, a[boundary:]) && closingOnly(b) && ValidateNewTestConditionalSlice(strings.Join(a[:boundary], "\n"), file, true)
}
