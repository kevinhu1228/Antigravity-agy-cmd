package intent

import (
	"cmp"
	"fmt"
	"strconv"
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

func ConfirmsPlan(s string) bool { return transcript.Confirms(s) }

// An unflushed reply may revoke consent but cannot grant it. Host notices
// are also checked for revision feedback and for denials newer than the reply.
func ResolvePendingPlanApprovalState(input string, tail, block Object, turnAt int64, enabled bool) Object {
	req := p.UserText(input)
	latest := p.Str(tail["latestUserInput"])
	matches := input == latest || input == p.UserText(latest)
	notice := transcript.IsPlanApprovalNotice(input) || matches && transcript.IsPlanApprovalNotice(latest)
	known := p.At(tail, "adapter", "states", "planApproval") != "unknown"
	follows := known && tail["latestInputFollowsPlan"] == true && (latest == "" || matches)
	unflushed := known && tail["awaitingPlanReply"] == true && input != "" && !matches
	primary := transcript.PlanReply(input, follows, notice)
	revision := primary["decision"] == "revision_requested" || unflushed && transcript.Revision(input, true) ||
		matches && latest != "" && latest != input && transcript.Revision(latest, follows || unflushed || notice)
	confirmed := !revision && ConfirmsPlan(req)
	approvedNotice := notice && !revision && (req == "" || confirmed)
	active, laterDenial := planDenial(tail, block, turnAt, enabled)
	approved := !revision && (approvedNotice || follows && confirmed) && !(matches && laterDenial)
	decision := "none"
	if revision {
		decision = "revision_requested"
	} else if approved {
		decision = "approved"
	}
	return Object{"approvedNotice": approvedNotice, "isApproved": approved, "isRevisionRequested": revision, "planDecision": decision, "activePlanBlock": active, "requiresConfirmation": active != nil && !approved}
}

// Even with fallback disabled, a later denial invalidates an old reply.
func planDenial(tail, block Object, turnAt int64, enabled bool) (active any, later bool) {
	ts, ok := p.Number(block["ts"])
	if !ok || ts < turnAt-5000 {
		block = nil
	}
	denial := p.Obj(tail["latestPlanModeDenial"])
	if enabled {
		if denial != nil {
			active = denial
		} else if block != nil {
			active = block
		}
	}
	pos := parsePosition(raw(tail["latestUserInputKey"]))
	txStep, hasTx := p.Number(denial["stepIdx"])
	blockStep, hasBlock := p.Number(block["stepIdx"])
	later = denial != nil && (pos.kind != "step" || !hasTx || txStep > pos.value) || pos.kind == "step" && hasBlock && blockStep > pos.value
	return active, later
}

func IsHostSwarmEndedPayload(payload Object) bool {
	for _, d := range []Object{payload, p.Obj(payload["metadata"])} {
		if d["swarmEnded"] == true || d["swarm_ended"] == true || d["swarmActive"] == false || d["swarm_active"] == false {
			return true
		}
	}
	return false
}

type position struct {
	kind  string
	value int64
}

func parsePosition(key string) position {
	prefix, digits, ok := strings.Cut(key, ":")
	if !ok {
		return position{}
	}
	switch prefix {
	case "step", "byte":
	case "ts":
		at := strings.LastIndexByte(digits, '@')
		if at < 0 {
			return position{}
		}
		prefix = "byte"
		digits = digits[at+1:]
	default:
		return position{}
	}
	if !textutil.Match(`^\d+$`, digits) {
		return position{}
	}
	n, err := strconv.ParseInt(digits, 10, 64)
	if err != nil {
		return position{}
	}
	return position{prefix, n}
}

// GuardPosition strips timestamps and keeps the numeric position sortable
// when several restrictions were queued while the session was busy.
func GuardPosition(key string) string {
	pos := parsePosition(key)
	if pos.kind == "" {
		return ""
	}
	return fmt.Sprintf("%s:%019d", pos.kind, pos.value)
}

// ComparePositions reports order only within a shared transcript coordinate
// system. Equal or incomparable keys cannot establish a newer grant.
func ComparePositions(latest, prior string) int {
	a, b := parsePosition(latest), parsePosition(prior)
	if a.kind == "" || a.kind != b.kind {
		return 0
	}
	return cmp.Compare(a.value, b.value)
}

type watermark struct {
	key     string
	step    int64
	indexed bool
}

func mark(key string, step any) watermark {
	n, ok := p.Number(step)
	return watermark{strings.TrimSpace(key), n, ok && n >= -(1<<53-1) && n <= 1<<53-1}
}
func (m watermark) empty() bool { return m.key == "" && !m.indexed }
func (m watermark) object() Object {
	out := Object{"key": m.key, "step": nil}
	if m.indexed {
		out["step"] = m.step
	}
	return out
}
func (m watermark) supersededBy(other watermark) bool {
	if m.key != "" && m.key == other.key || m.indexed && other.indexed && m.step <= other.step {
		return true
	}
	a, b := parsePosition(m.key), parsePosition(other.key)
	return a.kind != "" && a.kind == b.kind && a.value <= b.value
}

func fresh(tail, state Object, event, prefix string) bool {
	latest := mark(raw(tail["latest"+event+"Key"]), tail["latest"+event+"Step"])
	cleared := mark(raw(state[prefix+"ClearedAfterKey"]), state[prefix+"ClearedAtStep"])
	if latest.empty() {
		return cleared.empty()
	}
	return !latest.supersededBy(cleared)
}

func HasFreshTranscriptSwarmActivity(tail, state Object) bool {
	return tail["hasSwarmActivity"] == true && fresh(tail, state, "SwarmActivity", "swarm")
}
func HasFreshTranscriptGoalActivity(tail, state Object) bool {
	return tail["goalLifecycle"] == "active" && fresh(tail, state, "GoalStart", "goal")
}
func IsTranscriptGoalEnded(tail Object) bool {
	switch tail["goalLifecycle"] {
	case "active", "none":
		return false
	case "ended":
		return true
	}
	end := mark(raw(tail["latestGoalEndKey"]), tail["latestGoalEndStep"])
	if end.empty() && p.Str(tail["latestGoalEndReason"]) == "" {
		return false
	}
	start := mark(raw(tail["latestGoalStartKey"]), tail["latestGoalStartStep"])
	return start.empty() || start.supersededBy(end)
}
func afterEnd(tail Object, event string) bool {
	user := parsePosition(p.Str(tail["latestUserInputKey"]))
	last := parsePosition(p.Str(tail["latest"+event+"EndKey"]))
	if user.kind != "" && user.kind == last.kind {
		return user.value > last.value
	}
	n, ok := p.Number(tail["latest"+event+"EndStep"])
	return ok && user.kind == "step" && user.value > n
}
func IsTranscriptUserTurnAfterGoalEnd(tail Object) bool {
	return IsTranscriptGoalEnded(tail) && (tail["hasUserInputAfterGoalEnd"] == true || afterEnd(tail, "Goal"))
}
func IsTranscriptUserTurnAfterSwarmEnd(tail Object) bool {
	return tail["swarmLifecycle"] == "ended" && afterEnd(tail, "Swarm")
}

// A byte offset and a host step may coexist. Keep the highest comparable
// value of each without reactivating a stale transcript after teardown.
func MergeMonotonicClearPosition(prevKey string, prevStep any, candKey string, candStep any) Object {
	prior, next := mark(prevKey, prevStep), mark(candKey, candStep)
	if next.empty() || !prior.empty() && next.supersededBy(prior) {
		return prior.object()
	}
	if prior.indexed && (!next.indexed || prior.step > next.step) {
		next.indexed = true
		next.step = prior.step
	}
	a, b := parsePosition(prior.key), parsePosition(next.key)
	switch {
	case a.kind == "byte" && (next.key == "" || b.kind == "step"):
		next.key = prior.key
	case b.kind == "byte":
	case next.key != "" && (b.kind == "" || !next.indexed || b.value >= next.step):
	case next.indexed:
		next.key = "step:" + strconv.FormatInt(next.step, 10)
	case next.key == "":
		next.key = prior.key
	}
	return next.object()
}

const (
	untilGreen = `(?i)(?:一直修|修到全绿|跑到全绿|直到(?:全部|所有)?(?:测试|编译|构建|检查)?(?:全部)?通过|修通(?:全部|所有)|中途别停|别停下来|死磕到底|自动修到|全绿为止|全部修好为止|` +
		`\b(?:fix\s+(?:all|every(?:thing)?|until)\s+(?:tests?\s+)?(?:pass|green)|keep\s+(?:fixing|going|trying)\s+until\s+(?:all\s+)?(?:tests?|build|ci)\s+(?:pass|green|succeed)|` +
		`don'?t\s+stop\s+until\s+(?:all\s+)?(?:tests?|build)\s+(?:pass|green)|unattended\s+(?:fix|loop|run))\b)`
	unattendedDenied     = `(?:不要|别|勿|无需|不用|禁止|不得|关闭|取消|退出|不(?:开启|启用|使用))\s*(?:开启|启用|进入|使用|用|走|跑|启动|运行)?\s*无人值守`
	unattendedConstraint = `无人值守(?:模式|状态)?\s*(?:运行时|期间|下)[^\n。！？;；]{0,60}(?:仅记录|等待人工|严禁|禁止|不得|不要|勿|只读|跳过写操作)`
	unattendedRequest    = `(?:(?:开启|启用|进入|启动|使用|用|走|按)\s*无人值守(?:模式|执行|测试|修复|跑|运行)?|无人值守\s*(?:执行|测试|修复|修|跑|运行|推进|完成|开发|重构|排查|模式(?:下)?\s*(?:执行|测试|修复|修|跑|运行|推进|完成|开发|重构|排查)))`
)

func RequestsUnattendedGoal(s string) bool {
	for _, part := range textutil.RE(`[。！？\n;；]`).Split(s, -1) {
		sentence := strings.TrimSpace(part)
		if sentence == "" {
			continue
		}
		if textutil.Match(untilGreen, sentence) {
			return true
		}
		if !strings.Contains(sentence, "无人值守") || textutil.Match(unattendedDenied, sentence) || textutil.Match(unattendedConstraint, sentence) {
			continue
		}
		if textutil.Match(unattendedRequest, sentence) {
			return true
		}
	}
	return false
}

func RequestsMigration(text string) bool {
	loc := textutil.RE(`(?i)(?:跨天(?:重构|迁移|开发)|仓库级(?:重构|迁移|重写)|全仓库(?:重写|迁移|重构)|整个项目(?:重写|迁移)|大规模框架迁移|\b(?:repo[- ]?wide\s+(?:migration|rewrite|refactor)|multi[- ]?day\s+(?:migration|rewrite|refactor)|full\s+codebase\s+(?:migration|rewrite))\b)`).FindStringIndex(text)
	if loc == nil {
		return false
	}
	const explanation = `(?i)^(?:请问|什么是|(?:请|帮我)?(?:解释|介绍|比较|对比)|(?:what (?:is|are)|explain|compare|describe)\b)|(?:什么意思|是什么意思)|(?:只|仅)(?:解释|介绍|讨论)`
	const declined = `(?i)(?:不要|不用|不做|别|无需|不必)(?:做|实施|进行|启动)?\s*$|\b(?:skip|avoid|without|do not|don['’]t)(?:\s+(?:start|perform|do|attempt))?(?:\s+(?:the|a))?\s*$`
	return !textutil.Match(explanation, text) && !textutil.Match(declined, text[:loc[0]])
}
