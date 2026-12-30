package intent

import (
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
	"github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

const (
	draftZH   = `(?:出|给|写|制定|起草|生成|整理)`
	draftEN   = `(?:write|draft|create|propose|produce)`
	planEN    = `(?:an?\s+)?(?:detailed\s+)?(?:implementation\s+)?plan\b`
	draftPlan = `(?i)(?:` + draftZH + `(?:一份|一个)?(?:详细|完整)?的?(?:实施|修改|变更|重构|改造|技术)?(?:计划|方案)|(?:实施计划|修改方案|变更方案)(?:等我|待我|先给我)|` + draftEN + `\s+` + planEN + `)`
	highRisk  = `(?i)(?:(?:(?:^|[^0-9.])(?:[3-9]|[1-9]\d+)|(?:十[一二三四五六七八九]?|[二三四五六七八九]十[一二三四五六七八九]?|[三四五六七八九]))\s*个?(?:以上)?(?:文件|模块|组件|页面|接口|服务|目录|钩子)|` +
		`(?:多(?:个)?(?:模块|服务|目录)|跨模块|跨文件|前后端|端到端|全链路|架构(?:重构|调整|升级)|重构|重写|迁移|公共接口|公开\s*API|外部契约|数据(?:库)?(?:结构|表|schema|迁移)|鉴权|认证|权限|支付|安全(?:边界|审计|加固)|高风险|破坏性)|` +
		`\b(?:(?:[3-9]|[1-9]\d+)\+?\s+(?:files?|modules?|components?|services?|endpoints?)|multiple\s+(?:modules?|services?)|across\s+(?:files?|modules?)|` +
		`refactor(?:ing)?|rewrite|migrat(?:e|ion)|architectur(?:e|al)|public\s+api|breaking\s+change|database\s+schema|auth(?:entication|orization)?|payment|security|high[- ]risk)\b)`
	planUsage = `(?i)(?:(?:介绍|解释|说明|讲讲|聊聊|对比|比较|查询|查一下|看看)(?:一下|下)?[^\n。；！？]{0,16}/plan\b|/plan\b[^\n。；！？]{0,16}(?:和|与|跟|vs\.?)[^\n。；！？]{0,16}/[a-z][\w-]*[^\n。；！？]{0,16}(?:区别|对比|差异|不同|怎么选)|` +
		`/plan\b[^\n。；！？]{0,16}(?:是什么|是干嘛的|干什么用|有什么用|怎么用|如何用|啥意思|什么意思|的作用|的用法)|\b(?:what\s+(?:is|does)|how\s+does|explain|compare|describe)\s+[^\n.!?;]{0,24}/plan\b)`
	planDeclined = `(?i)(?:(?:不要|不用|别|无需|不必|关闭|关掉|禁用|跳过)\s*(?:用|使用|开启|启用|触发|走)?\s*/plan\b|把\s*/plan\b[^\n。；！？]{0,16}(?:关掉|关闭|禁用|去掉|取消)|\b(?:don['’]t|do\s+not|no|without|skip|disable|turn\s+off)\s+(?:use\s+|using\s+)?/plan\b)`
	finalReview  = `(?i)(?:终审|收尾|完工后|完成后|全部(?:绿灯|通过|测试通过)后|测试通过后|改完后|修改完成后|核销\s*diff|对照(?:上述|该)?计划书?(?:逐条)?核销|交付前|\bfinal\s+review\b|\bfinally\b|` +
		`\bafter\s+(?:all\s+)?(?:tests?|checks?|edits?|changes?|implementation|green)\b|\bagainst\s+(?:the\s+)?diff\b|\bpost[- ]?(?:code|edit|implementation)\b|\bof\s+(?:the\s+)?diff\b)`
	explicitColdReview = `(?i)(?:(?:^|[，,、:：\s])(?:请|帮我|务必)?\s*(?:先|重新)\s*(?:冷审|盲审|预审|审查|审阅|复核)(?:一下|一遍)?(?:这[份个]?|该|上述|以下)?(?:交接简报(?:里|中)的)?(?:实施|执行|修改|变更)?(?:计划|方案)|` +
		`(?:^|[，,、:：\s])(?:请|帮我|务必|先|重新)\s*(?:对|给)(?:这[份个]?|该|上述|以下)?(?:交接简报(?:里|中)的)?(?:实施|执行|修改|变更)?(?:计划|方案)\s*(?:先)?(?:做|跑|来|启动|进行|执行)(?:一次|一轮|1\s*轮)?(?:写(?:码)?前|事前)?(?:计划|方案)?(?:冷审|盲审|预审|审查|审阅|复核)|` +
		`(?:^|[，,、:：\s])(?:请|帮我|务必)?\s*(?:先|写(?:码)?前|动手前|执行前|实施前|落地前|改代码前)\s*(?:请|帮我|务必)?\s*(?:先)?(?:做|跑|来|启动|进行|执行)(?:一次|一轮|1\s*轮)?(?:写(?:码)?前|事前)?(?:计划|方案)?(?:冷审|预审)|` +
		`(?:写(?:码)?前|动手前|执行前|实施前|落地前|改代码前)\s*(?:请|帮我|务必)?\s*(?:先)?(?:冷审|盲审|预审|审查|审阅|复核)(?:一下|一遍)?(?:这[份个]?|该|上述|以下)?(?:实施|执行|修改|变更)?(?:计划|方案)|` +
		`\b(?:(?:run|do|perform)\s+(?:a\s+)?(?:pre[- ]?(?:code|plan)\s+(?:cold\s+|plan\s+)?(?:review|audit)|(?:cold|plan)\s+(?:review|audit)\s+(?:first|before\s+(?:coding|editing|executing|implementing)))|` +
		`(?:cold[- ]?review|pre[- ]?review)\s+(?:this|the)\s+(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?|` +
		`(?:audit|review)\s+(?:this|the)\s+(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?\s+(?:first|before\s+(?:coding|editing|executing|implementing)))\b)`
	replacePlan = `(?i)(?:(?:不要|别|不用|不再|放弃|作废|推翻|废除|忽略)\s*(?:按|沿用|继续用|执行|采用)?(?:(?:旧(?:的)?|原(?:先|来|有)?(?:的)?|上面(?:的)?|这份|该|之前(?:的)?)(?:已(?:批准|获批|确认)的)?|已(?:批准|获批|确认)的)(?:实施|执行|修改|变更)?(?:计划|方案)|` +
		`(?:旧(?:的)?|原(?:先|来|有)?(?:的)?|之前(?:的)?)(?:已(?:批准|获批|确认)的)?(?:实施|执行|修改|变更)?(?:计划|方案)(?:作废|废止|推翻|不要了|不用了)|` +
		`(?:重新|另行|从头)\s*(?:帮我|请)?(?:起草|制定|设计|出|写|规划|生成)(?:一份|一个)?(?:新(?:的)?)?(?:实施|执行|修改|变更|重构)?(?:计划|方案)|` +
		`\b(?:ignore|discard|replace|abandon|drop|scrap)\s+(?:the\s+)?(?:old|previous|prior|existing|approved)\s+(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?\b|` +
		`\b(?:draft|write|create|make)\s+a\s+new\s+(?:implementation\s+|execution\s+)?plan\b)`
	alreadyApproved = `(?i)(?:已(?:经)?(?:批准|获批|审批(?:通过)?|通过审批|确认|定稿|敲定|审定)(?:过)?的(?:这[份个]?|该|上述|以下|原)?(?:实施|执行|修改|变更|重构|改造|技术)?(?:计划|方案)|` +
		`(?:实施|执行|修改|变更|重构|改造|技术)?(?:计划|方案)(?:已经|已)(?:获批|批准|审批(?:通过)?|通过审批|审定|定稿|敲定)|(?:无需|不用|不必|不要|(?:^|[^回避防减])免(?:去|于)?)(?:(?:再|再次|重新|重复)?(?:提审|走\s*/?plan\b|出(?:新)?(?:方案|计划)|重新调研)|(?:再|再次|重新|重复)审批|(审批))|` +
		`(?:已经|已)在(?:上[一个]?|前[一个]?|旧|原)(?:窗口|会话|轮)[^\n，,。；！？.;!?]{0,12}(?:批准|获批|确认|审定|审批|冷审)|\b(?:already|pre)[- ]?approved\s+(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?\b|` +
		`\b(?:the\s+|this\s+)?(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?\s+(?:is|has\s+been|was)\s+(?:already\s+)?(?:approved|finalized|signed\s+off)\b|` +
		`\b(?:no\s+need\s+to\s+re-?approve|skip\s+re-?approval|already\s+approved\s+in\s+(?:the\s+)?(?:previous|prior|other)\s+(?:window|session|chat))\b)`
	externalExecution = `(?i)(?:(?:直接|立刻|马上|顺着|照着)(?:按(?:照)?|依(?:照)?)(?:上述|以下|下面|这[份个]?|该|此)?(?:实施|执行|修改|变更)?(?:计划|方案)(?:文件|书)?[^\r\n。；！？!?]{0,60}(?:落地|执行|实施|开工|开发|推进|修改|改造|改|做)|` +
		`(?:按(?:照)?|依(?:照)?)(?:上述|以下|下面|这[份个]?|该|此)(?:实施|执行)(?:计划|方案)(?:文件|书)?(?:直接|分批|顺序|逐步|按步骤)?[^\r\n。；！？!?]{0,20}(?:落地|执行|实施|开工|推进|修改|改造|改)|` +
		`(?:按(?:照)?|依(?:照)?)(?:上述|以下|下面|这[份个]?|该|此)(?:计划|方案)(?:文件|书)?(?:直接|分批|顺序|逐步|按步骤)[^\r\n。；！？!?]{0,20}(?:落地|执行|实施|开工|推进|修改|改造|改)|` +
		`(?:这是|以下是|下面是)(?:上[一个]?窗口(?:生成|输出|给)?的|我(?:写好|整理好|定好|准备好)?的)?(?:实施|执行)计划[^\r\n。；！？!?]{0,24}(?:按(?:照)?(?:上述|该|此|这[份个]?)?计划|直接|分批|顺序)[^\r\n。；！？!?]{0,24}(?:落地|执行|实施|开工|推进|修改|改造|改)|` +
		`(?:先)?(?:读取|读一下|看|打开)[^\r\n。；！？!?]{0,160}(?:implementation[_ -]?plan(?:[_ -][^\s\x60"'）)】]*)?\.md|` +
		`(?:实施|执行)计划(?:文件|书)(?:[:：]?[ \t]*\r?\n[^\r\n]{0,180}implementation[_ -]?plan(?:[_ -][^\s\x60"'）)】]*)?\.md)?)(?:[^\r\n。；！？!?]{0,80}|` +
		`[ \t]*(?:\r?\n[ \t]*){1,2})(?:直接|按(?:照)?(?:上述|该|此|这[份个]?)?(?:实施|执行)?计划|按步骤|分批|顺序)[^\r\n。；！？!?]{0,48}(?:落地|执行|实施|开工|推进|修改|改造|改)|` +
		`\b(?:execute|implement|follow|carry\s+out)\s+(?:the\s+|this\s+)?(?:following\s+|attached\s+|above\s+)?(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?\s+(?:directly|as\s+written|step\s+by\s+step)\b|` +
		`\bread\s+[^\r\n!?;]{0,160}implementation[_ -]?plan(?:[_ -][^\s\x60"')]*)?\.md(?:[^\r\n!?;]{0,60}|[ \t]*(?:\r?\n[ \t]*){1,2})\b(?:implement|execute|apply|follow)\b)`
	handoffBrief = `(?i)(?:(?:交接简报|上下文交接|跨窗(?:口)?交接|会话交接|换窗交接|新窗口交接|接手简报|交接摘要|交接文档|交接说明|交接提示词)|(?:这是|以下是|下面是|附上|承接|接)(?:上[一个]?|前[一个]?|旧|原)(?:窗口|会话)(?:的)?(?:交接|进度|上下文|背景|简报|摘要|总结)|` +
		`(?:新窗口(?:接手|承接|继续)|从上[一个]?窗口(?:转过来|切过来|接手|继续))|(?:帮我|请|先|给新窗口)?(?:出|给|写|生成|整理|总结|汇总)(?:一份|一个)?(?:给新窗口(?:用)?的?)?(?:上下文)?(?:交接|转移|换窗)(?:简报|摘要|总结|文档|说明|提示词|指令)|` +
		`\b(?:session\s+|context\s+|window\s+)?handoff\s+(?:brief|summary|notes?|context|prompt|doc(?:ument)?)\b|` +
		`\b(?:continuing|handing\s+off|transferred)\s+from\s+(?:the\s+)?(?:previous|prior|last|old)\s+(?:window|session|chat|conversation)\b)`
	postCompactResume = `(?i)(?:ctx_resume\s*\([^)\r\n]{0,120}\)|(?:调用|执行|运行|先用|先调|call|run|invoke)\s+[\x60"'‘“]?ctx_resume\b|\[agy-dart post-compact anchor\]|压缩后恢复|刚完成\s*/compact|\b(?:after\s+compact(?:ing)?|post[- ]?compact)\b.{0,40}\b(?:resume|continue|ctx_resume)\b)`
)

func replanRequested(text string) bool {
	for _, m := range textutil.RE(replacePlan).FindAllStringIndex(text, -1) {
		if !textutil.Match(`^\s*(?:审批|提审|评审|冷审|审查|审阅|复核|里|中|的?第)`, text[m[1]:]) {
			return true
		}
	}
	return false
}
func approvedPlan(text string) bool {
	for _, m := range textutil.RE(alreadyApproved).FindAllStringSubmatchIndex(text, -1) {
		if m[2] < 0 || !textutil.Match(`^(?:流|状态|节点|规则|接口|权限|逻辑)`, text[m[1]:]) {
			return true
		}
	}
	return false
}
func isHandoff(text string) bool {
	// A request to implement a handoff panel or API is product work, not a
	// message transferring a previously approved plan.
	const feature = `(?i)^\s*(?:功能|模块|页面|组件|面板|接口|导出|导入|模板|字段|能力|服务|API)|^\s+(?:panel|page|view|screen|component|widget|feature|module|endpoint|api|service|export|import|template|field|button|modal|drawer|tab|ui)\b`
	for _, m := range textutil.RE(handoffBrief).FindAllStringIndex(text, -1) {
		if !textutil.Match(feature, text[m[1]:]) {
			return true
		}
	}
	return false
}

func explicitReview(text string) bool {
	for _, part := range clauses(text, "。；！？!?\r\n") {
		s := strings.TrimSpace(part)
		if s != "" && !textutil.Match(finalReview, s) && textutil.Match(explicitColdReview, s) {
			return true
		}
	}
	return false
}
func slashSet(v any) map[string]bool {
	if d, ok := v.(map[string]bool); ok {
		return d
	}
	if encoded := p.Obj(v); encoded != nil {
		v = encoded["$set"]
	}
	out := map[string]bool{}
	for _, cmd := range p.List(v) {
		out[p.Str(cmd)] = true
	}
	return out
}

type reviewContext struct {
	raw, prose, withInline, plain string
	slash                         map[string]bool
}

func newReviewContext(opts Object) reviewContext {
	c := reviewContext{raw: raw(opts["rawText"]), prose: p.Str(opts["intentProse"]), slash: slashSet(opts["activeSlash"])}
	if strings.TrimSpace(c.raw) == "" {
		c.raw = ""
	}
	c.withInline = strings.TrimSpace(transcript.NoFences(c.source()))
	c.plain = strings.TrimSpace(stripInline(c.withInline))
	return c
}
func (c reviewContext) source() string {
	if c.raw != "" {
		return c.raw
	}
	return c.prose
}
func (c reviewContext) planSlash(text string) bool {
	return p.Slash(text)["plan"] || c.raw == "" && c.slash["plan"]
}

// Sample only handoff heuristics. Explicit opt-outs and post-compact markers
// need the entire request, even when it includes a large pasted plan.
func (c reviewContext) suppression() (bool, string) {
	// A normal coding task needs none of the larger handoff grammars.
	// Check the topic only, preserving the complete text for every decision.
	const topic = `(?i)计划|方案|冷审|预审|审批|提审|调研|交接|换窗|窗口|会话|接手|转移|压缩后恢复|ctx_resume|compact|plan|review|audit|approv|handoff|handing|transferred|continuing`
	if !textutil.Match(topic, c.withInline) {
		return false, ""
	}
	text := c.plain
	if textutil.Len(text) > 4500 {
		text = textutil.Cut(text, 3000) + "\n" + textutil.Tail(text, 1500)
	}
	switch {
	case explicitReview(text) && !verification.SkipsPrePlanReview(c.source()):
		return false, "explicit_request"
	case replanRequested(text):
		return false, "replan_override"
	case textutil.Match(postCompactResume, c.withInline):
		return true, "post_compact_resume"
	case approvedPlan(text):
		return true, "pre_approved_plan_handoff"
	case isHandoff(text):
		return true, "handoff_brief"
	case !c.planSlash(text) && !textutil.Match(draftPlan, text) && !DeferredEditIntent(text) && textutil.Match(externalExecution, text):
		return true, "pre_approved_plan_handoff"
	}
	return false, ""
}
func ClassifyPrePlanColdReviewSuppression(opts Object) Object {
	suppress, reason := newReviewContext(opts).suppression()
	return Object{"suppress": suppress, "reason": reason}
}

func ShouldTriggerPrePlanColdReview(opts Object) bool {
	c := newReviewContext(opts)
	if c.source() == "" {
		return false
	}
	commands := p.Slash(c.plain)
	for _, name := range []string{"swarm", "teamwork", "boost", "run-workflow", "goal", "compact", "browser", "generative_ui", "btw"} {
		if c.slash[name] || commands[name] {
			return false
		}
	}
	if textutil.Match(settingsOnly, c.prose) || DebugDiscussion(c.prose) || textutil.Match(planUsage, c.plain) || textutil.Match(planDeclined, c.plain) {
		return false
	}
	suppress, reason := c.suppression()
	if suppress {
		return false
	}
	request := ExtractProseForIntent(c.source(), true)
	execute := HasSubstantiveExecutionIntent(request)
	possible := textutil.Match(feasibility, c.prose)
	if reason == "explicit_request" {
		return execute || !possible && !textutil.Match(diagnostic, c.prose)
	}
	if commands["plan"] || c.raw == "" && c.slash["plan"] || DeferredEditIntent(c.prose) || textutil.Match(draftPlan, c.prose) {
		return execute || !possible
	}
	if !execute {
		return false
	}
	work := requestedWork(request)
	return CountDistinctFileRefs(work) >= 3 || textutil.Match(highRisk, work) && !textutil.Match(trivial, work)
}
