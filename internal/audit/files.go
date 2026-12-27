// Package audit derives evidence from edit payloads and bounded workspace reads.
// It never executes proposed code. A baseline, a request, and a tool receipt
// are separate inputs; a partial receipt can only confirm unambiguous files.
package audit

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

type Object = p.Object

const (
	MaxAuditFileReadBytes = 512 << 10
	MaxStubRecheckBytes   = 256 << 10
	jsExt                 = `(?i)\.[cm]?[jt]sx?$`
)

func re(pattern string) *regexp.Regexp { return textutil.RE(pattern) }
func matches(pattern, s string) bool   { return textutil.Match(pattern, s) }
func raw(v any) string                 { s, _ := v.(string); return s }
func asStrings(v any) []string {
	vals := p.List(v)
	out := make([]string, 0, len(vals))
	for _, item := range vals {
		out = append(out, raw(item))
	}
	return out
}

func PathKey(s string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(s)
	}
	return s
}

func Decoded(v any) any {
	if s, ok := v.(string); ok {
		clean := strings.TrimSpace(s)
		if len(clean) > 0 && strings.IndexByte(`"[{`, clean[0]) >= 0 {
			var x any
			if json.Unmarshal([]byte(s), &x) == nil {
				return x
			}
		}
	}
	return v
}

func SourceText(v any) any {
	if s, ok := v.(string); ok && strings.HasPrefix(s, `"`) {
		if decoded, ok := Decoded(s).(string); ok {
			return decoded
		}
	}
	return v
}

func Inside(root, target string) bool {
	rel, err := filepath.Rel(PathKey(root), PathKey(target))
	return err == nil && !filepath.IsAbs(rel) && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func cleanPath(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 2 && (s[0] == '"' || s[0] == '\'') && s[0] == s[len(s)-1] {
		s = strings.TrimSpace(s[1 : len(s)-1])
	}
	return s
}

func HasMeaningfulArtifactMeta(v any) bool {
	meta := p.Maybe(v)
	for _, key := range []string{"RequestFeedback", "requestFeedback", "UserFacing", "userFacing", "Summary", "summary", "ArtifactType", "artifactType"} {
		switch value := meta[key].(type) {
		case bool:
			return true
		case string:
			if strings.TrimSpace(value) != "" {
				return true
			}
		}
	}
	return false
}

func IsBrainArtifactPlanPath(name string) bool {
	return matches(`(?i)(?:^|[\\/])\.gemini[\\/]antigravity(?:-(?:ide|cli))?[\\/]brain[\\/][^\\/]+[\\/][^\\/]+\.md$`, cleanPath(name))
}

func ArtifactFlags(t p.Tool) (meta, plan bool) {
	if t.Name == "apply_edits" {
		return false, false
	}
	name := cleanPath(p.Str(p.Pick(t.Args, "Path", "path", "TargetFile", "targetFile")))
	return strings.HasSuffix(strings.ToLower(name), ".md") && HasMeaningfulArtifactMeta(p.Pick(t.Args, "ArtifactMetadata", "artifactMetadata")), IsBrainArtifactPlanPath(name)
}

func IsSourcePath(s string) bool {
	return matches(`(?i)\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|cs|c(?:pp|xx)?|h(?:pp)?|rb|php|swift|dart|sh|ps1)$`, s)
}
func IsExamplePath(s string) bool {
	return matches(`(?i)(?:^|[\\/])(?:examples?|templates?|fixtures?|node_modules|vendor|dist|build|\.git)(?:[\\/]|$)|(?:\.example|\.sample|\.template)\.`, s)
}
func IsTestFilePath(s string) bool {
	s = cleanPath(s)
	if s == "" || IsExamplePath(s) {
		return false
	}
	return matches(`(?i)(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|[\\/])test_[^\\/]+\.py$|_test\.py$|_test\.go$|(?:^|[\\/])tests[\\/](?:[^\\/]+[\\/])*[^\\/]+\.rs$|(?:Test|Tests|Spec)\.(?:java|kt|cs|dart|swift)$|_(?:test|spec)\.(?:rb|dart|ex|exs)$)`, s) ||
		matches(`(?i)(?:^|[\\/])__tests__[\\/]`, s) && IsSourcePath(s)
}

func NormalizeRelativeAuditPath(s string) string {
	s = strings.ReplaceAll(cleanPath(s), `\`, "/")
	if s == "" {
		return ""
	}
	return path.Clean(s)
}

func hostAbsolute(name string) string {
	if filepath.IsAbs(name) {
		return filepath.Clean(name)
	}
	// On Windows a path rooted at a slash uses the process drive, even
	// when the host supplied a workspace cwd on another drive.
	if runtime.GOOS == "windows" && len(name) > 0 && os.IsPathSeparator(name[0]) {
		abs, _ := filepath.Abs(name)
		return abs
	}
	return ""
}

func absolute(name, cwd string) string {
	name = cleanPath(name)
	if name == "" {
		return ""
	}
	if abs := hostAbsolute(name); abs != "" {
		return abs
	}
	if base := hostAbsolute(cwd); base != "" {
		return filepath.Join(base, name)
	}
	return ""
}

func CanonicalTestFileKey(name, cwd string) string {
	if hostAbsolute(cwd) != "" {
		return PathKey(filepath.ToSlash(absolute(name, cwd)))
	}
	return PathKey(NormalizeRelativeAuditPath(name))
}

func workspaceRoots(v any) []string {
	roots := make([]string, 0)
	for _, s := range asStrings(v) {
		if abs := hostAbsolute(strings.TrimSpace(s)); abs != "" {
			roots = append(roots, abs)
		}
	}
	return roots
}

func resolve(name, cwd string, roots any) (string, string, bool) {
	abs := absolute(name, cwd)
	if abs == "" {
		return "", "", false
	}
	allowed := workspaceRoots(roots)
	if len(allowed) == 0 && hostAbsolute(cwd) != "" {
		allowed = []string{hostAbsolute(cwd)}
	}
	root := enclosingRoot(abs, allowed)
	return abs, root, len(allowed) == 0 || root != ""
}

func ResolveFilePathForAudit(name, cwd string, roots any) Object {
	abs, _, ok := resolve(name, cwd, roots)
	return Object{"absPath": abs, "inWorkspace": ok}
}

type baseline struct {
	exists, tooLarge, unreadable bool
	text                         string
}

// ReadSmallText returns an empty string for missing, non-regular, unreadable
// or oversized files. Callers establish the trusted workspace before use.
func ReadSmallText(file string, limit int) string {
	return readBaseline(file, "", limit).text
}

func readBaseline(file, root string, limit int) baseline {
	if file == "" {
		return baseline{}
	}
	bad := baseline{exists: true, unreadable: true}
	stat, open := os.Lstat, os.Open
	if root != "" {
		// Do not let an intermediate symlink redirect an authorized path
		// outside its workspace between the metadata check and open.
		r, err := os.OpenRoot(root)
		if errors.Is(err, os.ErrNotExist) {
			return baseline{}
		}
		if err != nil {
			return bad
		}
		defer r.Close()
		file, err = filepath.Rel(root, file)
		if err != nil {
			return bad
		}
		stat, open = r.Lstat, r.Open
	}
	st, err := stat(file)
	if errors.Is(err, os.ErrNotExist) {
		return baseline{}
	}
	large := baseline{exists: true, tooLarge: true}
	if err != nil || !st.Mode().IsRegular() {
		return bad
	}
	if st.Size() > int64(limit) {
		return large
	}
	f, err := open(file)
	if err != nil {
		return bad
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || !os.SameFile(st, current) {
		return bad
	}
	b, err := io.ReadAll(io.LimitReader(f, int64(limit)+1))
	if err != nil {
		return bad
	}
	if len(b) > limit {
		return large
	}
	return baseline{exists: true, text: strings.TrimPrefix(string(b), "\ufeff")}
}

func writeOnly(tool string) bool { return tool == "write_file" || tool == "write_to_file" }
func dryRun(tool string, args Object) bool {
	return args == nil || tool == "apply_edits" && args["dryRun"] == true
}
func target(args Object) string {
	return cleanPath(raw(Decoded(p.Pick(args, "Path", "path", "TargetFile", "targetFile", "filePath", "AbsolutePath"))))
}
func content(args Object) (string, bool) {
	v := p.Pick(args, "Content", "content", "CodeContent", "codeContent")
	if v == nil {
		return "", true
	}
	s, ok := SourceText(v).(string)
	return s, ok
}

type WholeFileEdit struct {
	Content   string
	Overwrite bool
}

// Hunks take priority. Only a boolean true modifies create; a standalone
// overwrite string is legacy file content, except for serialized flags.
func ExtractWholeFileEdit(edit Object) *WholeFileEdit {
	if len(p.List(Decoded(edit["hunks"]))) > 0 {
		return nil
	}
	if s, ok := SourceText(edit["create"]).(string); ok {
		return &WholeFileEdit{s, edit["overwrite"] == true}
	}
	if s, ok := SourceText(edit["overwrite"]).(string); ok {
		switch strings.ToLower(strings.TrimSpace(s)) {
		case "false", "true":
			return nil
		}
		return &WholeFileEdit{s, true}
	}
	return nil
}

type hunk struct{ before, after string }
type editFile struct {
	name, key, label string
	hunks            []hunk
	whole            *WholeFileEdit
}

// Group before/after pairs in first-seen order. Empty strings are valid;
// missing text and non-text arguments do not establish a change.
func edits(tool string, args Object, cwd string) ([]editFile, bool) {
	batch := tool == "apply_edits"
	v := args["edits"]
	if !batch {
		v = p.Pick(args, "Edits", "edits", "ReplacementChunks", "replacementChunks")
		if v == nil {
			v = []Object{args}
		}
	}
	list := p.List(Decoded(v))
	if list == nil {
		return nil, false
	}
	var result []editFile
	seen := map[string]int{}
	for _, item := range list {
		e := p.Obj(item)
		if e == nil {
			continue
		}
		name := target(args)
		if batch {
			name = cleanPath(raw(Decoded(e["path"])))
		}
		if name == "" {
			continue
		}
		key := CanonicalTestFileKey(name, cwd)
		if batch {
			if whole := ExtractWholeFileEdit(e); whole != nil {
				result = append(result, editFile{name: name, key: key, label: NormalizeRelativeAuditPath(name), whole: whole})
				continue
			}
		}
		hs := Decoded(e["hunks"])
		if hs == nil {
			hs = []Object{e}
		}
		pairs := p.List(hs)
		if pairs == nil {
			continue
		}
		i, ok := seen[key]
		if !ok {
			i = len(result)
			seen[key] = i
			result = append(result, editFile{name: name, key: key, label: NormalizeRelativeAuditPath(name)})
		}
		for _, x := range pairs {
			h := p.Obj(x)
			b, bok := SourceText(p.Pick(h, "target", "Target", "TargetContent", "old_text", "oldText", "find")).(string)
			a, aok := SourceText(p.Pick(h, "replacement", "Replacement", "ReplacementContent", "new_text", "newText", "replace")).(string)
			if bok && aok && b != a {
				result[i].hunks = append(result[i].hunks, hunk{b, a})
			}
		}
	}
	return result, true
}

func MatchAppliedFileEntries(details, applied any, cwd string, exactOnly ...bool) Object {
	matched := map[int]bool{}
	unmatched := []string{}
	strict := len(exactOnly) > 0 && exactOnly[0]
	items := p.List(details)
	for _, name := range asStrings(applied) {
		norm := PathKey(NormalizeRelativeAuditPath(name))
		if norm == "" {
			continue
		}
		key := CanonicalTestFileKey(name, cwd)
		var exact, suffix []int
		for i, item := range items {
			entry := p.Obj(item)
			k, d := raw(entry["key"]), PathKey(raw(entry["path"]))
			if key != "" && key == k || norm == d || norm == PathKey(raw(entry["label"])) {
				exact = append(exact, i)
			} else if !strict && k != "" && (strings.Contains(norm, "/") && (strings.HasSuffix(k, "/"+norm) || strings.HasSuffix(d, "/"+norm)) ||
				strings.Contains(d, "/") && strings.HasSuffix(key, "/"+d)) {
				suffix = append(suffix, i)
			}
		}
		if len(exact) == 0 {
			exact = suffix
		}
		if len(exact) == 1 {
			matched[exact[0]] = true
		} else {
			unmatched = append(unmatched, name)
		}
	}
	return Object{"matched": matched, "unmatched": unmatched}
}

func confirmed(details any, partial Object, cwd string) []Object {
	confirmed := MatchAppliedFileEntries(details, partial["appliedFiles"], cwd)["matched"].(map[int]bool)
	out := []Object{}
	for i, v := range p.List(details) {
		if confirmed[i] {
			out = append(out, p.Obj(v))
		}
	}
	return out
}

func FilterTestWeakeningByAppliedFiles(weakening Object, details any, partial Object, cwd string) Object {
	if weakening == nil || partial["isPartial"] != true {
		return weakening
	}
	result := Object{"addedSkip": 0, "droppedAssert": 0}
	labels := []string{}
	anyHit := false
	for _, v := range confirmed(details, partial, cwd) {
		for _, key := range []string{"addedSkip", "droppedAssert", "droppedTestCases", "weakenedAssert"} {
			if n := p.Int(v[key]); n > 0 {
				result[key] = p.Int(result[key]) + n
				anyHit = true
			}
		}
		if v["zeroEffectiveAsserts"] == true {
			result["zeroEffectiveAsserts"] = true
			anyHit = true
		}
		if label := raw(v["label"]); label != "" && len(labels) < 5 {
			labels = append(labels, label)
		}
	}
	if !anyHit {
		return nil
	}
	result["files"] = labels
	return result
}
