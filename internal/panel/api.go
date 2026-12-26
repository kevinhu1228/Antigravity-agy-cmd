// Package panel serves the existing agy-cmd UI and exposes the management
// operations shared by the optional MCP transport.
package panel

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
)

type object = map[string]any

type management struct {
	root, dir, running, instance, conversation string
	cache                                      statCache
}

// Dispatch and DispatchFor intentionally do not expose network/update actions.
// MCP uses its own explicit root and state storage, independent of process CWD.
func Dispatch(route string, data object, stateDir string, markStar bool) (int, object) {
	return DispatchFor("")(route, data, stateDir, markStar)
}

func DispatchFor(root string) func(string, object, string, bool) (int, object) {
	return func(route string, data object, dir string, mark bool) (int, object) {
		if dir == "" {
			dir = fsx.StateDir()
		}
		manager := management{root: root, dir: dir}
		return manager.dispatch(route, data, mark)
	}
}

func problem(status int, message string) (int, object) {
	return status, object{"ok": false, "error": message}
}

func apiError(err error) (int, object) {
	var e *settings.Error
	if errors.Is(err, fsx.ErrLockTimeout) {
		return 503, object{"ok": false, "error": "Session state is busy (lock timeout); please retry.", "code": "SESSION_LOCK_TIMEOUT", "retryable": true}
	}
	if errors.As(err, &e) {
		status, body := problem(e.Status, e.Error())
		if e.Code != "" {
			body["code"] = e.Code
		}
		if e.Retryable {
			body["retryable"] = true
		}
		return status, body
	}
	return problem(500, err.Error())
}

func unexpected(data object, keys ...string) string {
	for key := range data {
		if !slices.Contains(keys, key) {
			return fmt.Sprintf("Unexpected field '%s' in request body", key)
		}
	}
	return ""
}

func (m *management) dispatch(route string, data object, markStar bool) (int, object) {
	// Initial reads may use the host binding. An explicitly cleared selection
	// is authoritative. A write must target the ID the user actually selected.
	raw, selected := data["conversationId"]
	id := protocol.Str(raw)
	if !selected && route != "/api/resume-normal-session" {
		id = m.conversation
	}
	switch route {
	case "/api/state":
		return 200, m.snapshot(id, markStar)
	case "/api/settings", "/api/dismiss-onboarding":
		if route == "/api/dismiss-onboarding" {
			data = object{"configuredByUser": true, "onboardingShown": true}
		}
		if _, err := settings.Update(m.dir, data, true); err != nil {
			return apiError(err)
		}
	case "/api/star-prompt":
		if msg := unexpected(data, "state"); msg != "" {
			return problem(400, msg)
		}
		state, _ := data["state"].(string)
		result, err := settings.SetStar(m.dir, state)
		if err != nil {
			return apiError(err)
		}
		return 200, result
	case "/api/reset-diagnostics":
		if msg := unexpected(data, "conversationId"); msg != "" {
			return problem(400, msg)
		}
		if !store.ResetDiagnostics(m.dir) {
			return 503, object{"ok": false, "error": "未能清零诊断计数，请稍后重试。", "retryable": true}
		}
	case "/api/resume-normal-session":
		if msg := unexpected(data, "conversationId"); msg != "" {
			return problem(400, msg)
		}
		if id == "" {
			return problem(400, "Missing conversationId")
		}
		if err := resume(m.dir, id); err != nil {
			return apiError(err)
		}
	default:
		return problem(404, "Not found")
	}
	return 200, m.snapshot(id, false)
}

// A canceled turn can leave later transcript steps beyond the most recent
// observed Swarm activity. Keep a high-water mark for both native modes so a
// subsequent hook cannot revive them from the same transcript.
func resume(dir, id string) error {
	return store.New(dir, id).UpdateState(func(s object) object {
		for _, mode := range []struct{ prefix, last string }{{"swarm", "swarmLastActivity"}, {"goal", "goalLastStart"}} {
			step, key := mode.prefix+"ClearedAtStep", mode.prefix+"ClearedAfterKey"
			high := -1
			for _, field := range []string{mode.last + "Step", "lastInitialNumSteps", step} {
				if n, ok := protocol.Number(s[field]); ok && n >= 0 && n <= 1<<53-1 {
					high = max(high, int(n))
				}
			}
			previous := protocol.Str(s[key])
			if mode.prefix == "swarm" && previous == "__manual__" {
				previous = ""
			}
			s[key] = protocol.First(s[mode.last+"Key"], previous)
			s[step] = nil
			if high >= 0 {
				s[step] = high
				if s[key] == "" {
					s[key] = "step:" + strconv.Itoa(high)
				}
			}
			s[mode.prefix+"Active"] = false
		}
		if signals := protocol.Obj(s["lastTurnSignals"]); signals != nil {
			for _, name := range strings.Fields("leadingGoal leadingSwarm leadingAutonomy") {
				signals[name] = false
			}
			active := []any{}
			for _, slash := range protocol.List(signals["activeSlash"]) {
				if slash != "swarm" && slash != "goal" {
					active = append(active, slash)
				}
			}
			signals["activeSlash"] = active
		}
		s["manualResumePending"] = true
		s["turnUnattendedGoal"] = false
		s["boostAlerted"] = false
		s["boostDetected"] = false
		return s
	})
}
