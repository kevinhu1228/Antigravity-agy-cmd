package update

import (
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

const (
	MarkerName   = ".update-in-progress"
	pluginName   = "agy-cmd"
	bundlePath   = "sidecars/panel/bundle-manifest.json"
	sidecarPath  = "sidecars/panel/sidecar.json"
	verifierPath = "agents/cmd-verifier.md"
	incomplete   = problem("incomplete")
)

type Manifest struct {
	SchemaVersion        int      `json:"schemaVersion"`
	BundleRootFiles      []string `json:"bundleRootFiles"`
	BundleDirs           []string `json:"bundleDirs"`
	PreservedHiddenFiles []string `json:"preservedHiddenFiles"`
	ReplaceTailFiles     []string `json:"replaceTailFiles"`
	StandaloneSkillFiles []string `json:"standaloneSkillFiles"`
	RequiredFiles        []string `json:"requiredFiles"`
}

var bootstrapFiles = [...]string{"hooks/bootstrap.mjs", "skills/agy-cmd/scripts/setup-auto-router.mjs",
	"skills/agy-cmd/scripts/setup_auto_router.py", "sidecars/panel/server.mjs", "plugin.json"}

// The client owns the layout ceiling and the fallback used to recognize
// installed versions. Incoming packages carry their own required file list.
func minimum() Manifest {
	skill := strings.Fields(`SKILL.md references/cli-config.md references/desktop-commands-matrix.md
        references/multi-agent-playbooks.md references/swarm-playbook.md references/workflow-playbook.md
        references/goal-teamwork-playbook.md scripts/setup-auto-router.mjs scripts/setup_auto_router.py`)
	paths := func(prefix, names string) []string {
		list := strings.Fields(names)
		for i := range list {
			list[i] = prefix + list[i]
		}
		return list
	}
	return Manifest{
		SchemaVersion:        1,
		BundleRootFiles:      strings.Fields("plugin.json hooks.json package.json README.md README.zh-CN.md install.ps1 install.sh LICENSE SECURITY.md"),
		BundleDirs:           strings.Fields("assets rules hooks sidecars skills test"),
		PreservedHiddenFiles: []string{MarkerName, ".gitignore"},
		ReplaceTailFiles:     slices.Clone(bootstrapFiles[:]),
		StandaloneSkillFiles: skill,
		RequiredFiles: slices.Concat(
			strings.Fields("plugin.json package.json hooks.json rules/AGENTS.md assets/logo.svg"),
			paths("sidecars/panel/", `sidecar.json bundle-manifest.json server.mjs server-runtime.mjs api-handler.mjs index.html
                host-liveness.mjs manifest-signature.mjs version-check.mjs update-archive.mjs version-update.mjs`),
			paths("hooks/", "bootstrap.mjs session-start.mjs pre-tool-use.mjs post-tool-use.mjs pre-invocation.mjs stop.mjs"),
			paths("hooks/lib/", `common.mjs command-intent.mjs fs-atomic.mjs detector.mjs detector-facts.mjs detector-ledger.mjs
                diagnostics.mjs integrity-guard.mjs plan-verification.mjs test-audit.mjs settings.mjs state.mjs transcript.mjs`),
			paths("skills/agy-cmd/", strings.Join(skill, " ")),
		),
	}
}

func Bundle(root string) Manifest {
	m := minimum()
	if root != "" {
		if raw, err := regularFile(root, bundlePath); err == nil {
			var installed Manifest
			if decode(raw, &installed) == nil {
				for _, rel := range installed.RequiredFiles {
					if m.includes(rel) && !slices.Contains(m.RequiredFiles, rel) {
						m.RequiredFiles = append(m.RequiredFiles, rel)
					}
				}
			}
		}
	}
	return m
}

func (m Manifest) preserve(rel string) bool {
	lower := strings.ToLower(rel)
	return slices.Contains(m.PreservedHiddenFiles, rel) || path.Dir(lower) == "rules" && strings.HasSuffix(lower, ".local.md")
}

func (m Manifest) includes(rel string) bool {
	if !safeRel(rel) || m.preserve(rel) {
		return false
	}
	if slices.Contains(m.BundleRootFiles, rel) {
		return true
	}
	first, _, nested := strings.Cut(rel, "/")
	ext := strings.ToLower(path.Ext(rel))
	return nested && slices.Contains(m.BundleDirs, first) && ext != ".pyc" && ext != ".pyo" &&
		!slices.Contains(strings.Split(rel, "/"), "__pycache__")
}

func regularFile(root, rel string) ([]byte, error) {
	if err := checkParents(root, rel); err != nil {
		return nil, err
	}
	p := filepath.Join(root, filepath.FromSlash(rel))
	info, err := os.Lstat(p)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, problem("pathConflict")
	}
	return os.ReadFile(p)
}

func pretty(v any) []byte {
	data, _ := json.MarshalIndent(v, "", "  ")
	return append(data, '\n')
}

// ValidVerifier validates an old role while inspecting a legacy package. The
// active bundle allowlist never installs the retired agents directory.
func ValidVerifier(raw string) bool {
	raw = strings.ReplaceAll(strings.ReplaceAll(raw, "\r\n", "\n"), "\r", "\n")
	header, _, end := strings.Cut(strings.TrimPrefix(raw, "---\n"), "\n---\n")
	if !strings.HasPrefix(raw, "---\n") || !end {
		return false
	}
	fields := map[string]string{}
	for _, line := range strings.Split(header, "\n") {
		key, val, ok := strings.Cut(line, ": ")
		if _, duplicate := fields[key]; !ok || duplicate {
			return false
		}
		switch key {
		case "name", "description", "mainAgent", "subagent", "model", "inheritMcp", "inheritCustomizations", "tools", "commandExecutionPolicy":
			fields[key] = strings.TrimSpace(val)
		default:
			return false
		}
	}
	if fields["name"] != "cmd-verifier" || fields["description"] == "" || fields["mainAgent"] != "false" ||
		fields["subagent"] != "true" || fields["inheritMcp"] != "false" ||
		!slices.Contains([]string{"true", "false"}, fields["inheritCustomizations"]) ||
		!slices.Contains([]string{"inherit", "flash", "flash_lite", "pro"}, fields["model"]) {
		return false
	}
	if policy, ok := fields["commandExecutionPolicy"]; ok && policy != "off" {
		return false
	}
	var tools []string
	if json.Unmarshal([]byte(fields["tools"]), &tools) != nil || len(tools) == 0 {
		return false
	}
	for _, tool := range tools {
		switch tool {
		case "read_file", "view_file", "grep_search", "find_by_name", "list_dir", "send_message":
		default:
			return false
		}
	}
	return true
}

type identity struct{ Name, Version string }

type sidecar struct {
	Command string   `json:"command"`
	Args    []string `json:"args"`
	Restart string   `json:"restart_policy"`
}

func (sc sidecar) valid(native bool, localSource string) bool {
	if sc.Restart != "always" {
		return false
	}
	if sc.Command == "node" {
		return len(sc.Args) != 0 && sc.Args[0] == "server.mjs"
	}
	// A release archive may never nominate an absolute executable. Local
	// installations can carry pins which are rebound below for the new slot.
	if localSource == "" {
		return false
	}
	if native {
		return safeRoot(localSource) && samePath(sc.Command, NativePath(localSource)) &&
			slices.Equal(sc.Args, []string{"panel"})
	}
	return PinnedNode(sc.Command) && len(sc.Args) != 0 && sc.Args[0] == "server.mjs"
}

// Match side-effect imports, named multiline imports, and re-exports.
// No module from the archive is loaded during inspection.
var relativeImports = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile("(?m)^(?:import|export)[ \\t]+(?:(?:[^\\r\\n'\"`;]*?|(?:[\\w$]+[ \\t]*,[ \\t]*)?\\{[^{};()`]*?\\})[ \\t]*\\bfrom[ \\t]*)?['\"](\\.{1,2}/[^'\"\\r\\n]+)['\"]")
})

func prepare(files map[string][]byte, v, root string, native bool) (map[string][]byte, error) {
	return prepareBundle(files, v, root, native, "")
}

func prepareBundle(files map[string][]byte, v, root string, native bool, localSource string) (map[string][]byte, error) {
	selected, err := selectBundle(files, v, root, native, localSource)
	if err != nil {
		return nil, err
	}
	if native && !safeRoot(root) {
		return nil, problem("pathConflict")
	}
	selected[sidecarPath] = renderSidecar(selected[sidecarPath], root, native)
	return selected, nil
}

func incomingLayout(data []byte) (Manifest, bool) {
	limit := minimum()
	// Older manifests can omit a layout list. Explicit lists may only narrow it.
	incoming := Manifest{BundleRootFiles: slices.Clone(limit.BundleRootFiles), BundleDirs: slices.Clone(limit.BundleDirs)}
	if decode(data, &incoming) != nil || incoming.SchemaVersion != 1 || len(incoming.RequiredFiles) == 0 {
		return Manifest{}, false
	}
	for _, file := range incoming.BundleRootFiles {
		if !slices.Contains(limit.BundleRootFiles, file) {
			return Manifest{}, false
		}
	}
	for _, dir := range incoming.BundleDirs {
		if !slices.Contains(limit.BundleDirs, dir) {
			return Manifest{}, false
		}
	}
	incoming.PreservedHiddenFiles = limit.PreservedHiddenFiles
	return incoming, true
}

// Stage uses an empty root to validate without pinning temporary paths.
// Only an installed local source may provide already-pinned native commands.
func selectBundle(files map[string][]byte, v, root string, native bool, localSource string) (map[string][]byte, error) {
	incoming, ok := incomingLayout(files[bundlePath])
	if !ok {
		return nil, incomplete
	}
	selected := make(map[string][]byte, len(files))
	for name, b := range files {
		if incoming.includes(name) && len(b) > 0 {
			selected[name] = b
		}
	}
	// These roots and directories cannot be dropped even if the incoming
	// manifest also removes them from requiredFiles.
	boot := []string{"plugin.json", "package.json", "hooks.json", bundlePath, sidecarPath,
		"sidecars/panel/server.mjs", "sidecars/panel/server-runtime.mjs", "hooks/bootstrap.mjs"}
	for _, name := range append(boot, incoming.RequiredFiles...) {
		if len(selected[name]) == 0 {
			return nil, incomplete
		}
	}
	for _, name := range []string{"plugin.json", "package.json"} {
		var id identity
		if decode(selected[name], &id) != nil {
			return nil, incomplete
		}
		if id.Name != pluginName || v == "" || NormalizeVersion(id.Version) != v {
			return nil, problem("version")
		}
	}
	hooks, ok := bindHooks(selected["hooks.json"], root, native, selected, localSource)
	if !ok {
		return nil, incomplete
	}
	selected["hooks.json"] = hooks
	var sc sidecar
	if decode(selected[sidecarPath], &sc) != nil || !sc.valid(native, localSource) ||
		native && !validPane(selected[sidecarPath]) {
		return nil, incomplete
	}
	if role, ok := files[verifierPath]; ok && !ValidVerifier(string(role)) {
		return nil, incomplete
	}
	for name, data := range selected {
		if strings.HasPrefix(name, "test/") || !slices.Contains([]string{".js", ".cjs", ".mjs"}, strings.ToLower(path.Ext(name))) {
			continue
		}
		for _, match := range relativeImports().FindAllSubmatch(data, -1) {
			target := path.Join(path.Dir(name), string(match[1]))
			if len(selected[target]) == 0 {
				return nil, incomplete
			}
		}
	}
	for _, binary := range []string{"hooks/agy-cmd", "hooks/agy-cmd.exe"} {
		if _, found := selected[binary]; found != (native && binary == nativeRel()) {
			return nil, incomplete
		}
	}
	if native && (!slices.Contains(incoming.RequiredFiles, nativeRel()) || !nativeImage(selected[nativeRel()])) {
		return nil, incomplete
	}
	return selected, nil
}
