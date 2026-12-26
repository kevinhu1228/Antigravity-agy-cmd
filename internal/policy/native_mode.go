package policy

import (
	"fmt"
	"slices"

	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

func stepMark(n int) mark {
	if n < 0 {
		return mark{}
	}
	return mark{fmt.Sprintf("step:%d", n), n}
}
func (a *invocation) modeEnded() {
	if num(a.next, "debugTurnStreak") > 1 && num(a.previous, "debugTurnStreak") == 0 {
		a.put("debugTurnStreak", 1)
	}
	a.put("boostAlerted", false)
	a.put("boostDetected", false)
}
func (a *invocation) endGoal(extra int) bool {
	active := on(a.next, "goalActive")
	a.clearGoal()
	if extra >= 0 {
		a.clear("goal", watermark(a.next, "goal", stepMark(extra)))
	}
	if active {
		a.modeEnded()
	}
	return active
}
func (a *invocation) resume(swarm, goal bool) {
	explicitSwarm, explicitGoal := a.newTurn && swarm, a.newTurn && goal
	cutoff := mark{}
	if !explicitSwarm {
		cutoff = stepMark(a.initial)
		a.put("swarmActive", false)
		delete(a.slash, "swarm")
	}
	m := watermark(a.next, "swarm", position(a.tail, "latestSwarmEnd"), position(a.tail, "latestSwarmActivity"), position(a.next, "swarmLastActivity"), cutoff)
	a.put("swarmClearedAfterKey", m.key)
	a.put("swarmClearedAtStep", m.step)
	if explicitGoal {
		a.endGoal(-1)
	} else {
		a.endGoal(a.initial)
		delete(a.slash, "goal")
	}
	if a.newTurn && (readable(a.tail) || a.initial >= 0) {
		a.put("manualResumePending", false)
	}
}
func (a *invocation) nativeMode() string {
	swarm, goal := on(a.current, "leadingSwarm"), on(a.current, "leadingGoal")
	if on(a.next, "manualResumePending") {
		a.resume(swarm, goal)
		if !a.newTurn {
			swarm, goal = false, false
		}
	}
	resume := a.newTurn && !swarm && transcript.Resume(a.user)
	hostEnd := intent.IsHostSwarmEndedPayload(a.payload)
	activity := position(a.tail, "latestSwarmActivity")
	defaultStep := mark{step: nullableStep(a.initial)}
	wasSwarm := on(a.next, "swarmActive")
	switch {
	case swarm, intent.HasFreshTranscriptSwarmActivity(a.tail, a.next) && !hostEnd && !resume:
		a.activate("swarm", "swarmLastActivity", activity.fallback(defaultStep))
		if on(a.next, "goalActive") {
			a.endGoal(a.initial)
		}
	case resume, hostEnd, wasSwarm && a.newTurn && a.tail["swarmLifecycle"] == "ended":
		a.clear("swarm", activity.fallback(position(a.next, "swarmLastActivity")).fallback(defaultStep))
		if wasSwarm {
			a.modeEnded()
		}
		wasGoal := resume && a.endGoal(a.initial)
		if resume && transcript.BareResume(a.user) {
			if wasGoal && !wasSwarm {
				return "goal_resumed_normal"
			}
			return "swarm_resumed_normal"
		}
	}
	if on(a.next, "swarmActive") {
		return "swarm_active_skip"
	}
	a.goalMode(goal, resume)
	if on(a.next, "goalActive") {
		return "goal_active_skip"
	}
	return ""
}
func (a *invocation) goalMode(leading, resume bool) {
	valid := readable(a.tail)
	ended := valid && intent.IsTranscriptGoalEnded(a.tail)
	after := valid && intent.IsTranscriptUserTurnAfterGoalEnd(a.tail)
	fresh := valid && intent.HasFreshTranscriptGoalActivity(a.tail, a.next)
	start := position(a.tail, "latestGoalStart")
	step := p.Int(start.step, -1)
	unflushed := leading && valid && a.newTurn && (ended || a.input() != "" && p.UserText(a.input()) != p.UserText(a.latest) ||
		step >= 0 && a.initial > step && a.tail["goalLifecycle"] != "active")
	stale := leading && ended && a.bg
	if !stale && (leading && valid || fresh && !resume) {
		pos := mark{}
		if fresh && !unflushed {
			pos = start
		}
		pos = pos.fallback(mark{step: nullableStep(a.initial)}).fallback(mark{step: a.next["goalLastStartStep"]})
		pos = pos.fallback(stepMark(p.Int(pos.step, -1)))
		a.activate("goal", "goalLastStart", pos)
	} else if resume || stale || on(a.next, "goalActive") && (ended && (after || a.newTurn) || !valid && a.newTurn && !leading) {
		n := a.initial
		if unflushed {
			n = -1
		}
		a.endGoal(n)
	}
	if (resume || after || ended && a.newTurn) && !leading && a.slash["goal"] {
		delete(a.slash, "goal")
		last := obj(a.next, "lastTurnSignals")
		original := p.TrimmedStrings(last["activeSlash"])
		if slices.Contains(original, "goal") {
			names := slices.DeleteFunc(original, func(s string) bool { return s == "goal" })
			a.put("lastTurnSignals", copyWith(last, Object{"activeSlash": names}))
		}
	}
}
