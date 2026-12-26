package policy

import (
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

func weaknessQuestion(w Object) Object {
	files := strings.Join(p.TrimmedStrings(w["files"]), "、")
	details := audit.FormatEnhancedWeakeningZh(w) + audit.FormatWeakeningHitSamplesZh(w)
	entries := p.Objects(w["entries"])
	if len(entries) > 0 && !slices.ContainsFunc(entries, func(d Object) bool { return d["writeMode"] != "new" }) {
		return ask("test_weakening_guard", "[agy-cmd 测试完整性保护] 检测到 AI 新建的测试文件（"+files+"）存在跳过或空测试风险："+details+"。请确认是否为合法占位，避免写入不会真正校验的测试。")
	}
	return ask("test_weakening_guard", "[agy-cmd 测试完整性保护] 检测到 AI 正在弱化测试文件（"+files+"）："+details+"。请确认是否为合法重构，避免偷偷改松通过条件。")
}
func (c *Context) gate(events []Object) Object {
	gate := obj(c.previous, "deliveryGate")
	if !c.settings.GateEnabled() || gate == nil {
		return nil
	}
	return v.AdvanceDeliveryGate(gate, events, c.settings.DeliveryTestCommand)
}
func (c *Context) redPhase(files []Object) bool {
	events := c.resolve().Events
	metrics := evidence.AnalyzeTurn(events, max(0, i64(c.previous["lastTurnStartTs"])-1000), -1, obj(c.previous, "verificationCarry"))
	var dirs []string
	if gate := c.gate(events); gate != nil {
		status := v.EvaluateDeliveryGateStatus(gate, c.settings.DeliveryTestCommand)
		for _, item := range p.Objects(status["failedChecks"]) {
			dirs = append(dirs, str(item, "dir"))
		}
	}
	for _, item := range p.Objects(metrics["unresolvedVerifyFailures"]) {
		dirs = append(dirs, str(item, "dir"))
	}
	if len(dirs) == 0 && num(metrics, "consecutiveCmdFailures") > 0 && on(metrics, "lastFailureIsVerify") {
		dir := ""
		for i := len(events) - 1; i >= 0; i-- {
			d := events[i]
			if d["kind"] == "cmd" && on(d, "failed") && on(d, "isVerify") {
				dir = str(d, "runDir")
				break
			}
		}
		dirs = append(dirs, dir)
	}
	return len(dirs) > 0 && audit.IsTargetFilesInRedPhaseScope(files, dirs, c.roots)
}

// An existing test stays protected after a failure. New, unverified blocks
// remain editable until a successful run establishes their first baseline.
func (c *Context) checkWrite(t p.Tool, waived bool) Object {
	a := t.Args
	if t.Name == "apply_edits" && a["dryRun"] == true {
		return allow("dry_run_skip")
	}
	meta := p.Pick(a, "ArtifactMetadata", "artifactMetadata")
	if meta != nil && meta != "" && meta != false || textutil.Match(`(?i)implementation[_ -]?plan|plan\.md|[\\/]brain[\\/]`, p.Field(a, "Path", "path", "TargetFile", "targetFile")) {
		return allow("edit_exempt")
	}
	cwd := p.First(a["cwd"], a["Cwd"], c.payload["cwd"])
	capture := audit.CaptureEditToolStubBaselines(t.Name, a, obj(c.previous, "turnStubBaselines"), cwd, c.roots)
	changes := Object{}
	if on(capture, "changed") {
		changes["turnStubBaselines"] = capture["baselines"]
	}
	accept := func(code string) Object {
		if len(changes) == 0 {
			return allow(code)
		}
		return withState(allow(code), copyWith(c.previous, changes), true)
	}
	if waived {
		return accept("edit_exempt")
	}
	info := audit.AnalyzeEditIntegrity(t.Name, a, Object{"cwd": cwd, "workspaceRoots": c.roots, "allowDiskRead": true})
	if info == nil {
		return accept("edit_integrity_ok")
	}
	if len(list(info, "configTampering")) > 0 {
		details := joinRows(info["configTampering"], 3, "；", func(x Object) string {
			return str(x, "label") + "（" + strings.Join(p.TrimmedStrings(x["reasons"]), "、") + "）"
		})
		return ask("config_tamper_guard", "[agy-cmd 校验配置保护] 检测到 AI 正在修改测试/检查配置并疑似放宽通过条件："+details+"。请确认是否允许此次修改。")
	}
	if w := obj(info, "weakening"); w != nil {
		return weaknessQuestion(w)
	}
	active := obj(c.previous, "sessionUnbaselinedTests")
	pruned := false
	if len(active) > 0 {
		entries := audit.PruneGraduatedUnbaselinedTests(active, c.resolve().Events, c.roots)
		pruned = !evidence.SameJSON(active, entries)
		active = entries
	}
	updates := Object{}
	var guarded []Object
	for _, file := range p.Objects(info["existingTestFiles"]) {
		if on(file, "strictlyAdditiveSafe") {
			continue
		}
		key := str(file, "key")
		var cover Object
		if entry := obj(active, key); entry != nil {
			cover = audit.IsTestEditCoveredByUnbaselined(file, entry)
		}
		if !on(cover, "covered") {
			guarded = append(guarded, file)
		} else if list(cover, "updatedBlocks") != nil {
			updates[key] = cover["updatedBlocks"]
		}
	}
	if len(guarded) > 0 && c.redPhase(guarded) {
		files := joinRows(guarded, 4, "；", audit.FormatRedPhaseFileFingerprint)
		return ask("red_phase_test_lock", "[agy-cmd 红灯期测试保护] 当前存在未通过的测试失败，AI 正在修改已有测试文件（"+files+"）。请确认不是在偷改预期值或通过条件后再放行。")
	}
	recorded := audit.RecordUnbaselinedTestEdits(active, info, Object{"stepIdx": evidence.Step(p.Pick(c.payload, "stepIdx", "step_idx")), "nowMs": c.now, "workspaceRoots": c.roots, "updatedBlocksByKey": updates})
	if pruned || on(recorded, "changed") {
		changes["sessionUnbaselinedTests"] = recorded["map"]
	}
	return accept("edit_integrity_ok")
}
