package command

import (
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

type Finding struct {
	Reason string `json:"reason"`
	Match  string `json:"match,omitempty"`
	Hard   bool   `json:"hard"`
}

func hard(match string) Finding {
	return Finding{Reason: "测试命令包含掩盖失败退出码的伪绿写法（" + match + "）", Match: match, Hard: true}
}

func hardMask(s string, banners bool, depth int) Finding {
	u := unquoteMask(s)
	items, ok := split(s, false)
	if !ok {
		items = []statement{{s, "", 0}}
	}
	if strings.ContainsAny(u, "{}") && textutil.Match(`(?i)\btry\s*\{`, u) {
		for _, m := range textutil.RE(`(?i)\btry\s*\{`).FindAllStringIndex(u, -1) {
			end := blockEnd(u, m[1]-1, '{', '}')
			if end >= 0 && textutil.Match(`(?i)^\s*catch\b`, u[end+1:]) && Verify(s[m[1]:end]) {
				return hard("try { ... } catch")
			}
		}
	}
	checked := false
	for _, it := range items {
		if it.raw == "" {
			continue
		}
		line := unquoteMask(it.raw)
		verify := Verify(it.raw)
		if verify {
			if expr := textutil.RE(printHead).FindString(line); expr != "" {
				r := hard(expr + " 包裹验证命令")
				r.Match = expr
				return r
			}
			if m := textutil.RE(`(?i)\|\|\s*(?:true|:|exit\s+0|echo\b|rem\b|ver\s*>\s*nul\b|Write-Host\b|Write-Output\b)|\|\s*(?:true|:)(?:$|[\s;&])|--passWithNoTests\b|--allow-empty\b|-ErrorAction\s+SilentlyContinue\b`).FindString(line); m != "" {
				return hard(strings.TrimSpace(m))
			}
			if depth < 3 {
				for i := 0; i < len(line); i++ {
					if line[i] != '{' && line[i] != '(' {
						continue
					}
					close := byte('}')
					if line[i] == '(' {
						close = ')'
					}
					end := blockEnd(line, i, line[i], close)
					if end < 0 {
						break
					}
					inner := it.raw[i+1 : end]
					if Verify(inner) {
						if r := hardMask(inner, false, depth+1); r.Hard {
							return r
						}
					}
					i = end
				}
			}
		}
		if checked {
			m := textutil.RE(`(?i)^(?:true|exit\s+0|\$LASTEXITCODE\s*=\s*0|echo|Write-Host|Write-Output)\b`).FindString(line)
			if m != "" && !(banners && textutil.Match(printHead, m)) {
				return hard("; " + m)
			}
			if m := textutil.RE(`(?i)\bexit\s+0\b|\$LASTEXITCODE\s*=\s*0\b`).FindString(line); m != "" {
				return hard(m)
			}
		}
		checked = checked || verify
	}
	return Finding{}
}
func blockEnd(s string, start int, open, close byte) int {
	depth := 0
	for i := start; i < len(s); i++ {
		if s[i] == open {
			depth++
		} else if s[i] == close {
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

// Mask splits active suppression (deny) from an ambiguous return code (never
// count it as a successful verification). Read-only inspection is unaffected.
func Mask(raw string) Finding {
	if strings.TrimSpace(raw) == "" || ReadOnly(raw) {
		return Finding{}
	}
	s := strings.TrimSpace(UnwrapShell(raw))
	if !Verify(s) {
		return Finding{}
	}
	strict := Chain(s, true).OK
	items, ok := split(s, false)
	suffixOK, prefixRisk := false, false
	var suffix string
	if !strict && ok {
		for _, it := range items {
			if !Verify(it.raw) {
				continue
			}
			prefixRisk = textutil.Match(`(?i)\b(?:exit|return|throw|try|catch|trap)\b`, unquoteMask(s[:it.start]))
			suffix = strings.TrimSpace(s[it.start:])
			suffixOK = !prefixRisk && it.start > 0 && Chain(suffix, true).OK
			break
		}
	}
	if hit := hardMask(s, strict || suffixOK, 0); hit.Hard {
		return hit
	}
	if strict {
		return Finding{}
	}
	switch {
	case strings.Contains(unquoteMask(s), "|"):
		return Finding{Reason: "测试命令通过管道或逻辑或掩盖退出码，不能作为有效通过回执"}
	case prefixRisk:
		return Finding{Reason: "测试命令前置语句包含可能提前退出或吞错的控制流，不能作为有效通过回执"}
	case suffixOK:
		return Finding{}
	case strings.ContainsAny(unquoteMask(suffix), ";\r\n") || !ok && strings.ContainsAny(unquoteMask(s), ";\r\n"):
		return Finding{Reason: "测试命令后接分号（;）继续执行，退出码可能被后续命令覆盖"}
	case textutil.Match(`(?is)\btry\s*\{.*\}\s*finally\s*\{`, suffix):
		return Finding{Reason: "PowerShell try/finally 块缺少退出码透传，finally 清理会掩盖失败退出码"}
	}
	return Finding{}
}
func FakeGreen(raw string) bool { return Mask(raw).Reason != "" }

func subset(s string) bool {
	if textutil.Match(`(?i)(?:^|\s)(?:--test-name-pattern|--grep|--filter|--only|--match|-t|-g|-k|-run)(?:=|\s|$)`, s) ||
		textutil.Match(`(?i)(?:^|\s)["']?[^\s"'\x60;&|)]*(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.(?:py|go)|test_[^/\s"'\x60;&|)]+\.py|::\w+)["']?(?:$|[\s;&|)])`, s) ||
		textutil.Match(`(?i)^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:run\s+)?(?:t|test)\s+--\s+\S+`, s) {
		return true
	}
	if textutil.Match(`(?i)^go(?:\.exe)?\s+test\b`, s) {
		return !textutil.Match(`(?:^|\s)\./\.\.\.(?:$|[\s;&|)])`, s)
	}
	if mode, ok := ParsePytest(s); ok {
		return mode.Filtered
	}
	if textutil.Match(`(?i)^cargo(?:\.exe)?\s+test\b`, s) {
		fields := strings.Fields(s)
		for i := 2; i < len(fields); i++ {
			arg := fields[i]
			if arg == "--" || !strings.HasPrefix(arg, "-") || strings.HasPrefix(arg, "--test=") || arg == "--test" {
				return true
			}
			switch arg {
			case "-p", "--package", "--features", "--manifest-path", "--target", "--profile", "--jobs", "-j":
				i++
			}
		}
	}
	if m := textutil.RE(`(?i)^(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+unittest\b`).FindString(s); m != "" {
		rest := strings.TrimSpace(s[len(m):])
		return rest != "" && !textutil.Match(`(?i)^discover\b|^(?:-[a-z]+\s*)+$`, rest)
	}
	return false
}

func Filtered(s string) bool {
	if !Verify(s) {
		return false
	}
	seen := false
	for _, cmd := range Segments(s) {
		if !Verify(cmd) {
			continue
		}
		seen = true
		if !subset(Clean(cmd)) {
			return false
		}
	}
	return seen || subset(Clean(s))
}

func Mutates(s string) bool {
	return textutil.Match(`(?i)\bsed\s+-i\b|\bperl\s+-[a-z]*p[a-z]*i\b|\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Copy-Item|Move-Item|rm|del|cp|mv|tee|truncate|writeFileSync|writeFile|appendFileSync|truncateSync|unlinkSync|rmSync|write_text|write_bytes)\b|\bopen\s*\([^)]*,\s*["'][wa]|(?:^|[^0-9&])>>?\s*[^\s&|;]+`, s)
}
