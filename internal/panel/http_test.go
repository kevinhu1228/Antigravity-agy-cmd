package panel

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	assets "github.com/zou172866/Antigravity-agy-cmd"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
)

func request(t *testing.T, handler http.Handler, method, path, data string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(data))
	req.Host = "127.0.0.1:8100"
	for key, value := range headers {
		if key == "Host" {
			req.Host = value
		} else {
			req.Header.Set(key, value)
		}
	}
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	return res
}

func TestStandaloneSecurityAndRendering(t *testing.T) {
	root, dir := isolate(t)
	manifest, err := assets.Files.ReadFile("plugin.json")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(root, "plugin.json"), string(manifest))
	ctl := newController(root, dir)
	web := newWeb(t.Context(), ctl, false)
	get := func() *httptest.ResponseRecorder { return request(t, web, "GET", "/", "", nil) }
	first, second := get(), get()
	policy := first.Header().Get("Content-Security-Policy")
	nonce := regexp.MustCompile(`'nonce-([A-Za-z0-9+/=]+)'`).FindStringSubmatch(policy)
	if first.Code != 200 || len(nonce) != 2 || policy == second.Header().Get("Content-Security-Policy") || !strings.Contains(policy, "frame-ancestors 'none'") || strings.Contains(policy, "script-src 'self' 'unsafe-inline'") {
		t.Fatal("unsafe CSP", first.Code, policy)
	}
	page := first.Body.String()
	if strings.Count(page, `nonce="`+nonce[1]+`"`) != 2 || !strings.Contains(page, web.csrf) || strings.Contains(page, "__AGY_CMD_CSRF__") {
		t.Fatal("missing UI nonces/CSRF")
	}
	normalized := strings.ReplaceAll(strings.ReplaceAll(page, ` nonce="`+nonce[1]+`"`, ""), web.csrf, "__AGY_CMD_CSRF__")
	if normalized != assets.PanelHTML {
		t.Fatal("render changed the original UI")
	}
	if first.Header().Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(first.Header().Get("Cache-Control"), "no-store") {
		t.Fatal("missing cache guards")
	}
	if res := request(t, web, "GET", "/preload.js", "", nil); res.Code != 200 || !strings.Contains(res.Body.String(), "standalone noop") {
		t.Fatal("standalone preload")
	}
	base := map[string]string{"Content-Type": "application/json; charset=utf-8", "X-Agy-Cmd-Csrf": web.csrf}
	for _, tc := range []struct {
		method, path, body, key, value string
		want                           int
	}{
		{"GET", "/api/state", "", "", "", 405},
		{"GET", "/unknown", "", "", "", 404},
		{"POST", "/api/state", "{}", "X-Agy-Cmd-Csrf", "", 401},
		{"POST", "/api/state", "{}", "X-Agy-Cmd-Csrf", "wrong", 401},
		{"POST", "/api/state", "{}", "Content-Type", "text/plain", 415},
		{"POST", "/api/state", "{}", "Host", "example.org", 403},
		{"POST", "/api/state", "{}", "Origin", "https://example.org", 403},
		{"POST", "/api/state", "{}", "Referer", "http://localhost:8100/panel", 403},
		{"POST", "/api/state", "{}", "Origin", "http://127.0.0.1:8101", 403},
		{"POST", "/api/state", "{}", "Sec-Fetch-Site", "same-site", 403},
		{"POST", "/api/state", "{}", "Origin", "vscode-webview://abc123/", 200},
		{"POST", "/api/state", "{}", "Origin", "http://127.0.0.1:8100", 200},
		{"POST", "/api/state", "[]", "", "", 400},
		{"POST", "/api/state", "null", "", "", 400},
		{"POST", "/api/state", "{broken", "", "", 400},
		{"POST", "/api/state", strings.Repeat("a", 32*1024+1), "", "", 413},
		{"POST", "/api/state", "", "", "", 200},
		{"POST", "/api/settings", `{"planTier":"paid"}`, "", "", 200},
		{"POST", "/_sidecar/send-message", "{}", "", "", 404},
	} {
		headers := map[string]string{}
		for k, v := range base {
			headers[k] = v
		}
		if tc.key != "" {
			headers[tc.key] = tc.value
		}
		res := request(t, web, tc.method, tc.path, tc.body, headers)
		if res.Code != tc.want {
			t.Errorf("%s %s %s=%s: got %d want %d: %.180s", tc.method, tc.path, tc.key, tc.value, res.Code, tc.want, res.Body.String())
		}
		if tc.want == 413 && res.Header().Get("Connection") != "close" {
			t.Error("oversized body reused socket")
		}
	}
	if !settings.Read(ctl.dir).BoostEnabled {
		t.Error("settings post not persistent")
	}
}

func TestSidecarCompatibility(t *testing.T) {
	ctl, _ := setupUpdate(t)
	cfg := configForRoot(ctl.root)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfg)
	t.Setenv("ANTIGRAVITY_SIDECAR_UI_TOKEN", "test-token")
	t.Setenv("ANTIGRAVITY_CONVERSATION_ID", "conv-initial")
	writeFile(t, filepath.Join(cfg, "node_modules", "sidecar_sdk", "preload.js"), "/* SDK fixture */")
	seedSession(t, ctl.dir, "conv-initial")
	web := newWeb(t.Context(), ctl, true)
	headers := map[string]string{"x-sidecar-token": "test-token"}
	for _, sample := range []struct {
		method, path, data string
		headers            map[string]string
		code               int
		contains           string
	}{
		{"GET", "/", "", nil, 200, "data-palette-init"},
		{"GET", "/preload.js", "", nil, 200, "SDK fixture"},
		{"POST", "/api/state", "{}", nil, 401, "unauthorized"},
		{"POST", "/api/state?token=test-token", "{}", map[string]string{"x-sidecar-token": "wrong"}, 401, "unauthorized"},
		{"POST", "/api/state?token=test-token", "{}", nil, 200, "conv-initial"},
		{"POST", "/api/settings?planTier=paid&token=test-token", `{"planTier":"free"}`, nil, 200, `"planTier":"free"`},
		{"POST", "/api/reset-diagnostics?token=test-token&Token=hidden", "{}", nil, 200, `"ok":true`},
		{"GET", "/api/settings", "", nil, 405, "Method Not Allowed"},
		{"POST", "/", "", headers, 404, "Not found"},
		{"POST", "/preload.js", "{}", nil, 404, "Not found"},
		{"POST", "/no-route", "{}", headers, 404, "Not found"},
		{"POST", "/api/state", "{bad", headers, 500, "Malformed JSON body"},
		{"POST", "/api/state", `{"unused":"` + strings.Repeat("x", 32769) + `"}`, headers, 200, "conv-initial"},
		{"POST", "/api/reset-diagnostics", "[1]", headers, 400, "Unexpected field '0'"},
		{"POST", "/api/reset-diagnostics", `["a","b","c","d","e","f","g","h","i"]`, headers, 400, "Unexpected field '0'"},
		{"POST", "/api/reset-diagnostics", `"a long string"`, headers, 400, "Unexpected field '0'"},
		{"POST", "/api/reset-diagnostics", "null", headers, 200, `"ok":true`},
		{"POST", metadataRoute, `{"conversationId":"--help"}`, headers, 400, "invalid_conversation_id"},
		{"POST", newRoute, `{"model":"--help","message":"test"}`, headers, 400, "invalid_model"},
	} {
		res := request(t, web, sample.method, sample.path, sample.data, sample.headers)
		if res.Code != sample.code || !strings.Contains(res.Body.String(), sample.contains) {
			t.Errorf("%s %s: %d %.220s", sample.method, sample.path, res.Code, res.Body.String())
		}
		if res.Header().Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(res.Header().Get("Cache-Control"), "no-store") {
			t.Error("missing cache guards")
		}
		if res.Code == 404 && (res.Body.String() != "Not found" || res.Header().Get("Content-Type") != "") {
			t.Errorf("not an SDK fallback: %q", res.Body.String())
		}
		if (sample.code == 401 || sample.code == 405 || sample.code == 500) && res.Header().Get("Content-Type") != "application/json" {
			t.Error("not an SDK error response")
		}
	}
	res := request(t, web, "POST", "/api/state", strings.Repeat("x", (1<<20)+1), headers)
	if res.Code != 413 || res.Header().Get("Connection") != "close" {
		t.Errorf("unbounded App request: %d", res.Code)
	}
	running, release := make(chan struct{}), make(chan struct{})
	web.agent.run = func(context.Context, []string, string) (object, error) {
		close(running)
		<-release
		return object{"ok": true}, nil
	}
	done := make(chan int)
	go func() { done <- request(t, web, "POST", metadataRoute, `{"conversationId":"valid"}`, headers).Code }()
	select {
	case <-running:
	case <-time.After(2 * time.Second):
		t.Fatal("metadata not started")
	}
	if res := request(t, web, "POST", "/api/state", "{}", headers); res.Code != 200 {
		t.Errorf("blocked %d", res.Code)
	}
	close(release)
	if status := <-done; status != 200 {
		t.Errorf("metadata %d", status)
	}
}
