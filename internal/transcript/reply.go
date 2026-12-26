package transcript

import (
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

// The cues distinguish feedback on a pending plan from unrelated coding work.
// Only explicit, unqualified approval permits a handoff to an executor.
const (
	hardRefusal     = `(?i)\b(?:your\s+plan\s+was\s+not\s+approved|plan\s+(?:was\s+)?(?:not\s+approved|rejected|denied)|changes\s+requested\s+(?:on|for)\s+(?:the\s+|this\s+)?plan)\b`
	feedbackHeading = `(?i)(?:^|\n)\s*#{1,4}\s*(?:plan\s+feedback|plan\s+review(?:\s+comments?)?|review\s+annotations?|计划批注|方案批注|计划修订(?:意见|反馈)?|方案修订(?:意见|反馈)?|计划评审批注|方案评审批注)\s*(?:\r?\n|$)`
	feedbackTag     = `(?i)</?(?:plan_feedback|plannotator(?:_feedback)?)\b|\[plannotator\]`
	annotationItem  = `(?m)(?:^|\n)\s*(?:#{1,4}\s+(?:\d+[.)]\s*)?|\d+[.)]\s+|[-*]\s+)(?:\*\*)?针对\s*[「“"『]`
	feedbackCue     = `(?i)(?:(?:计划|方案|implementation[_ -]?plan|plan\.md).{0,24}(?:批注|划选|打回|退回|驳回|修订|修改意见|红线|评审)|(?:批注|划选|打回|退回|驳回|修订意见).{0,24}(?:计划|方案|implementation[_ -]?plan|plan\.md)|\b(?:plannotator|plan\s+feedback|plan\s+annotations?|revise\s+(?:your\s+|the\s+)?(?:plan|approach)|address\s+the\s+following\s+annotations?)\b)`
	annotationZH    = `(?:打回(?:修订|重做|修改)|划选批注|按(?:以下|下列)?批注(?:修改|修订)(?:计划|方案))`
	revisionZH      = `(?i)(?:打回|退回|驳回|不通过|不同意|不批准|暂不(?:通过|批准|执行|实施)|先别(?:执行|改代码|写代码|写|动|实施)|别急着(?:执行|改|写|实施)|(?:先|请)?(?:修改|修订|调整|重写|更新|补充|完善)(?:一下)?(?:这[份个]?|该|原)?(?:计划|方案)|(?:计划|方案).{0,10}(?:改一下|再改|重改|修订|修改|调整|重写|不合理|有误|遗漏|不对|冲突)|批注|划选|红线|(?:删掉?|去掉|移除|修改|调整|改一下|换掉|重写)第\s*[0-9一二三四五六七八九十]+\s*(?:步|条|点|项|节)|(?:把)?第\s*[0-9一二三四五六七八九十]+\s*(?:步|条|点|项|节)[^\n。；！？]{0,16}(?:改|删|去|换|调|修|补|拆|合|移|重写|不要|别)|(?:但(?:是)?|不过|前提是|除了)[^\n。；！？]{0,20}(?:(?:先|请)?(?:改|修改|修订|调整|重写|更新|删|去掉|补|不要改|别改)(?:一下)?[^\n。；！？]{0,12}(?:计划|方案|第\s*[0-9一二三四五六七八九十]+\s*(?:步|条|点|项|节)|接口|schema|步骤|条款)|先别(?:执行|改|写|实施)|按(?:以下|下列|上面)?批注))`
	revisionEN      = `(?i)\b(?:not\s+approved|reject(?:ed)?|den(?:y|ied)|changes\s+requested|request(?:ing)?\s+changes|revise|revision|rework|(?:update|modify|change|adjust|edit|fix|rewrite)\s+(?:the\s+|this\s+|your\s+)?plan|address\s+(?:the\s+)?(?:following\s+)?(?:annotations?|comments?|feedback)|annotations?|redline|line\s+\d+\s*:|do\s+not\s+(?:proceed|implement|execute)|don['’]t\s+(?:proceed|implement|execute)|hold\s+off|before\s+(?:implementing|executing|coding))\b|\b(?:but|however|except)\b[^\n.!?;]{0,48}\b(?:revise|update|modify|change|adjust|rewrite|remove|drop|keep\s+backwards|fix\s+(?:the\s+)?plan|step\s+\d+|section\s+\d+|before\s+(?:implementing|executing|proceeding))\b`
	resumeZH        = `(?i)(?:恢复(?:普通|正常)(?:会话|模式|护栏)|退出\s*(?:/?swarm|/?goal|协作模式|协调器模式)|结束\s*(?:/?swarm|/?goal|协作模式|协调器模式)|关闭\s*(?:/?swarm|/?goal|协作模式)\s*豁免)`
	resumeEN        = `(?i)\b(?:resume\s+normal\s+(?:session|mode|guardrails?)|(?:exit|end|leave)\s+/?(?:swarm|goal)(?:\s+(?:session|mode))?)\b`
	resumeNeg       = `(?i)(?:别|不要|不用|不必|勿|请勿|暂不|先不|不(?:想|要))(?:\s*(?:现在|立刻|马上))?\s*$|(?:\b(?:do\s+not|don['’]t|never|avoid|not)\s+(?:want\s+to\s+)?)$`
	resumeInquiry   = `(?i)^(?:请问|什么是|(?:请|帮我)?(?:解释|介绍|说明)|如何|怎么|为什么|(?:what\s+is|how\s+(?:do|can|to)|explain)\b)|(?:是什么意思|什么意思)`
	resumeBare      = `(?i)^(?:(?:请|帮我|麻烦|现在|直接|先|立即|马上|please|now)\s*)*(?:恢复(?:普通|正常)(?:会话|模式|护栏)|退出\s*(?:/?swarm|/?goal|协作模式|协调器模式)|结束\s*(?:/?swarm|/?goal|协作模式|协调器模式)|关闭\s*(?:/?swarm|/?goal|协作模式)\s*豁免|resume\s+normal\s+(?:session|mode|guardrails?)|(?:exit|end|leave)\s+/?(?:swarm|goal)(?:\s+(?:session|mode))?)(?:\s*(?:吧|一下|了))?[。.!！\s]*$`
	strongItem      = `(?im)^\s*(?:#{1,4}\s+(?:\d+[.)]\s*)?|\d+[.)]\s+|[-*]\s+)(?:\*\*)?(?:(?:(?:remove|delete)\s+this|replace\s+(?:this\s+)?with|global\s+comment|general\s+feedback|inline\s+comment|deletion|replacement|删除此(?:处|段|行))\s*(?:[:：]|$)|(?:feedback|comment|suggestion)\s+on\s*:|(?:替换为|批注(?:内容)?|划选批注|修改意见|修订意见|打回原因|全局批注)\s*[:：])`
)

func NoFences(s string) string {
	if !strings.Contains(s, "\x60\x60\x60") {
		return s
	}
	return textutil.RE(`(?s)\x60{3}.*?\x60{3}`).ReplaceAllString(s, " ")
}
func Resume(s string) bool {
	if s == "" {
		return false
	}
	for _, clause := range textutil.RE(`[。.!！?？;\n,，]+`).Split(NoFences(s), -1) {
		part := strings.TrimSpace(clause)
		if part == "" || textutil.Match(resumeInquiry, part) {
			continue
		}
		hit := textutil.RE(resumeZH).FindStringIndex(part)
		if hit == nil {
			hit = textutil.RE(resumeEN).FindStringIndex(part)
		}
		if hit != nil && !textutil.Match(resumeNeg, part[:hit[0]]) {
			return true
		}
	}
	return false
}

func BareResume(s string) bool { return textutil.Match(resumeBare, strings.TrimSpace(NoFences(s))) }

func Revision(raw string, follows bool) bool {
	if strings.TrimSpace(raw) == "" {
		return false
	}
	if label := textutil.RE(`(?i)^Comments on artifact URI: (file://[^\r\n]+)`).FindStringSubmatch(raw); label != nil && artifact(label[1], false) != "" &&
		!textutil.Match(`(?i)^Comments on artifact URI: file://[^\r\n]+\r?\n\s*The user has approved this document\.(?:\s*<USER_REQUEST>|\s*$)`, raw) {
		return true
	}
	s := NoFences(protocol.UserText(raw))
	if strings.Contains(s, "\x60") {
		s = textutil.RE(`\x60[^\x60\r\n]+\x60`).ReplaceAllString(s, " ")
	}
	if strings.TrimSpace(s) == "" {
		return false
	}
	for _, rule := range []string{hardRefusal, feedbackHeading, feedbackTag, annotationZH} {
		if textutil.Match(rule, s) {
			return true
		}
	}
	count := len(textutil.RE(strongItem).FindAllStringIndex(s, 2))
	quote := textutil.Match(`(?m)^\s*>\s*\S`, s)
	context := textutil.Match(feedbackCue, s)
	if count > 1 || count > 0 && (quote || context) || quote && context {
		return true
	}
	return follows && (quote || count > 0 || textutil.Match(revisionZH, s) || textutil.Match(revisionEN, s) || textutil.Match(annotationItem, s))
}

func Confirms(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" || strings.ContainsAny(s, "\r\n") || textutil.Match(`^(?:#|>|[-*]\s|\d+[.)]\s)`, s) {
		return false
	}
	text := strings.TrimRight(s, "。.!！ \t")
	if text == "" {
		return false
	}
	if textutil.Match(`(?i)^(?:ok(?:ay)?|yes|approved?|proceed|go ahead|implement (?:the|this) plan)$`, text) {
		return true
	}
	prefix := textutil.RE(`^(?:确认|同意|批准|通过|可以|好的?|没问题)(?:该?(?:方案|计划))?`).FindString(text)
	if prefix == text {
		return true
	}
	action := strings.TrimLeft(text[len(prefix):], "，,、 \t")
	return textutil.Match(`^(?:请|先)?(?:按(?:照)?(?:此|该|这个|上面|上述)?(?:计划|方案)(?:执行|实施)|继续(?:执行|实施|推进)?|开始(?:执行|实施)|执行|实施)$`, action) && !Revision(s, true)
}
func PlanReply(raw string, follows, notice bool) Object {
	request := protocol.UserText(raw)
	decision, reason := "none", ""
	switch {
	case Revision(raw, follows || notice):
		decision, reason = "revision_requested", "plan_revision_feedback"
	case notice && (request == "" || Confirms(request)):
		decision, reason = "approved", "approved_notice"
	case follows && Confirms(request):
		decision, reason = "approved", "chat_approval"
	}
	return Object{"decision": decision, "reason": reason}
}
