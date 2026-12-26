package evidence

import (
	"crypto/rand"
	"fmt"
	"maps"
	"net/url"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

func shortFile(s string) string {
	s = strings.Trim(strings.TrimSpace(s), "\"'")
	s = textutil.RE(`(?i)#L\d+(-L\d+)?$`).ReplaceAllString(s, "")
	if strings.HasPrefix(strings.ToLower(s), "file://") {
		if u, e := url.Parse(s); e == nil {
			s = u.Path
		}
	}
	parts := strings.FieldsFunc(s, func(r rune) bool { return r == '/' || r == '\\' })
	if len(parts) == 0 {
		return ""
	}
	if n := len(parts); n >= 2 {
		name := strings.Join(parts[n-2:], "/")
		if textutil.Len(name) <= 42 {
			return name
		}
	}
	return textutil.Cut(parts[len(parts)-1], 42)
}
func Paths(t p.Tool) []string {
	paths := []string{}
	add := func(path string) {
		if len(path) > 2 && (path[0] == '"' || path[0] == '\'') && path[len(path)-1] == path[0] {
			path = strings.TrimSpace(path[1 : len(path)-1])
		}
		if path != "" && !slices.Contains(paths, path) {
			paths = append(paths, path)
		}
	}
	if t.Name == "apply_edits" {
		for _, e := range p.Objects(audit.Decoded(t.Args["edits"])) {
			add(p.Str(e["path"]))
		}
	} else {
		add(p.Field(t.Args, "Path", "path", "TargetFile", "targetFile", "filePath", "AbsolutePath", "absolutePath"))
	}
	return paths
}
func matchPaths(paths []string, partial Object, cwd string) []string {
	if partial["isPartial"] != true {
		return paths
	}
	if p.Int(partial["writtenCount"], -1) == 0 || len(p.List(partial["appliedFiles"])) == 0 {
		return []string{}
	}
	entries := make([]Object, len(paths))
	for i, path := range paths {
		entries[i] = Object{"path": path, "label": shortFile(path)}
	}
	confirmed, _ := audit.MatchAppliedFileEntries(entries, partial["appliedFiles"], cwd)["matched"].(map[int]bool)
	out := []string{}
	for i, path := range paths {
		if confirmed[i] {
			out = append(out, path)
		}
	}
	return out
}
func fileLabels(paths []string, partial Object) []string {
	out := []string{}
	for _, file := range paths {
		if name := shortFile(file); name != "" && !slices.Contains(out, name) {
			out = append(out, name)
		}
		if len(out) >= 4 && partial["isPartial"] != true {
			break
		}
	}
	if partial["isPartial"] == true && p.Int(partial["writtenCount"], -1) != 0 && len(out) == 0 {
		return []string{"(edited file)"}
	}
	return out
}
func combineWeakening(old, extended Object) (Object, []Object) {
	if old == nil && extended == nil {
		return nil, nil
	}
	files := old["files"]
	if len(p.List(files)) == 0 {
		files = extended["files"]
	}
	result := Object{"files": files}
	for _, k := range []string{"addedSkip", "droppedAssert"} {
		result[k] = max(p.Int(old[k]), p.Int(extended[k]))
	}
	for _, k := range []string{"droppedTestCases", "weakenedAssert"} {
		if n := p.Int(extended[k]); n > 0 {
			result[k] = n
		}
	}
	flag(result, "zeroEffectiveAsserts", extended["zeroEffectiveAsserts"] == true)
	entries := p.Objects(old["entries"])
	if len(entries) == 0 {
		entries = p.Objects(extended["entries"])
	}
	return result, entries
}
func (o observation) auditEdit(d Object, cwd string, partial Object, pending bool) {
	t := o.tool
	opts := Object{"cwd": cwd, "allowDiskRead": false, "turnStubBaselines": o.opts["turnStubBaselines"]}
	info := audit.AnalyzeEditIntegrity(t.Name, t.Args, opts)
	base, entries := combineWeakening(audit.DetectTestAssertionWeakeningDetails(t.Name, t.Args, opts), p.Obj(info["weakening"]))
	stubs := audit.DetectStubPlaceholdersDetails(t.Name, t.Args, opts)
	if t.Name == "apply_edits" && (pending || partial["isPartial"] == true) {
		if len(entries) > 0 {
			d["testWeakeningDetails"] = entries[:min(len(entries), 16)]
		}
		if len(p.List(stubs["entries"])) > 0 {
			d["stubAuditDetails"] = stubs
		}
	}
	if !pending {
		if base != nil {
			base = audit.FilterTestWeakeningByAppliedFiles(base, entries, partial, cwd)
		}
		if stubs != nil {
			stubs = audit.FilterStubsByAppliedFiles(stubs, partial, cwd)
		}
	}
	if stubs != nil {
		d["stubAudit"] = stubs
	}
	if base != nil {
		d["testWeakening"] = base
	}
	if hits := p.List(info["configTampering"]); len(hits) > 0 && d["failed"] != true {
		d["configTampering"] = hits[:min(len(hits), 8)]
	}
}
func VerifyCommand(args Object) string {
	return p.First(args["verify"], p.At(args, "verify", "command"))
}
func batchID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
func (o observation) edits() []Object {
	t := o.tool
	args := t.Args
	cwd := p.First(args["cwd"], args["Cwd"], o.cwd)
	meta := p.Pick(args, "ArtifactMetadata", "artifactMetadata")
	artifact := meta != nil && meta != "" && meta != false
	planPath := textutil.Match(`(?i)implementation[_ -]?plan|plan\.md|[\\/]brain[\\/]`, p.Field(args, "Path", "path", "TargetFile", "targetFile"))
	batch := t.Name == "apply_edits"
	verify := batch && args["verify"] != nil && args["verify"] != "" && args["verify"] != false
	result := o.result.edit(t.Name, artifact || planPath)
	pending := o.result.pending && (batch || !o.result.explicit)
	emit := verify && result.verify != nil
	d := o.event("edit")
	if emit && o.step == nil {
		d["inlineBatch"] = batchID()
	}
	maps.Copy(d, v.ApplyEditReceipt(o.fields, result.partial, result.applied, cwd, d))
	d["failed"], d["abortedNoWrite"], d["planModeWriteBlocked"] = result.failed, result.failed, result.planBlocked
	flag(d, "hasArtifactMeta", artifact)
	flag(d, "looksLikePlanPath", planPath)
	flag(d, "pending", pending)
	nonempty(d, "editCwd", cwd)
	if !artifact && !planPath && (!result.failed || pending) {
		o.auditEdit(d, cwd, result.partial, pending)
	}
	paths := Paths(t)
	var partial Object
	if !pending && !result.failed && result.partial["isPartial"] == true {
		partial = result.partial
		d["partialReceipt"] = partial
		if len(paths) > 0 {
			d["attemptedEditPaths"] = paths
		}
		paths = matchPaths(paths, partial, cwd)
	}
	if len(paths) > 0 {
		d["editPaths"] = paths
	}
	d["files"] = fileLabels(paths, partial)
	out := []Object{d}
	if verify {
		cmd := VerifyCommand(args)
		d["hasVerify"], d["verifyCmd"] = true, commandSnippet(d, "verifyFingerprint", cmd, 64)
		flag(d, "verifyFakeGreen", command.FakeGreen(cmd))
		flag(d, "verifySubset", command.Filtered(cmd))
		if emit {
			d["verifyEmitted"] = true
			e := inlineVerify(d, *result.verify)
			maps.Copy(e, o.fields)
			out = append(out, e)
		}
	}
	return out
}
func inlineVerify(d Object, r commandResult) Object {
	e := Object{"ts": d["ts"], "stepIdx": d["stepIdx"], "kind": "cmd", "tool": "apply_edits:verify", "cmd": p.Str(d["verifyCmd"])}
	for _, k := range []string{"inlineBatch", "planEvidence", "deliveryEvidence", "lateReceipt"} {
		if d[k] != nil {
			e[k] = d[k]
		}
	}
	nonempty(e, "cmdFingerprint", p.Str(d["verifyFingerprint"]))
	nonempty(e, "runDir", p.Str(d["editCwd"]))
	flag(e, "isFakeGreen", d["verifyFakeGreen"] == true)
	flag(e, "isFilteredSubset", d["verifySubset"] == true)
	r.write(e)
	return e
}
