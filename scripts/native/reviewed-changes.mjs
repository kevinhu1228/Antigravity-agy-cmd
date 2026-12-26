// Reconstruct additional evidence from the reference inputs and receipts.
// This is used by the final report, never by the runtime or test driver.
// No field is stripped before equality. --exact reports these as failures too.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { collapseUnquotedWhitespace } from "../../hooks/lib/command-intent.mjs";
// Fixed by the v2.18.4 corpus. A disappearing delta can also mean that a
// regression stopped exercising the original branch.
const expected = {
  "paired unindexed receipt": 2,
  "negated light model request": 18,
  "inherited model restriction": 9,
  "pending policy identity": 8,
  "pending model restriction": 2,
  "truncated command identity": 55,
  "compact recovery": 12,
  "bound repeated review reminder": 1,
  "legacy command display": 3,
  "retain scoped failure": 1,
  "unrelated permission denial": 2
};

export function expectedChanges(suite, counts) {
  return isDeepStrictEqual(counts, suite === "core" ? expected : {});
}

// A compact operation rebases receipts to the new clock. A scoped failure
// survives it, but a pass cannot be credited against future edits.
function carryFailedChecks(oldGate, next, now) {
  if (!Number.isSafeInteger(now)) return;
  for (const [key, scope] of Object.entries(oldGate?.scopes || {})) {
    for (const [id, check] of Object.entries(scope.autoChecks || {})) {
      const target = next?.scopes?.[key];
      if (check?.passed !== false || !scope.obligations?.[id] || !target?.autoChecks || target.autoChecks[id]) continue;
      target.autoChecks[id] = { order: { stepIdx: null, sub: 0, ts: now - 1 }, passed: false };
    }
  }
}

function commandDisplay(command) {
  if (command?.kind === "npm_script" && command.family === "node" &&
      command.display === "npm " + command.script) return command.display;
}

// A host denial for a different tool is not a correction of an earlier
// terminal command response sharing the same numeric step.
function keepConflictingFailure(name, args, baseline) {
  const reconcile = name === "reconcileEventsWithTranscript";
  const events = reconcile ? args[0] : args[1];
  const tail = reconcile ? args[1] : args[3]?.transcriptTail;
  const resolved = reconcile ? baseline.nextResolvedSteps : baseline.nextState?.resolvedSteps;
  for (const [idx, step] of tail?.stepsByIndex?.$map || []) {
    if (step.status !== "ERROR" || !step.error?.includes("permission check failed for write_file")) continue;
    const ev = events.find(e => e.stepIdx === idx && e.tool === "run_command" && e.isVerify &&
      e.terminal && e.failed && e.errSig && e.failurePhase === "runtime");
    const cached = resolved?.[idx];
    if (!ev || cached?.kind !== "cmd" || cached.terminal || cached.failed) continue;
    const receipt = { terminal: true, failed: true, errSig: ev.errSig, isVerify: true, failurePhase: ev.failurePhase };
    Object.assign(cached, receipt);
    if (reconcile) {
      const out = baseline.resolvedEvents.find(e => e.stepIdx === idx && e.cmd === ev.cmd);
      if (out) Object.assign(out, receipt);
    } else {
      const prior = baseline.metrics.unresolvedVerifyFailures.find(e =>
        e.cmd === ev.cmd && e.dir === ev.runDir && e.ts < ev.ts && e.stepIdx < idx);
      if (prior) Object.assign(prior, { stepIdx: idx, ts: ev.ts });
    }
  }
}

function pairedBatch(payload, baseline, got) {
  const [write, check] = baseline;
  const id = got?.[0]?.inlineBatch;
  if (payload.toolCall?.name !== "call_mcp_tool" || payload.toolCall.args?.ToolName !== "apply_edits" ||
      baseline.length !== 2 || write.tool !== "apply_edits" || write.verifyEmitted !== true ||
      check.tool !== "apply_edits:verify" || write.stepIdx !== null || check.stepIdx !== null ||
      write.ts !== check.ts || "inlineBatch" in write || "inlineBatch" in check ||
      typeof id !== "string" || !/^[a-f\d]{8}-(?:[a-f\d]{4}-)4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/.test(id)) return false;
  write.inlineBatch = check.inlineBatch = id;
  return isDeepStrictEqual(baseline, got);
}

function modelRestriction(name, [payload, , state, options], baseline, got) {
  const direct = name === "deriveTurnSignals";
  const message = direct ? payload : payload.lastUserInput;
  const signals = direct ? baseline : baseline.nextState?.lastTurnSignals;
  if (/不要(?:使用|调用)轻模型/.test(message) && signals?.declinesDelegation && signals.requestsLightSelf === true) {
    signals.requestsLightSelf = false;
    signals.declinesModelSwitch = true;
    if (isDeepStrictEqual(baseline, got)) return "negated light model request";
  }
  if (baseline.reasonCode === "approved_free_plan" && signals === null &&
      message?.includes("The user has approved this document.")) {
    const plan = options.transcriptTail?.planRequest;
    const ledger = baseline.nextState.freePlan;
    if (!plan && state?.lastTurnSignals?.declinesModelSwitch !== true ||
        plan && !/不要(?:使用|调用)轻模型/.test(plan) || !ledger) return;
    if (!ledger.modelSwitchProhibited && !plan?.includes("不要调用轻模型")) return;
    ledger.modelSwitchProhibited = true;
    baseline.nextState.lastTurnSignals = { declinesModelSwitch: true, requestsLightSelf: false };
    if (isDeepStrictEqual(baseline, got)) return "inherited model restriction";
  }
}

export function reviewedChange({ name, input, expected, actual }) {
  if (!expected?.ok || !actual?.ok) return;
  const baseline = structuredClone(expected.result);
  const got = actual.result;
  const [payload, events, state] = input.args;
  if (name === "classifyToolEvents" && baseline?.length === 2 && pairedBatch(payload, baseline, got)) {
    return "paired unindexed receipt";
  }
  if (name === "deriveTurnSignals" || name === "evaluatePreInvocation") {
    const category = modelRestriction(name, input.args, baseline, got);
    if (category) return category;
  }
  if (name === "evaluateStop" && baseline.reasonCode === "strict_review_missing" &&
      baseline.nextState.lastTurnSignals === null && !baseline.nextState.guardInputHash &&
      /(?:不要使用轻模型|禁止切换模型)$/.test(payload.lastUserInput)) {
    baseline.nextState.guardInputHash = createHash("sha256").update(payload.lastUserInput.trim()).digest("hex").slice(0, 24);
    baseline.nextState.lastTurnSignals = { declinesModelSwitch: true, requestsLightSelf: false };
    if (isDeepStrictEqual(baseline, got)) return "pending model restriction";
    return;
  }
  // One case also increments the bounded reminder. Both fields must match.
  if ((name === "evaluateStop" || name === "evaluatePreToolUse") &&
      /(?:禁止|不得|现在允许)调用子智能体/.test(payload.lastUserInput) && !state?.guardInputHash) {
    const digest = createHash("sha256").update(payload.lastUserInput.trim()).digest("hex").slice(0, 24);
    if (digest === state?.lastUserInputHash) return;
    if (name === "evaluatePreToolUse" && baseline.decision === "deny" && !baseline.nextState &&
        baseline.reasonCode === "subagent_forbidden_denied" && state?.sessionForbidsSubagents) {
      baseline.stateChanged = true;
      baseline.nextState = structuredClone(state);
    }
    if (!baseline.nextState || baseline.nextState.guardInputHash) return;
    baseline.nextState.guardInputHash = digest;
    if (isDeepStrictEqual(baseline, got)) return "pending policy identity";
  }
  if (name === "classifyToolEvents" && baseline?.length === 1 && baseline[0].tool === "run_command" &&
      baseline[0].cmd?.endsWith("…") && !baseline[0].cmdFingerprint) {
    const raw = payload.toolCall?.args?.CommandLine;
    if (typeof raw !== "string") return;
    baseline[0].cmdFingerprint = createHash("sha256").update(collapseUnquotedWhitespace(raw)).digest("hex").slice(0, 24);
    if (isDeepStrictEqual(baseline, got)) return "truncated command identity";
  }
  if (name === "evaluatePreInvocation" && baseline.reasonCode === "compact_reset" &&
      !state?.verificationCarry && got.nextState?.verificationCarry) {
    const files = (events || []).filter(e => e.kind === "edit" && !e.failed && !e.looksLikePlanPath && !e.hasArtifactMeta)
      .flatMap(e => e.editPaths || []).map(name => name.split(/[\\/]/).at(-1)).filter(file => file.includes("."));
    baseline.nextState.verificationCarry = {
      active: false, failures: baseline.metrics.unresolvedVerifyFailures, files: [...new Set(files)]
    };
    carryFailedChecks(state?.deliveryGate, baseline.nextState.deliveryGate, input.args[3]?.nowMs);
    if (isDeepStrictEqual(baseline, got)) return "compact recovery";
  }
  if (name === "carryDeliveryGateAcrossCompact") {
    carryFailedChecks(payload, baseline, state);
    if (isDeepStrictEqual(baseline, got)) return "retain scoped failure";
  }
  if (name === "evaluateDeliveryGateStatus") {
    for (const item of baseline.pendingChecks) {
      item.command = commandDisplay(item.command) || item.command;
    }
    if (isDeepStrictEqual(baseline, got)) return "legacy command display";
  }
  if (name === "evaluateStop" && baseline.reasonCode === "delivery_gate_missing_verification") {
    const commands = Object.values(state.deliveryGate?.scopes || {})
      .flatMap(s => Object.values(s.obligations || {}).map(o => commandDisplay(o.declared))).filter(Boolean);
    if (commands.length === 1) {
      baseline.reason = baseline.reason.replace("[object Object]", () => commands[0]);
      if (isDeepStrictEqual(baseline, got)) return "legacy command display";
    }
  }
  if (name === "evaluateStop" && baseline.reasonCode === "strict_review_missing") {
    const prev = state.strictReview, next = baseline.nextState.strictReview;
    if (prev?.reviewReminded && next.reviewRemindedEditStep > prev.reviewRemindedEditStep &&
        events.some(e => e.kind === "edit" && e.applied && e.stepIdx === next.reviewRemindedEditStep &&
          e.ts === next.reviewRemindedEditTs)) {
      next.reviewReminderResets = (prev.reviewReminderResets || 0) + 1;
      if (isDeepStrictEqual(baseline, got)) return "bound repeated review reminder";
    }
  }
  if (name === "reconcileEventsWithTranscript" || name === "evaluatePreInvocation") {
    keepConflictingFailure(name, input.args, baseline);
    if (isDeepStrictEqual(baseline, got)) return "unrelated permission denial";
  }
}
