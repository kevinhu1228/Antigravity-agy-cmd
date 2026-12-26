package settings

import (
	"regexp"
	"strconv"
	"strings"
	"sync"
)

type retryRules struct{ global, off, infinite, countZH, countEN *regexp.Regexp }

// Hooks with no retry prose (especially PreToolUse and PostToolUse) never
// compile prompt regular expressions.
var rules = sync.OnceValue(func() retryRules {
	return retryRules{
		global:   regexp.MustCompile(`(?i)把\s*(?:cmd|agy[-_]?cmd)?\s*(?:自动)?重试(?:次数|模式|档位)?\s*(?:改成|设为|调成|调到|设置为)|修改\s*(?:自动)?重试配置`),
		off:      regexp.MustCompile(`(?i)不(?:用|要|需|必)?(?:自动)?重试|别(?:自动)?重试|禁止(?:自动)?重试|取消(?:自动)?重试|(?:自动)?重试\s*0\s*次|\b(?:no\s+(?:auto[- ]?)?retr(?:y|ies)|do\s+not\s+retry|don'?t\s+retry|zero\s+retries)\b`),
		infinite: regexp.MustCompile(`(?i)一直(?:自动)?重试|无限(?:次)?(?:自动)?重试|不停(?:地)?(?:自动)?重试|无上限(?:自动)?重试|重试到(?:全部|所有)?(?:测试|单测|构建|编译)?(?:通过|全绿|修好|成功)(?:为止)?|\b(?:retry\s+(?:infinitely|forever|indefinitely|until\s+(?:green|all\s+pass|passing))|infinite\s+retries)\b`),
		countZH:  regexp.MustCompile(`(?:(?:最多|至多|自动|连续|上限)\s*重试|重试(?:\s*(?:上限|次数))?(?:\s*(?:为|设为|最多|至多))?)\s*([0-9]{1,3}|[零一二两三四五六七八九十]{1,3})\s*次`),
		countEN:  regexp.MustCompile(`(?i)\b(?:auto[- ]?)?retry\s+(?:up\s+to\s+|at\s+most\s+|max\s+)?([0-9]{1,3})\s+times?\b`),
	}
})

func retryCount(value string) int {
	if n, err := strconv.Atoi(value); err == nil {
		return n
	}
	digit := func(s string) int {
		switch s {
		case "零":
			return 0
		case "一":
			return 1
		case "二", "两":
			return 2
		case "三":
			return 3
		case "四":
			return 4
		case "五":
			return 5
		case "六":
			return 6
		case "七":
			return 7
		case "八":
			return 8
		case "九":
			return 9
		}
		return -1
	}
	a, b, ok := strings.Cut(value, "十")
	if !ok {
		return digit(a)
	}
	x, y := 1, 0
	if a != "" {
		x = digit(a)
	}
	if b != "" {
		y = digit(b)
	}
	if x < 0 || y < 0 {
		return -1
	}
	return 10*x + y
}

// ParseRetryOverride distinguishes user instructions for this turn from
// persistent configuration requests. An explicit stop takes precedence.
func ParseRetryOverride(prose string) map[string]any {
	if !strings.Contains(prose, "重试") && !strings.Contains(strings.ToLower(prose), "retr") {
		return nil
	}
	r := rules()
	if r.global.MatchString(prose) {
		return nil
	}
	if r.off.MatchString(prose) {
		return map[string]any{"mode": "off", "max": 0}
	}
	if r.infinite.MatchString(prose) {
		return map[string]any{"mode": "infinite", "max": nil}
	}
	for _, pattern := range []*regexp.Regexp{r.countZH, r.countEN} {
		if m := pattern.FindStringSubmatch(prose); m != nil {
			if n := retryCount(m[1]); n == 0 {
				return map[string]any{"mode": "off", "max": 0}
			} else if n > 0 {
				return map[string]any{"mode": "count", "max": min(n, MaxRetryMax)}
			}
		}
	}
	return nil
}
