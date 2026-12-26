package intent

import (
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

const (
	compactTarget = `(?:本次|当前|这个|这次|本轮|现在(?:的)?|前面(?:的)?|之前(?:的)?|整[个段]?|这段|这轮|历史)?(?:(?:对话|会话)(?:的)?(?:上下文(?:窗口|空间|历史)?|历史|记录|内容)?|上下文(?:窗口|空间|历史)?|聊天(?:记录|历史)(?:上下文)?)`
	compactQuery  = `(?i)^(?:请问\s*)?(?:什么是|啥是|为什么(?:要|需要)?|为何(?:要|需要)?|怎么(?:实现|做到|触发|工作|运作|用|使用)|如何(?:实现|做到|触发|工作|运作|用|使用)|(?:请|帮我)?(?:解释|介绍|说明|讲讲|对比|比较|科普)(?:一下)?)|` +
		`(?:是什么(?:意思|原理|机制|功能|作用)|什么意思|什么原理|有什么(?:用|作用|区别|效果|影响|风险)|怎么(?:工作|运作|实现)|如何(?:工作|运作|实现)|原理是什么|区别是什么|会(?:不会)?(?:丢失|丢|影响|清除|清空)|支不支持|支持自动压缩(?:对话|会话|上下文)?吗|能不能自动压缩(?:对话|会话|上下文)?)|` +
		`^(?:please\s+)?(?:what\s+(?:is|are|does)|why\s+(?:does|do|is|should|would)|how\s+(?:does|do|to\s+(?:implement|build|add|trigger))|explain|describe|compare)\b|` +
		`\bdoes\s+(?:it|this|antigravity|the\s+plugin|agy-cmd)\s+support\b`
	compactFeature = `(?i)(?:支持|实现|开发|编写|新增|添加|修复|重构|排查|调试|测试|识别|接入|优化|设计)[^\n。！？!?;；]{0,16}(?:对话压缩|上下文压缩|会话压缩|压缩(?:对话|会话|上下文)(?:的)?(?:功能|需求|识别|逻辑|模块|钩子|正则|测试|bug|支持))|` +
		`\b(?:implement|build|add|support|fix|debug|test|refactor|design|detect)\s+(?:(?:natural[- ]language\s+)?(?:conversation|session|context)\s+compact(?:ion|ing)?|` +
		`compact(?:ion|ing)?\s+(?:detection|support|feature|hook|regex|bug|tests?))\b`
	compactDevelopment = `(?i)(?:实现|开发|编写|写一个|新增|添加|增加|支持|识别|检测|接入|集成|改造|重构|修复|排查|调试|测试|验证|补充|补齐|设计|评审|审查|优化|关闭|禁用|取消|移除|删除|针对|关于)(?:一下|一个|一套)?\s*(?:对\s*)?(?:自动|自然语言)?(?:对话|会话|上下文)?\s*$`
	unrelatedSubject   = `(?i)(?:函数|方法|请求|响应|渲染|绘制|执行|线程|协程|进程|业务|事务|安全|认证|图片|图像|照片|视频|音频|文件|日志|代码|文本|文章|段落|字符串|数据|表格|目录|压缩包|打包|构建|产物|镜像|数据库|内存|缓存|对象|变量|字段|参数|JSON|XML|CSS|JS|HTML|PNG|JPG|SVG|PDF|ZIP|GZIP|HTTP|React|Vue|Canvas|WebGL|Audio|Security|Request|Execution|Thread|Transaction)\s*$`
	engineeringTail    = `(?i)^\s*(?:(?:的\s*)?(?:功能|需求|特性|能力|模块|组件|逻辑|策略|算法|机制|方案|设计|架构|接口|API|钩子|正则|规则|代码|脚本|函数|方法|单测|测试|测试用例|用例|提示|文案|徽标|引导|支持|识别|接入|bug|报错|故障|问题|文档|说明|提案|图片|图像|视频|音频|文件|日志|包|对象|变量|字段|参数|缓存|表|池|菜单|之?前|以前)|` +
		`(?:feature|requirement|capability|module|component|logic|strategy|algorithm|mechanism|design|api|hook|regex|rule|code|script|function|test|tests|` +
		`spec|prompt|badge|support|detection|bug|error|issue|doc|docs|pr|pool|stack|cookie|cookies|token|tokens|id|ids|store|cache|table|timeout|object|` +
		`var|variable|struct|menu|manager|provider|file|files|image|images|video|audio|log|logs|zip|gzip|archive|bundle|payload|response|request|data|json|xml|css|html)\b)`
	negatedCompress = `(?i)(?:不要|别|不用|不必|无需|勿|请勿|暂不|先不|先别|不(?:想|要|必|用)|拒绝|禁止|避免)(?:\s*(?:现在|立刻|马上|帮我|给我|先|去))?\s*$|\b(?:do\s+not|don['’]t|never|avoid|skip|no\s+need\s+to|without|before\s+(?:we\s+|you\s+|i\s+)?|not\s+(?:going\s+to|ready\s+to|want\s+to))\s*(?:need\s+to\s+)?$`
	compressed      = `(?i)(?:刚|刚刚|已经|已|刚才)(?:完成|做完)?\s*$|\b(?:just|already|after|post)[- ]?$`
	fillerOnly      = `(?i)^(?:吧|一下|下|了|哦|呀|啊|呢|好吗|行吗|可以吗|吗|谢谢|多谢|麻烦了|thanks|thank\s+you|please|pls|now|ok|okay)[。.!！?？\s]*$`
	prefixFocus     = `(?i)(?:保留|记住|重点(?:保留|记住)?|强调|\b(?:keep|preserve|retain|focus\s+on)\b)`
)

// Ordered by specificity. A technical use of "context" or a question about
// the feature must not be interpreted as a user command to reset a session.
var compactRequests = []string{
	`(?i)(?:压缩|精简|折叠|浓缩|瘦身)(?:一下|下|掉)?\s*` + compactTarget,
	`(?i)(?:把|将|给)\s*` + compactTarget + `\s*(?:再|先|直接|赶紧|立刻|马上)?(?:压缩|精简|折叠|浓缩|瘦(?:个)?身|总结并(?:压缩|精简|释放(?:上下文|空间)?))(?:一下|下|掉)?`,
	`(?i)(?:(?:总结|概括|归档|归纳|清理|整理)(?:一下)?(?:前面|之前|本次|当前|这个|历史)?(?:的)?(?:对话(?:历史|记录|内容)?|会话(?:历史|记录|内容)?|上下文(?:窗口|空间|历史)?|聊天(?:记录|历史))\s*(?:并|然后|并且|再|以|` +
		`来)\s*(?:压缩|精简|释放(?:一下)?(?:上下文(?:窗口|空间)?|空间)?|腾(?:出|一下)?(?:上下文(?:窗口|空间)?|空间)?)|` +
		`(?:总结|概括|归档|归纳|清理|整理)(?:一下)?\s*(?:并|然后|并且|再|以|来)\s*(?:压缩(?:一下)?(?:本次|当前|这个)?(?:对话|会话|上下文)|释放(?:一下)?(?:本次|当前|这个)?上下文(?:窗口|空间)?|腾(?:出|一下)?(?:本次|当前|这个)?上下文(?:窗口|空间)?)|` +
		`(?:释放|腾出|腾一下|精简释放)(?:一下)?\s*(?:(?:本次|当前|这个|这轮)?上下文(?:窗口|空间)?|对话(?:上下文|窗口|空间)))`,
	`(?i)(?:(?:本次|当前|这个|这段)?(?:对话|会话|上下文|聊天(?:记录|历史)?|窗口))\s*(?:已经)?(?:太长|很长|过长|太占(?:空间|token)|快满|满了|快爆|爆了|逼近上限|快到上限|超限)(?:了)?[^。！？!?\n;；]{0,20}?(?:(?:压缩|精简|折叠|瘦(?:个)?身|释放(?:上下文|空间)?)(?:一下|下)?|总结(?:一下)?并(?:压缩|释放))`,
	`(?i)\b(?:compact|compress|condense|shrink|trim|prune)\s+(?:this\s+|the\s+|our\s+|my\s+|current\s+)?(?:conversation|session|chat(?:\s+history)?|thread|context(?:\s+(?:window|history|length))?)\b`,
	`(?i)\b(?:summarize\s+(?:(?:this|the|our)\s+(?:conversation|session|chat|context)\s+)?and\s+(?:compact|compress|free\s+up\s+(?:the\s+)?context(?:\s+(?:window|space))?)|free\s+up\s+(?:the\s+|some\s+|my\s+|our\s+)?context(?:\s+(?:window|space))?)\b`,
	`(?i)\b(?:conversation|session|chat|context(?:\s+window)?)\s+(?:is\s+)?(?:getting\s+)?(?:too\s+)?(?:long|full|huge|bloated|large|near(?:ing)?\s+(?:the\s+)?limit)[^.!?\n;]{0,40}\b(?:compact|compress|condense|shrink|free\s+up)\b`,
}

func focusHint(tail string) string {
	const filler = `(?i)^(?:吧|一下|下|了|好吗|行吗|可以吗|吗|谢谢|多谢|please|pls|thanks|thank\s+you|now)(?:[，,、:：;；。.!！?？\s]|$)`
	for {
		tail = strings.TrimLeft(tail, "，,、:：;；。.!！?？ \t\n\r")
		hit := textutil.RE(filler).FindStringIndex(tail)
		if hit == nil {
			break
		}
		tail = tail[hit[1]:]
	}
	tail = strings.TrimSpace(strings.TrimRight(tail, "。.!！?？ \t\n\r"))
	if textutil.Len(tail) < 4 || textutil.Match(fillerOnly, tail) {
		return ""
	}
	return textutil.Snippet(tail, 120)
}

func DetectCompactConversationRequest(text string) Object {
	none := Object{"requested": false, "focusHint": ""}
	if !textutil.Match(`(?i)压缩|精简|折叠|浓缩|瘦|总结|释放|腾|compact|compress|condense|shrink|trim|prune|free`, text) {
		return none
	}
	clean := stripInline(transcript.NoFences(text))
	if strings.Contains(clean, "://") {
		clean = textutil.RE(`(?i)\[[^\]]{1,240}\]\(https?://[^)\s]+\)`).ReplaceAllString(clean, " ")
		clean = textutil.RE(webURL).ReplaceAllString(clean, " ")
	}
	clean = strings.Join(strings.Fields(clean), " ")
	if clean == "" || textutil.Match(postCompactResume, clean) || textutil.Match(compactQuery, clean) {
		return none
	}
	sentences := clauses(clean, "。！？!?\n;；")
	for i, rawSentence := range sentences {
		sentence := strings.TrimSpace(rawSentence)
		if sentence == "" || textutil.Match(compactQuery, sentence) || textutil.Match(compactFeature, sentence) {
			continue
		}
		for _, pattern := range compactRequests {
			m := textutil.RE(pattern).FindStringIndex(sentence)
			if m == nil {
				continue
			}
			prefix, suffix := sentence[:m[0]], sentence[m[1]:]
			if textutil.Match(negatedCompress, prefix) || textutil.Match(compressed, prefix) ||
				textutil.Match(compactDevelopment, prefix) || textutil.Match(unrelatedSubject, prefix) || textutil.Match(engineeringTail, suffix) ||
				textutil.Match(`(?i)(?:函数|请求|渲染|执行|线程|图片|视频|音频|文件|日志|代码|JSON|React|Vue|Canvas)上下文`, sentence[m[0]:m[1]]) {
				continue
			}
			var tail []string
			if s := strings.TrimSpace(suffix); s != "" {
				tail = append(tail, s)
			}
			for _, rest := range sentences[i+1:] {
				if s := strings.TrimSpace(rest); s != "" {
					tail = append(tail, s)
				}
			}
			focus := focusHint(strings.Join(tail, "；"))
			if focus == "" && textutil.Match(prefixFocus, prefix) {
				focus = focusHint(strings.TrimRight(prefix, "，,、:：;； \n\r\t"))
			}
			return Object{"requested": true, "focusHint": focus}
		}
	}
	return none
}
