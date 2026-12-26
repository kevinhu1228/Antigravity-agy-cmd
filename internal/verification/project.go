package verification

import (
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const manifestLimit = 256 << 10

func fileURL(value string) string {
	u, err := url.Parse(value)
	if err != nil || u.User != nil || u.Port() != "" || textutil.Match(`(?i)%2f`, u.RawPath) {
		return ""
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		host = ""
	}
	if runtime.GOOS == "windows" {
		if textutil.Match(`(?i)%5c`, u.RawPath) {
			return ""
		}
		if host != "" {
			return filepath.FromSlash("//" + host + u.Path)
		}
		if !textutil.Match(`^/[A-Za-z]:/`, u.Path) {
			return ""
		}
		return filepath.FromSlash(u.Path[1:])
	}
	if host != "" {
		return ""
	}
	return u.Path
}

func location(v any, cwd string) string {
	s := raw(audit.Decoded(v))
	if s == "" || textutil.Match(`[\x00-\x1f]`, s) {
		return ""
	}
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	if len(s) > 2 && (s[0] == '\'' || s[0] == '"') && s[len(s)-1] == s[0] {
		s = s[1 : len(s)-1]
	}
	if len(s) >= 7 && strings.EqualFold(s[:7], "file://") {
		s = fileURL(s)
		if s == "" || textutil.Match(`[\x00-\x1f]`, s) {
			return ""
		}
	}
	if filepath.IsAbs(s) {
		return filepath.Clean(s)
	}
	if runtime.GOOS == "windows" && os.IsPathSeparator(s[0]) {
		if cwd == "" {
			cwd, _ = os.Getwd()
		}
		if vol := filepath.VolumeName(cwd); vol != "" {
			return filepath.Clean(vol + s)
		}
	}
	if filepath.IsAbs(cwd) {
		return filepath.Join(cwd, s)
	}
	return ""
}

func rootPaths(v any) []string {
	out := []string{}
	for _, r := range p.List(v) {
		if path := location(r, ""); path != "" {
			out = append(out, path)
		}
	}
	return out
}
func findRoot(roots []string, path, fallback string) string {
	if path == "" {
		return ""
	}
	best := ""
	for _, r := range roots {
		if len(r) > len(best) && audit.Inside(r, path) {
			best = r
		}
	}
	if best == "" && fallback != "" && audit.Inside(fallback, path) {
		return fallback
	}
	return best
}

type WorkspaceContext struct {
	Workspace    []string `json:"workspace"`
	Cwd          string   `json:"cwd"`
	CwdAmbiguous bool     `json:"cwdAmbiguous"`
}

func (w *WorkspaceContext) FindRoot(path string) string { return findRoot(w.Workspace, path, "") }
func ResolveToolWorkspaceContext(args, payload Object, fallbackToHostCwd bool) *WorkspaceContext {
	host := location(payload["cwd"], "")
	rawRoots, hasRoots := payload["workspacePaths"]
	if rawRoots == nil {
		if paths, ok := payload["workspace_paths"]; ok {
			rawRoots = paths
			hasRoots = true
		}
	}
	roots := rootPaths(audit.Decoded(rawRoots))
	if !hasRoots && fallbackToHostCwd && host != "" {
		roots = []string{host}
	}
	if len(roots) == 0 {
		return nil
	}
	base := host
	if base == "" {
		base = roots[0]
	}
	arg := p.Pick(args, "Cwd", "cwd")
	ambiguous := host == "" && location(arg, "") == "" && len(roots) > 1
	if arg == nil {
		arg = base
	}
	return &WorkspaceContext{roots, location(arg, base), ambiguous}
}

func IsRuntimeConfig(path string) bool {
	return textutil.Match(`(?i)(?:^|[\\/])(?:package\.json|tsconfig(?:\.[\w-]+)?\.json|pyproject\.toml|Cargo\.toml|go\.mod)$`, path)
}
func fileFamily(path string) string {
	switch strings.ToLower(filepath.Base(path)) {
	case "package.json":
		return "node"
	case "pyproject.toml", "setup.cfg", "pytest.ini":
		return "python"
	case "go.mod":
		return "go"
	case "cargo.toml":
		return "rust"
	}
	switch strings.ToLower(filepath.Ext(path)) {
	case ".py":
		return "python"
	case ".go":
		return "go"
	case ".rs":
		return "rust"
	}
	if IsRuntimeConfig(path) || textutil.Match(`(?i)\.(?:[cm]?[jt]sx?|vue|svelte)$`, path) {
		return "node"
	}
	return ""
}
func exists(dir, name string) bool { _, err := os.Stat(filepath.Join(dir, name)); return err == nil }
func hasTests(dir string) bool {
	for _, name := range []string{"test", "tests"} {
		if info, err := os.Stat(filepath.Join(dir, name)); err == nil && info.IsDir() {
			return true
		}
	}
	return false
}

// Read directory names in batches only for a recognized Go project. Never
// recurse into subpackages or open a project's test source.
func hasGoTests(dir string) bool {
	f, err := os.Open(dir)
	if err != nil {
		return false
	}
	defer f.Close()
	for {
		files, err := f.ReadDir(64)
		for _, entry := range files {
			if entry.Type().IsRegular() && strings.HasSuffix(strings.ToLower(entry.Name()), "_test.go") {
				return true
			}
		}
		if err != nil {
			return false
		}
	}
}
func packageJSON(dir string) Object {
	return p.Parse([]byte(audit.ReadSmallText(filepath.Join(dir, "package.json"), manifestLimit)))
}
func testScript(dir string, plan bool) (cmd string, direct bool) {
	pkg := packageJSON(dir)
	script := p.Str(p.At(pkg, "scripts", "test"))
	if script == "" || textutil.Match(`(?i)^(?:echo\b|exit\b|true\b)`, script) {
		return "", false
	}
	pm, _, declared := strings.Cut(raw(pkg["packageManager"]), "@")
	if !declared || !p.OneOf(pm, "pnpm", "yarn", "bun") {
		pm = "npm"
		if !plan {
			switch {
			case exists(dir, "pnpm-lock.yaml"):
				pm = "pnpm"
			case exists(dir, "yarn.lock"):
				pm = "yarn"
			case exists(dir, "bun.lockb") || exists(dir, "bun.lock"):
				pm = "bun"
			}
		}
	}
	return pm + " test", textutil.Match(`(?i)^node(?:\.exe)?\s+--test$`, script)
}

func projectsAt(dir, fileDir, root string, plan bool) []Object {
	var list []Object
	add := func(family, cmd string, available bool) Object {
		if !available {
			cmd = ""
		}
		o := Object{"scope": dir, "command": cmd}
		if !plan {
			o["root"] = root
			o["family"] = family
		}
		list = append(list, o)
		return o
	}
	if exists(dir, "package.json") {
		cmd, direct := testScript(dir, plan)
		pkg := add("node", cmd, true)
		if direct && !plan {
			pkg["directNodeTest"] = true
		}
	}
	if plan {
		if len(list) == 0 && (exists(dir, "go.mod") || exists(dir, "Cargo.toml") || exists(dir, "pyproject.toml") || exists(dir, "setup.cfg")) {
			add("", "", false)
		}
		return list
	}
	switch {
	case exists(dir, "pytest.ini"):
		add("python", "pytest", true)
	case exists(dir, "pyproject.toml"):
		body := audit.ReadSmallText(filepath.Join(dir, "pyproject.toml"), manifestLimit)
		add("python", "pytest", textutil.Match(`(?i)\[tool\.pytest(?:\.|\])`, body) || hasTests(dir))
	case exists(dir, "setup.cfg"):
		body := audit.ReadSmallText(filepath.Join(dir, "setup.cfg"), manifestLimit)
		add("python", "pytest", textutil.Match(`(?i)\[tool:pytest\]`, body) || hasTests(dir))
	}
	if exists(dir, "go.mod") {
		add("go", "go test ./...", hasGoTests(fileDir) || fileDir != dir && hasGoTests(dir) || hasTests(dir))
	}
	if exists(dir, "Cargo.toml") {
		body := audit.ReadSmallText(filepath.Join(dir, "Cargo.toml"), manifestLimit)
		add("rust", "cargo test", textutil.Match(`(?i)\[(?:package|workspace)\]`, body) && (hasTests(dir) || textutil.Match(`(?i)\[dev-dependencies\]`, body) || exists(dir, "src")))
	}
	return list
}

func projectFor(fileDir, root string, cache map[string]Object, family string, plan bool) Object {
	key := audit.PathKey(fileDir) + "\x00" + audit.PathKey(root) + "\x00" + family
	if result, found := cache[key]; found {
		return result
	}
	var result Object
	for dir := fileDir; dir != "" && root != "" && audit.Inside(root, dir); dir = filepath.Dir(dir) {
		best := -1
		for _, candidate := range projectsAt(dir, fileDir, root, plan) {
			score := 0
			if family != "" && candidate["family"] == family {
				score++
			}
			if candidate["command"] != "" {
				score += 2
			}
			if score > best {
				best = score
				result = candidate
			}
		}
		if result != nil || audit.PathKey(dir) == audit.PathKey(root) || filepath.Dir(dir) == dir {
			break
		}
	}
	if !plan && result == nil {
		result = Object{"scope": root, "root": root, "command": "", "family": ""}
	}
	if cache != nil {
		cache[key] = result
	}
	return result
}

// DetectDeliveryProject probes only the nearest package boundary within root.
// Caches belong to a single tool dispatch and are keyed by language too.
func DetectDeliveryProject(fileDir, root string, cache map[string]Object, editedFile string) Object {
	return projectFor(fileDir, root, cache, fileFamily(editedFile), false)
}
