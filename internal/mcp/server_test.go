package mcp

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"testing/iotest"
	"unicode/utf8"
)

func sandbox(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	for _, key := range []string{"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR"} {
		t.Setenv(key, dir)
	}
	for _, key := range []string{"AGY_CMD_STATE_DIR", "AGY_CMD_DISABLE_AUTO_UPDATE_CHECK", "AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL"} {
		t.Setenv(key, "")
	}
	return dir
}

func run(t *testing.T, input io.Reader, dispatch Dispatch) []byte {
	t.Helper()
	var out, errOut bytes.Buffer
	status := Run("../..", []string{"--sandbox-tmp"}, input, &out, &errOut, dispatch)
	if status != 0 || errOut.Len() != 0 {
		t.Fatalf("exit %d: %s", status, errOut.String())
	}
	return out.Bytes()
}

func decodeLines(t *testing.T, b []byte) []any {
	t.Helper()
	var results []any
	dec := json.NewDecoder(bytes.NewReader(b))
	for {
		var v any
		if err := dec.Decode(&v); err == io.EOF {
			break
		} else if err != nil {
			t.Fatal(err)
		}
		results = append(results, v)
	}
	return results
}

func TestProtocolParity(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("Node 20+ is required for differential tests")
	}
	sandbox(t)
	var lines []string
	for i, version := range []string{"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "unknown"} {
		lines = append(lines, fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"initialize","params":{"protocolVersion":"%s"}}`, i, version))
	}
	lines = append(lines,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":10,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"cmd_route_guide","arguments":{"topic":"swarm-playbook","maxChars":12000}}}`,
		`{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"cmd_route_guide","arguments":{"topic":"overview","query":"pre-flight"}}}`,
		`{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"cmd_validate_check_command","arguments":{"command":"npm run prefix:budget && npm test"}}}`,
		`{"jsonrpc":"2.0","id":14,"method":"tools/call","params":{"name":"cmd_validate_check_command","arguments":"{\"command\":\"npm test; whoami\"}"}}`,
		`{"jsonrpc":"2.0","id":15,"method":"tools/call","params":{"name":"cmd_configure","arguments":{"unexpectedField":true}}}`,
		`{"jsonrpc":"2.0","id":16,"method":"tools/call","params":{"name":"cmd_route_guide","arguments":{"topic":"cli-config","query":"no_match_2026"}}}`,
		`{"jsonrpc":"2.0","id":17,"method":"tools/call","params":{"name":"cmd_configure","arguments":"[1]"}}`,
		`{"jsonrpc":"2.0","id":18,"method":"tools/call","params":{"name":"nothing"}}`,
		`{"jsonrpc":"2.0","id":19,"method":"ping"}`,
		`{"jsonrpc":"2.0","id":20,"method":"resources/list"}`,
		`{"jsonrpc":"2.0","id":21,"method":"resources/templates/list"}`,
		`{"jsonrpc":"2.0","id":22,"method":"prompts/list"}`,
		`{"jsonrpc":"2.0","id":23,"method":"not_found"}`,
		`{"jsonrpc":"2.0","id":24}`,
	)
	input := strings.Join(lines, "\n")
	child := exec.Command("node", "../../mcp/server.mjs", "--sandbox-tmp")
	child.Stdin = strings.NewReader(input)
	// v2 calls process.exit(0) at EOF before queued writes to a Linux pipe
	// are guaranteed to drain. Use a synchronous file sink for the reference.
	sink, err := os.CreateTemp(t.TempDir(), "reference-*.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	child.Stdout, child.Stderr = sink, &stderr
	runErr := child.Run()
	if err = sink.Close(); err != nil {
		t.Fatal(err)
	}
	if runErr != nil || stderr.Len() != 0 {
		t.Fatalf("%v: %s", runErr, stderr.String())
	}
	output, err := os.ReadFile(sink.Name())
	if err != nil {
		t.Fatal(err)
	}
	baseline := decodeLines(t, output)
	native := decodeLines(t, run(t, strings.NewReader(input), nil))
	if len(baseline) != len(native) || len(native) != len(lines)-1 {
		t.Fatalf("response count Node %d, Go %d", len(baseline), len(native))
	}
	for i, got := range native {
		for _, entry := range []any{got, baseline[i]} {
			result, ok := entry.(map[string]any)["result"].(map[string]any)
			if !ok || result["content"] == nil {
				continue
			}
			text := result["content"].([]any)[0].(map[string]any)["text"].(string)
			var payload any
			if len(text) > 16*1024 || !utf8.ValidString(text) || json.Unmarshal([]byte(text), &payload) != nil {
				t.Fatalf("invalid tool text %d (%d bytes)", i, len(text))
			}
			if result["isError"] == false && !reflect.DeepEqual(result["structuredContent"], payload) {
				t.Fatalf("text and structuredContent disagree: %d", i)
			}
			result["content"] = payload
		}
		if !reflect.DeepEqual(got, baseline[i]) {
			t.Errorf("Go/Node response mismatch at %d: %.500v vs %.500v", i, got, baseline[i])
		}
	}
}

func TestSandboxManagement(t *testing.T) {
	dir := sandbox(t)
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"cmd_status","arguments":{"conversationId":" session "}}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"cmd_configure","arguments":{"boostEnabled":true}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"cmd_session_reset","arguments":{"action":"resume_normal","conversationId":" session "}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"cmd_session_reset","arguments":{"action":"reset_diagnostics"}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"cmd_session_reset","arguments":{"action":"resume_normal"}}}`,
		`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"cmd_configure","arguments":{"__proto__":1}}}`,
	}, "\n")
	var routes []string
	raw := run(t, strings.NewReader(input), func(route string, data map[string]any, stateDir string, mark bool) (int, map[string]any) {
		if mark || stateDir != filepath.Join(dir, "agy-cmd-state") || os.Getenv("AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL") != "1" || os.Getenv("AGY_CMD_DISABLE_AUTO_UPDATE_CHECK") != "1" {
			t.Fatal("sandbox escaped")
		}
		routes = append(routes, route)
		if route == "/api/resume-normal-session" && data["conversationId"] != "session" {
			return 400, map[string]any{"ok": false, "error": "Missing conversationId"}
		}
		return 200, map[string]any{"ok": true}
	})
	results := decodeLines(t, raw)
	if len(results) != 6 || !reflect.DeepEqual(routes, []string{"/api/state", "/api/settings", "/api/resume-normal-session", "/api/reset-diagnostics", "/api/resume-normal-session"}) {
		t.Fatalf("actions %v", routes)
	}
	for i, v := range results {
		payload := v.(map[string]any)["result"].(map[string]any)
		if payload["isError"] != (i >= 4) || (i >= 4 && payload["structuredContent"] != nil) {
			t.Errorf("unexpected result %d: %v", i, payload)
		}
	}
	if os.Getenv("AGY_CMD_DISABLE_AUTO_UPDATE_CHECK") != "" {
		t.Error("sandbox overrode caller environment")
	}
}

func TestFraming(t *testing.T) {
	sandbox(t)
	ping := `{"jsonrpc":"2.0","method":"ping","id":"中文"}`
	header := fmt.Sprintf("Content-Type: application/json\r\nCONTENT-LENGTH: %d\r\n\r\n", len(ping))
	batch := "[" + ping + `,{"jsonrpc":"2.0","method":"notifications/initialized"}]`
	input := "\r\n" + header + ping + header + ping + "\n" + batch + "\n[]\nnot_json\n" + ping
	br := bufio.NewReader(bytes.NewReader(run(t, iotest.OneByteReader(strings.NewReader(input)), nil)))
	for i := 0; i < 2; i++ {
		var size int
		line, _ := br.ReadString('\n')
		if _, err := fmt.Sscanf(line, "Content-Length: %d", &size); err != nil {
			t.Fatal(err)
		}
		if line, _ := br.ReadString('\n'); line != "\r\n" {
			t.Fatal("bad LSP separator")
		}
		body := make([]byte, size)
		if _, err := io.ReadFull(br, body); err != nil || !json.Valid(body) || !bytes.Contains(body, []byte("中文")) {
			t.Fatalf("framing %s %v", body, err)
		}
	}
	rest, _ := io.ReadAll(br)
	results := decodeLines(t, rest)
	if len(results) != 4 || len(results[0].([]any)) != 1 || !bytes.Contains(rest, []byte("-32700")) || !bytes.Contains(rest, []byte("-32600")) {
		t.Fatalf("framing: %s", rest)
	}
	for _, tooBig := range []string{"Content-Length: 1048577\r\n\r\n", "Content-Type:" + strings.Repeat("a", 17000), strings.Repeat("a", 1048577) + "\n"} {
		response := run(t, strings.NewReader(tooBig), nil)
		if !bytes.Contains(response, []byte("-32600")) {
			t.Errorf("frame length %d: %s", len(tooBig), response)
		}
	}
}
