package intent

import (
	"path"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

const (
	// Longer extensions precede shorter prefixes. Go's regexp picks the
	// first alternative; the trailing delimiter check runs after the match.
	fileToken        = `(?i)(?:^|[\s"'\x60(\[（，,、:：;；])((?:[A-Za-z]:[\\/])?(?:[\w.-]+[\\/])*[\w.-]+\.(?:json|[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|css|cs|cpp|cc|c|html|hpp|h|swift|vue|svelte|scss|less|ya?ml|toml|sql|sh|ps1|md))`
	exclude          = `(?i)不要|不用|不必|禁止|不得|无需|请勿|别(?:改|动|修|重构|补)|不(?:修改|改动|重构|补)|\b(?:do not|don['’]t|without|never|skip)\b`
	onlyVeto         = `(?i)^(?:只|仅|only)`
	editVeto         = `(?i)(?:也)?(?:先)?(?:别|不要|不用|不必|勿|禁止)(?:修改|改变|改动|改代码|动代码|写代码|改|动|写|修)|只(?:看|查|分析|解释|排查|定位|跑|运行)|仅(?:分析|排查|查看|解释|定位)|\b(?:do\s+not|don'?t)\s+(?:edit|modify|change|fix)|\bonly\s+(?:analyze|explain|check|inspect|diagnose|run)\b`
	publicInterface  = `(?i)(?:(?:外部|公共|公开|对外)接口|对外\s*api|\b(?:the\s+)?public\s+api\b)`
	scopedTarget     = `(?i)^(?:(?:插件|客户端|模型|系统|项目|数据库)?(?:配置(?:文件)?|设置)|插件|环境变量|数据库结构|接口|` + publicInterface + `|测试(?:文件|用例)?|(?:the\s+)?(?:plugin|(?:plugin\s+|client\s+|model\s+)?(?:settings|config(?:uration)?)|environment variables?|database schema|tests?))$`
	scopedPath       = `(?i)^(?:(?:[\w.-]+[\\/])+[\w.-]*|[\w-]+\.[a-z0-9.]+|[\w./\\-]+\s*(?:目录)?(?:以外|之外)的文件)$`
	listMarker       = `(?:[-*+•]|\d+[.)、])(?:[ \t]+\[ \])?`
	instructionStart = `(?im)(?:^[ \t]*(?:` + listMarker + `)?|[，,。；;！!]|之前)\s*(?:[这本][轮次]|当前|暂时)?(?:请)?(?:先)?`
	approval         = `(?:确认|批准|同意|点头)`
	instructionEnd   = `(?:$|[，,。；;！!.])`
	followUpEdit     = `(?:改|修|写|动|执行|实施|(?:处理|做|重构|优化)` + instructionEnd + `)`
	noConfirmation   = `(?:不用|无需|不必)(?:先|再)?(?:等)?(?:问我|我?` + approval + `)`
	waitApproval     = `(?:等|让)(?:我|用户)` + approval
	readOnlyClause   = instructionStart + `(?:只读(?:就好)?|read[- ]only)\s*` + instructionEnd
	// A standalone request to wait defers the task. When approval is
	// tied to a later action it must apply to editing, e.g. not a release.
	waitForEdit  = instructionStart + waitApproval + `(?:` + instructionEnd + `|(?:之?后|了)?(?:再|才能?)` + followUpEdit + `)`
	beforeEdit   = `(?:改动|修改|编辑|写)(?:代码|文件)?之?前(?:请)?(?:先|务必先)?[^。；！？.;!?]{0,24}(?:复述|确认|对齐|告知|说明|汇报|出方案|给方案|提方案|讨论|沟通|审批|批准)`
	planFirst    = `先[^。；！？.;!?]{0,24}(?:复述(?:计划|方案)|确认(?:范围|方案|计划)|对齐(?:范围|方案|需求)|(?:出|给)(?:方案|计划)|` + waitApproval + `)[^。；！？.;!?]{0,16}(?:再|后)`
	confirmFirst = `(?:` + approval + `|对齐)(?:范围|方案|计划)?之?后(?:再|才)|先确认了?再`
	beforeEditEN = `\bbefore\s+(?:editing|modifying|changing|writing)`
	deferred     = waitForEdit + `|` + beforeEdit + `|(?:` + planFirst + `|` + confirmFirst + `)` + followUpEdit +
		`|` + beforeEditEN + `(?:\s+(?:any\s+)?(?:code|files?))?[^.!?;]{0,40}\b(?:confirm|restate|align|review|ask|approve|plan)\b` +
		`|\b(?:confirm|restate|align|review|approve)\b[^.!?;]{0,40}` + beforeEditEN + `\b`
	diagnostic = `(?i)(?:为什么|为何|怎么回事|什么原因|啥原因|什么问题|哪[里儿](?:有|出了)?(?:问题|错|bug)|问题出在哪|错在哪|怎么会|什么意思|分析|解释|诊断|评估|定位|查一下|看看|` +
		`(?:跑|运行|执行|测)一下|\b(?:why\s+(?:is|does|did|are|do)|what(?:'s|\s+is)\s+(?:wrong|causing|the\s+(?:cause|error|issue|reason))|how\s+come|explain|analyze|diagnose|investigate)\b)`
	joinedAction   = `(?:并且?|然后|\b(?:and|then)\b)\s*`
	repairLead     = `(?:帮我|请|顺便|直接|一起|再|去|试着|继续)\s*`
	directMutation = `(?i)(?:修(?:复|好|一下|掉|通|正)|改(?:一下|好|掉|正)|解决(?:掉|一下)?|重构|实现|新增|加上|补上|跑通|^(?:(?:先)?(?:修|改|加(?:[^载]|$))|补)|` + repairLead + `(?:修改|改|修)|\b(?:(?:apply\s+(?:a|the)\s+)?fix|resolve|repair|refactor|implement)\b|\bpatch\s+(?:it|this|the|all|failing|broken|test|tests|build|bug|error|issue))`
	feasibility    = `(?i)(?:能不能|可不可以|能否|是否(?:可以|支持|能够)|有没有办法|行不行|支不支持|\b(?:can\s+(?:we|you|it)|could\s+(?:we|you)|is\s+it\s+possible|does\s+it\s+support)\b)`
	editZH         = `修复|修好|修掉|修一下|修改|改动|改一下|改好|实现|编写|重写|重构|优化|迁移|升级|改造|替换|删除|移除|清理|新增|添加|增加|集成|接入|补齐|补全|补上|加上|跑通|解决`
	editEN         = `\b(?:fix|resolve|repair|patch|implement|build|create|add|integrate|refactor|rewrite|migrate|upgrade|update|modify|edit|change|remove|delete|extract|wire\s+up|hook\s+up)\b`
	substantive    = `(?i)(?:(?:帮我|请|直接|立即|马上|开始|顺手|一起)?\s*(?:` + editZH + `|开发|做成)|` + editEN + `)`
	settingsOnly   = `(?i)(?:把\s*(?:cmd|agy[-_]?cmd)?\s*(?:自动)?(?:重试|轻执行|门禁)(?:次数|模式|档位)?\s*(?:改成|设为|调成|调到|设置为)|修改\s*(?:自动)?(?:重试|轻执行|门禁)配置)`
	inlineCode     = `\x60[^\x60\r\n]+\x60`
	webURL         = `(?i)https?://\S+`
)

// Keep dots in file names, versions and URLs. A sentence-final period is
// a boundary only before whitespace or the end of the message.
func clauses(text, separators string) []string {
	var out []string
	start := 0
	for i, r := range text {
		if r == '.' {
			if i+1 < len(text) {
				next, _ := utf8.DecodeRuneInString(text[i+1:])
				if !unicode.IsSpace(next) {
					continue
				}
			}
		} else if !strings.ContainsRune(separators, r) {
			continue
		}
		out = append(out, text[start:i])
		start = i + utf8.RuneLen(r)
	}
	return append(out, text[start:])
}
func editClauses(s string) []string { return clauses(s, "\n，。；！？,;!?") }
func fileTokens(s string, visit func(start, end int, file string)) {
	if !strings.Contains(s, ".") {
		return
	}
	for _, m := range textutil.RE(fileToken).FindAllStringSubmatchIndex(s, -1) {
		if m[1] < len(s) {
			next, _ := utf8.DecodeRuneInString(s[m[1]:])
			if !unicode.IsSpace(next) && !strings.ContainsRune("\"'\x60)]），,、。:：;；!?！？", next) {
				continue
			}
		}
		visit(m[0], m[1], s[m[2]:m[3]])
	}
}
func distinctFiles(text string) map[string]bool {
	files := map[string]bool{}
	if !strings.Contains(text, ".") {
		return files
	}
	clean := textutil.RE(webURL).ReplaceAllString(transcript.NoFences(text), " ")
	fileTokens(clean, func(_, _ int, file string) { files[strings.ToLower(strings.ReplaceAll(file, `\`, "/"))] = true })
	return files
}
func CountDistinctFileRefs(text string) int { return len(distinctFiles(text)) }

// With a restriction list remove only the excluded files, including
// references in earlier clauses of the same request.
func withoutFiles(s string, protected ...string) string {
	var b strings.Builder
	start := 0
	fileTokens(s, func(a, z int, name string) {
		if len(protected) != 0 && !protectedFile(name, protected) {
			return
		}
		b.WriteString(s[start:a])
		b.WriteByte(' ')
		start = z
	})
	if start == 0 {
		return s
	}
	b.WriteString(s[start:])
	return b.String()
}
func stripInline(s string) string {
	if !strings.Contains(s, "\x60") {
		return s
	}
	return textutil.RE(inlineCode).ReplaceAllString(s, " ")
}

func HasCodeEditTaskSignal(text string) bool {
	if CountDistinctFileRefs(text) > 0 {
		return true
	}
	clean := transcript.NoFences(text)
	if strings.Contains(clean, "\x60") {
		for _, m := range textutil.RE(`\x60([^\x60\r\n]{1,120})\x60`).FindAllStringSubmatch(clean, -1) {
			inner := strings.TrimSpace(m[1])
			if inner != "" && !textutil.Match(`[^\x00-\x7f]`, inner) && (textutil.Match(`(?:[\\/._]|--|\(\))`, inner) || textutil.Match(`^[A-Za-z_][A-Za-z0-9_./:@-]*$`, inner)) {
				return true
			}
		}
		clean = stripInline(clean)
	}
	for _, part := range textutil.RE(`[，,。！？\n;；]`).Split(clean, -1) {
		if part != "" &&
			!textutil.Match(`(?:这段话|口播稿|文稿|文案|逐字稿|台词|正文|润色|语病|错别字)`, part) &&
			textutil.Match(`(?i)(?:`+editZH+`|修通|改正|改掉|`+editEN+`)`, part) &&
			textutil.Match(`(?i)(?:bug|报错|出错|异常|失败|测试|单测|用例|断言|编译|构建|源码|代码|脚本|函数|方法|接口|api|组件|模块|配置|路由|钩子|插件|文件|目录|仓库|依赖|样式|页面|数据库|schema|逻辑|\b(?:function|method|class|file|test|build|error|issue|endpoint|route|config|hook|plugin|script|component|module|logic)\b)`, part) {
			return true
		}
	}
	return false
}

// Only the cost estimate uses this projection. It cannot authorize an edit.
func requestedWork(s string) string {
	if !textutil.Match(exclude, s) {
		return s
	}
	parts := editClauses(s)
	var exclusions editExclusions
	for i, part := range parts {
		if spans := negationSpans(part, exclude); len(spans) > 0 {
			positive, _ := exclusions.split(part)
			parts[i] = positive[:min(spans[0][0], len(positive))]
		}
	}
	work := strings.Join(parts, "，")
	if len(exclusions.files) > 0 {
		work = withoutFiles(work, exclusions.files...)
	}
	return work
}

// Interpret the same negative spans for routing and work estimates.
// “分别” distributes the work. Waiving a question leaves the task intact.
func negationSpans(s, pattern string) [][]int {
	spans := textutil.RE(pattern).FindAllStringIndex(s, -1)
	return slices.DeleteFunc(spans, func(m []int) bool {
		return strings.HasPrefix(s[m[0]:], "别") && strings.HasSuffix(s[:m[0]], "分") ||
			textutil.Match("^"+noConfirmation, s[m[0]:])
	})
}

func vetoRange(s string) []int {
	for _, m := range negationSpans(s, editVeto) {
		matched, tail := s[m[0]:m[1]], s[m[1]:]
		if textutil.Match(onlyVeto, matched) {
			return m
		}
		if matched[0] < utf8.RuneSelf {
			if textutil.Match(`(?i)^\s+(?:other|unrelated|any\s+other)`, tail) {
				continue
			}
		} else if textutil.Match(`^\s*(?:别的|其他|其它|无关|其余|任何其他文件$)`, tail) {
			continue
		}
		return m
	}
	return nil
}
func DeferredEditIntent(s string) bool {
	if textutil.Match(noConfirmation, s) {
		s = textutil.RE(noConfirmation).ReplaceAllString(s, " ")
	}
	return textutil.Match(deferred, s)
}

// Keep scope detection and cost estimation on the same set of targets.
type editExclusions struct {
	files, topics        []string
	postposed, publicAPI bool
}

func editPath(name string) string {
	return path.Clean(strings.ToLower(strings.ReplaceAll(name, "\\", "/")))
}

func protectedFile(name string, protected []string) bool {
	name = editPath(name)
	for _, denied := range protected {
		if denied == "." || name == denied || strings.HasPrefix(name, denied+"/") ||
			strings.HasSuffix(name, "/"+denied) || strings.HasSuffix(denied, "/"+name) {
			return true
		}
	}
	return false
}

// Return the work before a veto and whether it stops all editing.
func (e *editExclusions) split(part string) (string, bool) {
	veto := vetoRange(part)
	if veto == nil {
		return part, false
	}
	if textutil.Match(onlyVeto, part[veto[0]:veto[1]]) {
		return "", true
	}
	targets := strings.TrimSpace(part[veto[1]:])
	part = part[:veto[0]]
	post := targets == ""
	if post {
		// "b.go 先不要改" names one protected item, not a second task.
		targets, part, e.postposed = strings.TrimSpace(part), "", true
	}
	list := textutil.RE(`(?i)、|和|或|以及|及|与|\s+(?:and|or)\s+`).Split(targets, -1)
	if post && len(list) != 1 {
		return "", true
	}
	for _, target := range list {
		target = strings.Trim(strings.TrimSpace(target), "\"'\x60")
		switch {
		case textutil.Match(scopedTarget, target):
			e.publicAPI = e.publicAPI || textutil.Match(publicInterface, target)
			if post {
				e.topics = append(e.topics, target)
			}
		case textutil.Match(scopedPath, target) && (!post || CountDistinctFileRefs(target) == 1):
			e.files = append(e.files, editPath(target))
		default:
			return part, true
		}
	}
	return part, false
}

// “实现只读模式” names the feature to implement. Mask only an
// immediate object, leaving every other restriction in the request.
func readOnlyContext(s string) string {
	if strings.Contains(s, "只读模式") {
		return textutil.RE(substantive+`[ \t]*只读模式`).ReplaceAllString(s, " ")
	}
	return s
}

// Only a completely recognized list of protected targets permits unrelated
// implementation to continue. Mixed or unrecognized targets keep the veto.
func HasExplicitNoEditIntent(prose string) bool {
	return explicitNoEdit(prose, readOnlyContext(prose))
}

func explicitNoEdit(prose, context string) bool {
	if prose == "" {
		return false
	}
	if DeferredEditIntent(prose) || textutil.Match(readOnlyClause+`|(?i)只读(?:审查|审阅|检查|分析|模式)|(?:只|仅)(?:审查|审阅|检查)|\b(?:read[- ]only|only)\s+(?:review|inspect|check)\b`, context) {
		return true
	}
	if vetoRange(prose) == nil {
		return false
	}
	var excluded editExclusions
	var work []string
	for _, clause := range clauses(markQuestions(prose), "\n，。；！,;!") {
		part, all := excluded.split(clause)
		if all {
			return true
		}
		words := withoutFiles(part)
		if textutil.Match(`(?i)^[-*\s]*(?:请|帮我|请帮我)?(?:审查|审阅|检查|分析|解释|评估|不修改|不改动|(?:please\s+)?review\b)`, words) {
			continue
		}
		if textutil.Match(substantive, words) && taskClause(strings.TrimSpace(unquoted(words)), "", true) {
			work = append(work, part)
		}
	}
	if len(work) == 0 {
		return true
	}
	request := strings.Join(work, "\n")
	if excluded.publicAPI && textutil.Match(publicInterface, request) {
		return true
	}
	for _, target := range excluded.topics {
		if strings.Contains(request, target) {
			return true
		}
	}
	files := distinctFiles(request)
	for file := range files {
		if !protectedFile(file, excluded.files) {
			return false
		}
	}
	return excluded.postposed || len(files) > 0
}

// Both smart retry and auto dispatch need an instruction, not just a verb
// in a question, a quoted example, or a request to explain a previous fix.
func executionTask(s string, broad bool) bool {
	if s == "" || broad && textutil.Match(settingsOnly, s) {
		return false
	}
	// Keep leading-only verbs anchored to the request. Splitting a
	// numbered heading such as "1. 修改意见" must not create an order.
	if !textutil.Match(directMutation, s) && (!broad || !textutil.Match(substantive, s)) {
		return false
	}
	parts := questionClauses(unquoted(s))
	for i, part := range parts {
		var next string
		if i+1 < len(parts) {
			next = parts[i+1]
		}
		if taskClause(strings.TrimSpace(part), next, broad) {
			return true
		}
	}
	return false
}

// Ignore only the actual waiver or delegation veto. An additional
// prohibition in the same clause still applies to the requested action.
func negatedAction(prefix string) bool {
	const negation = `(?:` + exclude + `|(?:^|也|这次)(?:请)?(?:先)?` + vetoZH + `|` + vetoZH + `\s*$|不需要|没(?:有)?让你|不做)`
	if !textutil.Match(negation, prefix) {
		return false
	}
	return len(negationSpans(textutil.RE(agentVeto).ReplaceAllString(prefix, ""), negation)) != 0
}

func taskClause(s, next string, broad bool) bool {
	if s == "" || strings.HasSuffix(s, "？") || strings.HasSuffix(s, "吗") {
		return false
	}
	action := textutil.RE(directMutation).FindStringIndex(s)
	if action == nil && broad {
		action = textutil.RE(substantive).FindStringIndex(s)
	}
	if action == nil || textutil.Match(feasibility, s) || textutil.Match(`没(?:有)?$`, s) {
		return false
	}
	prefix, tail := s[:action[0]], s[action[1]:]
	if negatedAction(prefix) {
		return false
	}
	// The change can be the subject of a requested plan. A separate
	// instruction to carry it out still counts.
	const planVerb = `(?:` + draftZH + `|说|提供|只要)`
	if textutil.Match(`(?:^|的)(?:计划|方案)$`, tail) &&
		textutil.Match(`(?:`+planVerb+`(?:我?一?[份个])?|^(?:请|帮我)?先?`+planVerb+`.+的)$`, prefix) &&
		!textutil.Match(`(?:`+joinedAction+`|再)`+followUpEdit, prefix) {
		return false
	}
	if textutil.Match(`(?i)^(?:please\s+)?(?:`+draftEN+`|give me)\s+`+planEN+`(?:\s+(?:to|for)\b|$)`, s) {
		// “Plan to diagnose and fix” names two planned actions. Only
		// a subsequent command (e.g. “then implement it”) is separate.
		join := `(?i)` + joinedAction
		if textutil.Match(`(?i)\bplan\s+to\b`, s) {
			join = `(?i)\bthen\s+`
		}
		return textutil.Match(join+directMutation, s) || broad && textutil.Match(join+substantive, s)
	}
	// A diagnostic can include an explicit follow-up repair. "How to
	// diagnose and fix" is still a request for an explanation.
	if textutil.Match(diagnostic, prefix) || DebugDiscussion(s) || textutil.Match(policyQuestion, s) || textutil.Match(`(?i)\b(?:a|the)\s+$`, prefix) {
		if textutil.Match(`(?i)如何|怎么|为什么要|\b(?:how|should)\b`, prefix) {
			return false
		}
		return textutil.Match(`(?i)`+joinedAction+directMutation, s) ||
			!textutil.Match(questionTopic, prefix) && textutil.Match(repairLead+directMutation, s)
	}
	if textutil.Match(`(?:之前|之后|以后|^\s*[前后])`, tail) && textutil.Match(questionWord, tail) {
		return false
	}
	// Only a complete temporal suffix introduces the next question.
	// In particular, 前端 and 后端 name the target of a repair.
	if textutil.Match(`(?:之前|之后|以后|[^超]时)$`, tail) || prefix != "" && (tail == "前" || tail == "后") {
		if strings.HasSuffix(next, "？") || textutil.Match(questionTopic, next) && !textutil.Match("^"+repairLead, strings.TrimSpace(next)) {
			return false
		}
	}
	return !textutil.Match(questionTopic+"|^"+questionAux, prefix)
}

func HasDirectFixOrChangeIntent(s string) bool {
	return !HasExplicitNoEditIntent(s) && executionTask(s, false)
}
func HasSubstantiveExecutionIntent(s string) bool {
	return !HasExplicitNoEditIntent(s) && executionTask(s, true)
}
