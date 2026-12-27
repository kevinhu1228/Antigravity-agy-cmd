#!/usr/bin/env node
// Run v2.18.4 assertions unchanged under a test-only adapter. Node 24+, Go 1.24+.
// node scripts/native/parity.mjs [hooks|budget|clients|audit|core] [--exact] [--replace]
// The private log includes synthetic inputs for every non-identical call.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { verifyCorpus, completeReplay } from "./corpus.mjs";
import { expectedChanges, reviewedChange } from "./reviewed-changes.mjs";

const suites = {
  hooks: {
    "pre-tool-use": "runPreToolUse",
    "post-tool-use": "runPostToolUse",
    "session-start": "runSessionStart",
    "stop": "runStop",
    "pre-invocation": "runPreInvocation",
    "detector": "evaluatePreToolUse evaluateStop evaluatePreInvocation"
  },
  budget: {
    "detector": "evaluatePreInvocation",
    "detector-facts": "classifyToolEvents",
    "integrity-guard": "buildHostGroundTruthBlock"
  },
  clients: {
    "post-tool-use": "runPostToolUse",
    "session-start": "runSessionStart",
    "stop": "runStop",
    "pre-invocation": "runPreInvocation"
  },
  core: {
    "command-intent": `
      hasVerifyCommand isReadOnlyInspectCommand parseStrictAndChain peelLeadingCdSegments
      collapseUnquotedWhitespace normalizeCustomSegment classifyPlanReply confirmsPlanReply
      isPlanRevisionFeedback`,
    "integrity-guard": `
      detectHardFakeGreenCommand detectFakeGreenTestCommand isFilteredTestSubsetCommand parseResearchVerdict`,
    "detector": "unwrapCliFilterCommand evaluatePreToolUse evaluateStop evaluatePreInvocation",
    "common": `
      normalizeBareTool resolveConversationId sanitizeConversationId sanitizeSnippet unwrapUserRequestText
      extractActiveSlashCommands parseCompactSlashCommand isCompactSlashCommand isSubagentPayload
      detectHostSurface resolveHostSlashCapability isDowngradedLightModel resolveSameLowTarget
      classifyModelTier isTrackableToolPayload`,
    "transcript": `
      inspectTranscriptTail extractApprovedPlanArtifactLabel extractGoalEndReason
      extractModelFromSettingsChange findTranscriptStep inspectSubagentTranscript isHostRateLimitErrorStep
      isSubagentTranscript stripTranscriptStepHeaders`,
    "detector-facts": `
      classifyToolEvents confirmsPlan countDistinctFileRefs deriveTurnSignals
      detectCompactConversationRequest evaluateLightExecutorGate extractProseForIntent hasCodeEditTaskSignal
      hasDirectFixOrChangeIntent hasExplicitNoEditIntent hasFreshTranscriptGoalActivity
      hasFreshTranscriptSwarmActivity hasSubstantiveExecutionIntent hashText hashUserInput
      isHostSwarmEndedPayload isTranscriptGoalEnded isTranscriptUserTurnAfterGoalEnd
      isTranscriptUserTurnAfterSwarmEnd mergeMonotonicClearPosition parseLeadingAuthorizedSlashCommand
      requestsMigration requestsUnattendedGoal sanitizeProseForDebugIntent
      classifyPrePlanColdReviewSuppression shouldTriggerPrePlanColdReview flashContinuationId
      resolveSubagentPolicyDelta parseNonNegInt resolvePendingPlanApprovalState`,
    "detector-ledger": `
      reconcileEventsWithTranscript analyzeEventMetrics collectTurnIntegrityFacts collectActiveTestWeakening`,
    "plan-verification": `
      deliveryEventOrder deliveryEditOrders planPreferences skipsPrePlanReview requestedProjectCheck
      resolveToolWorkspaceContext normalizeRunChecksLabel resolveCommandPackageDir planToolEvidence
      advancePlan pendingPlanChecks resolveExecutedSegments normalizeCanonicalToFamily resolveVerifyFamily
      expandCompositePackageScriptKeys extractVerifyScopes autoCheckCanonicalKey detectDeliveryProject
      matchesCustomCheckCommand deliveryGateToolEvidence advanceDeliveryGate evaluateDeliveryGateStatus
      applyEditReceipt compareDeliveryOrder carryDeliveryGateAcrossCompact`
  },
  audit: {
    "test-audit": `
      pathKey decoded sourceText inside isTestFilePath normalizeRelativeAuditPath canonicalTestFileKey
      maskCodeForAudit analyzeSkipMarkers computeSkipTokenDeltas countEffectiveAssertions
      validateNewTestConditionalSlice isPurelyAdditiveNewTestWithConditionalSkip
      detectTestAssertionWeakening detectTestAssertionWeakeningDetails matchAppliedFileEntries
      filterTestWeakeningByAppliedFiles normalizeSkipNegations allowsTestWeakening`,
    "integrity-guard": `
      resolveFilePathForAudit formatEnhancedWeakeningZh formatWeakeningHitSamplesZh allowsStubPlaceholder
      hasMultiItemRequirements detectZeroEditFalseCompletion analyzeEditIntegrity
      formatRedPhaseFileFingerprint isTargetFilesInRedPhaseScope extractPurelyAddedTestBlocks
      pruneGraduatedUnbaselinedTests isTestEditCoveredByUnbaselined recordUnbaselinedTestEdits
      countExecStubsInText captureFileStubBaseline captureEditToolStubBaselines
      detectStubPlaceholdersDetails filterStubsByAppliedFiles verifyActiveExecStubsOnDisk`
  }
};

const { positionals, values } = parseArgs({ allowPositionals: true,
  options: { exact: { type: "boolean" }, replace: { type: "boolean" } }
});
const suite = positionals[0] || "hooks";
if (positionals.length > 1 || !Object.hasOwn(suites, suite)) throw new Error("Use hooks, budget, clients, audit or core");
const replacing = ["hooks", "budget", "clients"].includes(suite);
const mode = replacing || values.replace ? "replace" : "compare";
if (values.exact && mode !== "compare") throw new Error("--exact requires an audit or core comparison");
const targets = Object.entries(suites[suite]).flatMap(([mod, names]) =>
  names.trim().split(/\s+/).map(name => mod + ":" + name));
const cwd = fileURLToPath(new URL("../../", import.meta.url));
const source = process.env.AGY_CMD_REPLAY_SOURCE;
verifyCorpus(cwd);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ag-"));
const home = path.join(root, "h");
const temp = path.join(root, "t");
fs.mkdirSync(home, { mode: 0o700 });
fs.mkdirSync(temp, { mode: 0o700 });
const binary = path.join(root, process.platform === "win32" ? "test.exe" : "test");
const log = path.join(root, "calls.jsonl");
const output = path.join(root, "tests.log");
const probes = path.join(root, "probes.jsonl");
console.log("Evidence directory", root);
const env = {};
for (const key of ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "WINDIR", "LANG", "LC_ALL"]) {
  if (process.env[key]) env[key] = process.env[key];
}
Object.assign(env, {
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
  TMP: temp, TEMP: temp, TMPDIR: temp, GOENV: "off", GOWORK: "off", GOPROXY: "off",
  GOTOOLCHAIN: "local", CGO_ENABLED: "0", GOTELEMETRY: "off",
  GOPATH: path.join(root, "gopath"), GOCACHE: path.join(source || root, ".build"),
  AGY_CMD_REPLAY_ROOT: root, AGY_CMD_REPLAY_BIN: binary, AGY_CMD_REPLAY_RUN: "TestReplay",
  AGY_CMD_REPLAY_TARGETS: targets.join(","), AGY_CMD_REPLAY_LOG: log,
  AGY_CMD_REPLAY_MODE: mode, AGY_CMD_REPLAY_FREEZE: "1",
  // Collect all deltas. The final gate below checks each call and the original exit code.
  AGY_CMD_REPLAY_STRICT: "0"
});
if (process.platform === "win32") {
  env.HOMEDRIVE = home.slice(0, 2);
  env.HOMEPATH = home.slice(2);
}
const opts = { cwd, env, windowsHide: true };
const build = spawnSync("go", ["test", "-c", "-o", binary, suite === "audit" ? "./internal/audit" : "./internal/replay"],
  { ...opts, cwd: source || cwd, stdio: "inherit" });
if (build.status !== 0) throw build.error || new Error("Go test driver build failed");
const files = suite === "clients" ? ["test/glama-mcp.test.mjs", "test/sidecar.test.mjs"] : ["test/hooks.test.mjs"];
if (suite === "clients" || suite === "hooks") {
  const client = path.join(root, process.platform === "win32" ? "agy-cmd.exe" : "agy-cmd");
  const result = spawnSync("go", ["build", "-buildvcs=false", "-o", client, "./cmd/agy-cmd"], { ...opts, cwd: source || cwd, stdio: "inherit" });
  if (result.status !== 0) throw result.error || new Error("Go client build failed");
  env.AGY_CMD_REPLAY_CLIENT = client;
  const children = suite === "clients" ? ["mcp", "panel", "cli"] :
    ["PreInvocation", "PreToolUse", "PostToolUse", "SessionStart", "Stop"];
  targets.push(...children.map(name => "process:" + name));
}
const fd = fs.openSync(output, "wx", 0o600);
let tests, supplemental;
try {
  const args = suite === "budget" ? ["scripts/check-prefix-budget.mjs"] :
    ["--test", "--test-reporter=spec", "--test-concurrency=1", ...files];
  tests = spawnSync(process.execPath, ["--import", "./scripts/native/replay.mjs", ...args], { ...opts, stdio: ["ignore", fd, fd] });
  if (mode === "compare") {
    supplemental = spawnSync(process.execPath, ["--import", "./scripts/native/replay.mjs", "scripts/native/probes.mjs", suite], {
      ...opts, stdio: ["ignore", fd, fd], env: { ...env, AGY_CMD_REPLAY_LOG: probes, AGY_CMD_REPLAY_STRICT: "1" }
    });
  }
} finally {
  fs.closeSync(fd);
  if (!source) fs.rmSync(env.GOCACHE, { recursive: true, force: true, maxRetries: 3 });
  fs.unlinkSync(binary);
  if (env.AGY_CMD_REPLAY_CLIENT) fs.unlinkSync(env.AGY_CMD_REPLAY_CLIENT);
}
if (tests.error) throw tests.error;
const transcript = fs.readFileSync(output, "utf8");
console.log(transcript.trimEnd().split(/\r?\n/).slice(-9).join("\n"));
const summary = { suite, mode, node: process.version, exitCode: tests.status, targets: targets.length,
  calls: 0, equal: 0, replaced: 0, reviewed: {}, unexpected: 0, byExport: {} };
if (fs.existsSync(log)) {
  for (const line of fs.readFileSync(log, "utf8").split("\n")) {
    if (!line) continue;
    const item = JSON.parse(line);
    summary.calls++;
    const key = item.module + ":" + item.name;
    summary.byExport[key] = (summary.byExport[key] || 0) + 1;
    if (item.status === "equal" || item.status === "replaced") {
      summary[item.status]++;
      continue;
    }
    const delta = item.status === "different" && reviewedChange(item);
    if (delta) summary.reviewed[delta] = (summary.reviewed[delta] || 0) + 1;
    else summary.unexpected++;
  }
}
// Report original coverage independently from supplemental probes. In
// --replace mode a parent replaced by Go deliberately bypasses nested exports.
summary.unreached = targets.filter(key => !summary.byExport[key]);
if (mode === "compare") {
  const extra = { exitCode: supplemental.status, calls: 0, equal: 0, byExport: {} };
  if (fs.existsSync(probes)) {
    for (const line of fs.readFileSync(probes, "utf8").trim().split("\n").filter(Boolean)) {
      const item = JSON.parse(line);
      extra.calls++;
      if (item.status !== "equal") continue;
      extra.equal++;
      const key = item.module + ":" + item.name;
      extra.byExport[key] = (extra.byExport[key] || 0) + 1;
    }
  }
  summary.probes = extra;
  summary.uncovered = summary.unreached.filter(key => !extra.byExport[key]);
  summary.countsMatch = expectedChanges(suite, summary.reviewed);
}
summary.completeCorpus = completeReplay(summary, transcript);
fs.writeFileSync(path.join(root, "summary.json"), JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
const { byExport, ...result } = summary;
console.log(result);
const count = mode === "compare" ? summary.equal : summary.replaced;
if (tests.status !== 0 || !summary.completeCorpus || !count || summary.unexpected > 0 || (replacing && summary.unreached.length) ||
    (mode === "compare" && (!summary.countsMatch || summary.uncovered.length || supplemental.status !== 0 ||
      !summary.probes.calls || summary.probes.equal !== summary.probes.calls)) ||
    (values.exact && summary.calls !== summary.equal)) {
  throw new Error("See tests.log, summary.json and calls.jsonl in " + root);
}
