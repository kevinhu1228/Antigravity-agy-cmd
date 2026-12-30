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
	// A guard observed before PreInvocation can veto a dispatch, but it
	// cannot turn an unconfirmed transcript into a source of permission.
	if !allowNew && str(c.previous, "guardInputHash") != "" {
		return ""
	}
	prior, key := p.First(c.previous["guardInputKey"], c.previous["lastTurnUserInputKey"]), str(c.tail, "latestUserInputKey")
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

// RestrictionInput lets an early callback veto a dispatch using a newer
// transcript. Only a confirmed turn or direct input can grant permission.
func (c *Context) RestrictionInput() string { return p.UserText(c.envelope(true)) }

func (t *turn) applyRestrictions(user, directives string) string {
	direct := user != ""
	if !direct {
		user = t.RestrictionInput()
		if user == "" || intent.HashUserInput(user) == p.First(t.previous["guardInputHash"], t.previous["lastUserInputHash"]) {
			return ""
		}
		directives = intent.DirectiveText(intent.ExtractProseForIntent(user, true))
	}
	delta, lock := intent.DelegationRestrictions(directives)
	if !direct && delta == "allow" {
		delta = ""
	}
	// Commands normally carry a user message already recorded at turn start.
	// Clone only for a new restriction and retain any pending edit evidence.
	if t.next == nil {
		t.next = maps.Clone(t.previous)
	}
	state := t.next
	t.changed = syncBan(state, delta) || t.changed
	if limit := settings.ParseRetryOverride(directives); limit != nil {
		t.changed = store.RestrictRetry(state, p.Int(limit["max"], -1)) || t.changed
	}
	// A newer message may retire a turn's grants before PreInvocation.
	hasGrant := store.HasTestWaiver(state) || t.settings.RequireExplicitSubagents && p.At(state, "lastTurnSignals", "explicitDelegation") != nil
	if !lock && delta == "" && !hasGrant {
		return ""
	}
	if lock {
		t.changed = store.LockModel(state) || t.changed
	}
	hash := intent.HashUserInput(user)
	if hash != p.First(state["guardInputHash"], state["lastUserInputHash"]) {
		state["guardInputHash"] = hash
		key := str(t.tail, "latestUserInputKey")
		prior := p.First(state["guardInputKey"], state["lastTurnUserInputKey"])
		if key != "" && p.UserText(str(t.tail, "latestUserInput")) == user && (prior == "" || intent.ComparePositions(key, prior) > 0) {
			state["guardInputKey"] = intent.GuardPosition(key)
		}
		t.changed = true
	}
	return delta
}

// A stop with no transcript is still authoritative. Ignore only a
// cancellation shown to be older than an already confirmed turn.
func (c *Context) UserCanceled() bool {
	return c.term() == "USER_CANCELED" && (c.input() != "" ||
		intent.ComparePositions(str(c.tail, "latestUserInputKey"), str(c.previous, "lastTurnUserInputKey")) >= 0)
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
