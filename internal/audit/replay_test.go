package audit

import (
	"encoding/json"
	"os"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// TestReplay is a driver for scripts/native/replay.mjs. No protocol endpoint
// or fixture paths are present in the production binary.
func TestReplay(t *testing.T) {
	if os.Getenv("AGY_CMD_REPLAY_BIN") == "" {
		return
	}
	in := json.NewDecoder(os.Stdin)
	for in.More() {
		replayOne(t, in)
	}
}

func replayOne(t *testing.T, in *json.Decoder) {
	var request struct {
		Name  string
		Args  []any
		NowMs int64
	}
	if err := in.Decode(&request); err != nil {
		t.Fatal(err)
	}
	a := append(request.Args, nil, nil, nil, nil, nil)
	s := func(i int) string { return raw(a[i]) }
	obj := func(i int) Object { return p.Obj(a[i]) }
	var result any
	switch request.Name {
	case "pathKey":
		result = PathKey(s(0))
	case "decoded":
		result = Decoded(a[0])
	case "sourceText":
		result = SourceText(a[0])
	case "inside":
		result = Inside(s(0), s(1))
	case "isTestFilePath":
		result = IsTestFilePath(s(0))
	case "normalizeRelativeAuditPath":
		result = NormalizeRelativeAuditPath(s(0))
	case "canonicalTestFileKey":
		result = CanonicalTestFileKey(s(0), s(1))
	case "maskCodeForAudit":
		result = MaskCodeForAudit(s(0), s(1))
	case "analyzeSkipMarkers":
		result = AnalyzeSkipMarkers(s(0), s(1))
	case "computeSkipTokenDeltas":
		result = ComputeSkipTokenDeltas(a[0], a[1], p.Int(a[2], len(p.List(a[1]))))
	case "countEffectiveAssertions":
		result = CountEffectiveAssertions(s(0))
	case "validateNewTestConditionalSlice":
		result = ValidateNewTestConditionalSlice(s(0), s(1), obj(2)["isPrependMode"] == true)
	case "isPurelyAdditiveNewTestWithConditionalSkip":
		result = IsPurelyAdditiveNewTestWithConditionalSkip(s(0), s(1), s(2))
	case "detectTestAssertionWeakening":
		result = DetectTestAssertionWeakening(s(0), obj(1), obj(2))
	case "detectTestAssertionWeakeningDetails":
		result = DetectTestAssertionWeakeningDetails(s(0), obj(1), obj(2))
	case "matchAppliedFileEntries":
		r := MatchAppliedFileEntries(a[0], a[1], s(2), a[3] == true)
		set := []int{}
		for i := range p.List(a[0]) {
			if r["matched"].(map[int]bool)[i] {
				set = append(set, i)
			}
		}
		r["matched"] = Object{"$set": set}
		result = r
	case "filterTestWeakeningByAppliedFiles":
		result = FilterTestWeakeningByAppliedFiles(obj(0), a[1], obj(2), s(3))
	case "normalizeSkipNegations":
		result = NormalizeSkipNegations(s(0))
	case "allowsTestWeakening":
		result = AllowsTestWeakening(s(0))
	case "resolveFilePathForAudit":
		result = ResolveFilePathForAudit(s(0), s(1), a[2])
	case "formatEnhancedWeakeningZh":
		result = FormatEnhancedWeakeningZh(obj(0))
	case "formatWeakeningHitSamplesZh":
		result = FormatWeakeningHitSamplesZh(obj(0))
	case "allowsStubPlaceholder":
		result = AllowsStubPlaceholder(s(0))
	case "hasMultiItemRequirements":
		result = HasMultiItemRequirements(s(0))
	case "detectZeroEditFalseCompletion":
		result = DetectZeroEditFalseCompletion(s(0))
	case "analyzeEditIntegrity":
		result = AnalyzeEditIntegrity(s(0), obj(1), obj(2))
	case "formatRedPhaseFileFingerprint":
		result = FormatRedPhaseFileFingerprint(obj(0))
	case "isTargetFilesInRedPhaseScope":
		result = IsTargetFilesInRedPhaseScope(a[0], a[1], a[2])
	case "extractPurelyAddedTestBlocks":
		result = ExtractPurelyAddedTestBlocks(s(0), s(1))
	case "pruneGraduatedUnbaselinedTests":
		result = PruneGraduatedUnbaselinedTests(obj(0), a[1], a[2])
	case "isTestEditCoveredByUnbaselined":
		result = IsTestEditCoveredByUnbaselined(obj(0), obj(1))
	case "recordUnbaselinedTestEdits":
		options := obj(2)
		if options == nil {
			options = Object{}
		}
		if options["nowMs"] == nil {
			options["nowMs"] = request.NowMs
		}
		if pairs := p.List(p.At(options, "updatedBlocksByKey", "$map")); pairs != nil {
			updates := Object{}
			for _, pair := range pairs {
				if kv := p.List(pair); len(kv) == 2 {
					updates[raw(kv[0])] = kv[1]
				}
			}
			options["updatedBlocksByKey"] = updates
		}
		result = RecordUnbaselinedTestEdits(obj(0), obj(1), options)
	case "countExecStubsInText":
		result = CountExecStubsInText(s(0), s(1))
	case "captureFileStubBaseline":
		result = CaptureFileStubBaseline(s(0), p.Int(a[1], MaxAuditFileReadBytes))
	case "captureEditToolStubBaselines":
		result = CaptureEditToolStubBaselines(s(0), obj(1), obj(2), s(3), a[4])
	case "detectStubPlaceholdersDetails":
		result = DetectStubPlaceholdersDetails(s(0), obj(1), obj(2))
	case "filterStubsByAppliedFiles":
		result = FilterStubsByAppliedFiles(obj(0), obj(1), s(2))
	case "verifyActiveExecStubsOnDisk":
		result = VerifyActiveExecStubsOnDisk(a[0], s(1), a[2], obj(3))
	default:
		t.Fatalf("unknown audit export %q", request.Name)
	}
	if err := json.NewEncoder(os.Stdout).Encode(Object{"ok": true, "result": result}); err != nil {
		t.Fatal(err)
	}
}
