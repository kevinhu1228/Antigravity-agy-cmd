// Package policy evaluates one immutable hook input. File locks and writes
// belong to the caller. Decisions with state changes return a new snapshot.
package policy

import (
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
)

type Object = p.Object
type Context struct {
	payload, previous, tail, options Object
	settings                         settings.Settings
	events                           []Object
	journal                          *evidence.Resolved
	roots                            []string
	cwd                              string
	now                              int64
}

func New(payload Object, events []Object, state, options Object) *Context {
	prev := store.Default()
	maps.Copy(prev, state)
	rootNames := p.TrimmedStrings(p.Pick(payload, "workspacePaths", "workspace_paths"))
	cwd := p.Str(payload["cwd"])
	if cwd == "" && len(rootNames) > 0 {
		cwd = rootNames[0]
	}
	cfg, ok := options["settings"].(settings.Settings)
	if !ok {
		cfg = settings.Normalize(p.Obj(options["settings"]))
	}
	now, ok := p.Number(options["nowMs"])
	if !ok {
		now = time.Now().UnixMilli()
	}
	return &Context{payload: payload, previous: prev, tail: p.Obj(options["transcriptTail"]), options: options, events: events, settings: cfg, roots: rootNames, cwd: cwd, now: now}
}
func (c *Context) resolve() *evidence.Resolved {
	if c.journal == nil {
		result := evidence.Reconcile(c.events, c.tail, p.Obj(c.previous["resolvedSteps"]))
		c.journal = &result
	}
	return c.journal
}
func (c *Context) incompleteReceipts() bool {
	r := c.resolve()
	return r.Unknown > 0 || r.OutOfWindow > 0 || p.At(c.tail, "adapter", "states", "toolReceipts") == "unknown" || on(c.options, "journalGap") || on(c.previous, "journalGap")
}

func (c *Context) input() string { return p.Str(p.Pick(c.payload, "lastUserInput", "last_user_input")) }

// Host callbacks can arrive before the newest user message reaches the
// transcript. An old grant cannot override a more recent restriction.
func (c *Context) envelope(allowNew bool) string {
	if input := c.input(); input != "" {
		return input
	}
	text := str(c.tail, "latestUserInput")
	if text == "" {
		return ""
	}
	prior, key := str(c.previous, "lastTurnUserInputKey"), str(c.tail, "latestUserInputKey")
	order := intent.ComparePositions(key, prior)
	if order < 0 {
		return ""
	}
	hash := p.First(c.previous["guardInputHash"], c.previous["lastUserInputHash"])
	if hash != "" && intent.HashUserInput(p.UserText(text)) != hash {
		if prior == "" {
			if n := p.Int(c.previous["lastTurnInitialSteps"], -1); n >= 0 && stepKey(key) > n {
				order = 1
			}
		}
		if !allowNew || order <= 0 {
			return ""
		}
	}
	return text
}
func (c *Context) auditFloor() (int64, int) {
	ts := i64(c.previous["turnAuditFloorTs"])
	if ts == 0 {
		ts = i64(c.previous["lastTurnStartTs"])
	}
	return ts, p.Int(c.previous["turnAuditFloorStep"], -1)
}
func i64(v any) int64               { n, _ := p.Number(v); return n }
func raw(v any) string              { s, _ := v.(string); return s }
func on(d Object, k string) bool    { return d[k] == true }
func str(d Object, k string) string { return p.Str(d[k]) }
func num(d Object, k string) int    { return p.Int(d[k]) }
func obj(d Object, k string) Object { return p.Obj(d[k]) }
func list(d Object, k string) []any { return p.List(d[k]) }
func copyWith(d Object, changes Object) Object {
	out := make(Object, len(d)+len(changes))
	maps.Copy(out, d)
	maps.Copy(out, changes)
	return out
}
func unique(files ...[]string) []string {
	result := []string{}
	seen := map[string]bool{}
	for _, group := range files {
		for _, s := range group {
			if s != "" && !seen[s] {
				result = append(result, s)
				seen[s] = true
			}
		}
	}
	return result
}
func joinRows(rows any, limit int, sep string, format func(Object) string) string {
	values := []string{}
	for _, item := range p.Objects(rows) {
		values = append(values, format(item))
		if limit > 0 && len(values) >= limit {
			break
		}
	}
	return strings.Join(values, sep)
}
func stepKey(key string) int {
	if s, ok := strings.CutPrefix(key, "step:"); ok {
		if n, e := strconv.Atoi(s); e == nil && n >= 0 {
			return n
		}
	}
	return -1
}
func lastN[T any](items []T, n int) []T { return items[max(0, len(items)-n):] }

// A tool or Stop can see a restriction before PreInvocation. Until the
// next turn starts, an unmatched transcript can only revoke consent.
// Remember the instruction's digest without replacing turn counters.
func (c *Context) applyRestrictions(state Object, user, prose string) (string, bool) {
	direct := user != ""
	if !direct {
		user = p.UserText(c.envelope(true))
		prose = intent.ExtractProseForIntent(user, true)
	}
	if user == "" {
		return "", false
	}
	delta := intent.ResolveSubagentPolicyDelta(prose)
	if !direct && delta == "allow" {
		delta = ""
	}
	changed := syncBan(state, delta)
	lock := intent.DeclinesModelSwitch(prose)
	if !lock && delta == "" {
		return "", false
	}
	if lock {
		changed = store.LockModel(state) || changed
	}
	hash := intent.HashUserInput(user)
	if hash != p.First(state["guardInputHash"], state["lastUserInputHash"]) {
		state["guardInputHash"] = hash
		changed = true
	}
	return delta, changed
}

func syncBan(state Object, delta string) bool {
	if !p.OneOf(delta, "forbid", "allow") {
		return false
	}
	forbid := delta == "forbid"
	changed := on(state, "sessionForbidsSubagents") != forbid
	if changed {
		state["sessionForbidsSubagents"] = forbid
	}
	for _, key := range []string{"freePlan", "strictReview"} {
		record := obj(state, key)
		if record != nil && (on(record, "delegationProhibited") != forbid || !forbid && on(record, "reviewReminded")) {
			next := copyWith(record, Object{"delegationProhibited": forbid})
			if !forbid {
				next["reviewReminded"] = false
			}
			state[key], changed = next, true
		}
	}
	if prior := obj(state, "lastTurnSignals"); !forbid && (on(prior, "forbidsSubagents") || on(prior, "declinesDelegation")) {
		state["lastTurnSignals"] = copyWith(prior, Object{"forbidsSubagents": false, "declinesDelegation": false, "subagentPolicyDelta": "allow"})
		changed = true
	}
	return changed
}
func mergeWorkers(state, tail Object) ([]string, bool) {
	ids := p.TrimmedStrings(state["lightExecWorkerIds"])
	for i, s := range ids {
		ids[i] = strings.ToLower(s)
	}
	n := len(ids)
	extra := append(p.TrimmedStrings(tail["launchedLightExecutorIds"]), p.Str(p.At(tail, "previousFlash", "id")), p.Str(p.At(tail, "currentFlash", "id")))
	for _, id := range extra {
		id = strings.ToLower(id)
		if id != "" && !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	return lastN(ids, 8), len(ids) != n || n > 8
}
