package intent

import (
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	LightExecContextIsolationTokens = 120_000
	LightExecAutoXHighContextTokens = 60_000
	LightExecAutoHighContextTokens  = 100_000

	trivial = `(?i)(?:(?:改|修|调整|换|加|删|去掉)\s*(?:一下|一个|个|掉)?\s*(?:typo|拼写(?:错误)?|错别字|文案|措辞|标点|空格|缩进|格式|配色|颜色|字号|字体|边距|样式|注释|一行(?:日志|代码)?|常量|超时(?:时间|值)?|端口|版本号|标题|标签)|` +
		`把[^\n，。；！？,;!?]{0,32}(?:typo|拼写(?:错误)?|错别字|文案|措辞|标点|空格|缩进|格式|配色|颜色|字号|字体|边距|样式|注释|一行(?:日志|代码)?|常量|超时(?:时间|值)?|端口|版本号|标题|标签)[^\n，。；！？,;!?]{0,8}(?:改|修|调整|换|加|删|去掉|微调)|` +
		`(?:错别字|拼写错误|标点|(?:提示)?文案|微调|小改|顺手改)(?:一下|一点)?|\b(?:fix\s+(?:a\s+)?typo|typo|rename\s+(?:a|this|the)\s+(?:var|variable|label|title|constant)|` +
		`tweak\s+(?:the\s+)?(?:copy|text|color|font|padding|margin|spacing|label|style)|one[- ]line\s+(?:fix|change|edit)|quick\s+(?:tweak|fix)|` +
		`small\s+(?:tweak|edit|fix)|minor\s+(?:tweak|edit|fix|change)|update\s+(?:the\s+)?(?:comment|version|constant|label|copy|color))\b)`
	sameConstant  = `(?i)(?:同一(?:个)?|相同(?:的)?|同样(?:的)?|的一个)\s*(?:常量|端口|版本号|超时值)`
	sharedContext = `(?i)(?:必须|需要|要求|应当)?\s*(?:共享(?:同一)?|使用同一|保持同一)\s*(?:上下文|context|session|会话)`
	serial        = `(?i)(?:强依赖|必须串行|串行(?:执行|处理|完成)|严格按顺序|前后依赖|有依赖关系)`
	coupled       = `(?i)(?:(?:按|照|沿着|继续按)(?:刚才|刚刚|上面|前面|上次|之前)(?:说的|聊的|那套|那个)?|(?:把|将)(?:刚才|刚刚|上面|前面|那个|这个)(?:再|继续)?(?:改|调|优化|修|完善)|(?:再|继续)(?:改|调|优化|顺)(?:一下|一点|顺一点|顺些)|` +
		`\b(?:as\s+discussed|like\s+we\s+talked\s+about|continue\s+(?:tweaking|adjusting|polishing)\s+(?:that|this|it)|polish\s+(?:that|this|it)\s+(?:a\s+bit|further))\b)`
	multipleScopes     = `(?i)(?:(?:多个?|[2-9两三四五六七八九十]\s*个?)(?:文件|模块|组件|页面|接口|服务|目录|功能)|跨模块|跨文件|前后端|\b(?:multiple|[2-9])\s+(?:files|modules|components|endpoints)\b)`
	implementationWork = `(?i)(?:重构|重写|迁移|改造|实现|开发|集成|接入|(?:补齐|加上|新增).{0,20}(?:幂等|鉴权|重试|校验|缓存|接口|路由)|\b(?:refactor|rewrite|migrate|implement|integrate|build)\b)`
	testWork           = `(?i)(?:(?:补齐|补全|补充|补|加上|新增|编写|跑通|覆盖).{0,24}(?:单测|测试)|\b(?:with|and|add|write|run)\s+(?:(?:unit|integration)\s+)?tests?\b)`
)

// Reuse is considered only after the policy layer authorizes delegation. A
// filename in common is not evidence of continuity by itself.
func FlashContinuationID(worker Object, request string) string {
	id, prior := raw(worker["id"]), raw(worker["request"])
	if id == "" || prior == "" || request == "" {
		return ""
	}
	prose := ExtractProseForIntent(request)
	if prose == "" || textutil.Match(`(?i)新任务|另一个任务|换个任务|独立任务|不要复用|不复用|重新(?:派工|新建)|新建.{0,10}(?:代理|agent)|\b(?:new|different|unrelated|separate) task\b|\b(?:new|fresh) (?:flash )?(?:sub)?agent\b|(?:do not|don't|never) reuse`, prose) {
		return ""
	}
	before, after := distinctFiles(prior), distinctFiles(request)
	common := 0
	for name := range after {
		if before[name] {
			common++
		}
	}
	if len(before) > 0 && len(after) > 0 && common == 0 {
		return ""
	}
	const follow = `(?i)继续|接着|接续|刚才|上(?:一轮|次)|原(?:来|先)的|同一(?:个)?任务|复验|再次验收|再改|\b(?:continue|resume|follow[- ]?up|retest|reverify|same task|previous (?:task|change|fix))\b`
	if textutil.Match(follow, prose) || common >= 2 && common == len(before) && common == len(after) || prose == ExtractProseForIntent(prior) {
		return id
	}
	return ""
}

type workScope struct {
	files, tokens                   int
	multiple, implementation, tests bool
	prose, scope, work              string
}

func estimateWork(opts Object, mode string) workScope {
	prose := raw(opts["intentProse"])
	if text := raw(opts["rawText"]); text != "" {
		prose = ExtractProseForIntent(text, true)
	}
	scope := prose
	if mode == "auto" {
		scope = requestedWork(prose)
	}
	files := scope
	if mode == "plan_approved" {
		files += "\n" + raw(opts["planCheckText"])
	}
	distinct := CountDistinctFileRefs(files)
	tokens, _ := ParseNonNegInt(opts["contextTokens"])
	work := withoutFiles(scope)
	return workScope{
		files: distinct, tokens: tokens, multiple: distinct >= 2 || textutil.Match(multipleScopes, scope),
		implementation: textutil.Match(implementationWork, work), tests: textutil.Match(testWork, work),
		prose: prose, scope: scope, work: work,
	}
}
func (w workScope) skipReason(opts Object, auto bool) string {
	if auto {
		debug := SanitizeProseForDebugIntent(w.prose)
		metrics := p.Obj(opts["metrics"])
		if p.Int(opts["prevDebugTurnStreak"]) >= 1 || p.Int(opts["debugTurnStreak"]) >= 2 ||
			p.Int(metrics["consecutiveCmdFailures"]) >= 1 || p.Int(metrics["editFailOscillations"]) >= 1 ||
			ExplicitErrorContinuation(debug) || SoftContinuation(debug) {
			return "light_executor_skip_tight_debug"
		}
	}
	if textutil.Match(trivial, w.work) {
		return "light_executor_skip_trivial"
	}
	if w.multiple && textutil.Match(sameConstant, w.scope) {
		return "light_executor_skip_same_constant"
	}
	constraints := textutil.RE(`(?i)(?:没有|无|不存在|无需|不需要)\s*(?:强依赖|串行|共享(?:同一)?\s*(?:上下文|context|session|会话))`).ReplaceAllString(w.scope, " ")
	if textutil.Match(serial, constraints) || textutil.Match(sharedContext, constraints) {
		return "light_executor_skip_coupled_scope"
	}
	if auto && !w.multiple && !w.implementation && w.files == 0 && textutil.Len(w.prose) < 80 && textutil.Match(coupled, w.prose) {
		return "light_executor_skip_context_coupled"
	}
	return ""
}
func (w workScope) substantial(effort string) bool {
	if w.multiple {
		return w.implementation || w.tests
	}
	if !w.implementation || !w.tests {
		return false
	}
	if w.files == 0 {
		return textutil.Match(`(?i)模块|组件|服务|\b(?:module|component|service)\b`, w.work)
	}
	threshold := LightExecAutoHighContextTokens
	if effort == "xhigh" {
		threshold = LightExecAutoXHighContextTokens
	}
	return w.tokens >= threshold
}

// Preserve the tri-state spread. An unrecognized host model is not evidence
// that a downgrade is available, nor that it is forbidden.
func positiveSpread(tier p.Tier, target, effort string) any {
	if target == "same_low" {
		if effort == "unknown" {
			return nil
		}
		return effort == "high" || effort == "xhigh"
	}
	if tier.Tier == "unknown" {
		return nil
	}
	threshold := 2
	if target == "flash_lite" {
		threshold = 1
	}
	return tier.Rank > threshold
}

func EvaluateLightExecutorGate(opts Object) Object {
	mode, target := p.First(opts["mode"], "plan_approved"), p.First(opts["targetModel"], "flash")
	w := estimateWork(opts, mode)
	active, configured := p.Str(opts["activeModel"]), p.Str(opts["settingsModel"])
	main, fallback := p.Model(active), p.Model(configured)
	response := Object{"eligible": false, "distinctFileCount": w.files, "contextTokens": w.tokens}
	stop := func(code string) Object { response["reasonCode"] = code; return response }
	if opts["orchestratorDetected"] == true || fallback.Tier == "orchestrator" || main.Tier == "orchestrator" {
		response["mainTier"] = "orchestrator"
		response["mainEffort"] = main.Effort
		if main.Effort == "unknown" {
			response["mainEffort"] = fallback.Effort
		}
		return stop("light_executor_skip_orchestrator")
	}
	if reason := w.skipReason(opts, mode == "auto"); reason != "" {
		return stop(reason)
	}
	effort := main.Effort
	if effort == "unknown" && (active == "" || p.SameModel(active, configured)) {
		effort = fallback.Effort
	}
	response["mainTier"] = main.Tier
	response["mainEffort"] = effort
	spread := positiveSpread(main, target, effort)
	isolation := w.tokens >= LightExecContextIsolationTokens
	var sameLow Object
	if target == "same_low" {
		sameLow = p.SameLow(active, configured)
	}
	if sameLow["supported"] != false && spread == false && (!isolation || sameLow != nil && effort == "minimal") {
		return stop("light_executor_skip_no_spread")
	}
	if mode == "auto" && !w.substantial(effort) {
		return stop("light_executor_skip_small_scope")
	}
	if sameLow["supported"] == false {
		return stop("light_executor_same_low_unsupported_fallback")
	}
	if sameLow != nil {
		response["sameLowTargetHint"] = sameLow["displayHint"]
	}
	response["eligible"] = true
	response["reasonCode"] = "eligible"
	response["hasPositiveSpread"] = spread
	response["contextIsolationNeeded"] = isolation
	return response
}
