package policy

import (
	"fmt"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

type turn struct {
	*Context
	next    Object
	changed bool
}

func (c *Context) turn() turn {
	return turn{Context: c, next: copyWith(c.previous, nil)}
}
func (t *turn) put(k string, v any) {
	if !evidence.SameJSON(t.next[k], v) {
		t.next[k] = v
		t.changed = true
	}
}
func (t *turn) reconcile() []Object {
	r := t.resolve()
	if r.Changed {
		t.next["resolvedSteps"] = r.Cache
		t.changed = true
	}
	return r.Events
}

func hostNumber(d Object, a, b string) int {
	if n, ok := intent.ParseNonNegInt(p.Pick(d, a, b)); ok {
		return n
	}
	return -1
}
func (c *Context) idle(receipt Object) bool {
	tail := c.tail
	flushed := p.Int(tail["lastFlushedStepIndex"], -1)
	steps := hostNumber(c.payload, "initialNumSteps", "initial_num_steps")
	if !on(tail, "trailingHostIdleWakeupOnly") {
		boundary := str(tail, "idlePlannerBoundary")
		observed := str(receipt, "boundary") == boundary && p.Int(receipt["rev"], -1) == num(c.previous, "rev")
		if boundary == "" || len(list(tail, "pendingIdleIds")) == 0 && !observed || hostNumber(c.payload, "invocationNum", "invocation_num") > 0 {
			return false
		}
		if (steps >= 0 || receipt == nil) && steps != flushed+1 {
			return false
		}
	}
	if steps >= 0 && (flushed < 0 || steps > flushed+1) {
		return false
	}
	arg := p.Pick(c.payload, "lastUserInput", "last_user_input")
	x, isText := arg.(string)
	if !isText && arg != nil || transcript.IsPlanApprovalNotice(x) || transcript.SettingsModel(x) != "" {
		return false
	}
	user, prior := p.UserText(x), p.UserText(str(tail, "latestUserInput"))
	return user == "" || user == prior || prior == "" && intent.HashUserInput(user) == str(c.previous, "lastUserInputHash")
}

type mark struct {
	key  string
	step any
}

func position(d Object, stem string) mark {
	return mark{str(d, stem+"Key"), nullableStep(p.Int(d[stem+"Step"], -1))}
}
func (m mark) fallback(alt mark) mark {
	if m.key == "" {
		m.key = alt.key
	}
	if m.step == nil {
		m.step = alt.step
	}
	return m
}
func watermark(d Object, mode string, items ...mark) mark {
	key := str(d, mode+"ClearedAfterKey")
	if mode == "swarm" && key == "__manual__" {
		key = ""
	}
	m := mark{key, d[mode+"ClearedAtStep"]}
	for _, x := range items {
		merged := intent.MergeMonotonicClearPosition(m.key, m.step, x.key, x.step)
		m = mark{str(merged, "key"), merged["step"]}
	}
	return m
}
func (t *turn) clear(mode string, m mark) {
	t.put(mode+"Active", false)
	t.put(mode+"ClearedAfterKey", m.key)
	t.put(mode+"ClearedAtStep", m.step)
}
func (t *turn) clearGoal() {
	var tail Object
	if readable(t.tail) {
		tail = t.tail
	}
	t.clear("goal", watermark(t.next, "goal", position(tail, "latestGoalEnd"), position(tail, "latestGoalStart"), position(t.next, "goalLastStart")))
}
func (t *turn) clearSwarm() {
	t.clear("swarm", watermark(t.next, "swarm", position(t.tail, "latestSwarmEnd"), position(t.tail, "latestSwarmActivity"), position(t.next, "swarmLastActivity")))
}
func (t *turn) activate(mode, stem string, latest mark) {
	m := latest.fallback(position(t.next, stem))
	t.put(mode+"Active", true)
	t.put(stem+"Key", m.key)
	t.put(stem+"Step", m.step)
}
func lightDispatch(plan, tail Object) Object {
	status := str(tail, "selfDispatchStatus")
	if on(plan, "lightExecutorSuggested") && !p.OneOf(status, "", "none", "pending") && plan["lightExecutorDispatched"] != (status == "launched") {
		return copyWith(plan, Object{"lightExecutorDispatched": status == "launched"})
	}
	return plan
}
func gateTemplate(turnNum int) Object {
	return Object{"key": fmt.Sprintf("turn:%d", turnNum), "skipCheck": false, "requested": nil, "wroteSource": false,
		"noCmdNoticed": false, "lastProgressStep": -1, "consecutiveNoTestNudges": 0, "scopes": Object{}, "customReceipts": Object{}}
}
func (c *Context) reviewEnabled() bool {
	return c.settings.FreePlanReviewEnabled || c.settings.StrictDeliveryMode
}

type retry struct {
	mode               string
	limit              int
	active, overridden bool
}

func retryPolicy(config settings.Settings, override Object, goal, smart bool) retry {
	switch str(override, "mode") {
	case "off":
		return retry{"off", 0, false, true}
	case "infinite":
		return retry{"infinite", 0, true, true}
	case "count":
		limit := num(override, "max")
		if limit == 0 {
			limit = config.AutoRetryMax
		}
		return retry{"count", limit, true, true}
	}
	active := config.AutoRetryMode != "off" && (config.AutoRetryScope == "all_failures" || goal || config.AutoRetryScope == "smart" && smart)
	return retry{config.AutoRetryMode, config.AutoRetryMax, active, false}
}
func (r retry) description() string {
	if r.mode == "infinite" {
		return "infinite"
	}
	return fmt.Sprintf("%s(%d)", r.mode, r.limit)
}

func (c *Context) term() string {
	return strings.ToUpper(p.First(p.Pick(c.payload, "terminationReason", "termination_reason"), "NO_TOOL_CALL"))
}
func (c *Context) fullyIdle() bool { return p.Pick(c.payload, "fullyIdle", "fully_idle") == true }
