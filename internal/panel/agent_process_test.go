package panel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// The fixture is this test binary, never the installed host or an agent.
// Exercise the OS argv boundary (spaces, UTF-8, quoting and leading dashes).
func TestMain(m *testing.M) {
	if os.Getenv("AGY_CMD_PANEL_TEST_HOST") == "1" && len(os.Args) >= 3 && os.Args[1] == "agentapi" {
		switch os.Args[2] {
		case "raw":
			fmt.Print("fixture output")
		case "oversize":
			fmt.Print(strings.Repeat("x", (1<<20)+1))
		case "wait":
			time.Sleep(time.Minute)
		default:
			_ = json.NewEncoder(os.Stdout).Encode(object{"argv": os.Args[1:], "project": os.Getenv("ANTIGRAVITY_PROJECT_ID")})
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestLocalAgentProcessBoundary(t *testing.T) {
	isolate(t)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTIGRAVITY_AGENTAPI_EXE", exe)
	t.Setenv("ANTIGRAVITY_PROJECT_ID", "parent")
	t.Setenv("AGY_CMD_PANEL_TEST_HOST", "1")
	ctx := t.Context()
	text := "--fixture 与 \"quoted\" argument\nsecond line"
	code, body := newAgent(t.Context()).handle(ctx, newRoute, object{"title": "a title", "message": text, "model": "synthetic:low", "projectId": "test-only"})
	if code != 200 || body["project"] != "test-only" || os.Getenv("ANTIGRAVITY_PROJECT_ID") != "parent" {
		t.Fatalf("child environment: %d %v", code, body)
	}
	args := protocol.List(body["argv"])
	want := []string{"agentapi", "new-conversation", "--model=synthetic:low", "--title=a title", "--", text}
	if len(args) != len(want) {
		t.Fatal(args)
	}
	for i, expected := range want {
		if args[i] != expected {
			t.Fatalf("arg %d is %q, want %q", i, args[i], expected)
		}
	}
	if got, err := runAgent(ctx, []string{"raw"}, ""); err != nil || got["raw"] != "fixture output" {
		t.Fatalf("raw reply: %v, %v", got, err)
	}
	if _, err := runAgent(ctx, []string{"oversize"}, ""); err == nil {
		t.Error("oversize output accepted")
	}
	timed, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
	defer cancel()
	if _, err := runAgent(timed, []string{"wait"}, ""); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout: %v", err)
	}
}
