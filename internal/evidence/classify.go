package evidence

import (
	"maps"
	"strconv"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

func Step(value any) any {
	if n, ok := p.Number(value); ok && n >= 0 {
		return int(n)
	}
	if x, ok := value.(float64); ok && x >= 0 && x < 1<<53 {
		return int(x)
	}
	if n, e := strconv.ParseFloat(p.Str(value), 64); e == nil && n >= 0 && n < 1<<53 {
		return int(n)
	}
	return nil
}
func Command(t p.Tool) command.Invocation {
	if t.Name == "run_command" {
		return command.Unwrap(p.Field(t.Args, "CommandLine", "commandLine", "command"))
	}
	if t.Name == "run_checks" {
		var labels []string
		for _, entry := range p.List(audit.Decoded(t.Args["commands"])) {
			if s := p.First(entry, p.At(p.Obj(entry), "name"), p.At(p.Obj(entry), "command")); s != "" {
				labels = append(labels, s)
			}
			if len(labels) >= 3 {
				break
			}
		}
		return command.Invocation{Executed: strings.Join(labels, ", ")}
	}
	return command.Invocation{}
}

type observation struct {
	tool         p.Tool
	result       result
	invocation   command.Invocation
	now          int64
	step         any
	fields, opts Object
	cwd          string
	roots        any
}

func (o observation) event(kind string) Object {
	d := Object{"ts": o.now, "stepIdx": o.step, "kind": kind, "tool": o.tool.Name}
	maps.Copy(d, o.fields)
	return d
}

// Classify produces one edit with an optional paired verification, or one
// command. A missing terminal step remains pending for later reconciliation.
func Classify(payload Object, now int64, opts Object) []Object {
	t := p.ToolOf(payload)
	if !t.Trackable() {
		return []Object{}
	}
	idx := Step(p.Pick(payload, "stepIdx", "step_idx"))
	var step Object
	if idx != nil {
		step = p.Obj(opts["transcriptStep"])
	}
	resolvable := idx != nil && (opts["hasTranscriptPath"] == true || transcript.Path(payload) != "")
	o := observation{tool: t, result: readResult(payload, step, resolvable), invocation: Command(t), now: now, step: idx, opts: opts, cwd: p.Str(payload["cwd"]), roots: p.Pick(payload, "workspacePaths", "workspace_paths"), fields: Object{}}
	if p.List(o.roots) == nil {
		o.roots = opts["workspacePaths"]
	}
	if plan := p.Obj(opts["plan"]); plan != nil {
		if data := v.PlanToolEvidence(plan, t.Name, t.Args, payload, o.invocation.Executed); data != nil {
			o.fields["planEvidence"] = data
		}
	}
	if gate := p.Obj(opts["deliveryGate"]); gate != nil {
		if data := v.DeliveryGateToolEvidence(gate, t.Name, t.Args, payload, o.invocation.Executed, p.Str(opts["deliveryTestCommand"])); data != nil {
			o.fields["deliveryEvidence"] = data
		}
	}
	if t.Edit() {
		return o.edits()
	}
	return o.commands()
}

type execution struct {
	verify, search, readonly, fake, subset, mutating, conflict bool
	meta                                                       []Object
}

func (e *execution) checks(commands any, custom, base, root string, roots any) {
	for i, value := range p.List(audit.Decoded(commands)) {
		if i >= 12 {
			break
		}
		d := p.Obj(value)
		inv := command.Unwrap(p.First(value, d["command"]))
		cmd := inv.Executed
		name := textutil.Snippet(p.First(d["name"], cmd), 64)
		if name == "" && cmd == "" {
			continue
		}
		arg := p.First(d["cwd"], d["Cwd"], root)
		cwd := p.First(v.ResolveCommandPackageDir(cmd, arg, base, roots), arg, base)
		verify := cmd != "" && (command.Verify(cmd) || custom != "" && v.MatchesCustomCheckCommand(cmd, custom))
		ro := !inv.Conflict && command.ReadOnly(cmd)
		fake := inv.Conflict || command.FakeGreen(cmd)
		subset := verify && command.Filtered(cmd)
		item := Object{"l": name}
		nonempty(item, "c", commandSnippet(item, "cmdFingerprint", cmd, 240))
		nonempty(item, "d", cwd)
		if arg != "" && arg != base && strings.Contains(cmd, "&&") {
			item["chainDir"] = v.ResolveCommandPackageDir("", arg, base, roots)
		}
		if verify {
			item["v"] = 1
		}
		if ro {
			item["ro"] = 1
		}
		if fake {
			item["fg"] = 1
		}
		if subset {
			item["sub"] = 1
		}
		if len(e.meta) == 0 {
			e.readonly, e.subset = true, true
		}
		e.readonly = e.readonly && ro
		e.subset = e.subset && (!verify || subset)
		e.fake = e.fake || fake
		e.verify = e.verify || verify
		e.conflict = e.conflict || inv.Conflict
		e.meta = append(e.meta, item)
	}
	if e.readonly {
		e.meta = nil
	}
}
func (o observation) commands() []Object {
	t, r, cmd := o.tool, o.result, o.invocation.Executed
	d := o.event("cmd")
	custom := p.Str(o.opts["deliveryTestCommand"])
	arg := p.Field(t.Args, "Cwd", "cwd")
	e := execution{conflict: o.invocation.Conflict}
	var dir string
	if t.Name == "run_checks" {
		dir = p.First(v.ResolveCommandPackageDir("", arg, o.cwd, o.roots), arg, o.cwd)
		e.checks(t.Args["commands"], custom, dir, arg, o.roots)
	} else {
		dir = p.First(v.ResolveCommandPackageDir(cmd, arg, o.cwd, o.roots), arg, o.cwd)
		e.verify = command.Verify(cmd) || custom != "" && v.MatchesCustomCheckCommand(cmd, custom)
		e.search = !e.conflict && benignSearch(cmd)
		e.readonly = !e.conflict && command.ReadOnly(cmd)
		e.fake = e.conflict || e.verify && command.FakeGreen(cmd)
		e.subset = e.verify && command.Filtered(cmd)
		e.mutating = !e.readonly && !e.search && (command.Mutates(cmd) || textutil.Match(`(?i)\bgit\s+(?:apply|checkout|restore|reset|cherry-pick|revert|mv|rm)\b|\bpatch\b`, cmd))
		if e.verify && !e.readonly {
			data := v.ExtractVerifyScopes(cmd, arg, o.cwd, o.roots, custom)
			if len(p.List(data["scopes"])) > 0 {
				d["verifyScopes"] = data["scopes"]
			}
			flag(d, "isVerifyChain", data["isVerifyChain"] == true)
		}
	}
	flag(d, "isFakeGreen", e.fake)
	flag(d, "isFilteredSubset", e.subset)
	flag(d, "isMutatingShell", e.mutating)
	nonempty(d, "runDir", dir)
	if len(e.meta) > 0 {
		d["checkMeta"] = e.meta
	}
	d["cmd"] = commandSnippet(d, "cmdFingerprint", cmd, 64)
	// A wrapper's --orig-b64 is a hint. A conflicting hint can neither exempt
	// a failed command nor supply a successful receipt to either ledger.
	if e.conflict {
		d["wrapperConflict"] = true
		delete(d, "planEvidence")
		delete(d, "deliveryEvidence")
	}
	inline := textutil.Match(background, r.body)
	if o.step == nil && inline {
		if m := textutil.RE(`(?i)\btask\s+id\s*:\s*[^\s\r\n]*/task-(\d+)\b`).FindStringSubmatch(r.body); m != nil {
			d["stepIdx"] = Step(m[1])
		}
	}
	if (r.running || d["stepIdx"] != nil && inline) && !r.explicit {
		d["isBenignSearchCmd"], d["isReadOnlyCmd"] = e.search, e.readonly
		d["pending"], d["backgroundRunning"] = true, true
		commandResult{isVerify: e.verify}.write(d)
	} else {
		result := r.command(t.Name, cmd, e.search, e.verify, e.meta)
		if result.denied || result.running {
			return []Object{}
		}
		if e.conflict && !result.failed {
			result.terminal = false
		}
		result.write(d)
		flag(d, "isBenignSearchCmd", e.search)
		flag(d, "isReadOnlyCmd", e.readonly)
		flag(d, "pending", r.pending)
	}
	return []Object{d}
}
