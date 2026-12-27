package command

import (
	"maps"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

type ChainResult struct {
	OK    bool     `json:"ok"`
	Parts []string `json:"parts"`
	Code  string   `json:"errorCode"`
	Error string   `json:"error"`
}

func Chain(s string, setup bool) ChainResult {
	proof, ok := prove(strings.TrimSpace(s), setup, 0)
	if !ok {
		return ChainResult{false, nil, "unsupported_syntax", proof.diagnostic()}
	}
	return ChainResult{true, proof.parts, "", ""}
}
func Strict(s string, ps, setup bool) ChainResult {
	if ps {
		return Chain(s, setup)
	}
	parts, err := customChain(strings.TrimSpace(s))
	if err != nil {
		return ChainResult{false, nil, err.code, err.msg}
	}
	return ChainResult{true, append([]string{}, parts...), "", ""}
}

const (
	saveStatus  = `(?i)^\$([a-z_]\w*)\s*=\s*\$LASTEXITCODE$`
	exitVar     = `(?i)^exit\s+\$([a-z_]\w*)$`
	ifStmt      = `(?is)^if\s*\((.*?)\)\s*\{(.*)\}$`
	tryStmt     = `(?is)^try\s*\{(.*)\}\s*finally\s*\{([^{}]*)\}$`
	control     = `(?i)^(?:if|else(?:if)?|try|catch|finally|for(?:each)?|while|do|switch|return|throw|trap|exit)\b`
	successTerm = `(?i)^(?:\$LASTEXITCODE\s*-eq\s*0|0\s*-eq\s*\$LASTEXITCODE|\$\?|\$\?\s*-eq\s*\$true|\$true\s*-eq\s*\$\?)$`
)

// Each non-short-circuited command creates an outstanding exit code. Capturing
// it moves the obligation to a named variable. A guard must cover all of them.
// The parser deliberately accepts only a small, verifiable PowerShell subset.
type statusProof struct {
	issue                         string
	conditional                   bool
	parts                         []string
	saved                         map[string]bool
	live, guarded, exit, executed bool
}

const (
	badSequence = "自定义验证命令仅允许在 cd/pushd/Set-Location/Push-Location 后或严格 PowerShell 失败短路守卫前使用分号（;）"
	badPipe     = "自定义验证命令不支持管道（|）或逻辑或（||）"
	badControl  = "自定义验证命令不支持非严格短路控制流语句"
)

func (p statusProof) diagnostic() string {
	switch {
	case p.issue != "":
		return p.issue
	case p.conditional:
		return "PowerShell 条件链后存在无守卫的尾随语句，可能掩盖前序失败退出码"
	case p.live:
		return badSequence
	case len(p.saved) > 0:
		return "PowerShell 捕获的退出码变量未在末尾校验并透传非零退出码"
	default:
		return badSequence
	}
}
func (p *statusProof) reject(why string) bool { p.issue = why; return false }

func variable(pattern, s string) string {
	if v := textutil.RE(pattern).FindStringSubmatch(s); v != nil {
		return strings.ToLower(v[1])
	}
	return ""
}
func successCondition(s string) bool {
	for _, term := range textutil.RE(`(?i)\s+-and\s+`).Split(s, -1) {
		if !textutil.Match(successTerm, strings.TrimSpace(term)) {
			return false
		}
	}
	return true
}
func (p *statusProof) failureGuard(condition, body string) bool {
	checked := map[string]bool{}
	for _, term := range textutil.RE(`(?i)\s+-or\s+`).Split(condition, -1) {
		term = strings.TrimSpace(term)
		if strings.HasPrefix(term, "(") && strings.HasSuffix(term, ")") {
			term = strings.TrimSpace(term[1 : len(term)-1])
		}
		switch {
		case textutil.Match(`(?i)^(?:-not\s+\$\?|!\s*\$\?|\$\?\s*-eq\s*\$false|\$false\s*-eq\s*\$\?)$`, term):
			checked["lastexitcode"] = true
		default:
			name := variable(`(?i)^\$([a-z_]\w*)\s*-ne\s*0$`, term)
			if name == "" {
				name = variable(`(?i)^0\s*-ne\s*\$([a-z_]\w*)$`, term)
			}
			if name == "" {
				return false
			}
			checked[name] = true
		}
	}
	required := maps.Clone(p.saved)
	if p.live {
		required["lastexitcode"] = true
	}
	if !maps.Equal(checked, required) {
		return false
	}
	inner, ok := split(strings.TrimSpace(body), false)
	if !ok {
		return false
	}
	var steps []string
	for _, item := range inner {
		if item.sep == "&&" {
			return false
		}
		if item.raw != "" {
			steps = append(steps, item.raw)
		}
	}
	if len(steps) == 0 {
		return false
	}
	if saved := variable(saveStatus, steps[0]); saved != "" {
		if saved == "lastexitcode" || !p.live || len(checked) != 1 || len(steps) < 2 {
			return false
		}
		checked = map[string]bool{saved: true}
		steps = steps[1:]
	}
	for _, s := range steps[:len(steps)-1] {
		if !textutil.Match(popSegment, s) {
			return false
		}
	}
	last := steps[len(steps)-1]
	return textutil.Match(`(?i)^exit\s+[1-9]\d*$`, last) || len(checked) == 1 && checked[variable(exitVar, last)]
}

func setupStatement(s string) bool {
	u := unquoteMask(s)
	if strings.Contains(s, "$(") || strings.Contains(s, "\x60") || unsafeRedirect(u) || textutil.Match(`(?i)\b(?:exit|return|throw|break|continue|try|catch|trap|if|for|foreach|while|switch|Start-Process|Invoke-Expression|iex)\b|[;]|\|\|`, u) {
		return false
	}
	if textutil.Match(`(?i)^\$env:[a-z_]\w*\s*=\s*(?:'[^']*'|"[^"]*"|\$null)$`, s) {
		return true
	}
	if !strings.Contains(u, "|") {
		return textutil.Match(`(?i)^(?:Remove-Item|ri)\s+\S`, s) && !strings.ContainsAny(u, "&()$")
	}
	items, ok := split(s, true)
	if !ok || len(items) < 2 || len(items) > 3 {
		return false
	}
	return textutil.Match(`(?i)^(?:Get-ChildItem|gci)\s+(?:-(?:Literal)?Path\s+)?(?:"Env:[^"]*"|'Env:[^']*'|Env:(?:[\\/]?[A-Za-z0-9_*?.-]*)?)$`, items[0].raw) &&
		(len(items) == 2 || safeWhere(items[1].raw)) && textutil.Match(`(?i)^(?:Remove-Item|ri)(?:\s+-(?:Force|Recurse))*$`, items[len(items)-1].raw)
}
func prove(s string, allowSetup bool, depth int) (statusProof, bool) {
	p := statusProof{parts: []string{}, saved: map[string]bool{}}
	ok := p.sequence(s, allowSetup, depth)
	return p, ok
}

func (p *statusProof) sequence(s string, allowSetup bool, depth int) bool {
	if depth > 4 {
		return false
	}
	if s == "" {
		return true
	}
	u := unquoteMask(s)
	if strings.Contains(u, "$(") || strings.Contains(u, "\x60") {
		return p.reject("自定义验证命令不支持命令替换语法（反引号或 $()）")
	}
	if strings.Contains(u, "||") {
		return p.reject(badPipe)
	}
	if background(u) {
		return false
	}
	items, ok := split(s, false)
	if !ok || len(items) > 128 {
		return false
	}
	for i, item := range items {
		if item.raw == "" {
			if item.sep == "\n" || item.sep == "" && i > 0 && items[i-1].sep != "&&" {
				continue
			}
			return false
		}
		if i > 0 && items[i-1].sep == "&&" && (item.sep == ";" || item.sep == "\n") && textutil.Match(printHead, item.raw) {
			return p.reject("命令后存在无守卫的打印语句，可能掩盖失败退出码")
		}
		if p.exit || !p.statement(item, items[i+1:], allowSetup, depth) {
			return false
		}
	}
	return len(p.saved) == 0 && len(p.parts) <= 32
}

const exitLast = `(?i)^exit\s+\$LASTEXITCODE$`

func (p *statusProof) statement(item statement, rest []statement, allowSetup bool, depth int) bool {
	stmt := item.raw
	if allowSetup && !p.executed && !Verify(stmt) && setupStatement(stmt) {
		return true
	}
	masked := unquoteMask(stmt)
	if !p.live && strings.Contains(masked, "|") && !textutil.Match(tryStmt, stmt) {
		return p.reject(badPipe)
	}
	if IsCD(stmt) {
		if p.live || strings.Contains(masked, "|") {
			return false
		}
		p.parts = append(p.parts, stmt)
		return true
	}
	if IsPop(stmt) {
		if p.live && (len(rest) == 0 || !textutil.Match(exitLast, rest[0].raw)) {
			return false
		}
		if len(rest) > 0 && !textutil.Match(`(?i)^exit\b`, rest[0].raw) {
			p.parts = append(p.parts, stmt)
		}
		return true
	}
	if textutil.Match(printHead, stmt) {
		return p.printStatement(item, masked)
	}
	if name := variable(saveStatus, stmt); name != "" {
		return p.saveExitCode(name, item.sep)
	}
	if name := variable(exitVar, stmt); name != "" {
		return p.forwardExitCode(name)
	}
	if m := textutil.RE(ifStmt).FindStringSubmatch(stmt); m != nil {
		return p.branch(m[1], m[2], item.sep, depth)
	}
	if m := textutil.RE(tryStmt).FindStringSubmatch(stmt); m != nil {
		forwarded := len(rest) > 0 && textutil.Match(exitLast, rest[0].raw)
		return p.tryFinally(m[1], m[2], item.sep, forwarded, allowSetup, depth)
	}
	flow := textutil.Match(control, stmt)
	if !p.live && flow && !textutil.Match(`(?i)^exit\b`, stmt) {
		return p.reject(badControl)
	}
	if textutil.Match(`(?i)^\$\w+\s*=`, masked) {
		return p.reject(badSequence)
	}
	if p.live || flow {
		return false
	}
	p.parts = append(p.parts, stmt)
	p.executed, p.live, p.guarded = true, item.sep != "&&", item.sep == "&&"
	return true
}

func (p *statusProof) printStatement(item statement, masked string) bool {
	if strings.ContainsAny(masked, "<>|&;\x60(){}") || strings.Contains(item.raw, "$(") {
		return p.reject("打印语句包含子表达式、重定向或管道，可能掩盖前序或内嵌命令退出码")
	}
	if p.live {
		return false
	}
	if item.sep == "&&" && (len(p.saved) > 0 || !p.guarded) {
		return p.reject("命令后存在无守卫的打印语句，可能掩盖失败退出码")
	}
	return true
}

func (p *statusProof) saveExitCode(name, sep string) bool {
	if p.saved[name] {
		return p.reject("PowerShell 退出码保存变量重复覆盖前序退出码")
	}
	if !p.live || name == "lastexitcode" || sep == "&&" {
		return false
	}
	p.saved[name] = true
	p.live, p.conditional = false, false
	return true
}

func (p *statusProof) forwardExitCode(name string) bool {
	direct := p.live && len(p.saved) == 0 && name == "lastexitcode"
	captured := !p.live && len(p.saved) == 1 && p.saved[name]
	if !direct && !captured {
		return false
	}
	p.live, p.exit = false, true
	clear(p.saved)
	return true
}

func (p *statusProof) branch(condition, body, sep string, depth int) bool {
	if sep != "&&" && p.failureGuard(condition, body) {
		p.conditional, p.live, p.guarded = false, false, true
		clear(p.saved)
		return true
	}
	if !successCondition(condition) {
		if !p.live {
			return p.reject(badControl)
		}
		return false
	}
	if !p.live || len(p.saved) > 0 || sep == "&&" {
		return p.reject("PowerShell 条件链位置不合法")
	}
	inner, ok := prove(strings.TrimSpace(body), false, depth+1)
	if !ok || !inner.executed || inner.exit {
		return false
	}
	p.parts = append(p.parts, inner.parts...)
	p.live, p.conditional = true, true
	return true
}

func (p *statusProof) tryFinally(body, cleanup, sep string, forwarded, allowSetup bool, depth int) bool {
	if textutil.Match(`(?i)\}\s*catch\b`, unquoteMask(body)) {
		return p.reject(badControl)
	}
	if sep == "&&" || p.live || len(p.saved) != 0 || !textutil.Match(`(?i)^(?:(?:popd|Pop-Location)\s*;?\s*)+$`, strings.TrimSpace(cleanup)) {
		return false
	}
	inner, ok := prove(strings.TrimSpace(body), allowSetup, depth+1)
	if !ok || !inner.executed {
		return false
	}
	if !inner.exit && !inner.guarded && !forwarded {
		return p.reject("PowerShell try/finally 块缺少退出码透传或失败短路守卫，finally 清理会掩盖失败退出码")
	}
	p.parts = append(p.parts, inner.parts...)
	p.executed, p.live, p.exit, p.guarded = true, inner.live, inner.exit, inner.guarded
	return true
}

func IsCD(s string) bool               { return textutil.Match(cdSegment, s) }
func IsPush(s string) bool             { return textutil.Match(`(?i)^(?:pushd|push-location)\s+`, s) }
func IsPop(s string) bool              { return textutil.Match(popSegment, s) }
func CDTarget(s string) (string, bool) { target, cd, ok := cdTarget(s); return target, cd && ok }
func Segments(s string) []string {
	chain := Chain(s, true)
	if !chain.OK {
		return nil
	}
	var out []string
	for _, part := range chain.Parts {
		if IsPop(part) {
			continue
		}
		if _, cd, ok := cdTarget(part); !ok {
			return nil
		} else if cd {
			continue
		}
		if clean := TrimRedirect(part); clean != "" {
			out = append(out, clean)
		}
	}
	if len(out) > 16 {
		return nil
	}
	return out
}
