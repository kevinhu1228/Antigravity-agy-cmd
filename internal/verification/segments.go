package verification

import (
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

func exactScript(cmd string) string {
	cleaned := command.CollapseWhitespace(command.Clean(cmd))
	m := textutil.RE(`(?i)^` + npmBin + `\s+(?:run\s+)?([A-Za-z0-9:_-]+)$`).FindStringSubmatch(cleaned)
	if m == nil {
		return ""
	}
	if m[1] == "t" {
		return "test"
	}
	switch strings.ToLower(m[1]) {
	case "exec", "dlx", "x", "install", "i", "add", "remove", "rm", "uninstall", "ci", "init", "publish", "pack", "version", "audit", "outdated", "ls", "list", "config", "cache", "login", "logout", "whoami", "ping", "update", "up", "run":
		return ""
	}
	return m[1]
}

func addUnique(items []string, key string, limit int) []string {
	if key != "" && len(items) < limit && !slices.Contains(items, key) {
		return append(items, key)
	}
	return items
}

type coverage struct{ autoKeys, families, segments []string }

// Inspect script bodies statically, without expanding shell expressions.
// Expansion is bounded and may only be credited on a trusted terminal PASS.
func expand(dir, cmd string) coverage {
	result := coverage{[]string{}, []string{}, []string{}}
	name := exactScript(cmd)
	if name == "" || dir == "" || command.FakeGreen(cmd) || command.Filtered(cmd) {
		return result
	}
	scripts := p.Obj(packageJSON(dir)["scripts"])
	if scripts == nil {
		return result
	}
	rootFamily := ResolveVerifyFamily(cmd, "")
	seen := map[string]bool{}
	var visit func(string, int)
	visit = func(name string, depth int) {
		if depth > 3 || len(result.families) >= 16 || seen[name] {
			return
		}
		body := p.Str(scripts[name])
		if body == "" {
			return
		}
		seen[name] = true
		if command.FakeGreen(body) {
			return
		}
		split := command.Strict(body, false, false)
		if !split.OK || slices.ContainsFunc(split.Parts, command.IsCD) {
			return
		}
		for _, part := range split.Parts {
			seg := command.TrimRedirect(part)
			if seg == "" || command.FakeGreen(seg) || command.Filtered(seg) {
				continue
			}
			key := AutoCheckCanonicalKey(seg)
			result.autoKeys = addUnique(result.autoKeys, key, 16)
			if f := ResolveVerifyFamily(seg, key); f != rootFamily {
				result.families = addUnique(result.families, f, 16)
			}
			result.segments = addUnique(result.segments, command.Normalize(seg), 16)
			if sub := exactScript(seg); sub != "" {
				visit(sub, depth+1)
			}
		}
	}
	visit(name, 1)
	return result
}
func ExpandCompositePackageScriptKeys(dir, cmd string) Object {
	cov := expand(dir, cmd)
	return Object{"autoKeys": cov.autoKeys, "families": cov.families, "segments": cov.segments}
}

func isCheck(cmd, custom string) bool {
	return command.Verify(cmd) || custom != "" && MatchesCustomCheckCommand(cmd, custom)
}
func verifyScope(cmd, dir string, subset, fake bool) Object {
	out := Object{"c": textutil.Snippet(cmd, 240)}
	if dir != "" {
		out["d"] = dir
	}
	if subset {
		out["sub"] = 1
	}
	if fake {
		out["fg"] = 1
	}
	if !fake && !subset && dir != "" {
		if cov := expand(dir, cmd).families; len(cov) > 0 {
			out["cov"] = cov[:min(12, len(cov))]
		}
	}
	return out
}

// If a non-strict shell sequence contains exactly one visible check, retain
// its attribution, but evaluate masking against the whole original command.
// An ambiguous pipeline never supplies a passing segment.
func fallbackCandidate(rest, dir, custom string, unsafe bool) (executed, bool, bool) {
	statements, ok := command.TopLevel(rest, false)
	if !ok {
		return executed{}, unsafe, false
	}
	var single executed
	for _, stmt := range statements {
		switch {
		case stmt == "":
			continue
		case command.IsPop(stmt):
			unsafe = true
			continue
		case command.IsCD(stmt):
			target, valid := command.CDTarget(stmt)
			next := location(target, dir)
			if !valid || next == "" {
				unsafe = true
			} else if !unsafe {
				dir = next
			}
			continue
		}
		parts, splitOK := command.TopLevel(stmt, true)
		if splitOK && len(parts) > 0 {
			if slices.ContainsFunc(parts[1:], command.Verify) {
				return executed{}, unsafe, false
			}
			stmt = parts[0]
		}
		if candidate := command.TrimRedirect(stmt); candidate != "" && isCheck(candidate, custom) {
			if single.cmd != "" {
				return executed{}, unsafe, false
			}
			single = executed{candidate, dir}
			if unsafe {
				single.dir = ""
			}
		}
	}
	return single, unsafe, single.cmd != ""
}

func ExtractVerifyScopes(cmd, dir, fallback string, workspaceRoots any, custom string) Object {
	scopes := []Object{}
	result := Object{"scopes": scopes, "isVerifyChain": false}
	if strings.TrimSpace(cmd) == "" {
		return result
	}
	roots := rootPaths(workspaceRoots)
	initial, base := workspaceDirs(dir, fallback, roots)
	segs := executedSegments(cmd, initial)
	if len(segs) > 0 {
		for _, seg := range segs {
			if !isCheck(seg.cmd, custom) {
				continue
			}
			pkg := resolvePackageDir(seg.cmd, seg.dir, base, roots)
			scopes = append(scopes, verifyScope(seg.cmd, pkg, command.Filtered(seg.cmd), command.FakeGreen(seg.cmd)))
			if len(scopes) == 8 {
				break
			}
		}
		return Object{"scopes": scopes, "isVerifyChain": len(segs) > 1}
	}
	peeled, rest, _, unsafe := command.Peel(cmd, initial)
	if unsafe || rest == "" {
		rest = strings.TrimSpace(cmd)
	}
	if unsafe || peeled == "" {
		peeled = initial
	}
	if !command.Verify(rest) && !(custom != "" && MatchesCustomCheckCommand(cmd, custom)) {
		return result
	}
	var scope Object
	if single, dirUnsafe, ok := fallbackCandidate(rest, peeled, custom, unsafe); ok {
		pkg := resolvePackageDir(single.cmd, single.dir, base, roots)
		scope = verifyScope(single.cmd, pkg, command.Filtered(single.cmd), dirUnsafe || command.FakeGreen(cmd))
	} else {
		pkg := resolvePackageDir(cmd, initial, base, roots)
		if pkg == "" {
			pkg = dir
		}
		scope = verifyScope(rest, pkg, command.Filtered(cmd), command.FakeGreen(cmd))
	}
	result["scopes"] = []Object{scope}
	return result
}
