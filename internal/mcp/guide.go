package mcp

import (
	"fmt"
	"strconv"
	"strings"
	"unicode/utf16"

	assets "github.com/zou172866/Antigravity-agy-cmd"
)

type section struct{ heading, body string }

func sections(markdown string) []section {
	text := strings.ReplaceAll(strings.ReplaceAll(markdown, "\r\n", "\n"), "\r", "\n")
	var result []section
	var body []string
	heading := "Introduction"
	finish := func() {
		if value := strings.TrimSpace(strings.Join(body, "\n")); value != "" {
			result = append(result, section{heading, value})
		}
		body = nil
	}
	var fence byte
	for _, line := range strings.Split(text, "\n") {
		trim := strings.TrimLeft(line, " \t")
		if strings.HasPrefix(trim, "```") || strings.HasPrefix(trim, "~~~") {
			if fence == 0 {
				fence = trim[0]
			} else if fence == trim[0] {
				fence = 0
			}
		} else if fence == 0 {
			tail := strings.TrimLeft(line, "#")
			if n := len(line) - len(tail); n >= 1 && n <= 3 && len(tail) > 0 && (tail[0] == ' ' || tail[0] == '\t') {
				finish()
				heading = strings.TrimSpace(tail)
			}
		}
		body = append(body, line)
	}
	finish()
	return result
}

func guide(args object, native string) object {
	topic := "overview"
	if raw, ok := args["topic"]; ok {
		topic, _ = raw.(string)
	}
	var file, title string
	switch topic {
	case "overview":
		file, title = "SKILL.md", "agy-cmd Auto-Router Overview & Routing Matrix"
	case "commands-matrix":
		file, title = "references/desktop-commands-matrix.md", "Antigravity Desktop Built-in Slash Commands & Free-Tier Matrix"
	case "cli-config":
		file, title = "references/cli-config.md", "CLI Configuration Flags & Verification Gates"
	case "swarm-playbook":
		file, title = "references/swarm-playbook.md", "Swarm Pre-Flight, False-Edge Veto & 6 Playbooks"
	case "workflow-playbook":
		file, title = "references/workflow-playbook.md", "Diamond & Bug-Hunt Workflow Playbook"
	case "goal-teamwork-playbook":
		file, title = "references/goal-teamwork-playbook.md", "Long-Horizon Goal, Teamwork, Subagent & Boost Playbook"
	default:
		return toolError(fmt.Sprintf("Invalid topic '%v'. Expected one of: overview, commands-matrix, cli-config, swarm-playbook, workflow-playbook, goal-teamwork-playbook.", args["topic"]))
	}
	query, valid := args["query"].(string)
	if _, exists := args["query"]; exists && !valid {
		return toolError("Field 'query' must be a string")
	}
	query = strings.ToLower(strings.TrimSpace(query))
	maxChars := 6000
	if raw, ok := args["maxChars"]; ok {
		n, err := strconv.ParseFloat(strings.TrimSpace(fmt.Sprint(raw)), 64)
		if err != nil || n < 400 || n > 12000 || n != float64(int(n)) {
			return toolError("Field 'maxChars' must be an integer between 400 and 12000")
		}
		maxChars = int(n)
	}
	data, err := assets.Files.ReadFile("skills/agy-cmd/" + file)
	if err != nil {
		return toolError("Reference card unavailable: " + file)
	}
	if native != "" && (topic == "overview" || topic == "cli-config") {
		data = assets.NativeGuide(data, native)
	}
	var headings, matched []string
	for _, part := range sections(string(data)) {
		headings = append(headings, part.heading)
		if query == "" || strings.Contains(strings.ToLower(part.heading), query) || strings.Contains(strings.ToLower(part.body), query) {
			matched = append(matched, part.body)
		}
	}
	text := strings.Join(matched, "\n\n")
	if len(matched) == 0 {
		text = "No sections matched query '" + query + "'. Available headings:\n- " + strings.Join(headings, "\n- ")
	}
	remaining := maxChars
	for i, r := range text {
		remaining -= utf16.RuneLen(r)
		if remaining < 0 {
			text = text[:i] + "\n...[truncated]"
			break
		}
	}
	payload := object{"ok": true, "topic": topic, "title": title, "query": query, "matchedSections": len(matched), "totalSections": len(headings), "headings": headings, "content": ""}
	budget := max(512, maxText-len(serialize(payload, true))-512)
	payload["content"] = clamp(text, budget)
	return toolResult(payload, false)
}
