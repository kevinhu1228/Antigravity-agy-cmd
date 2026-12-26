package panel

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"html"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"

	assets "github.com/zou172866/Antigravity-agy-cmd"
	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
)

type webHandler struct {
	*controller
	app         bool
	csrf, token string
	agent       *agentAPI
	preload     []byte
	template    fileCache[string]
}

func newWeb(ctx context.Context, c *controller, app bool) *webHandler {
	var csrf [24]byte
	rand.Read(csrf[:])
	w := &webHandler{controller: c, app: app, csrf: hex.EncodeToString(csrf[:])}
	if app {
		w.conversation = strings.TrimSpace(os.Getenv("ANTIGRAVITY_CONVERSATION_ID"))
		w.token = os.Getenv("ANTIGRAVITY_SIDECAR_UI_TOKEN")
		w.agent = newAgent(ctx)
		w.preload = readPreload(c.root)
	}
	return w
}

// Use the desktop host's own preload, never a copied or modified UI bundle.
func readPreload(root string) []byte {
	for _, cfg := range []string{configForRoot(root), fsx.ConfigDir()} {
		if cfg == "" {
			continue
		}
		sdk := filepath.Join(cfg, "node_modules", "sidecar_sdk")
		for _, path := range []string{filepath.Join(sdk, "preload.js"), filepath.Join(sdk, "..", "preload.js")} {
			if b, err := os.ReadFile(path); err == nil && len(b) > 0 {
				return b
			}
		}
	}
	return nil
}

var originPatterns = sync.OnceValue(func() [2]*regexp.Regexp {
	return [2]*regexp.Regexp{
		regexp.MustCompile(`(?i)^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$`),
		regexp.MustCompile(`(?i)^vscode-webview://[a-z0-9._-]+(?:/.*)?$`),
	}
})

func localRequest(r *http.Request) bool {
	patterns := originPatterns()
	if !patterns[0].MatchString(r.Host) {
		return false
	}
	site := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if site != "" && site != "none" && site != "same-origin" {
		return false
	}
	host, err := url.Parse("http://" + r.Host)
	if err != nil {
		return false
	}
	port := func(u *url.URL) string {
		if p := u.Port(); p != "" {
			return p
		}
		return "80"
	}
	for _, key := range []string{"Origin", "Referer"} {
		value := strings.TrimSpace(r.Header.Get(key))
		if value == "" || patterns[1].MatchString(value) {
			continue
		}
		origin, err := url.Parse(value)
		if err != nil || origin.Scheme != "http" || origin.User != nil || !strings.EqualFold(origin.Hostname(), host.Hostname()) || port(origin) != port(host) {
			return false
		}
	}
	return true
}

func authenticated(provided, required string) bool {
	return required != "" && subtle.ConstantTimeCompare([]byte(provided), []byte(required)) == 1
}

func jsonResponse(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	writeJSON(w, status, payload)
}

// SDK-generated replies use a different MIME type from plugin API responses.
func sdkResponse(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	writeJSON(w, status, payload)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(payload)
}

func notFound(w http.ResponseWriter, message string) {
	// Suppress net/http's automatic text/plain sniffing, as in the SDK.
	w.Header()["Content-Type"] = nil
	w.WriteHeader(404)
	_, _ = io.WriteString(w, message)
}

func readBody(r *http.Request, app bool) (object, int, string) {
	limit := int64(32 << 10)
	if app {
		// The host forwards larger AgentAPI payloads. Keep a separate bound
		// here to avoid making the standalone server more permissive.
		limit = 1 << 20
	}
	if r.ContentLength > limit {
		return nil, 413, "Payload too large"
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return nil, 400, "Request stream error"
	}
	if int64(len(data)) > limit {
		return nil, 413, "Payload too large"
	}
	if len(data) == 0 || !app && len(bytes.TrimSpace(data)) == 0 {
		return object{}, 200, ""
	}
	var raw any
	if json.Unmarshal(data, &raw) != nil {
		if app {
			return nil, 500, "Malformed JSON body"
		}
		return nil, 400, "Malformed JSON body"
	}
	if body, ok := raw.(object); ok {
		return body, 200, ""
	}
	if !app {
		return nil, 400, "Request body must be a JSON object"
	}
	// The SDK merges JSON with the query via Object.assign. Lists and
	// strings contribute numeric keys. No route consumes those keys:
	// validators reject the first ("0") or ignore them all. Avoid allocating
	// one map entry per character. Numbers, booleans and null add no fields.
	switch value := raw.(type) {
	case []any:
		if len(value) > 0 {
			return object{"0": value[0]}, 200, ""
		}
	case string:
		if value != "" {
			return object{"0": nil}, 200, ""
		}
	}
	return object{}, 200, ""
}

var pagePatterns = sync.OnceValue(func() [2]*regexp.Regexp {
	return [2]*regexp.Regexp{
		regexp.MustCompile(`<span class="ver-pill">v[^<]*</span>`),
		regexp.MustCompile(`<script(\s+data-palette-init)?>(\s*\(\(\)\s*=>)`),
	}
})

func (w *webHandler) render(nonce string) string {
	page := assets.PanelHTML
	if w.root != "" {
		path := filepath.Join(w.root, "sidecars", "panel", "index.html")
		page = w.template.read(path, func() string {
			if b, err := os.ReadFile(path); err == nil && len(b) > 0 {
				return string(b)
			}
			return assets.PanelHTML
		})
	}
	patterns := pagePatterns()
	if version := w.version(); version != "" {
		page = patterns[0].ReplaceAllString(page, `<span class="ver-pill">v`+html.EscapeString(version)+"</span>")
	}
	page = strings.ReplaceAll(page, "__AGY_CMD_CSRF__", w.csrf)
	if nonce != "" {
		page = patterns[1].ReplaceAllString(page, `<script${1} nonce="`+nonce+`">${2}`)
	}
	return page
}

func (w *webHandler) page(out http.ResponseWriter) {
	out.Header().Set("Content-Type", "text/html; charset=utf-8")
	nonce := ""
	if !w.app {
		var random [16]byte
		rand.Read(random[:])
		nonce = base64.StdEncoding.EncodeToString(random[:])
		out.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'nonce-"+nonce+"'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
	}
	_, _ = io.WriteString(out, w.render(nonce))
}

func (w *webHandler) ServeHTTP(out http.ResponseWriter, r *http.Request) {
	out.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
	out.Header().Set("X-Content-Type-Options", "nosniff")
	path := r.URL.Path
	if w.app {
		if r.Method != "GET" && path != "/preload.js" {
			token := r.Header.Get("X-Sidecar-Token")
			if token == "" {
				token = r.URL.Query().Get("token")
			}
			if !authenticated(token, w.token) {
				sdkResponse(out, 401, object{"error": "unauthorized"})
				return
			}
		}
	} else {
		if !localRequest(r) {
			jsonResponse(out, 403, object{"ok": false, "error": "Forbidden origin or host"})
			return
		}
		if !strings.HasPrefix(r.RequestURI, "/") || strings.HasPrefix(r.RequestURI, "//") {
			jsonResponse(out, 400, object{"ok": false, "error": "Malformed request URL"})
			return
		}
	}
	if r.Method == "GET" {
		switch path {
		case "/":
			w.page(out)
			return
		case "/preload.js":
			if w.app && len(w.preload) == 0 {
				notFound(out, "Not found")
				return
			}
			if w.app {
				out.Header().Set("Content-Type", "application/javascript")
				_, _ = out.Write(w.preload)
			} else {
				out.Header().Set("Content-Type", "application/javascript; charset=utf-8")
				_, _ = io.WriteString(out, "/* standalone noop preload */\n")
			}
			return
		}
	}
	agentRoute := path == metadataRoute || path == newRoute || path == sendRoute
	if w.app {
		known := agentRoute || slices.Contains([]string{"/api/state", "/api/settings", "/api/dismiss-onboarding", "/api/star-prompt", "/api/resume-normal-session", "/api/reset-diagnostics", "/api/version", "/api/update", "/api/auto-update-ack"}, path)
		if known && r.Method != "POST" {
			sdkResponse(out, 405, object{"error": "Method Not Allowed"})
			return
		}
		if !known {
			notFound(out, "Not found")
			return
		}
	} else {
		if !strings.HasPrefix(path, "/api/") {
			notFound(out, "Not Found")
			return
		}
		if r.Method != "POST" {
			out.Header().Set("Allow", "POST")
			jsonResponse(out, 405, object{"ok": false, "error": "Method Not Allowed (use POST)"})
			return
		}
		if !authenticated(r.Header.Get("X-Agy-Cmd-Csrf"), w.csrf) {
			jsonResponse(out, 401, object{"ok": false, "error": "Invalid or missing CSRF token"})
			return
		}
		contentType, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
		if !strings.EqualFold(strings.TrimSpace(contentType), "application/json") {
			jsonResponse(out, 415, object{"ok": false, "error": "Unsupported Media Type (expected application/json)"})
			return
		}
	}
	body, status, issue := readBody(r, w.app)
	if issue != "" {
		if status == 413 {
			out.Header().Set("Connection", "close")
		}
		if w.app {
			sdkResponse(out, status, object{"error": issue})
		} else {
			jsonResponse(out, status, object{"ok": false, "error": issue})
		}
		return
	}
	if w.app {
		data := object{}
		for key, values := range r.URL.Query() {
			if !strings.EqualFold(key, "token") && len(values) > 0 {
				data[key] = values[len(values)-1]
			}
		}
		maps.Copy(data, body)
		body = data
		if agentRoute {
			code, result := w.agent.handle(r.Context(), path, data)
			if code < 400 {
				sdkResponse(out, code, result)
			} else {
				jsonResponse(out, code, result)
			}
			return
		}
	}
	code, result := w.handle(r.Context(), path, body)
	jsonResponse(out, code, result)
}
