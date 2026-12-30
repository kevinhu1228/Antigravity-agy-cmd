// Package intent extracts user constraints and routing signals. Topic
// heuristics may sample long messages. Authorizations always use every clause.
package intent

import (
	"cmp"
	"strings"
	"unicode"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

// Declining Boost or a light executor is distinct from a session-wide ban
// on subagents. The latter also applies to mandatory review.
const (
	vetoZH         = `(?:不得|不能|不可|不用|不要|不使用|别|无需|禁止|严禁|不准|不许|切勿|关闭|不允许|勿)\s*(?:再|去|擅自|私自|自动|随意|允许|放行|恢复)?`
	actionZH       = `(?:(?:调用|使用|启用|开启|启动|起|开|用|派|派遣|派发|派生|创建|拉起|调起|调|转给)\s*)?(?:任何\s*)?`
	agentZH        = `(?:多智能体|子智能体|子代理|子模型|invoke_subagent)`
	vetoEN         = `\b(?:no|without|skip|disable|forbid|ban|never|do\s+not|don['’]t)\s+(?:(?:use|call|invoke|spawn|launch|create|dispatch|start|run)\s+)?(?:any\s+)?`
	agentVeto      = `(?i)` + vetoZH + `(?:委派|派工|` + actionZH + agentZH + `)|(?:仅|只)(?:用|在)?主(?:线程|会话)|主(?:会话|线程)自己做|` + vetoEN + `(?:sub[- ]?agents?|invoke_subagent|delegation|delegate)\b`
	executorVeto   = `(?i)` + vetoZH + actionZH + `(?:/?boost|轻(?:量)?模型|轻执行)|` + vetoEN + `(?:/?boost|light(?:weight)?\s+models?)\b`
	agentAllowZH   = `(?i)(?:允许|恢复|放开|放行|解除(?:禁止|限制)?|可以|重新(?:允许|开启|启用|使用|调用)|开启|启用)\s*(?:再|继续)?(?:调用|使用|启用|派发|派生|起|派|用)?\s*` + agentZH + `|取消\s*(?:禁止|禁用)\s*(?:调用|使用)?\s*` + agentZH
	agentAllowEN   = `(?i)\b(?:allow|re-?enable|enable|resume|permit|unblock|lift\s+(?:the\s+)?ban\s+on)\s+(?:(?:using|calling|invoking|spawning)\s+)?(?:sub[- ]?agents?|invoke_subagent|delegation)\b`
	policyQuestion = `(?i)^(?:请问|(?:现在)?是否|为什么|为何|怎么|如何|什么是|啥是|(?:请|帮我)?(?:解释|介绍|讨论|说明|聊聊|讲讲|告诉我)|(?:please\s+)?(?:why|how|what\s+(?:is|are|does)|explain|describe|discuss)\b)|(?:后(?:还是|仍然|依然)(?:会)?(?:执行|调用|触发|生效)|是什么意思|什么意思|怎么生效|如何生效|有什么用|的作用)[？?]*$`
	quoteMarks     = "「『“‘\"'\x60"
	policyQuote    = `「[^」\r\n]+」|『[^』\r\n]+』|“[^”\r\n]+”|‘[^’\r\n]+’|"[^"\r\n]+"|'[^'\r\n]+'|\x60[^\x60\r\n]+\x60`
	quoteIntro     = `(?i)(?:(?:比如|例如|譬如|像|假设|当)\s*(?:用户)?(?:说|输入|发|写|提到)?|(?:用户)?(?:说|输入|发|提到)|讨论|解释|测试|检查|验证|示例|例句|例子|引文|引述|引用|转述|原文|原话|\b(?:for example|example|sample|quote|quoted text|user said))(?:中|里|是|为)?\s*[:：]?\s*$`
	quoteOutro     = `(?i)^\s*(?:只(?:是|作)|仅(?:是|为)|是)?(?:一句|一段|一个)?(?:引述|引用|示例|例子|例句|原话|原文)|^\s*(?:is\s+)?(?:just\s+)?(?:a[n]?\s+)?(?:quote|quotation|example)\b`
	policyStart    = `^(?:` + agentAllowZH + `|` + agentAllowEN + `|` + agentVeto + `)`
	policySubject  = `(?i)委派|派工|智能体|子代理|子模型|主线程|主会话|agent|delegat`
	lightRequested = `(?i)(?:(?:用|使用|调用|派|派遣|派发|启动|开一个?|开启|启用|切到|交给|让|通过)\s*(?:一个?|个)?\s*(?:flash(?:_lite)?|same_low|轻(?:量)?模型|轻执行|本模型低思考|self\s*(?:子智能体|子代理|模型)|子智能体|子代理|invoke_subagent)|` +
		`\b(?:use|call|invoke|spawn|dispatch|delegate\s+to)\s+(?:an?\s+)?(?:flash(?:_lite)?|same_low|light(?:weight)?|self)\s*(?:sub[- ]?agent|worker|model)?\b)`
	modelSwitchVeto = `(?i)(?:禁止|不要|不得|不允许|别|勿|无需)\s*(?:切换|更换|换|切)\s*(?:模型|model)|(?:保持|沿用|跟随)\s*(?:当前|本(?:次)?|原(?:来)?)\s*(?:窗口)?模型|(?:子智能体|子代理|子模型)\s*(?:模型)?\s*(?:跟随|沿用)\s*当前窗口|` +
		`(?:全程|一直|继续|严格|统一)?\s*锁定\s*(?:(?:当前|本(?:次)?|原(?:来)?)\s*(?:窗口)?\s*(?:模型|model)|[\x60"'‘“]?(?:Gemini(?:\s*\d(?:\.\d)?)?|Neon|Carbon|Helium|Hydrogen|Claude|Opus|Sonnet|GPT(?:-\d(?:\.\d)?)?|Orchestrator)\b)|` +
		`(?:绝不|决不|不要|不得|严禁|禁止|不许|别|勿)\s*(?:使用|用|切到?|换到?|降级(?:到|成|为)?)\s*(?:低等|低配|更低|较弱|弱|便宜|轻量?)\s*(?:模型|model)|(?:严禁|禁止|不要|不得|不允许|别|勿)\s*(?:模型|model)\s*降级|` +
		`\b(?:inherit\s+(?:the\s+)?current\s+model|do\s+not\s+(?:switch|downgrade)\s+models?|no\s+model\s+(?:switch|downgrade)|lock(?:ed)?\s+(?:to|on)\s+(?:this|the\s+current)\s+model)\b`
	usageQuestion = `(?i)^(?:(?:命令|指令)\s*)?(?:有什么(?:用|作用|区别|效果|影响)|是什么(?:意思|作用|功能)?|什么意思|怎么(?:用|使用|开启|触发)|如何(?:用|使用|开启|触发)|干什么(?:的|用)?|用来干(?:嘛|什么)|介绍|解释|说明|用法|文档|和\s*/?\w+|与\s*/?\w+|vs\.?\s*/?\w+|\b(?:what\s+(?:is|does)|how\s+(?:does|to)|explain|meaning|usage|help)\b)`
	questionTopic = `(?i)(?:吗|呢|什么|怎么|如何|为何|为什么|是否|能否|可不可以|\b(?:what|why|how)\b)`
	questionAux   = `(?i)\b(?:does|did|can|is|are|should)\b`
	questionWord  = questionTopic + "|" + questionAux
)

func markQuestions(s string) string {
	if !strings.ContainsAny(s, "?？") {
		return s
	}
	// A question can be followed immediately by the next instruction.
	// Leave query parameters in paths like /api?q=1 alone.
	return textutil.RE(`\?[\pL\pN_.%-]+=|[?？]`).ReplaceAllStringFunc(s, func(mark string) string {
		if strings.HasSuffix(mark, "=") {
			return mark
		}
		return "？\n"
	})
}

func unquoted(s string) string {
	if !strings.ContainsAny(s, quoteMarks) {
		return s
	}
	return textutil.RE(policyQuote).ReplaceAllString(s, " ")
}

func questionClauses(s string) []string {
	s = markQuestions(s)
	if strings.Contains(s, "？") {
		// Keep a hypothetical or choice question together before splitting
		// on commas. A conditional instruction without a question still applies.
		// Split only sentence-final periods. File names and versions can
		// appear inside the question.
		s = strings.Join(clauses(s, "\n。；！;!"), "\n")
		s = textutil.RE(`(?i)(?:如果|假如|如要|\bif\b|[，,]\s*(?:还是|or\b)).*？`).ReplaceAllString(s, "？")
	}
	return clauses(s, "\n，。；！,;!")
}

// DirectiveText excludes attributed examples and questions from permissions.
// Always supply the complete, unfenced user prose.
func DirectiveText(s string) string {
	s = stripPolicyExamples(s)
	parts := questionClauses(s)
	changed := false
	for i, part := range parts {
		clause := strings.TrimSpace(part)
		if strings.HasSuffix(clause, "吗") || strings.HasSuffix(clause, "？") {
			parts[i], changed = "", true
		} else if textutil.Match(policyQuestion, clause) {
			// A separate veto can accompany an explanation. Never turn its
			// subject into a grant just because it follows a conjunction.
			_, tail, _ := strings.Cut(clause, "并且")
			parts[i] = ""
			if textutil.Match(`^\s*`+vetoZH, tail) {
				parts[i] = tail
			}
			changed = true
		}
	}
	if changed {
		// Replacing line breaks with commas could split a multiline negation.
		return strings.Join(parts, "\n")
	}
	return s
}

// Strip only attributed examples before splitting clauses. Punctuation inside
// a quote must not create a fresh grant; a real directive after it must still
// take effect. Keep the original request intact for every non-policy consumer.
func stripPolicyExamples(s string) string {
	if !strings.ContainsAny(s, quoteMarks) {
		return s
	}
	var b strings.Builder
	last, left := 0, 0
	question, list := false, false
	for _, span := range textutil.RE(policyQuote).FindAllStringIndex(s, -1) {
		start, end := span[0], span[1]
		// A question can discuss several quoted phrases in one clause.
		lead := s[left:start]
		left = end
		parts := questionClauses(strings.TrimRightFunc(lead, unicode.IsSpace))
		sameClause := len(parts) == 1 && !strings.Contains(lead, "\n")
		clause := strings.TrimSpace(parts[len(parts)-1])
		question = question && sameClause || textutil.Match(policyQuestion, clause)
		colon := strings.HasSuffix(clause, ":") || strings.HasSuffix(clause, "：")
		// A colon can introduce a list of quoted lines. A new paragraph
		// or text outside the quotes ends that list.
		intro := textutil.Match(quoteIntro, lead)
		next := list && strings.TrimSpace(lead) == "" && strings.Count(lead, "\n") == 1
		tail := strings.TrimLeft(s[end:], " \t\r")
		list = (colon && (question || intro) || next) && (tail == "" || tail[0] == '\n')
		splitsQuestion := question && len(questionClauses(s[start:end])) > 1
		if !list && !splitsQuestion && !intro && !textutil.Match(quoteOutro, s[end:]) {
			continue
		}
		b.WriteString(s[last:start])
		// A label and its predicate still belong to the question. A full
		// quoted example after a colon can precede a separate directive.
		inline := question && !colon && (textutil.Match(questionTopic, clause) ||
			textutil.Match(policyStart, strings.TrimLeftFunc(s[end:], unicode.IsSpace)))
		if inline || question && policyQuestionTail(tail, !splitsQuestion) {
			b.WriteByte(' ')
		} else {
			b.WriteByte('\n')
		}
		last = end
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

func policyQuestionTail(s string, label bool) bool {
	if label && s != "" && textutil.RE(policyStart).FindString(s) == strings.TrimRight(s, "。.") {
		return true
	}
	// Allow one linking character between the quote and the question word.
	// A later question word may be part of a separate instruction.
	if i := strings.IndexAny(s, quoteMarks+"\n，。；！？,;!?."); i >= 0 {
		s = s[:i]
	}
	word := textutil.RE(questionTopic).FindStringIndex(s)
	return word != nil && textutil.Len(s[:word[0]]) <= 1 &&
		textutil.Match(policyStart, strings.TrimSpace(s[word[1]:]))
}

const lightVeto = `(?i)` + vetoZH + actionZH + `(?:flash(?:_lite)?|same_low|self|轻(?:量)?模型|轻执行)|` +
	vetoEN + `(?:an?\s+)?(?:flash(?:_lite)?|same_low|self|light(?:weight)?)\b`

// DelegationRestrictions takes the already filtered instructions so a
// callback can reuse the same text for retry limits and model restrictions.
func DelegationRestrictions(directives string) (delta string, lock bool) {
	return policyDelta(directives), noLight(directives)
}

func DeclinesModelSwitch(s string) bool { return noLight(DirectiveText(s)) }
func noLight(s string) bool {
	return textutil.Match(modelSwitchVeto, s) || textutil.Match(lightVeto, s)
}
func ExplicitlyRequestsLightSelf(s string) bool {
	text := DirectiveText(s)
	return textutil.Match(lightRequested, text) && !noLight(text)
}

func AllowsSubagents(s string) bool { return allowsSubagents(DirectiveText(s)) }
func allowsSubagents(s string) bool {
	// Only the immediately preceding word can negate the permission. Scan
	// each whitespace run once instead of rescanning an ever-growing prefix.
	for _, rule := range []struct{ verb, negation string }{
		{agentAllowZH, `(?:不要|不得|不能|不可|不准|不许|禁止|严禁|切勿|不|别|勿|禁|没|未)$`},
		{agentAllowEN, `(?i)(?:not|don['’]t|never)$`},
	} {
		for _, hit := range textutil.RE(rule.verb).FindAllStringIndex(s, -1) {
			prefix := strings.TrimRightFunc(s[:hit[0]], unicode.IsSpace)
			// The longest negator above is seven UTF-8 bytes.
			if !textutil.Match(rule.negation, prefix[max(0, len(prefix)-8):]) {
				return true
			}
		}
	}
	return false
}

// ResolveSubagentPolicyDelta returns "forbid", "allow", or the empty
// string (no change). The last explicit, non-exemplary clause wins.
func ResolveSubagentPolicyDelta(prose string) string {
	return policyDelta(DirectiveText(prose))
}
func policyDelta(prose string) string {
	if !textutil.Match(policySubject, prose) {
		return ""
	}
	result := ""
	for _, part := range editClauses(prose) {
		clause := strings.TrimSpace(part)
		if clause == "" {
			continue
		}
		switch {
		case textutil.Match(agentVeto, clause):
			result = "forbid"
		case allowsSubagents(clause):
			result = "allow"
		}
	}
	return result
}

func leadingSlash(s string) (name, tail string) {
	s = strings.TrimSpace(s)
	if !strings.HasPrefix(s, "/") {
		return "", ""
	}
	head, tail := s[1:], ""
	if i := strings.IndexAny(head, " \t\n\r\f\v"); i >= 0 {
		head, tail = head[:i], strings.TrimSpace(head[i:])
	}
	return strings.ToLower(head), tail
}
func LeadingGoalSlash(s string) bool  { name, _ := leadingSlash(s); return name == "goal" }
func LeadingSwarmSlash(s string) bool { name, _ := leadingSlash(s); return name == "swarm" }

var agentCounts = map[string]int{"一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
	"多": 0, "几": 0, "multiple": 0, "two": 2, "three": 3}

// ExplicitDelegation accepts a task imperative, not a mention, model
// preference or permission to use agents in the future. Keep the scope
// instead of retaining the user's text for callbacks without a transcript.
func ExplicitDelegation(text string) Object {
	var grant Object
	if slash := ParseLeadingAuthorizedSlashCommand(text); slash != "" {
		grant = Object{"scope": slash}
	}
	// A local withdrawal cancels the preceding request, without changing
	// the session ban or treating e.g. "取消发布" as a delegation instruction.
	const withdraw = `^(?:(?:还是|这次|本轮)?(?:算了|(?:不|` + vetoZH + `)派了?)|(?:取消|撤回)(?:刚才的)?(?:请求|派工)|never\s*mind|cancel\s+(?:that|the)\s+request)$`
	prose := unquoted(ExtractProseForIntent(text, true))
	for _, sentence := range clauses(markQuestions(prose), "\n。！;；!") {
		question := textutil.Match(`？|吗\s*$|怎么|如何|用法|什么意思`, sentence) || textutil.Match(policyQuestion, strings.TrimSpace(sentence))
		for _, part := range textutil.RE(`[,，]+`).Split(sentence, -1) {
			part = strings.ToLower(strings.TrimSpace(part))
			if grant == nil && !question {
				grant = agentClause(part)
			} else if grant != nil && textutil.Match(withdraw, part) {
				grant = nil
			}
		}
	}
	return grant
}

func agentClause(s string) Object {
	const request = `(?i)^(?:(?:调用|使用|派遣?|派发|启动|开|用|让|交给|安排|创建|拉起|调起)\s*(?:([1-9一二两三四五六七八九多几])?(?:个|名))?|(?:please\s+)?(?:use|call|invoke|spawn|launch|start|create|delegate to)\s+(?:(an?|one|two|three|multiple|[1-9])\s+)?)\s*(?:(research|self|deepcoder|deepinvestigator|flash_lite|flash)\s*)?(?:子智能体|子代理|invoke_subagent\b|sub[- ]?agents?\b)`
	// Without a direct request marker, require a standalone command or an action.
	const action = `^(?:$|[:：.!]|吧$|去|来|帮|负责|做|并行|分别|独立|继续|处理|完成|执行|实现|排查|检查|查|看|找|分析|定位|调试|修|改|写|开发|审|复核|复查|测试|跑|验证|调查|研究|搜索|整理|总结|(?:to|for|on|with|and|now|please)\b)`
	task := textutil.RE(`^(?:(?:这次|本次|本轮|现在|请你?|帮我|麻烦|直接|先|再|并行?|继续)\s*){0,4}`).ReplaceAllString(s, "")
	reuse := textutil.RE(`^(?:(?:复用|联系|让)\s*(?:原来?的?|之前的|上次的|已有的?)(?:子代理|子智能体)|(?:please\s+)?(?:message|reuse) (?:the )?(?:previous |existing )?sub[- ]?agent\b)`).FindString(task)
	define := textutil.RE(`^(?:定义(?:一个)?子(?:代理|智能体)|(?:please\s+)?define a sub[- ]?agent\b)`).FindString(task)
	direct := textutil.Match(`请|帮我|麻烦`, strings.TrimSuffix(s, task)) || strings.HasPrefix(task, "please ")
	isRequest := func(head string) bool {
		return head != "" && (direct || textutil.Match(action, strings.TrimSpace(task[len(head):])))
	}
	if isRequest(reuse) {
		return Object{"scope": "send_message"}
	}
	if isRequest(define) {
		return Object{"scope": "define_subagent"}
	}
	m := textutil.RE(request).FindStringSubmatch(task)
	if m == nil || !isRequest(m[0]) {
		return nil
	}
	// A plural without a count permits one batch only.
	count := m[1] + m[2]
	limit, known := agentCounts[count]
	if !known {
		limit = 1
		if count == "" && strings.HasSuffix(m[0], "agents") {
			limit = 0
		} else if n := strings.Index("123456789", count); count != "" && n >= 0 {
			limit = n + 1
		}
	}
	return Object{"scope": cmp.Or(m[3], "agent"), "limit": limit}
}

func LeadingAutonomySlash(s string) bool {
	name, _ := leadingSlash(s)
	return autonomySlash(name)
}

func autonomySlash(name string) bool {
	return p.OneOf(name, "swarm", "teamwork", "boost", "run-workflow")
}

func slashQuestion(tail string) bool {
	return textutil.Match(usageQuestion, tail) ||
		(strings.HasSuffix(tail, "?") || strings.HasSuffix(tail, "？")) && textutil.Match(questionWord, tail)
}

// NativeTaskCommand distinguishes a new task from a question about a command.
func NativeTaskCommand(s string) string {
	name, tail := leadingSlash(s)
	if (name == "goal" || autonomySlash(name)) && !slashQuestion(tail) {
		return name
	}
	return ""
}

func ParseLeadingAuthorizedSlashCommand(s string) string {
	name := NativeTaskCommand(s)
	if name == "" || name == "goal" || ResolveSubagentPolicyDelta(ExtractProseForIntent(s, true)) == "forbid" {
		return ""
	}
	return name
}
