package transcript

import (
	"strconv"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	swarmEnd   = `(?im)<swarm_ended\b|</swarm_ended>|^\s*(?:\[Swarm\]\s*)?(?:Swarm(?:\s+session)?\s+(?:ended|completed|stopped|closed)|All\s+swarm\s+workers\s+(?:have\s+been\s+)?killed)\b`
	taskSender = `\[Message\]\s+timestamp=[^\n]*\bsender=[^\s\]]*/task-(\d+)\b`
)

func tornDown(s string) bool {
	if textutil.Match(`(?i)\b(?:(?:no|0)\s+active\s+(?:swarm\s+)?workers|all\s+(?:swarm\s+)?workers\s+(?:are\s+|have\s+been\s+)?killed|swarm(?:\s+session)?\s+(?:ended|closed))\b`, s) {
		return true
	}
	if strings.HasPrefix(s, "{") {
		p := protocol.Parse([]byte(s))
		if p["swarmEnded"] == true || p["swarm_ended"] == true || protocol.Int(p["activeWorkers"], -1) == 0 {
			return true
		}
		found := false
		for _, v := range protocol.List(protocol.Pick(p, "members", "workers")) {
			d := protocol.Obj(v)
			if d == nil || strings.EqualFold(protocol.Str(d["name"]), "coordinator") || strings.EqualFold(protocol.Str(d["role"]), "coordinator") {
				continue
			}
			if !strings.EqualFold(protocol.Field(d, "state", "status"), "killed") {
				return false
			}
			found = true
		}
		if found {
			return true
		}
	}
	if !strings.Contains(s, "\n") || !textutil.Match(`(?i)\b(?:status|roster|members?|workers?|swarm)\b`, s) {
		return false
	}
	dead := false
	for line := range strings.SplitSeq(s, "\n") {
		line = strings.TrimSpace(line)
		if textutil.Match(`(?i)^coordinator\b`, line) {
			continue
		}
		if textutil.Match(`(?i)\b(?:working|waiting|stopped|running|still\s+active|\d+\s+active|[1-9]\d*\s+remaining)\b`, line) {
			return false
		}
		if textutil.Match(`(?i)^(?:[-*•]\s*)?[a-z0-9][a-z0-9._-]{0,31}\s*(?:[:|—–-]|\()\s*.*\bkilled\b|\bstatus\s*[:=]\s*killed\b`, line) {
			dead = true
		}
	}
	return dead
}

func (sc *scanner) system(e Entry) {
	v := sc.v
	content := raw(e.Step["content"])
	if textutil.Match(swarmEnd, content) {
		sc.swarmEnd(e.Key())
	}
	if m := textutil.RE(taskSender).FindStringSubmatch(content); m != nil {
		if at := textutil.RE(`(?i)finished with result:\s*`).FindStringIndex(content); at != nil {
			v["hasBgTaskCompletionSinceUserInput"] = true
			n, _ := strconv.Atoi(m[1])
			protocol.Obj(v["taskResultsByStepIdx"])[strconv.Itoa(n)] = Object{"stepIndex": refIndex(sc.lastIndex), "text": Headers(content[at[1]:])}
		}
	} else if sender := Sender(content); sender != "" && sender != "system" {
		sc.turn.reply(sender, content, e, v)
	}
}
func (sc *scanner) generic(e Entry) {
	v, t, step := sc.v, &sc.turn, e.Step
	v["danglingAskQuestion"] = nil
	key := "unknown"
	if sc.lastIndex >= 0 {
		key = strconv.Itoa(sc.lastIndex)
		protocol.Obj(v["stepsByIndex"])[key] = step
		if t.key != "" {
			protocol.Obj(v["plannerKeyByStepIdx"])[key] = t.key
		}
	}
	body, errText := Headers(raw(step["content"])), protocol.Str(step["error"])
	t.receipt(step, body, errText)
	if step["status"] != "ERROR" {
		if t.teardown && errText == "" && tornDown(body) {
			sc.swarmEnd(e.Key())
		}
		if strings.EqualFold(strings.TrimSuffix(body, "."), "Plan mode is off") {
			v["latestPlanModeDenial"] = nil
			return
		}
		if errText == "" {
			return
		}
	}
	if textutil.Match(UserDenial, errText) || textutil.Match(errorPrefix, body) && textutil.Match(UserDenial, textutil.Cut(body, 500)) {
		v["latestUserPermissionDenial"] = Object{"stepIdx": refIndex(sc.lastIndex), "stepKey": e.Key(), "hasAlternativeInstruction": textutil.Match(`(?i)\balternative\s*:`, protocol.First(errText, textutil.Cut(body, 600)))}
	}
	if !t.hasWrite || t.planWrite {
		combined := errText + "\n" + body
		if textutil.Match(PlanDenial, combined) && textutil.Match(planWriteTool, combined) {
			v["latestPlanModeDenial"] = Object{"stepIdx": refIndex(sc.lastIndex), "key": "tx:" + key, "error": protocol.First(errText, textutil.Cut(body, 200))}
		}
	}
}
