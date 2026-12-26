// Package textutil implements the text conventions shared with the host (UTF-16
// lengths, redaction and whitespace) without loading all rules on every hook.
package textutil

import (
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"
)

var patterns sync.Map

// RE memoizes only fixed application patterns. Never pass user input.
func RE(pattern string) *regexp.Regexp {
	if r, ok := patterns.Load(pattern); ok {
		return r.(*regexp.Regexp)
	}
	re, _ := patterns.LoadOrStore(pattern, regexp.MustCompile(pattern))
	return re.(*regexp.Regexp)
}
func Match(pattern, s string) bool { return s != "" && RE(pattern).MatchString(s) }
func Len(s string) int {
	n := 0
	for _, r := range s {
		n++
		if r > 0xffff {
			n++
		}
	}
	return n
}

func Cut(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	for i, r := range s {
		limit--
		if r > 0xffff {
			limit--
		}
		if limit < 0 {
			return s[:i]
		}
	}
	return s
}
func Tail(s string, limit int) string {
	// Walk inward from the right. A non-BMP rune that would straddle
	// the boundary cannot be included, even when its first half fits.
	i := len(s)
	for i > 0 && limit > 0 {
		r, size := utf8.DecodeLastRuneInString(s[:i])
		limit--
		if r > 0xffff {
			if limit == 0 {
				break
			}
			limit--
		}
		i -= size
	}
	return s[i:]
}

func Redact(s string) string {
	if s == "" {
		return ""
	}
	s = RE(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}`).ReplaceAllString(s, "Bearer [REDACTED]")
	s = RE(`\b(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b|\bAIza[0-9A-Za-z_-]{20,}\b`).ReplaceAllString(s, "[REDACTED]")
	return RE(`(?i)((?:api[_-]?key|token|secret|password|passwd)\s*[=:]\s*)(?:["'][^"']+["']|\S+)`).ReplaceAllString(s, "$1[REDACTED]")
}
func Snippet(s string, limit int) string {
	s = strings.Join(strings.Fields(strings.ReplaceAll(Redact(s), "\x60", " ")), " ")
	if Len(s) <= limit {
		return s
	}
	return strings.TrimRight(Cut(s, max(8, limit-1)), " ") + "…"
}
