import path from "node:path";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { reviewedChange } from "./reviewed-changes.mjs";
import { createDefaultState } from "../../hooks/lib/state.mjs";

function review(name, args, before, after, reason, negative) {
  const item = {
    name, input: { args }, expected: { ok: true, result: before }, actual: { ok: true, result: after }
  };
  assert.equal(reviewedChange(item), reason);
  for (const corrupt of negative) {
    const changed = structuredClone(item);
    corrupt(changed);
    assert.equal(reviewedChange(changed), undefined, corrupt.toString());
  }
}

test("review never excuses loss of a check or a different receipt", () => {
  const edit = { ts: 91, kind: "edit", tool: "apply_edits", stepIdx: null, verifyEmitted: true };
  const check = { ts: 91, kind: "cmd", tool: "apply_edits:verify", stepIdx: null, failed: true };
  const batch = "01234567-89ab-4cde-8fab-cdef12345678";
  review("classifyToolEvents", [{ toolCall: { name: "call_mcp_tool", args: { ToolName: "apply_edits" } } }],
    [edit, check], [edit, check].map(x => ({ ...x, inlineBatch: batch })), "paired unindexed receipt", [
      x => x.actual.result[1].failed = false,
      x => x.actual.result[1].inlineBatch = batch.replace("67", "76"),
      x => x.actual.result.forEach(row => row.inlineBatch = "anything"),
      x => x.actual.result.pop(),
      x => x.expected.result[1].ts++,
      x => x.input.args[0].toolCall.name = "run_command"
    ]);
});

test("the mid-request no-edit veto only clears the two repair flags", () => {
  const prompt = "重构 src/auth.mjs 和 src/api.mjs 的鉴权状态机并补齐单测。" + "检查范围已列明。".repeat(55) +
    "不要修改任何代码，只做分析。" + "验收结果要可核对。".repeat(26);
  const before = { allowFix: true, directFixIntent: true, debugDiscussion: false, explicitNoEdit: true };
  const after = { ...before, allowFix: false, directFixIntent: false };
  review("deriveTurnSignals", [prompt], before, after, "retained no-edit veto", [
    x => x.input.args[0] = prompt.replace("不要修改任何代码", "请修改代码"),
    x => x.expected.result.explicitNoEdit = false,
    x => x.actual.result.explicitNoEdit = false,
    x => x.actual.result.allowFix = true,
    x => x.actual.result.directFixIntent = true
  ]);
  const saved = signals => ({ reasonCode: "steady_state", nextState: { lastTurnSignals: signals } });
  review("evaluatePreInvocation", [{ lastUserInput: prompt }], saved(before), saved(after), "retained no-edit veto", [
    x => x.actual.result.reasonCode = "auto_boost",
    x => x.actual.result.nextState.lastTurnSignals.explicitNoEdit = false
  ]);
});

test("only the two frozen non-repair prompts lose repair intent, including the transcript-only turn", () => {
  for (const prompt of ["可以先改一下计划吗？", "翻译这句话：修复竞态"]) {
    const before = { allowFix: true, directFixIntent: true, debugDiscussion: prompt.startsWith("翻译"), explicitNoEdit: false };
    const after = { ...before, allowFix: false, directFixIntent: false };
    review("deriveTurnSignals", [prompt], before, after, "non-repair prompt", [
      x => x.input.args[0] = "先分析再修复",
      x => x.actual.result.allowFix = true,
      x => x.actual.result.directFixIntent = true,
      x => x.actual.result.explicitNoEdit = true
    ]);
    const saved = signals => ({ reasonCode: "steady_state", nextState: { lastTurnSignals: signals } });
    review("evaluatePreInvocation", [{}, [], null, { transcriptTail: { latestUserInput: prompt } }],
      saved(before), saved(after), "non-repair prompt", [
        x => x.input.args[0].lastUserInput = "修复文件",
        x => x.actual.result.reasonCode = "light_executor_auto",
        x => x.actual.result.nextState.lastTurnSignals.debugDiscussion = !before.debugDiscussion
      ]);
  }
});

test("review requires an explicit negation and preserves the rest of the signals", () => {
  const question = "为什么禁止调用子智能体后仍然执行？";
  const reference = { requestsLightSelf: true, subagentPolicyDelta: null };
  const current = { ...reference, requestsLightSelf: false };
  review("deriveTurnSignals", [question], reference, current, "delegation question", [
    x => x.input.args[0] = "请调用子智能体",
    x => x.actual.result.subagentPolicyDelta = "forbid",
    x => x.actual.result.requestsLightSelf = true
  ]);
  review("evaluatePreInvocation", [{ lastUserInput: question }],
    { nextState: { lastTurnSignals: reference, sessionForbidsSubagents: true } },
    { nextState: { lastTurnSignals: current, sessionForbidsSubagents: true } }, "delegation question", [
      x => x.actual.result.nextState.sessionForbidsSubagents = false
    ]);
  const old = { requestsLightSelf: true, declinesModelSwitch: false, declinesDelegation: true };
  const target = { ...old, requestsLightSelf: false, declinesModelSwitch: true };
  review("deriveTurnSignals", ["不要调用轻模型"], old, target, "negated light model request", [
    x => x.input.args[0] = "调用轻模型",
    x => x.actual.result.declinesDelegation = false,
    x => x.actual.result.declinesModelSwitch = false,
    x => x.actual.result.requestsLightSelf = true
  ]);
  const before = { reasonCode: "approved_free_plan", nextState: { lastTurnSignals: null, freePlan: {} } };
  const after = { reasonCode: "approved_free_plan", nextState: {
    lastTurnSignals: { requestsLightSelf: false, declinesModelSwitch: true }, freePlan: { modelSwitchProhibited: true }
  } };
  const args = [{ lastUserInput: "The user has approved this document." }, [], {}, {
    transcriptTail: { planRequest: "不要调用轻模型" }
  }];
  review("evaluatePreInvocation", args, before, after, "inherited model restriction", [
    x => x.input.args[3].transcriptTail.planRequest = "调用轻模型",
    x => x.actual.result.nextState.freePlan.modelSwitchProhibited = false,
    x => x.actual.result.nextState.lastTurnSignals.declinesDelegation = false
  ]);
});

test("review does not accept a user grant or more review attempts hidden in an early lock", () => {
  const stop = { decision: "allow", verificationStatus: "user_exempt", reasonCode: "retry_inactive",
    nextState: { turnRetryOverride: null, turnAutoRetries: 0 } };
  const saved = structuredClone(stop);
  saved.nextState.turnRetryOverride = { mode: "off", max: 0 };
  review("evaluateStop", [{ lastUserInput: "这轮别重试" }, [], null], stop, saved, "retained retry veto", [
    x => x.input.args[0].lastUserInput = "继续",
    x => x.actual.result.nextState.turnRetryOverride.mode = "infinite",
    x => x.actual.result.nextState.turnAutoRetries++,
    x => x.actual.result.verificationStatus = "passed"
  ]);
  const message = "重构文件，禁止切换模型";
  const hash = createHash("sha256").update(message).digest("hex").slice(0, 24);
  const before = { reasonCode: "strict_review_missing", nextState: { lastTurnSignals: null, strictReview: {} } };
  const after = structuredClone(before);
  after.nextState.guardInputHash = hash;
  after.nextState.lastTurnSignals = { declinesModelSwitch: true, requestsLightSelf: false };
  review("evaluateStop", [{ lastUserInput: message }, [], {}], before, after, "pending model restriction", [
    x => x.actual.result.nextState.lastTurnSignals.requestsLightSelf = true,
    x => x.actual.result.nextState.strictReview.reviewReminderResets = 2,
    x => x.actual.result.nextState.guardInputHash = "0".repeat(24),
    x => x.input.args[0].lastUserInput = "允许切换模型"
  ]);
});

test("manual cancellation records one turn flag without changing the decision or budget", () => {
  const before = { decision: "allow", reasonCode: "term_user_canceled", verificationStatus: "user_exempt",
    stateChanged: true, nextState: { turnAutoRetries: 1, lastStopOutcome: { reasonCode: "term_user_canceled" } } };
  const after = structuredClone(before);
  after.nextState.turnCanceled = true;
  review("evaluateStop", [{ terminationReason: "USER_CANCELED", fullyIdle: true }, [], null],
    before, after, "retained cancellation", [
      x => x.input.args[0].terminationReason = "MODEL_STOP",
      x => x.expected.result.reasonCode = "retry_inactive",
      x => x.actual.result.nextState.turnCanceled = false,
      x => x.actual.result.nextState.turnAutoRetries++,
      x => x.actual.result.decision = "continue",
      x => x.actual.result.verificationStatus = "passed"
    ]);
});

test("plan exit records a ban without changing the approval or unrelated state", () => {
  const message = "同意，不过仅在主会话做，不用子智能体";
  const hash = createHash("sha256").update(message).digest("hex").slice(0, 24);
  const before = { decision: "allow", reason: "", reasonCode: "no_plan_denial" };
  const after = { ...before, stateChanged: true,
    nextState: { ...createDefaultState(), sessionForbidsSubagents: true, guardInputHash: hash } };
  const request = { toolCall: { name: "exit_plan_mode", args: {} }, lastUserInput: message };
  review("evaluatePreToolUse", [request, [], null], before, after, "pending plan restriction", [
    x => x.input.args[0].toolCall.name = "run_command",
    x => x.input.args[0].lastUserInput = "同意",
    x => x.input.args[2] = {},
    x => x.actual.result.decision = "force_ask",
    x => x.actual.result.nextState.sessionForbidsSubagents = false,
    x => x.actual.result.nextState.guardInputHash = "0".repeat(24),
    x => x.actual.result.nextState.turnAutoRetries++
  ]);
});

test("review verifies the digest and all adjacent denial fields independently", () => {
  const message = "禁止调用子智能体";
  const hash = createHash("sha256").update(message).digest("hex").slice(0, 24);
  const before = { decision: "deny", reasonCode: "subagent_forbidden_denied" };
  const state = { sessionForbidsSubagents: true };
  const after = { ...before, stateChanged: true, nextState: { ...state, guardInputHash: hash } };
  review("evaluatePreToolUse", [{ lastUserInput: message }, [], state], before, after, "pending policy identity", [
    x => x.actual.result.decision = "allow",
    x => x.actual.result.nextState.guardInputHash = "0".repeat(24),
    x => x.actual.result.nextState.sessionForbidsSubagents = false,
    x => x.actual.result.stateChanged = false,
    x => x.input.args[0].lastUserInput = "允许调用子智能体"
  ]);
});

test("stub paths must follow the original edit and preserve the exact finding", () => {
  const cwd = path.resolve("fixture");
  const row = { rawFile: "src/a.js", todoCount: 1 };
  review("detectStubPlaceholdersDetails", ["apply_edits", { edits: [{ path: row.rawFile }] }, { cwd }],
    { entries: [row] }, { entries: [{ ...row, absPath: path.join(cwd, row.rawFile) }] }, "stub absolute path", [
      x => x.input.args[1].edits[0].path = "src/b.js",
      x => x.input.args[2].cwd += "other",
      x => x.actual.result.entries[0].todoCount++,
      x => x.actual.result.entries[0].absPath += ".old"
    ]);
});

test("Windows scope migration requires the source and preserves receipts", () => {
  const dir = "C:\\Work", key = dir.toLowerCase();
  const scope = { editStep: 4, checks: { test: { passed: false } } };
  const before = { key: "p", scopes: { [dir]: scope } };
  const after = { key: "p", scopes: { [key]: { ...structuredClone(scope), dir } } };
  review("advancePlan", [structuredClone(before), []], before, after,
    process.platform === "win32" ? "Windows advancePlan scopes" : undefined, [
      x => x.input.args[0].scopes = {},
      x => x.actual.result.scopes[key].dir = key,
      x => x.actual.result.scopes[key].checks.test.passed = true,
      x => x.actual.result.scopes[key].editStep++
    ]);
});

test("a steady state migration requires the exact prior state and a persisted update", () => {
  const dir = "D:\\Repo", key = dir.toLowerCase();
  const state = { freePlan: { key: "p", scopes: { [dir]: { editStep: 1 } } } };
  const before = { nextState: structuredClone(state), stateChanged: false, reasonCode: "steady_state" };
  const nextState = { freePlan: { key: "p", scopes: { [key]: { editStep: 1, dir } } } };
  review("evaluatePreInvocation", [{}, [], state], before, { ...before, nextState, stateChanged: true },
    process.platform === "win32" ? "Windows steady state migration" : undefined, [
      x => x.input.args[2].freePlan.scopes[dir].editStep++,
      x => x.actual.result.stateChanged = false,
      x => x.actual.result.nextState.unrelated = true,
      x => x.actual.result.reasonCode = "other"
    ]);
});
