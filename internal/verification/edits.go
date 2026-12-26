package verification

import (
	"maps"
	"path/filepath"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	codePattern = `(?:[=;{}()[\]]|^\s*"[^"]+"\s*:|^\s*(?:break|continue|pass|return|raise|yield|debugger|fallthrough)\b\s*(?:(?://|#).*)?$|` +
		`^\s*(?:(?:async\s+)?(?:for|with)|if|elif|else|while|try|except|finally|match|case|default)\b[^#\r\n]*:\s*(?:(?://|#).*)?$|` +
		`^\s*(?:raise|yield|del|assert|global|nonlocal|await|throw|delete|goto|defer)\s+\S|\b(?:return|import|export|def|function|class|const|let|var|package|func)\s+\S)`
	commentPattern = `(?://|/\*|\*/|#|<!--|-->|'''|"""|^\s*\*)`
	commentStart   = `^(?://|/\*|\*/|\*(?:\s|$)|<!--|-->|'''|""")`
	hashCode       = `^#(?:\[|(?:include|define|ifdef|ifndef|endif|pragma|else|elif|undef)\b|[A-Za-z_$][\w$]*\s*(?:[=;(]))`
)

func commentLine(s string) bool {
	s = strings.TrimSpace(s)
	return s == "" || textutil.Match(commentStart, s) || strings.HasPrefix(s, "#") && !textutil.Match(hashCode, s)
}
func sourceLines(text string) []string {
	return strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
}

// The free-plan reminder ignores edits bearing comments. The opt-in delivery
// gate only ignores pure comment lines so trailing comments cannot hide code.
func changedCode(before, after any, delivery bool) bool {
	a, ok := before.(string)
	if !ok {
		return false
	}
	b, ok := after.(string)
	if !ok || a == b {
		return false
	}
	old, next := sourceLines(a), sourceLines(b)
	for len(old) > 0 && len(next) > 0 && old[0] == next[0] {
		old = old[1:]
		next = next[1:]
	}
	for len(old) > 0 && len(next) > 0 && old[len(old)-1] == next[len(next)-1] {
		old = old[:len(old)-1]
		next = next[:len(next)-1]
	}
	code := false
	for _, lines := range [][]string{old, next} {
		for _, line := range lines {
			if !delivery && textutil.Match(commentPattern, line) {
				return false
			}
			if delivery && commentLine(line) {
				continue
			}
			if textutil.Match(codePattern, line) {
				if delivery {
					return true
				}
				code = true
			}
		}
	}
	return code
}
func substantiveHunk(edit Object, delivery bool) bool {
	hunks := audit.Decoded(edit["hunks"])
	if hunks == nil {
		hunks = []Object{edit}
	}
	for _, h := range p.Objects(hunks) {
		before := audit.SourceText(p.Pick(h, "target", "Target", "TargetContent", "old_text", "oldText", "find"))
		after := audit.SourceText(p.Pick(h, "replacement", "Replacement", "ReplacementContent", "new_text", "newText", "replace"))
		if changedCode(before, after, delivery) {
			return true
		}
	}
	return false
}
func substantiveCreate(value any, delivery bool) bool {
	text, ok := value.(string)
	if !ok {
		return false
	}
	for _, s := range sourceLines(text) {
		if textutil.Match(codePattern, s) && (delivery && !commentLine(s) || !delivery && !textutil.Match(commentPattern, s)) {
			return true
		}
	}
	return false
}

type sourceEdit struct {
	file       string
	canRequire bool
}

func codePaths(tool string, args Object, allowConfig, delivery bool) []sourceEdit {
	target := p.Pick(args, "Path", "path", "TargetFile", "targetFile", "filePath", "AbsolutePath")
	edits := args["edits"]
	if tool != "apply_edits" {
		edits = p.Pick(args, "Edits", "edits", "ReplacementChunks", "replacementChunks")
		if edits == nil {
			edits = []Object{args}
		}
	}
	native := tool == "write_file" || tool == "write_to_file"
	var out []sourceEdit
	for _, edit := range p.Objects(audit.Decoded(edits)) {
		if tool == "apply_edits" {
			target = edit["path"]
		}
		file := raw(audit.Decoded(target))
		if file == "" || !(audit.IsSourcePath(file) || allowConfig && IsRuntimeConfig(file)) || audit.IsExamplePath(file) {
			continue
		}
		changed := substantiveHunk(edit, delivery)
		create, overwrite := edit["create"], edit["overwrite"]
		if native {
			create = audit.SourceText(p.Pick(args, "CodeContent", "Content", "content"))
			overwrite = p.Pick(args, "Overwrite", "overwrite")
		}
		if changed || substantiveCreate(create, delivery) {
			overwrite = audit.Decoded(overwrite)
			out = append(out, sourceEdit{file, changed || native && overwrite == false || !native && overwrite != true})
		}
	}
	return out
}

// The host can partially apply an edit batch. Keep exact path evidence
// separately from package obligations; never persist hunks or source lines.
func inWorkspace(w *WorkspaceContext, rawFile, cwd string) (file, root string) {
	file = location(rawFile, cwd)
	root = w.FindRoot(file)
	if root != "" {
		rel, err := filepath.Rel(root, file)
		if err != nil || audit.IsExamplePath(rel) {
			return "", ""
		}
	}
	return file, root
}
func ignoredFiles(args Object, cwd string, w *WorkspaceContext, recorded []Object) []Object {
	seen := map[string]bool{}
	for _, entry := range recorded {
		seen[raw(entry["key"])] = true
	}
	var out []Object
	for _, edit := range p.Objects(audit.Decoded(args["edits"])) {
		name := raw(audit.Decoded(edit["path"]))
		if !audit.IsSourcePath(name) && !IsRuntimeConfig(name) {
			continue
		}
		file, root := inWorkspace(w, name, cwd)
		if root == "" {
			continue
		}
		key := audit.CanonicalTestFileKey(file, "")
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, Object{"key": key, "path": audit.NormalizeRelativeAuditPath(name)})
		if len(out) == 32 {
			break
		}
	}
	return out
}

func addPackage(out []Object, byKey map[string]int, key string, pkg Object) []Object {
	if i, ok := byKey[key]; ok {
		out[i] = pkg
		return out
	}
	byKey[key] = len(out)
	return append(out, pkg)
}

func (c *evidenceContext) writes(state Object, tool string, args Object, delivery, custom bool) Object {
	requested := p.Obj(state["requested"])
	edits := []Object{}
	editedIndex := map[string]int{}
	files := []Object{}
	wrote := false
	for _, edit := range codePaths(tool, args, delivery || requested != nil, delivery) {
		file, root := inWorkspace(c.ws, edit.file, c.cwd)
		if root == "" {
			continue
		}
		var pkg Object
		var key string
		dir := filepath.Dir(file)
		if delivery {
			pkg = DetectDeliveryProject(dir, root, c.cache, file)
			scope := audit.PathKey(raw(pkg["scope"]))
			if IsRuntimeConfig(file) && !custom && pkg["command"] == "" && audit.PathKey(raw(requested["scope"])) != scope {
				continue
			}
			key = scope + "\x00" + obligationKey(pkg)
		} else {
			pkg = projectFor(dir, root, c.cache, "", true)
			if requested != nil && requested["scope"] == p.First(pkg["scope"], root) {
				pkg = requested
			} else if IsRuntimeConfig(file) {
				continue
			}
			key = raw(pkg["scope"])
		}
		wrote = true
		scope := p.First(pkg["scope"], root)
		if !delivery && !edit.canRequire {
			pkg = nil
		}
		if pkg != nil {
			edits = addPackage(edits, editedIndex, key, pkg)
		}
		if tool == "apply_edits" && len(files) < 33 {
			k := audit.CanonicalTestFileKey(file, "")
			if !slices.ContainsFunc(files, func(e Object) bool { return e["key"] == k }) {
				files = append(files, Object{"key": k, "path": audit.NormalizeRelativeAuditPath(edit.file), "scope": scope, "pkg": pkg})
			}
		}
	}
	result := Object{"key": state["key"], "wroteSource": wrote, "edited": edits}
	if tool == "apply_edits" {
		result["editedFiles"] = files[:min(32, len(files))]
		if len(files) > 32 {
			result["filesTruncated"] = true
		}
		if wrote {
			if ignored := ignoredFiles(args, c.cwd, c.ws, files); len(ignored) > 0 {
				result["ignoredFiles"] = ignored
			}
		}
	}
	return result
}

func partialEvidence(data, partial Object, cwd string, order Object) Object {
	entries := p.Objects(data["editedFiles"])
	paths := stringsOf(partial["appliedFiles"])
	exact := data["filesTruncated"] == true
	attribution := audit.MatchAppliedFileEntries(entries, paths, cwd, exact)
	matched, _ := attribution["matched"].(map[int]bool)
	missing := stringsOf(attribution["unmatched"])
	if len(missing) > 0 && data["ignoredFiles"] != nil {
		missing = stringsOf(audit.MatchAppliedFileEntries(data["ignoredFiles"], missing, cwd, exact)["unmatched"])
	}
	edited := []Object{}
	indexOf := map[string]int{}
	scopes := map[string]bool{}
	for i, item := range entries {
		scopes[raw(item["scope"])] = true
		if pkg := p.Obj(item["pkg"]); matched[i] && pkg != nil {
			key := audit.PathKey(raw(pkg["scope"])) + "\x00" + obligationKey(pkg)
			edited = addPackage(edited, indexOf, key, pkg)
		}
	}
	original := p.Objects(data["edited"])
	for _, pkg := range original {
		scopes[raw(pkg["scope"])] = true
	}
	n, known := p.Number(partial["writtenCount"])
	gap := !known && len(paths) == 0 || n > int64(len(paths)) || slices.ContainsFunc(missing, func(file string) bool {
		return !audit.IsExamplePath(file) && (audit.IsSourcePath(file) || IsRuntimeConfig(file))
	})
	out := clone(data)
	out["attempted"] = Object{"wroteSource": data["wroteSource"], "edited": original}
	out["wroteSource"] = len(matched) > 0
	out["edited"] = edited
	if (!known || n != 0) && (data["wroteSource"] == true || len(entries) > 0) && gap {
		record := Object{"order": order, "candidateScopes": slices.Sorted(maps.Keys(scopes))}
		if count, ok := partial["writtenCount"]; ok {
			record["writtenCount"] = count
		}
		out["unattributedWrites"] = []Object{record}
	}
	return out
}

func ApplyEditReceipt(fields, partial Object, applied bool, cwd string, event Object) Object {
	out := Object{}
	var unresolved []Object
	for _, key := range []string{"planEvidence", "deliveryEvidence"} {
		data := p.Obj(fields[key])
		if data == nil {
			continue
		}
		if attempted := p.Obj(data["attempted"]); attempted != nil {
			data = clone(data)
			delete(data, "attempted")
			delete(data, "unattributedWrites")
			maps.Copy(data, attempted)
		}
		if partial["isPartial"] == true {
			data = partialEvidence(data, partial, cwd, DeliveryEventOrder(event))
		}
		out[key] = data
		if list := p.Objects(data["unattributedWrites"]); len(list) > 0 {
			unresolved = list
		}
	}
	if len(out) == 0 {
		return out
	}
	out["applied"] = applied
	if partial["isPartial"] == true {
		out["applied"] = p.At(out, "planEvidence", "wroteSource") == true || p.At(out, "deliveryEvidence", "wroteSource") == true
		out["partialReceipt"] = partial
	} else if event["partialReceipt"] != nil {
		out["partialReceipt"] = nil
	}
	if len(unresolved) > 0 {
		out["unattributedWrites"] = unresolved
	} else if event["unattributedWrites"] != nil {
		out["unattributedWrites"] = []Object{}
	}
	return out
}

func updateUnattributed(ledger, data, ev Object) {
	existing := p.Objects(ledger["unattributedWrites"])
	incoming := p.Objects(data["unattributedWrites"])
	if len(existing) == 0 && len(incoming) == 0 {
		return
	}
	idx, ok := index(ev["stepIdx"])
	next := []Object{}
	for _, record := range existing {
		n, known := index(p.At(record, "order", "stepIdx"))
		if !ok || !known || n != idx {
			next = append(next, record)
		}
	}
	if ev["failed"] != true {
		for _, record := range incoming {
			if !slices.ContainsFunc(next, func(old Object) bool {
				return sameOrder(p.Obj(old["order"]), p.Obj(record["order"])) && p.Int(old["writtenCount"], -1) == p.Int(record["writtenCount"], -1) &&
					slices.Equal(stringsOf(old["candidateScopes"]), stringsOf(record["candidateScopes"]))
			}) {
				next = append(next, record)
			}
		}
	}
	if len(next) > 0 || len(existing) > 0 {
		ledger["unattributedWrites"] = next
	}
}
