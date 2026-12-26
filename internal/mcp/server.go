// Package mcp implements the optional stdio service. No listener, schema
// parsing or filesystem lookup runs on the normal hook path.
package mcp

import (
	"bufio"
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	assets "github.com/zou172866/Antigravity-agy-cmd"
	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
)

//go:generate node extract.mjs
//go:embed catalog.json
var catalog []byte

type object = map[string]any

// Dispatch exposes just the management operations shared with the panel.
// MCP must never trigger onboarding, star prompts or update routes.
type Dispatch func(route string, data map[string]any, stateDir string, markStar bool) (int, map[string]any)

type server struct {
	Instructions    string          `json:"instructions"`
	Tools           json.RawMessage `json:"tools"`
	version, native string
	stateDir        string
	dispatch        Dispatch
}

// sandboxDefaults is used only when the executable is running as a dedicated
// MCP process, matching the existing --sandbox-tmp defaults.
func sandboxDefaults() func() {
	var restore []func()
	for key, value := range map[string]string{
		"AGY_CMD_STATE_DIR":                   filepath.Join(os.TempDir(), "agy-cmd-state"),
		"AGY_CMD_DISABLE_AUTO_UPDATE_CHECK":   "1",
		"AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL": "1",
	} {
		old, exists := os.LookupEnv(key)
		if old != "" {
			continue
		}
		os.Setenv(key, value)
		restore = append(restore, func() {
			if exists {
				os.Setenv(key, old)
			} else {
				os.Unsetenv(key)
			}
		})
	}
	return func() {
		for _, fn := range restore {
			fn()
		}
	}
}

func Run(root string, args []string, in io.Reader, out, errOut io.Writer, dispatch Dispatch) int {
	if slices.Contains(args, "--sandbox-tmp") {
		defer sandboxDefaults()()
	}
	s := server{dispatch: dispatch, stateDir: fsx.StateDir()}
	if err := json.Unmarshal(catalog, &s); err != nil {
		fmt.Fprintln(errOut, err)
		return 1
	}
	var manifest struct {
		Version string `json:"version"`
	}
	data, _ := assets.Files.ReadFile("plugin.json")
	if json.Unmarshal(data, &manifest) != nil || manifest.Version == "" {
		manifest.Version = "0.0.0"
	}
	s.version = manifest.Version
	if fsx.NativeProgram(root) != "" {
		s.native = fsx.NativeRel()
	}
	r := bufio.NewReader(in)
	for {
		body, framed, err := readFrame(r)
		if err == io.EOF {
			return 0
		}
		if err != nil {
			// Do not reinterpret bytes from an oversized frame as a fresh request.
			if err == errHeader || err == errSize {
				if writeResponse(out, failure(nil, -32600, err.Error()), framed) == nil {
					return 0
				}
			}
			return 1
		}
		reply := s.handle(body)
		if reply != nil && writeResponse(out, reply, framed) != nil {
			return 1
		}
	}
}

func serialize(value any, pretty bool) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if pretty {
		enc.SetIndent("", "  ")
	}
	if err := enc.Encode(value); err != nil {
		return nil
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

func failure(id any, code int, message string) object {
	return object{"jsonrpc": "2.0", "id": id, "error": object{"code": code, "message": message}}
}

func (s server) handle(body []byte) any {
	var message any
	if err := json.Unmarshal(body, &message); err != nil {
		return failure(nil, -32700, "Parse error")
	}
	if batch, ok := message.([]any); ok {
		if len(batch) == 0 {
			return failure(nil, -32600, "Invalid Request: empty batch")
		}
		var replies []object
		for _, request := range batch {
			if reply := s.request(request); reply != nil {
				replies = append(replies, reply)
			}
		}
		if len(replies) == 0 {
			return nil
		}
		return replies
	}
	if reply := s.request(message); reply != nil {
		return reply
	}
	return nil
}

func (s server) request(raw any) object {
	req, _ := raw.(object)
	id, hasID := req["id"]
	if req["jsonrpc"] != "2.0" {
		return failure(id, -32600, "Invalid Request")
	}
	if !hasID {
		return nil
	}
	method, _ := req["method"].(string)
	params, _ := req["params"].(object)
	var result object
	switch method {
	case "":
		return failure(id, -32600, "Invalid Request: missing method")
	case "initialize":
		version, _ := params["protocolVersion"].(string)
		version = strings.TrimSpace(version)
		switch version {
		case "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25":
		default:
			version = "2025-06-18"
		}
		result = object{"protocolVersion": version, "capabilities": object{"tools": object{}}, "serverInfo": object{"name": "agy-cmd", "version": s.version}, "instructions": s.Instructions}
	case "ping":
		result = object{}
	case "tools/list":
		result = object{"tools": s.Tools}
	case "resources/list":
		result = object{"resources": []any{}}
	case "resources/templates/list":
		result = object{"resourceTemplates": []any{}}
	case "prompts/list":
		result = object{"prompts": []any{}}
	case "tools/call":
		name, _ := params["name"].(string)
		allowed := allowedFields(name)
		if allowed == "" {
			return failure(id, -32602, "Unknown tool: "+name)
		}
		args := object{}
		switch v := params["arguments"].(type) {
		case nil:
		case object:
			args = v
		case string:
			var decoded any
			if err := json.Unmarshal([]byte(v), &decoded); err != nil {
				return failure(id, -32602, "Invalid params: 'arguments' string is not valid JSON")
			}
			args, _ = decoded.(object)
			if args == nil {
				return failure(id, -32602, "Invalid params: 'arguments' must decode to a plain JSON object")
			}
		default:
			return failure(id, -32602, "Invalid params: 'arguments' must be a plain JSON object")
		}
		result = s.call(name, args, allowed)
	default:
		return failure(id, -32601, "Method not found: "+method)
	}
	return object{"jsonrpc": "2.0", "id": id, "result": result}
}
