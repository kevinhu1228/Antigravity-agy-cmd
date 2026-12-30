package settings

import (
	"cmp"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

type retryRules struct{ global, override *regexp.Regexp }

// Hooks with no retry prose (especially PreToolUse and PostToolUse) never
// compile prompt regular expressions.
var rules = sync.OnceValue(func() retryRules {
	const negative = `(?:(?:不(?:用|要|需|必)?|别|禁止|取消)\s*(?:再\s*)?|\b(?:no|do\s+not|don['’]?t)\s+)`
	const infinite = `一直(?:自动)?重试|无限(?:次)?(?:自动)?重试|不停(?:地)?(?:自动)?重试|无上限(?:自动)?重试|重试到(?:全部|所有)?(?:测试|单测|构建|编译)?(?:通过|全绿|修好|成功)(?:为止)?|\b(?:retry\s+(?:infinitely|forever|indefinitely|until\s+(?:green|all\s+pass|passing))|infinite\s+retries)\b`
	const off = negative + `(?:(?:自动)?重试|(?:auto[- ]?)?retr(?:y|ies)\b)|\bzero\s+retries\b`
	const countZH = `(?:(?:最多|至多|自动|连续|上限)\s*重试|重试(?:\s*(?:上限|次数))?(?:\s*(?:为|设为|最多|至多))?)\s*([0-9]{1,3}|[零一二两三四五六七八九十]{1,3})\s*次`
	const countEN = `\b(?:auto[- ]?)?retry\s+(?:up\s+to\s+|at\s+most\s+|max\s+)?([0-9]{1,3})\s+times?\b`
	// Match the full "do not retry forever" before its shorter "do not retry" prefix.
	return retryRules{
		global:   regexp.MustCompile(`(?i)把\s*(?:cmd|agy[-_]?cmd)?\s*(?:自动)?重试(?:次数|模式|档位)?\s*(?:改成|设为|调成|调到|设置为)|修改\s*(?:自动)?重试配置`),
		override: regexp.MustCompile(`(?i)(` + negative + `)?(` + infinite + `)|` + off + `|` + countZH + `|` + countEN),
	}
})

var retryDigits = map[string]int{
	"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
	"五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
}

func retryCount(value string) int {
	if n, err := strconv.Atoi(value); err == nil {
		return n
	}
	tens, units, hasTen := strings.Cut(value, "十")
	if !hasTen {
		tens, units = "零", value
	} else {
		tens, units = cmp.Or(tens, "一"), cmp.Or(units, "零")
	}
	x, tensOK := retryDigits[tens]
	y, unitsOK := retryDigits[units]
	if !tensOK || !unitsOK {
		return -1
	}
	return 10*x + y
}

// Match a standalone instruction before comma splitting. Splitting first
// would turn "If tests pass, stop retrying" into an immediate stop.
var pause = sync.OnceValue(func() *regexp.Regexp {
	const zh = `(?:[这本]轮)?请?先?(?:停下来|(?:暂停|停[止下]?)(?:一下|(?:自动)?重试)?)吧?`
	const polite = `(?:please\s+)?`
	const en = polite + `(?:stop|pause)(?:\s+(?:here|(?:auto(?:matic)?[- ]?)?retr(?:y|ies|ying)))?`
	const cmd = `\s*(?:` + zh + `|` + en + `)`
	const leading = `^` + cmd + `(?:\s*$|[。！!;；\n]|\.(?:\s|$)|[,，]\s*(?:请?等我|` + polite + `wait\b))`
	const closing = `(?:[。！!]|\.\s)` + cmd + `[。.!！\s]*$`
	return regexp.MustCompile(leading + `|` + closing)
})

// ParseRetryOverride distinguishes user instructions for this turn from
// persistent configuration requests. An explicit stop takes precedence.
func ParseRetryOverride(prose string) map[string]any {
	lower := strings.ToLower(prose)
	if (strings.Contains(lower, "停") || strings.Contains(lower, "stop") || strings.Contains(lower, "pause")) && pause().MatchString(lower) {
		return map[string]any{"mode": "off", "max": 0}
	}
	if !strings.Contains(prose, "重试") && !strings.Contains(lower, "retr") {
		return nil
	}
	r := rules()
	var limit int
	var continuous, declined bool
	for _, clause := range strings.FieldsFunc(prose, func(r rune) bool { return strings.ContainsRune("\n，。；！,;!.", r) }) {
		if r.global.MatchString(clause) {
			continue
		}
		for _, m := range r.override.FindAllStringSubmatch(clause, -1) {
			negation, unlimited := m[1], m[2]
			if unlimited != "" {
				continuous, declined = true, negation != ""
				continue
			}
			// Chinese count, English count, or no capture for an explicit stop.
			n := retryCount(cmp.Or(m[3], m[4], "0"))
			if n == 0 {
				return map[string]any{"mode": "off", "max": 0}
			}
			if n > 0 {
				limit = min(n, MaxRetryMax)
			}
		}
	}
	// A numeric ceiling bounds even a request to retry until green.
	switch {
	case limit > 0:
		return map[string]any{"mode": "count", "max": limit}
	case declined:
		return map[string]any{"mode": "off", "max": 0}
	case continuous:
		return map[string]any{"mode": "infinite", "max": nil}
	}
	return nil
}
