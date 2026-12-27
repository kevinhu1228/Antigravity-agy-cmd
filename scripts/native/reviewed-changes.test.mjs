import path from "node:path";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { reviewedChange } from "./reviewed-changes.mjs";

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

test("review requires an explicit negation and preserves the rest of the signals", () => {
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
