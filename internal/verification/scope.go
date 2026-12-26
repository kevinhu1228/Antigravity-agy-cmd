package verification

import (
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	dirValue = `(?:"([^"]+)"|'([^']+)'|([^\s&|;]+))`
	runner   = `(?i)^(?:(?:node|tsx)(?:\.exe|\.cmd)?\s+(?:[^\s;&|]+\s+)*--test\b|(?:npx|pnpx|bunx)(?:\.cmd|\.exe)?\s+(?:--yes\s+|-y\s+)?(?:vitest|jest|mocha|ava|playwright|cypress)(?:\.cmd|\.exe)?\b|` +
		`(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+pytest\b|uv(?:\.exe)?\s+run\s+(?:pytest|python3?\s+-m\s+pytest)\b|(?:bun|deno)(?:\.exe)?\s+test\b|` +
		`(?:vitest|jest|pytest|mocha|ava|playwright|cypress|rspec|phpunit)(?:\.cmd|\.exe)?\b)`
)

type executed struct{ cmd, dir string }

func packageFlag(part, dir string) executed {
	const pattern = `(?i)^(` + npmBin + `)\s+` + dirOption + dirValue + `\s+(.+)$`
	m := textutil.RE(pattern).FindStringSubmatch(part)
	if m != nil && !textutil.Match(`(?i)(?:^|\s)(?:--workspaces?|-ws?|--filter)(?:=|\s|$)`, m[5]) {
		if target := location(p.First(m[2], m[3], m[4]), dir); target != "" {
			return executed{m[1] + " " + strings.TrimSpace(m[5]), target}
		}
	}
	return executed{part, dir}
}

// Only strict chains can prove multiple successful commands. Directory
// changes are sequential, but a package-manager flag is local to its segment.
func executedSegments(cmd, dir string) []executed {
	split := command.Chain(cmd, true)
	if !split.OK {
		return nil
	}
	var stack []string
	var result []executed
	for _, part := range split.Parts {
		switch {
		case command.IsPop(part):
			if len(stack) == 0 {
				return nil
			}
			dir, stack = stack[len(stack)-1], stack[:len(stack)-1]
		case command.IsCD(part):
			target, ok := command.CDTarget(part)
			if !ok {
				return nil
			}
			if command.IsPush(part) {
				stack = append(stack, dir)
			}
			dir = location(target, dir)
			if dir == "" {
				return nil
			}
		default:
			clean := command.TrimRedirect(part)
			if clean == "" {
				continue
			}
			if len(result) == 16 {
				return nil
			}
			result = append(result, packageFlag(clean, dir))
		}
	}
	return result
}
func ResolveExecutedSegments(cmd, initialDir string) []Object {
	segs := executedSegments(cmd, initialDir)
	out := make([]Object, 0, len(segs))
	for _, s := range segs {
		out = append(out, Object{"raw": s.cmd, "runDir": s.dir})
	}
	return out
}

func explicitDir(cmd string) string {
	cmd = strings.TrimSpace(cmd)
	if m := textutil.RE(`(?i)^` + npmBin + `\s+(?:[^&|;]*?\s)?` + dirOption + dirValue).FindStringSubmatch(cmd); m != nil {
		return p.First(m[1], m[2], m[3])
	}
	if m := textutil.RE(`(?i)^cargo(?:\.exe)?\s+(?:[^&|;]*?\s)?--manifest-path(?:=|\s+)` + dirValue).FindStringSubmatch(cmd); m != nil {
		return filepath.Dir(p.First(m[1], m[2], m[3]))
	}
	return ""
}
func runnerArgs(cmd string) []string {
	if !textutil.Match(runner, cmd) {
		return nil
	}
	tokens := []string{}
	for _, m := range textutil.RE(`"([^"]*)"|'([^']*)'|(\S+)`).FindAllStringSubmatch(cmd, -1) {
		if tok := p.First(m[1], m[2], m[3]); tok != "" {
			tokens = append(tokens, tok)
		}
	}
	if len(tokens) < 2 {
		return nil
	}
	head, _, _ := strings.Cut(strings.ToLower(tokens[0]), ".")
	args := tokens[1:]
	switch head {
	case "node", "tsx":
		if i := slices.Index(args, "--test"); i >= 0 {
			return args[i+1:]
		}
		return nil
	case "npx", "pnpx", "bunx":
		for len(args) > 0 && p.OneOf(args[0], "--yes", "-y") {
			args = args[1:]
		}
		if len(args) > 0 {
			args = args[1:]
		}
	case "python", "python3", "py":
		if i := slices.Index(args, "-m"); i >= 0 && i+1 < len(args) {
			return args[i+2:]
		}
		return nil
	case "uv":
		if i := slices.IndexFunc(args, func(s string) bool { return strings.EqualFold(s, "pytest") }); i >= 0 {
			return args[i+1:]
		}
		return nil
	case "bun", "deno":
		return args[1:]
	}
	if len(args) > 0 && p.OneOf(strings.ToLower(args[0]), "run", "test") {
		return args[1:]
	}
	return args
}

func takesValue(s string) bool {
	switch strings.ToLower(s) {
	case "-k", "-t", "-g", "-m", "-c", "-n", "-o", "-r", "-p", "--config", "--test-name-pattern", "--test-reporter", "--test-reporter-destination",
		"--test-concurrency", "--test-shard", "--grep", "--filter", "--project", "--reporter", "--max-workers", "--tb",
		"--rootdir", "--import", "--require", "--loader", "--conditions", "--env-file", "--tsconfig":
		return true
	}
	return false
}

// An explicit test-file list can identify the subpackage where a failed
// subset belongs. It does not make that subset a full-suite pass.
func inferredPackageDir(cmd, base string, roots []string) string {
	if base == "" {
		return ""
	}
	args := runnerArgs(command.Clean(cmd))
	var scope string
	cache := map[string]Object{}
	for i := 0; i < len(args); i++ {
		token := args[i]
		if strings.HasPrefix(token, "-") {
			if takesValue(token) {
				i++
			}
			continue
		}
		name, _, _ := strings.Cut(token, "::")
		name = textutil.RE(`:\d+(?::\d+)?$`).ReplaceAllString(name, "")
		if name == "" || strings.ContainsAny(name, "*?$%\x60<>|;") {
			return ""
		}
		if !strings.ContainsAny(name, `\/`) && !textutil.Match(`(?i)\.(?:[cm]?[jt]sx?|py|rb|php|go|rs)$`, name) {
			continue
		}
		file := location(name, base)
		root := findRoot(roots, file, base)
		if root == "" {
			return ""
		}
		probe := filepath.Dir(file)
		if st, err := os.Stat(file); err == nil && st.IsDir() {
			probe = file
		}
		pkg := raw(DetectDeliveryProject(probe, root, cache, "")["scope"])
		if pkg == "" || scope != "" && audit.PathKey(pkg) != audit.PathKey(scope) {
			return ""
		}
		scope = pkg
	}
	return scope
}
func workspaceDirs(dir, fallback string, roots []string) (string, string) {
	base := location(fallback, "")
	if base == "" && len(roots) > 0 {
		base = roots[0]
	}
	initial := location(dir, base)
	if initial == "" {
		initial = base
	}
	return initial, base
}
func commonSegmentDir(segs []executed, roots []string) string {
	common := ""
	for _, s := range segs {
		dir := s.dir
		if explicitDir(s.cmd) == "" {
			if inferred := inferredPackageDir(s.cmd, dir, roots); inferred != "" {
				dir = inferred
			}
		}
		if common != "" && audit.PathKey(common) != audit.PathKey(dir) {
			return ""
		}
		common = dir
	}
	return common
}

func resolvePackageDir(cmd, rawDir, base string, roots []string) string {
	dir := rawDir
	if cmd != "" && dir != "" {
		segs := executedSegments(cmd, dir)
		switch len(segs) {
		case 0:
			if next, rest, n, unsafe := command.Peel(cmd, dir); !unsafe && n > 0 && next != "" {
				dir = next
				if rest != "" {
					cmd = rest
				}
			}
		case 1:
			if segs[0].dir != "" {
				dir = segs[0].dir
				cmd = segs[0].cmd
			}
		default:
			if common := commonSegmentDir(segs, roots); common != "" {
				dir = common
			}
		}
	}
	if cmd != "" && dir != "" {
		if target := location(explicitDir(cmd), dir); target != "" {
			dir = target
		} else if inferred := inferredPackageDir(cmd, dir, roots); inferred != "" {
			return inferred
		}
	}
	if root := findRoot(roots, dir, base); root != "" {
		return raw(DetectDeliveryProject(dir, root, nil, "")["scope"])
	}
	return dir
}

func ResolveCommandPackageDir(cmd, dir, fallback string, workspaceRoots any) string {
	roots := rootPaths(workspaceRoots)
	initial, base := workspaceDirs(dir, fallback, roots)
	if resolved := resolvePackageDir(cmd, initial, base, roots); resolved != "" {
		return resolved
	}
	return dir
}
