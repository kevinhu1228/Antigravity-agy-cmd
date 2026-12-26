package panel

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestAgentAPIActions(t *testing.T) {
	isolate(t)
	agent := newAgent(t.Context())
	var calls int
	var args []string
	var project string
	agent.run = func(ctx context.Context, argv []string, id string) (object, error) {
		calls++
		args, project = argv, id
		if _, ok := ctx.Deadline(); !ok {
			t.Error("missing action deadline")
		}
		return object{"ok": true}, nil
	}
	for _, bad := range []struct {
		route string
		data  object
	}{
		{metadataRoute, object{"conversationId": "--help"}},
		{metadataRoute, object{"conversationId": "__unbound__"}},
		{metadataRoute, object{"conversationId": "../escape"}},
		{metadataRoute, object{"__proto__": object{"conversationId": "x"}}},
		{sendRoute, object{"conversationId": "x", "message": "\x00"}},
		{sendRoute, object{"conversationId": "x", "message": "hi", "title": 1}},
		{sendRoute, object{"conversationId": "x", "message": "hi", "projectId": "bad\nid"}},
		{newRoute, object{"model": "--bad", "message": "hello"}},
		{newRoute, object{"message": " "}},
		{newRoute, object{"message": "hi", "title": strings.Repeat("🌸", 257)}},
	} {
		if code, _ := agent.handle(context.Background(), bad.route, bad.data); code != 400 {
			t.Fatalf("%v %d", bad, code)
		}
	}
	if calls != 0 {
		t.Error("invalid action spawned process")
	}
	agent.handle(context.Background(), sendRoute, object{"conversationId": " x ", "message": "--raw", "title": "--foo", "projectId": " -1300 "})
	if !reflect.DeepEqual(args, []string{"send-message", "--title=--foo", "x", "--raw"}) || project != "-1300" {
		t.Fatalf("%v %s", args, project)
	}
	agent.handle(context.Background(), newRoute, object{"message": "--prompt", "title": "title"})
	if !reflect.DeepEqual(args, []string{"new-conversation", "--model=flash", "--title=title", "--", "--prompt"}) {
		t.Fatal(args)
	}
	exe := filepath.Join(t.TempDir(), "host fixture.exe")
	t.Setenv("ANTIGRAVITY_AGENTAPI_EXE", exe)
	t.Setenv("ANTIGRAVITY_PROJECT_ID", "original")
	cmd := agentCommand(context.Background(), args, "override")
	if cmd.Path != exe || !slices.Equal(cmd.Args[1:], append([]string{"agentapi"}, args...)) || !slices.Contains(cmd.Env, "ANTIGRAVITY_PROJECT_ID=override") || os.Getenv("ANTIGRAVITY_PROJECT_ID") != "original" {
		t.Fatalf("agentapi args %v", cmd.Args)
	}
}

func TestCanceledFirstCallerDoesNotCancelSharedLookup(t *testing.T) {
	agent := newAgent(t.Context())
	started := make(chan struct{})
	finish := make(chan struct{})
	var calls atomic.Int32
	agent.run = func(ctx context.Context, argv []string, _ string) (object, error) {
		if calls.Add(1) == 1 {
			close(started)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-finish:
			return object{"conversationId": argv[1]}, nil
		}
	}
	first, cancel := context.WithCancel(t.Context())
	firstDone := make(chan int, 1)
	go func() { code, _ := agent.lookup(first, "same"); firstDone <- code }()
	<-started
	cancel()
	select {
	case code := <-firstDone:
		if code != 500 {
			t.Errorf("canceled client got %d", code)
		}
	case <-time.After(time.Second):
		t.Error("first client still waiting")
	}
	close(finish)
	for i := 0; i < 2; i++ {
		if code, v := agent.lookup(t.Context(), "same"); code != 200 || v["conversationId"] != "same" {
			t.Fatalf("active client got %d %v", code, v)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("cancellation killed or duplicated the shared request: %d", calls.Load())
	}
}

func TestAgentMetadataCoalescingAndExpiry(t *testing.T) {
	isolate(t)
	agent := newAgent(t.Context())
	agent.capacity = 2
	now := time.Now()
	agent.now = func() time.Time { return now }
	var calls atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	agent.run = func(ctx context.Context, argv []string, id string) (object, error) {
		seq := calls.Add(1)
		if seq == 1 {
			close(started)
			<-release
		}
		return object{"conversationId": argv[1]}, nil
	}
	query := func(id string) {
		code, v := agent.handle(context.Background(), metadataRoute, object{"conversationId": id})
		if code != 200 || v["conversationId"] != id {
			t.Errorf("metadata %+v %d", v, code)
		}
	}
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); query("a") }()
	}
	<-started
	close(release)
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatal("concurrent request not coalesced")
	}
	query("b")
	query("a")
	query("c")
	query("a")
	if calls.Load() != 3 {
		t.Fatalf("LRU retained wrong entries: %d", calls.Load())
	}
	query("b")
	now = now.Add(time.Minute)
	query("b")
	if calls.Load() != 5 {
		t.Fatal("expiry failed")
	}
	agent.run = func(context.Context, []string, string) (object, error) {
		calls.Add(1)
		return nil, errors.New("temporary failure")
	}
	for i := 0; i < 2; i++ {
		if code, body := agent.handle(context.Background(), metadataRoute, object{"conversationId": "failed"}); code != 500 || body["error"] != "temporary failure" {
			t.Fatalf("error lost: %v", body)
		}
	}
	if calls.Load() != 7 {
		t.Error("failed lookup cached")
	}
}
