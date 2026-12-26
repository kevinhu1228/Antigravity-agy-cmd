package verification

import (
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	skipCheckPattern  = `(?i)(?:跳过|不用|不要|别|不必|无需|(?:^|[^回避防减])免)(?:再|运行|跑|执行|做|进行|补跑|补)?(?:任何|相关|这些|自动)?(?:测试|验证|检查)|(?:skip|without|do not run|don.t run|no)\s+(?:(?:the|any|running|automated)\s+)*(?:tests?|verification|checks?)\b`
	skipReviewPattern = `(?i)(?:跳过|不用|不要|别|不必|无需)(?:再|调用|安排|启动|做|进行)?(?:独立|额外|子智能体|只读)?(?:复核|审查|审阅|盲审|子智能体)|(?:skip|without|no)\s+(?:(?:the|independent|extra|blind)\s+)*(?:review|subagents?)\b`
	skipPlanZH        = `(?:(?:跳过|不用|不要|别|不必|无需|(?:^|[^回避防减])免)(?:再|调用|安排|启动|做|进行)?(?:(?:这[次轮]?|本[次轮]?)(?:的)?)?(?:(?:写(?:码)?前|事前)(?:的)?)?(?:独立|额外|只读|子智能体)?(?:的)?(?:(?:计划|方案)(?:的)?(?:冷审|盲审|预审|审查|审阅|复核)|冷审|预审))|(?:别|不用|不要|无需|不必)审(?:计划|方案)`
	skipPlanEN        = `(?i)\b(?:skip|without|omit)\s+(?:(?:the|this|any|independent|extra|pre[- ]?code|pre[- ]?plan|cold)\s+)*(?:(?:pre[- ]?)?plan|cold)\s*(?:review|audit|check)\b|` +
		`\bno\s+(?:(?:independent|extra|pre[- ]?code|pre[- ]?plan|cold)\s+)*(?:(?:pre[- ]?)?plan\s+(?:review|audit)|cold\s+(?:review|audit|check))\b|\b(?:do\s+not|don['’]t)\s+(?:cold[- ]?)?review\s+(?:the\s+)?plan\b`
	nodeTest       = `(?i)^(?:npm(?:\.cmd|\.exe)? (?:t|test|run test)|(?:pnpm|yarn|bun)(?:\.cmd|\.exe)? (?:run )?test)$`
	planTest       = `(?i)^(?:go test \./\.\.\.|cargo test|(?:python3?|py) -m (?:pytest|unittest discover)|pytest|node --test)$`
	scriptName     = `(?:(?:typecheck|lint|build|check|verify)(?:[:_-][A-Za-z0-9_-]+)?|test[:_-][A-Za-z0-9_-]+)`
	staticScript   = `(?i)^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+run|(?:pnpm|yarn|bun)(?:\.cmd|\.exe)?)\s+(` + scriptName + `)$`
	pythonTest     = `(?i)^(?:(?:(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+pytest)|(?:uv\s+run\s+pytest)|pytest(?:\.exe)?)(?:\s+(?:-q|--quiet|-v|-vv|--verbose|--tb=(?:short|line|no)|-r[a-zA-Z]+))*$`
	pythonUnittest = `(?i)^(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+unittest(?:\s+discover)?(?:\s+(?:-q|--quiet|-v|-vv|--verbose|-b|--buffer|-c|--catch|-f|--failfast))*$`
	goTestFlag     = `(?:\s+(?:-v|-race|-count=1|-short))*`
	goTest         = `(?i)^go(?:\.exe)?\s+test` + goTestFlag + `\s+\./\.\.\.` + goTestFlag + `$`
	rustTest       = `(?i)^cargo(?:\.exe)?\s+test(?:\s+(?:--workspace|--all-targets|--all-features|--quiet|-q|--verbose|-v))*$`
	npmBin         = `(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?`
	dirOption      = `(?:--prefix|--cwd|--dir|-C)(?:=|\s+)`
)

func PlanPreferences(text string) Object {
	if !textutil.Match(`(?i)跳过|不用|不要|别|不必|无需|免|skip|without|do not run|don.t run|no\s`, text) {
		return Object{"skipCheck": false, "skipReview": false}
	}
	clean := audit.NormalizeSkipNegations(text)
	return Object{"skipCheck": textutil.Match(skipCheckPattern, clean), "skipReview": textutil.Match(skipReviewPattern, clean)}
}
func SkipsPrePlanReview(text string) bool {
	if !textutil.Match(`(?i)审|复核|子智能体|review|audit|check|subagent`, text) {
		return false
	}
	if strings.Contains(text, "\x60") {
		text = textutil.RE(`(?s)\x60\x60\x60.*?\x60\x60\x60`).ReplaceAllString(text, " ")
		text = textutil.RE(`\x60[^\x60\r\n]+\x60`).ReplaceAllString(text, " ")
	}
	clean := audit.NormalizeSkipNegations(text)
	return textutil.Match(skipReviewPattern, clean) || textutil.Match(skipPlanZH, clean) || textutil.Match(skipPlanEN, clean)
}

func normalizeSpaces(s string) string {
	return textutil.RE(`[ \t]+`).ReplaceAllString(strings.TrimSpace(s), " ")
}
func staticCheck(cmd string) string {
	switch {
	case textutil.Match(`(?i)^(?:npx(?:\.cmd|\.exe)?\s+)?tsc(?:\.cmd|\.exe)?\s+--noEmit$`, cmd):
		return "tsc --noEmit"
	case textutil.Match(`(?i)^go(?:\.exe)?\s+vet\s+\./\.\.\.$`, cmd):
		return "go vet ./..."
	}
	if m := textutil.RE(`(?i)^cargo(?:\.exe)?\s+(check|clippy)$`).FindStringSubmatch(cmd); m != nil {
		return "cargo " + strings.ToLower(m[1])
	}
	if m := textutil.RE(staticScript).FindStringSubmatch(cmd); m != nil {
		return "npm run " + strings.ToLower(m[1])
	}
	return ""
}
func singlePlanCheck(s string) string {
	cmd := normalizeSpaces(s)
	if textutil.Match(nodeTest, cmd) {
		return "npm test"
	}
	if textutil.Match(planTest, cmd) {
		return cmd
	}
	return staticCheck(cmd)
}
func planCheck(s string) string {
	cmd := normalizeSpaces(raw(audit.Decoded(s)))
	if single := singlePlanCheck(cmd); single != "" {
		return single
	}
	parts := command.Strict(cmd, false, false)
	if !parts.OK || len(parts.Parts) < 2 || len(parts.Parts) > 4 {
		return ""
	}
	normalized := make([]string, 0, len(parts.Parts))
	for _, part := range parts.Parts {
		key := singlePlanCheck(command.TrimRedirect(part))
		if key == "" {
			return ""
		}
		normalized = append(normalized, key)
	}
	return strings.Join(normalized, " && ")
}

// RequestedProjectCheck extracts one unambiguous, allowlisted project check.
// No arbitrary prose, shell expansions or filtered checks enter the plan.
func RequestedProjectCheck(text string, roots any) Object {
	list := p.List(roots)
	if len(list) != 1 {
		return nil
	}
	root := location(list[0], "")
	if root == "" {
		return nil
	}
	const re = `(?i)(?:\x60([^\r\n\x60]{1,64})\x60|(?:验证|测试命令|验收命令|运行|run|verify with|validation)\s*[:：]?\s*([^\n。，；;\x60]{1,64})|\b((?:npm|pnpm|yarn|bun)\s+run\s+` + scriptName + `)\b)`
	candidate := ""
	for _, m := range textutil.RE(re).FindAllStringSubmatch(text, -1) {
		cmd := normalizeSpaces(p.First(m[1], m[2], m[3]))
		// ./... is a Go package pattern, including the final period.
		if len(cmd) > 0 && !strings.HasSuffix(cmd, "./...") && (cmd[len(cmd)-1] == '.' || cmd[len(cmd)-1] == '!') {
			cmd = cmd[:len(cmd)-1]
		}
		if planCheck(cmd) == "" {
			continue
		}
		if candidate != "" && candidate != cmd {
			return nil
		}
		candidate = cmd
	}
	if candidate == "" {
		return nil
	}
	return Object{"scope": root, "command": candidate}
}

func NormalizeRunChecksLabel(label string) string {
	label = textutil.RE(`(?i)\s+\(\d+(?:\.\d+)?m?s\)\s*$`).ReplaceAllString(label, "")
	label = textutil.RE(`(?i)\s+(?:\(|\[)?exit(?:\s+code)?\s*=?\s*\d+(?:\)|\])?\s*$`).ReplaceAllString(label, "")
	label = textutil.RE(`(?i)\s*[—–-]\s*(?:exit\s+\d+|ok|passed|failed)\s*$`).ReplaceAllString(label, "")
	return strings.ToLower(textutil.Cut(strings.Join(strings.Fields(label), " "), 64))
}

// AutoCheckCanonicalKey is intentionally narrower than ResolveVerifyFamily:
// a suite can satisfy the gate, but an individual file may only record a failure.
func AutoCheckCanonicalKey(s string) string {
	cmd := normalizeSpaces(command.TrimRedirect(raw(audit.Decoded(s))))
	if cmd == "" {
		return ""
	}
	switch {
	case textutil.Match(nodeTest, cmd):
		return "node:test"
	case textutil.Match(pythonTest, cmd):
		return "python:pytest"
	case textutil.Match(pythonUnittest, cmd):
		return "python:unittest"
	case textutil.Match(goTest, cmd):
		return "go:test"
	case textutil.Match(rustTest, cmd):
		return "rust:test"
	case textutil.Match(`(?i)^node(?:\.exe)? --test$`, cmd):
		return "node:--test"
	}
	if norm := staticCheck(cmd); norm != "" {
		return "static:" + norm
	}
	return ""
}

func scriptFamily(name string) string {
	name = strings.ToLower(name)
	if name == "t" || name == "test" {
		return "node:test"
	}
	return "script:" + name
}
func NormalizeCanonicalToFamily(key string) string {
	switch key {
	case "node:--test":
		return "node:test"
	case "static:tsc --noEmit":
		return "static:tsc"
	case "static:go vet ./...":
		return "static:go vet"
	}
	if m := textutil.RE(`(?i)^static:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-z0-9:_-]+)$`).FindStringSubmatch(key); m != nil {
		return scriptFamily(m[1])
	}
	return key
}

func ResolveVerifyFamily(s, hint string) string {
	if hint != "" {
		return NormalizeCanonicalToFamily(hint)
	}
	cmd := strings.TrimSpace(s)
	if cmd == "" {
		return ""
	}
	if key := AutoCheckCanonicalKey(cmd); key != "" {
		return NormalizeCanonicalToFamily(key)
	}
	_, cmd, _, _ = command.Peel(cmd, "")
	cmd = textutil.RE(`^(?:(?:[A-Za-z_]\w*=\S+)\s+)+`).ReplaceAllString(cmd, "")
	cmd = textutil.RE(`(?i)^(?:npx|pnpx|bunx|uv\s+run|pnpm\s+exec|yarn\s+exec)(?:\.cmd|\.exe)?\s+`).ReplaceAllString(cmd, "")
	const npmScript = `(?i)^` + npmBin + `(?:\s+` + dirOption + `(?:"[^"]+"|'[^']+'|[^\s"']+))*\s+(?:run\s+)?([A-Za-z0-9:_-]+)(?:\s|$)`
	if m := textutil.RE(npmScript).FindStringSubmatch(cmd); m != nil {
		name := strings.ToLower(m[1])
		if !p.OneOf(name, "exec", "dlx", "x", "install", "i", "add", "remove", "ci") {
			return scriptFamily(name)
		}
	}
	for _, f := range []struct{ pat, key string }{
		{`node(?:\.exe)?\s+(?:.*\s)?--test`, "node:test"},
		{`(?:vitest|jest|mocha|ava|tap|tsx\s+--test)(?:\.cmd|\.exe)?`, "node:test"},
		{`(?:(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+pytest|pytest(?:\.exe)?)`, "python:pytest"},
		{`(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+unittest`, "python:unittest"},
		{`go(?:\.exe)?\s+test`, "go:test"}, {`go(?:\.exe)?\s+vet`, "static:go vet"},
		{`cargo(?:\.exe)?\s+test`, "rust:test"}, {`cargo(?:\.exe)?\s+check`, "static:cargo check"},
		{`cargo(?:\.exe)?\s+clippy`, "static:cargo clippy"}, {`tsc(?:\.cmd|\.exe)?`, "static:tsc"},
	} {
		if textutil.Match(`(?i)^`+f.pat+`(?:\s|$)`, cmd) {
			return f.key
		}
	}
	return ""
}

func MatchesCustomCheckCommand(cmd, custom string) bool {
	spec := command.Inspect(custom)
	if !spec.OK || spec.Empty || strings.TrimSpace(cmd) == "" {
		return false
	}
	for _, part := range command.Segments(cmd) {
		key := command.Normalize(part)
		if slices.ContainsFunc(spec.Segments, func(s command.Segment) bool { return s.Key == key }) {
			return true
		}
	}
	return false
}
