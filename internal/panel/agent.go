package panel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

const (
	metadataRoute = "/_sidecar/get-conversation-metadata"
	sendRoute     = "/_sidecar/send-message"
	newRoute      = "/_sidecar/new-conversation"
)

type metadataEntry struct {
	payload object
	expires time.Time
	used    uint64
}

type lookup struct {
	done chan struct{}
	code int
	body object
}

type agentAPI struct {
	lifetime context.Context // panel lifetime, independent of individual HTTP clients
	run      func(context.Context, []string, string) (object, error)
	now      func() time.Time
	capacity int
	mu       sync.Mutex
	sequence uint64
	cache    map[string]*metadataEntry
	pending  map[string]*lookup
}

func newAgent(lifetime context.Context) *agentAPI {
	return &agentAPI{lifetime: lifetime, run: runAgent, now: time.Now, capacity: 64, cache: map[string]*metadataEntry{}, pending: map[string]*lookup{}}
}

func agentCommand(ctx context.Context, args []string, project string) *exec.Cmd {
	file := strings.TrimSpace(os.Getenv("ANTIGRAVITY_AGENTAPI_EXE"))
	if file == "" {
		file = "agentapi"
	} else {
		args = append([]string{"agentapi"}, args...)
	}
	cmd := exec.CommandContext(ctx, file, args...)
	cmd.WaitDelay = time.Second
	hideConsole(cmd)
	if project != "" {
		cmd.Env = append(os.Environ(), "ANTIGRAVITY_PROJECT_ID="+project)
	}
	return cmd
}

// Match execFile's bounded stdout without echoing command arguments or the
// host's environment in an HTTP error response.
type agentOutput struct{ buf bytes.Buffer }

func (w *agentOutput) Write(p []byte) (int, error) {
	if len(p) > 1<<20-w.buf.Len() {
		return 0, errors.New("agentapi output too large")
	}
	return w.buf.Write(p)
}

func runAgent(ctx context.Context, args []string, project string) (object, error) {
	cmd := agentCommand(ctx, args, project)
	var output agentOutput
	cmd.Stdout = &output
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	data := bytes.TrimSpace(output.buf.Bytes())
	if len(data) == 0 {
		return object{}, nil
	}
	var result any
	if err := json.Unmarshal(data, &result); err != nil {
		return object{"raw": string(data)}, nil
	}
	if obj, ok := result.(object); ok {
		return obj, nil
	}
	return object{}, nil
}

func safeName(value string, model bool) bool {
	if len(value) == 0 || len(value) > 128 || value[0] == '-' || (!model && value == "__unbound__") {
		return false
	}
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '.' || r == '-' || (model && r == ':')) {
			return false
		}
	}
	return true
}

func optionalText(v any) (string, bool) {
	if v == nil {
		return "", true
	}
	s, ok := v.(string)
	if !ok || strings.ContainsAny(s, "\x00\r\n") {
		return "", false
	}
	units := 0
	for _, r := range s {
		units += utf16.RuneLen(r)
		if units > 512 {
			return "", false
		}
	}
	return s, true
}

func (a *agentAPI) handle(ctx context.Context, path string, data object) (int, object) {
	id := protocol.Str(data["conversationId"])
	if path == metadataRoute || path == sendRoute {
		if !safeName(id, false) {
			return 400, object{"error": "invalid_conversation_id"}
		}
		if path == metadataRoute {
			return a.lookup(ctx, id)
		}
	}
	message, _ := data["message"].(string)
	if strings.TrimSpace(message) == "" || strings.ContainsRune(message, 0) {
		return 400, object{"error": "invalid_message"}
	}
	args := []string{"send-message"}
	if path == newRoute {
		model := "flash"
		if data["model"] != nil && data["model"] != "" {
			model = protocol.Str(data["model"])
		}
		if !safeName(model, true) {
			return 400, object{"error": "invalid_model"}
		}
		args = []string{"new-conversation", "--model=" + model}
		id = "--"
	} else if path != sendRoute {
		return 404, object{"error": "Not found"}
	}
	title, ok := optionalText(data["title"])
	if !ok {
		return 400, object{"error": "invalid_title"}
	}
	project, ok := optionalText(data["projectId"])
	if !ok {
		return 400, object{"error": "invalid_projectId"}
	}
	if title != "" {
		args = append(args, "--title="+title)
	}
	return a.invoke(ctx, 15*time.Second, append(args, id, message), strings.TrimSpace(project))
}

func (a *agentAPI) invoke(ctx context.Context, timeout time.Duration, args []string, project string) (int, object) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	result, err := a.run(ctx, args, project)
	if err != nil {
		return 500, object{"error": err.Error()}
	}
	return 200, result
}

// Only successful metadata reads may be shared. Mutating calls always run
// separately. No lock is held across an agent process or a waiting client.
func (a *agentAPI) lookup(ctx context.Context, id string) (int, object) {
	a.mu.Lock()
	if cached := a.cache[id]; cached != nil && cached.expires.After(a.now()) {
		a.sequence++
		cached.used = a.sequence
		a.mu.Unlock()
		return 200, cached.payload
	}
	active := a.pending[id]
	if active == nil {
		if err := ctx.Err(); err != nil {
			a.mu.Unlock()
			return 500, object{"error": err.Error()}
		}
		active = &lookup{done: make(chan struct{})}
		a.pending[id] = active
		go a.fetchMetadata(id, active)
	}
	a.mu.Unlock()
	select {
	case <-active.done:
		return active.code, active.body
	case <-ctx.Done():
		return 500, object{"error": ctx.Err().Error()}
	}
}

// A page may go away while another page is waiting for the same lookup.
// Bound the one shared read by both the panel's lifetime and its own timeout.
func (a *agentAPI) fetchMetadata(id string, active *lookup) {
	code, body := a.invoke(a.lifetime, 8*time.Second, []string{"get-conversation-metadata", id}, "")
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.pending, id)
	active.code, active.body = code, body
	defer close(active.done)
	if code == 200 && body["error"] == nil && a.capacity > 0 {
		delete(a.cache, id)
		if len(a.cache) >= a.capacity {
			oldest := ""
			for key, v := range a.cache {
				if oldest == "" || v.used < a.cache[oldest].used {
					oldest = key
				}
			}
			delete(a.cache, oldest)
		}
		a.sequence++
		a.cache[id] = &metadataEntry{payload: body, expires: a.now().Add(time.Minute), used: a.sequence}
	}
}
