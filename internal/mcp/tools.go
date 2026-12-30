package mcp

import (
	"fmt"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
)

// Preserve the published argument order in error messages. No arbitrary
// settings keys or panel routes can be selected through a tool call.
func allowedFields(name string) string {
	switch name {
	case "cmd_status":
		return "conversationId"
	case "cmd_configure":
		return "planTier boostEnabled boostAfterPlanApproval prePlanReviewEnabled freePlanReviewEnabled lightExecutorMode lightExecutorModel autoRetryMode autoRetryMax autoRetryScope deliveryTestGateEnabled deliveryTestCommand integrityGuardEnabled strictDeliveryMode reproBeforeFixEnabled antiBloatGuardEnabled confirmRequirementsEnabled externalReviewEnabled externalReviewer externalReviewEffort freeFallbackEnabled planFallbackEnabled autoUpdateCheck autoUpdateInstall updateSource resetStats"
	case "cmd_route_guide":
		return "topic query maxChars"
	case "cmd_validate_check_command":
		return "command"
	case "cmd_session_reset":
		return "action conversationId"
	}
	return ""
}

func clamp(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	const suffix = "\n...[truncated to stay within MCP response budget]"
	n := max(64, limit-len(suffix))
	for n > 0 && !utf8.RuneStart(text[n]) {
		n--
	}
	return text[:n] + suffix
}

func toolResult(payload object, failed bool) object {
	text := clamp(string(serialize(payload, true)), maxText)
	result := object{"isError": failed, "content": []object{{"type": "text", "text": text}}}
	if !failed {
		result["structuredContent"] = payload
	}
	return result
}

func toolError(message string) object { return toolResult(object{"ok": false, "error": message}, true) }

func (s server) call(name string, args object, allowed string) object {
	fields := strings.Fields(allowed)
	var extra []string
	for key := range args {
		if !slices.Contains(fields, key) {
			extra = append(extra, key)
		}
	}
	if len(extra) > 0 {
		sort.Strings(extra)
		return toolError(fmt.Sprintf("Invalid argument '%s' for %s. Allowed fields: %s.", extra[0], name, strings.Join(fields, ", ")))
	}
	var route, action string
	switch name {
	case "cmd_validate_check_command":
		raw, ok := args["command"].(string)
		if !ok {
			return toolError("Required field 'command' must be a string")
		}
		return toolResult(command.InspectCustomDetails(raw), false)
	case "cmd_route_guide":
		return guide(args, s.native)
	case "cmd_configure":
		route = "/api/settings"
	case "cmd_status", "cmd_session_reset":
		route = "/api/state"
		if name == "cmd_session_reset" {
			action, _ = args["action"].(string)
			switch action {
			case "resume_normal":
				route = "/api/resume-normal-session"
			case "reset_diagnostics":
				route = "/api/reset-diagnostics"
			default:
				return toolError("Required field 'action' must be 'resume_normal' or 'reset_diagnostics'")
			}
		}
		id, isString := args["conversationId"].(string)
		if _, hasID := args["conversationId"]; hasID && !isString {
			return toolError("Field 'conversationId' must be a string")
		}
		args = object{}
		if id = strings.TrimSpace(id); id != "" {
			args["conversationId"] = id
		}
	}
	if s.dispatch == nil {
		return toolError("Management operations unavailable")
	}
	status, payload := s.dispatch(route, args, s.stateDir, false)
	if payload == nil {
		return toolError("Management operation failed")
	}
	if status >= 400 || payload["ok"] == false {
		return toolResult(payload, true)
	}
	if name == "cmd_status" {
		payload["stateDir"] = s.stateDir
	}
	if action != "" {
		payload["action"] = action
	}
	return toolResult(payload, false)
}
