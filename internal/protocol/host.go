package protocol

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

func Conversation(p Object) string {
	if c := Field(p, "conversationId", "conversation_id", "sessionId", "session_id"); c != "" {
		return c
	}
	if c := strings.TrimSpace(os.Getenv("ANTIGRAVITY_CONVERSATION_ID")); c != "" {
		return c
	}
	for _, key := range []string{"transcript", "artifactDirectory"} {
		alt := "transcript_path"
		if key == "artifactDirectory" {
			alt = "artifact_directory_path"
		}
		for _, obj := range []Object{p, Obj(p["metadata"])} {
			if s := Field(obj, key+"Path", alt); s != "" {
				path, err := filepath.Abs(s)
				if err != nil {
					continue
				}
				if runtime.GOOS == "windows" {
					path = strings.ToLower(path)
				}
				return "tx_" + Digest(path, 24)
			}
		}
	}
	return ""
}
func Key(id string) string {
	id = strings.TrimSpace(id)
	if id == "" {
		return ""
	}
	if len(id) <= 96 && !strings.HasPrefix(id, ".") && !strings.Contains(id, "..") && textutil.Match(`^[a-zA-Z0-9._-]+$`, id) && filepath.IsLocal(id) {
		return id
	}
	return "h_" + Digest(id, 24)
}

// Worker only trusts host identity fields, never tool arguments or prose.
func Worker(p Object) bool {
	if Str(os.Getenv("ANTIGRAVITY_PARENT_CONVERSATION_ID")) != "" {
		return true
	}
	for _, k := range []string{"ANTIGRAVITY_SUBAGENT", "ANTIGRAVITY_SWARM_WORKER"} {
		if OneOf(strings.ToLower(Str(os.Getenv(k))), "1", "true") {
			return true
		}
	}
	m := Obj(p["metadata"])
	for i, d := range []Object{p, m} {
		for _, k := range []string{"subagent", "isSubagent", "is_subagent", "swarmWorker", "swarm_worker"} {
			if d[k] == true {
				return true
			}
		}
		if Field(d, "subagentId", "subagent_id", "parentConversationId", "parent_conversation_id", "parentSessionId", "parent_session_id") != "" {
			return true
		}
		for j, k := range []string{"role", "agentRole", "agent_role", "agentType", "agent_type", "sessionType", "session_type"} {
			if i == 1 && j >= 3 {
				break
			}
			if textutil.Match(`(?i)(?:^|[-_\s/])(?:sub[-_]?agent|worker|research(?:er)?|verifier|review(?:er)?|explor(?:er|e)|audit(?:or)?|investigat(?:or)?|monitor|narrator|swarm[-_]?(?:worker|member))(?:$|[-_\s/])`, Str(d[k])) {
				return true
			}
		}
	}
	root := First(p["rootConversationId"], p["root_conversation_id"], m["rootConversationId"], m["root_conversation_id"])
	id := Field(p, "conversationId", "conversation_id", "sessionId", "session_id")
	return root != "" && id != "" && root != id
}

func Surface(p Object) string {
	for _, d := range []Object{p, Obj(p["metadata"])} {
		for _, k := range []string{"hostSurface", "host_surface", "surface"} {
			if s := strings.ToLower(Str(d[k])); OneOf(s, "app", "ide", "cli") {
				return s
			}
		}
	}
	for _, k := range []string{"transcriptPath", "transcript_path", "artifactDirectoryPath", "artifact_directory_path"} {
		s := strings.ToLower(strings.ReplaceAll(Str(p[k]), `\`, "/")) + "/"
		const prefix = "/.gemini/antigravity"
		switch {
		case strings.Contains(s, prefix+"-ide/"):
			return "ide"
		case strings.Contains(s, prefix+"-cli/"):
			return "cli"
		case strings.Contains(s, prefix+"/"):
			return "app"
		}
	}
	return "unknown"
}

func slashName(s string) string { return strings.ToLower(strings.TrimLeft(strings.TrimSpace(s), "/")) }
func listed(v any, cmd string) (bool, bool) {
	items, ok := v.([]any)
	if !ok {
		return false, false
	}
	for _, item := range items {
		if slashName(First(item, Pick(Obj(item), "name", "command"))) == cmd {
			return true, true
		}
	}
	return false, true
}
func Capability(p Object, name string) string {
	name = slashName(name)
	if name == "" {
		return "unknown"
	}
	m := Obj(p["metadata"])
	containers := []Object{p, m, Obj(p["capabilities"]), Obj(m["capabilities"])}
	for _, d := range containers {
		for _, k := range []string{"disabledSlashCommands", "disabled_slash_commands", "disabledCommands", "disabled_commands"} {
			if has, _ := listed(d[k], name); has {
				return "unavailable"
			}
		}
	}
	for _, d := range containers[:2] {
		c := Obj(d["capabilities"])
		for _, caps := range []Object{c, Obj(d["slashCapabilities"]), Obj(d["slash_capabilities"]), Obj(c["slashCommands"]), Obj(c["commands"])} {
			v, ok := caps[name]
			if !ok {
				v = caps["/"+name]
			}
			if v == true {
				return "available"
			}
			if v == false {
				return "unavailable"
			}
		}
	}
	for _, d := range containers {
		for _, k := range []string{"availableSlashCommands", "available_slash_commands", "slashCommands", "slash_commands", "availableCommands", "available_commands"} {
			if has, ok := listed(d[k], name); ok {
				if has {
					return "available"
				}
				return "unavailable"
			}
		}
	}
	return "unknown"
}

type Tool struct {
	Name string `json:"bareTool"`
	Args Object `json:"effectiveArgs"`
}

func ToolOf(p Object) Tool {
	c := Obj(p["toolCall"])
	return NormalizeTool(Str(c["name"]), c["args"])
}
func NormalizeTool(name string, args any) Tool {
	// The host can JSON-encode either layer. Normalize them before both
	// eligibility checks and receipt classification, without recursive decoding.
	t := Tool{strings.TrimSpace(name), Maybe(args)}
	if t.Name == "call_mcp_tool" {
		t.Name = First(Pick(t.Args, "ToolName", "toolName"), t.Name)
		t.Args = Maybe(Pick(t.Args, "Arguments", "arguments"))
	}
	for _, tool := range []string{"apply_edits", "run_checks"} {
		if strings.HasSuffix(t.Name, "_"+tool) || strings.HasSuffix(t.Name, ":"+tool) {
			t.Name = tool
			break
		}
	}
	if t.Args == nil {
		t.Args = Object{}
	}
	return t
}
func (t Tool) Edit() bool {
	return OneOf(t.Name, "edit_file", "write_file", "replace_file_content", "multi_replace_file_content", "write_to_file", "apply_edits")
}
func (t Tool) Command() bool { return OneOf(t.Name, "run_command", "run_checks") }
func (t Tool) Delegation() bool {
	return OneOf(t.Name, "invoke_subagent", "define_subagent", "send_message", "swarm", "run_workflow", "post_message", "post_board")
}
func (t Tool) Trackable() bool {
	return t.Command() || t.Edit() && !(t.Name == "apply_edits" && t.Args["dryRun"] == true)
}
func (t Tool) Relevant() bool { return t.Name == "exit_plan_mode" || t.Trackable() || t.Delegation() }
