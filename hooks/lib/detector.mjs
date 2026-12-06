/**
 * Layer 3 (Policy & Facade): Adjudicate PreInvocation, PreToolUse, and Stop hook
 * decisions from extracted facts (detector-facts.mjs) and reconciled ledgers
 * (detector-ledger.mjs), preserving the stable public detector API.
 */
import {
  classifyModelTier,
  detectHostSurface,
  extractActiveSlashCommands,
  formatRouterCliCommand,
  isBareResumeNormalSessionRequest,
  isCompactSlashCommand,
  parseCompactSlashCommand,
  isResumeNormalSessionRequest,
  isSubagentPayload,
  nonEmptyString,
  resolveHostSlashCapability,
  sanitizeSnippet,
  unwrapUserRequestText
} from "./common.mjs";
import { createDefaultState } from "./state.mjs";
import { normalizeSettings, parseTurnRetryOverride } from "./settings.mjs";
import { extractApprovedPlanArtifactLabel, extractModelFromSettingsChange, isPlanApprovalNotice } from "./transcript.mjs";
import {
  advanceDeliveryGate,
  advancePlan,
  allowsTestWeakening,
  autoCheckCanonicalKey,
  compareDeliveryOrder,
  deliveryEditOrders,
  deliveryEventOrder,
  evaluateDeliveryGateStatus,
  pathKey,
  pendingPlanChecks,
  planPreferences,
  requestedProjectCheck,
  skipsPrePlanReview
} from "./plan-verification.mjs";
import {
  classifyPrePlanColdReviewSuppression,
  classifyToolEvents,
  confirmsPlan,
  DEBUG_ACTION_RE,
  DEBUG_DISCUSSION_RE,
  DEBUG_INITIAL_RE,
  DECLINES_DELEGATION_RE,
  DEFERRED_EDIT_INTENT_RE,
  deriveTurnSignals,
  detectCompactConversationRequest,
  evaluateLightExecutorGate,
  EXPLICIT_ERROR_CONTINUATION_RE,
  extractProseForIntent,
  HARD_DEBUG_TASK_RE,
  hasDirectFixOrChangeIntent,
  hasFreshTranscriptGoalActivity,
  hasFreshTranscriptSwarmActivity,
  hasSubstantiveExecutionIntent,
  hashText,
  hashUserInput,
  isHostSwarmEndedPayload,
  isTranscriptGoalEnded,
  isTranscriptUserTurnAfterGoalEnd,
  isTranscriptUserTurnAfterSwarmEnd,
  LEADING_AUTONOMY_SLASH_RE,
  LEADING_GOAL_SLASH_RE,
  LEADING_SWARM_SLASH_RE,
  mergeMonotonicClearPosition,
  NEGATED_EDIT_INTENT_RE,
  parseNonNegInt,
  requestsMigration,
  resolvePendingPlanApprovalState,
  shouldTriggerPrePlanColdReview,
  SOFT_CONTINUATION_RE,
  UNATTENDED_GOAL_RE,
  unwrapCliFilterCommand
} from "./detector-facts.mjs";
import {
  analyzeEventMetrics,
  collectActiveTestWeakening,
  formatTestWeakeningDetailZh,
  reconcileEventsWithTranscript
} from "./detector-ledger.mjs";

export { classifyToolEvents, reconcileEventsWithTranscript, unwrapCliFilterCommand };

const APPROVED_MULTI_AGENT_BADGE_RE = /\[agy-cmd\s*→\s*\/(?:swarm|run-workflow)\]/i;
const APPROVED_MULTI_AGENT_NEGATED_RE =
  /(?:不走|不用|不要用|禁止|禁用|勿用|跳过|do\s+not|don't|avoid|skip)\s*[^\n]{0,20}\[agy-cmd\s*→\s*\/(?:swarm|run-workflow)\]/i;

function hasReadableTranscriptTail(transcriptTail) {
  if (!transcriptTail || typeof transcriptTail !== "object") return false;
  const readStatus = transcriptTail.adapter?.readStatus;
  if (
    readStatus === "missing" ||
    readStatus === "unreadable" ||
    readStatus === "malformed" ||
    readStatus === "truncated_empty"
  ) {
    return false;
  }
  return true;
}

/**
 * Determine whether the main session actually invoked built-in `research`
 * AFTER `approved_free_plan_review` was requested for `plan`.
 * Returns:
 * - `true`  if a post-request `research` invocation is confirmed
 * - `false` if transcript tail is readable and confirms no post-request `research` call
 * - `null`  if evidence is unreadable, rolled over, or lacks baseline metadata (fail-open)
 */
function parseStepKeyNumber(stepKey) {
  const m = /^step:(\d+)$/.exec(nonEmptyString(stepKey));
  return m ? Number.parseInt(m[1], 10) : null;
}

function hasPostRequestResearchInvoke(plan, transcriptTail) {
  if (!plan?.reviewRequested) return null;
  if (plan.reviewCompleted === true) return true;
  const baselineExplicitlyInvalid = plan.reviewRequestedBaselineValid === false;
  const hasBaseline =
    !baselineExplicitlyInvalid &&
    (plan.reviewRequestedBaselineValid === true ||
      Object.prototype.hasOwnProperty.call(plan, "reviewRequestedResearchCount") ||
      Object.prototype.hasOwnProperty.call(plan, "reviewRequestedLatestResearchStep") ||
      Object.prototype.hasOwnProperty.call(plan, "reviewRequestedLatestResearchKey"));
  if (!hasBaseline && !baselineExplicitlyInvalid) return null;
  if (
    !hasReadableTranscriptTail(transcriptTail) ||
    transcriptTail.adapter?.readStatus === "empty" ||
    transcriptTail.tailRolledOverWithoutUserInput
  ) {
    return null;
  }
  const curCount = Number.isFinite(Number(transcriptTail.researchInvokeCountSinceUserInput))
    ? Math.max(0, Math.floor(Number(transcriptTail.researchInvokeCountSinceUserInput)))
    : 0;
  // A research invocation prior to the latest USER_INPUT can never satisfy post-request blind review.
  if (curCount <= 0) {
    return false;
  }
  const curStep = Number.isSafeInteger(transcriptTail.latestResearchInvokeStep)
    ? transcriptTail.latestResearchInvokeStep
    : null;
  const curUserKey = nonEmptyString(transcriptTail.latestUserInputKey);
  const curUserStep = parseStepKeyNumber(curUserKey);
  const stepIsInCurrentTurn = curStep !== null && (curUserStep === null || curStep > curUserStep);

  if (baselineExplicitlyInvalid) {
    const minStep = Number.isSafeInteger(plan.reviewRequestedMinStep) ? plan.reviewRequestedMinStep : null;
    if (minStep !== null && stepIsInCurrentTurn) {
      return curStep >= minStep;
    }
    return null;
  }

  const baseStep = Number.isSafeInteger(plan.reviewRequestedLatestResearchStep)
    ? plan.reviewRequestedLatestResearchStep
    : null;
  if (stepIsInCurrentTurn && (baseStep === null || curStep > baseStep)) {
    return true;
  }
  const curKey = nonEmptyString(transcriptTail.latestResearchInvokeKey);
  const baseKey = nonEmptyString(plan.reviewRequestedLatestResearchKey);
  const baseCount = Number.isFinite(Number(plan.reviewRequestedResearchCount))
    ? Math.max(0, Math.floor(Number(plan.reviewRequestedResearchCount)))
    : 0;
  const baseUserKey = nonEmptyString(plan.reviewRequestedUserInputKey);
  if (curUserKey && baseUserKey && curUserKey !== baseUserKey) {
    if (curCount > 0 || (curKey && curKey !== baseKey)) {
      return true;
    }
  } else if (curCount > baseCount) {
    return true;
  }
  return false;
}

function advanceGoalClearWatermark(state, candidates = []) {
  let acc = {
    key: nonEmptyString(state?.goalClearedAfterKey),
    step: Number.isSafeInteger(state?.goalClearedAtStep) ? state.goalClearedAtStep : null
  };
  for (const cand of candidates) {
    if (!cand) continue;
    acc = mergeMonotonicClearPosition(acc.key, acc.step, cand.key, cand.step);
  }
  return acc;
}

function planDeclaresMultiAgentTrack(planText) {
  if (typeof planText !== "string" || !planText.trim()) {
    return false;
  }
  for (const line of planText.split(/\r?\n/)) {
    if (!APPROVED_MULTI_AGENT_BADGE_RE.test(line)) {
      continue;
    }
    if (APPROVED_MULTI_AGENT_NEGATED_RE.test(line)) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Build a strictly protojson-compatible `CortexStepSystemMessage` payload.
 * Note: Antigravity's desktop Go protojson unmarshaler rejects unknown nested
 * `metadata` fields on `systemMessage` (`DiscardUnknown: false`), so we emit ONLY
 * `{ systemMessage: { systemMessage: "..." } }` (identical to working SessionStart hooks).
 */
function buildInjectStep({ userMarkdown, systemMessage, uiOnly = false }) {
  if (uiOnly) {
    return null;
  }
  const text = [userMarkdown, systemMessage].filter(Boolean).join("\n");
  return {
    systemMessage: {
      systemMessage: text
    }
  };
}

function buildPrePlanColdReviewContract({ targetStage = "before_approval" } = {}) {
  const nextAction =
    targetStage === "before_light_exec"
      ? "then proceed directly to dispatching TypeName='self'"
      : "then proceed directly to normal user plan approval (RequestFeedback: true or inline plan)";
  return (
    "First ensure a concrete draft plan and verifiable codebase/requirement context actually exist (if this turn is executing an already-approved cross-window plan, handling a pure handoff brief / context sync with no new plan to audit, or lacks concrete draft-plan and repo/requirement context, skip cold review instead of launching an empty audit). Otherwise, " +
    "call invoke_subagent once (strictly at most 1 round; NEVER loop for a second review round) with TypeName='research' and Workspace='inherit' (built-in 1x read-only sandbox; NEVER invoke custom/plugin agents). " +
    "Context isolation is mandatory: Do NOT pass main-session reasoning, self-justifications, thought traces, summaries, or chat history. " +
    "Send ONLY: (1) the user's original requirements & constraints, (2) the draft implementation plan document/body (exact file paths, edit specs, edge cases, and verification commands), and (3) relevant repo-relative source file paths for read-only cross-checking. " +
    "Instruct the reviewer to perform a strictly read-only cold audit checking three dimensions: (1) hidden or unverified assumptions against real source files & configs, (2) missing requirements or unaddressed edge cases, and (3) boundary contradictions, interface/file-ownership conflicts, or regression risks. " +
    "Do NOT limit checks to the file paths listed by the main thread—independently search across the repository (grep/symbol search) for all cross-file callers, references, and linked configs of the symbols, interfaces, or config keys targeted by the draft plan to catch omitted files or hidden coupling. " +
    "Require the reply to start with: Verdict: 通过 | 需修订, Blocking: (each item citing the plan item & repo-relative path:line 1-based line number or missing requirement, or None), and Assumptions & Edge Cases: (concise list or None). " +
    "Every finding must be explicitly classified either under Blocking or explicitly marked as non-blocking / does not change the verdict (不阻断/不改变结论); NEVER leave ambiguous hedging or vague 'small questions' that could cause false approval. " +
    `Revise the draft plan once for any valid blocking issues (do NOT run a second review round), ${nextAction}. ` +
    "If 'research' is unavailable, over quota, or fails, briefly note that pre-plan cold review was skipped and proceed normally without blocking approval or execution. Respect any later user request to skip review."
  );
}

function buildLightExecutorInjectStep({
  uiOnly = false,
  mode = "plan_approved",
  model = "flash",
  deliveryTestGateEnabled = false,
  deliveryTestCommand = "",
  prePlanReviewEnabled = false
}) {
  const safeModel = model === "flash_lite" ? "flash_lite" : "flash";
  const briefContract = (editContractLabel) =>
    `Because subagents start with a clean context, pass a concise, self-contained brief (do NOT paste full source files into the brief) containing: (1) OWNS / MUST NOT TOUCH: exact target file paths, line ranges/symbols, ${editContractLabel}, and forbidden files/non-goals, (2) DONE_WHEN: concrete machine-checkable verification commands and acceptance criteria, (3) MAX_RETRIES=2 circuit breaker: instruct the subagent to stop immediately and hand back raw terminal output to the main thread to revise the plan if the same verification command or assertion fails 2 times in a row, and (4) raw evidence receipt: return changed repo-relative file paths and verbatim terminal command outputs.`;
  const gateClause = deliveryTestGateEnabled
    ? deliveryTestCommand
      ? ` Because the Delivery Test Gate is enabled with custom command ${JSON.stringify(deliveryTestCommand)}, run that verification command yourself on the main thread during final acceptance so the Stop hook records an authoritative receipt.`
      : " Because the Delivery Test Gate is enabled, run the project's final verification command yourself once on the main thread during final acceptance so the Stop hook records an authoritative receipt."
    : "";
  const preReviewClause = prePlanReviewEnabled
    ? ` Before dispatching TypeName='self', run one pre-code plan cold review: ${buildPrePlanColdReviewContract({ targetStage: "before_light_exec" })}`
    : "";

  if (mode === "auto") {
    return buildInjectStep({
      uiOnly,
      userMarkdown: prePlanReviewEnabled
        ? `> **[agy-cmd → 强规划·轻执行]** 本轮启用全自动「高思考定方案 → 1 轮内置只读 \`research\` 写前冷审 → 委派官方内置 \`self\`（\`${safeModel}\`，1× 原价）落地执行 → 主会话验收」一条龙模式。`
        : `> **[agy-cmd → 强规划·轻执行]** 本轮启用全自动「高思考定方案 → 委派官方内置 \`self\`（\`${safeModel}\`，1× 原价）落地执行 → 主会话验收」一条龙模式。`,
      systemMessage:
        `[agy-cmd → 强规划·轻执行] Unattended Plan-High / Execute-Light mode is active for this turn. Start line 1 of your reply with "[agy-cmd → 强规划·轻执行]". First inspect the codebase read-only on the main thread to produce a precise internal execution plan (exact file paths, edit specs, edge cases, and concrete verification commands). For clear implementation tasks, proceed directly from planning to execution without pausing for plan approval—HOWEVER, you MUST still pause and ask the user if there is unresolved product ambiguity, a destructive/irreversible change, an external contract break, or active read-only Plan Mode. After read-only inspection, if the actual change turns out to be trivial (1-2 files and <30 lines), pure read-only, or tightly coupled step-by-step debugging, skip delegation and complete it directly in the main session to avoid subagent cold-start overhead.${preReviewClause} Otherwise, call invoke_subagent once with TypeName='self', Model='${safeModel}', and Workspace='inherit' (strictly built-in 1x quota; NEVER invoke custom/plugin agents and NEVER pass Model='pro'). ${briefContract("planned edit contract")} After the subagent completes, review the returned diff/evidence and verify acceptance criteria on the main thread.${gateClause} If invoke_subagent returns an error or is unavailable, complete the task in the main session and briefly note the fallback reason.`
    });
  }

  return buildInjectStep({
    uiOnly,
    userMarkdown: prePlanReviewEnabled
      ? `> **[agy-cmd → 轻模型执行]** 实施计划已获批准，将先完成 1 轮内置只读 \`research\` 写前冷审，再委派官方内置 \`self\`（\`${safeModel}\`，1× 原价）落地执行并由主会话验收。`
      : `> **[agy-cmd → 轻模型执行]** 实施计划已获批准，正在委派官方内置 \`self\`（\`${safeModel}\`，1× 原价）落地执行并由主会话验收。`,
    systemMessage:
      `[agy-cmd → 轻模型执行] The implementation plan is approved and light-executor delegation is active. Start line 1 of your reply with "[agy-cmd → 轻模型执行]". If still in read-only Plan Mode, transition out of Plan Mode using the host's approved transition first. If the approved change turns out to be trivial (1-2 files and <30 lines), you may finish it directly in the main session to avoid subagent cold-start overhead; otherwise,${preReviewClause} call invoke_subagent once with TypeName='self', Model='${safeModel}', and Workspace='inherit' (strictly built-in 1x quota; NEVER invoke custom/plugin agents and NEVER pass Model='pro'). ${briefContract("planned edit contract from the approved plan")} After the subagent completes, review the returned diff/evidence and verify acceptance criteria on the main thread.${gateClause} If invoke_subagent returns an error or is unavailable, fall back to executing the approved plan in the main session and briefly note the fallback reason.`
  });
}

/**
 * Resolve effective auto-retry policy by combining persistent `settings.json`
 * with optional per-turn natural-language overrides.
 */
export function resolveEffectiveRetryPolicy(
  settingsInput = {},
  turnRetryOverride = null,
  turnUnattendedGoal = false,
  smartTriggered = false
) {
  const settings = normalizeSettings(settingsInput);
  if (turnRetryOverride && typeof turnRetryOverride === "object") {
    if (turnRetryOverride.mode === "off") {
      return { mode: "off", max: 0, active: false, overridden: true };
    }
    if (turnRetryOverride.mode === "infinite") {
      return { mode: "infinite", max: Infinity, active: true, overridden: true };
    }
    if (turnRetryOverride.mode === "count") {
      const max = Number(turnRetryOverride.max) || settings.autoRetryMax;
      return { mode: "count", max, active: true, overridden: true };
    }
  }

  if (settings.autoRetryMode === "off") {
    return { mode: "off", max: settings.autoRetryMax, active: false, overridden: false };
  }
  const scopeMatched =
    settings.autoRetryScope === "all_failures" ||
    Boolean(turnUnattendedGoal) ||
    (settings.autoRetryScope === "smart" && Boolean(smartTriggered));
  if (!scopeMatched) {
    return { mode: settings.autoRetryMode, max: settings.autoRetryMax, active: false, overridden: false };
  }
  return {
    mode: settings.autoRetryMode,
    max: settings.autoRetryMode === "infinite" ? Infinity : settings.autoRetryMax,
    active: true,
    overridden: false
  };
}

function isPureIdleWakeup(payload, tail, previous, stopEvidence = null) {
  if (!tail?.trailingHostIdleWakeupOnly) {
    if (!tail?.idlePlannerBoundary) return false;
    const pending = Boolean(tail.pendingIdleIds?.length);
    const observed = stopEvidence?.boundary === tail.idlePlannerBoundary && stopEvidence.rev === previous.rev;
    if (!pending && !observed) return false;
    const invocation = parseNonNegInt(payload.invocationNum ?? payload.invocation_num);
    if (invocation !== null && invocation !== 0) return false;
    const steps = parseNonNegInt(payload.initialNumSteps ?? payload.initial_num_steps);
    if ((steps !== null || !stopEvidence) && steps !== tail.lastFlushedStepIndex + 1) return false;
  }
  const expected = parseNonNegInt(payload.initialNumSteps ?? payload.initial_num_steps);
  if (expected !== null && (tail.lastFlushedStepIndex == null || expected > tail.lastFlushedStepIndex + 1)) return false;
  const raw = payload.lastUserInput ?? payload.last_user_input ?? "";
  if (typeof raw !== "string") return false;
  if (isPlanApprovalNotice(raw) || extractModelFromSettingsChange(raw)) return false;
  const input = unwrapUserRequestText(raw.trim());
  if (!input) return true;
  const prior = unwrapUserRequestText(nonEmptyString(tail.latestUserInput));
  return prior ? input === prior : hashUserInput(input) === previous.lastUserInputHash;
}

function parseStepKeyIdx(stepKey) {
  const match = /^step:(\d+)$/.exec(nonEmptyString(stepKey));
  return match ? Number(match[1]) : null;
}

/** Pure PreInvocation decision engine. */
export function evaluatePreInvocation(payload, events = [], prevStateInput = null, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const env = options.env ?? process.env;
  const uiOnly = Boolean(options.uiOnly);
  const transcriptTail = options.transcriptTail || null;
  const effSettings = normalizeSettings(options.settings || {});
  const prevState = { ...createDefaultState(), ...(prevStateInput || {}) };

  if (!payload || typeof payload !== "object") {
    return {
      nextState: prevState,
      injectStep: null,
      shouldResetEvents: false,
      reasonCode: "empty_payload",
      stateChanged: false,
      metrics: null
    };
  }

  if (isSubagentPayload(payload, env)) {
    return {
      nextState: prevState,
      injectStep: null,
      shouldResetEvents: false,
      reasonCode: "subagent_skip",
      stateChanged: false,
      metrics: null
    };
  }

  const initialNumSteps = parseNonNegInt(payload.initialNumSteps ?? payload.initial_num_steps);
  const invocationNum = parseNonNegInt(payload.invocationNum ?? payload.invocation_num);
  if (invocationNum === 0 && isPureIdleWakeup(payload, transcriptTail, prevState)) {
    return { nextState: prevState, injectStep: null, shouldResetEvents: false,
      reasonCode: "host_idle_wakeup", stateChanged: false, metrics: null };
  }
  const latestTranscriptInput = nonEmptyString(transcriptTail?.latestUserInput);
  const rawPayloadInput = nonEmptyString(payload.lastUserInput ?? payload.last_user_input);
  const inputEnvelope = rawPayloadInput || latestTranscriptInput;
  const rawLastUserInput = unwrapUserRequestText(inputEnvelope);
  const isMidTurn = invocationNum !== null && invocationNum >= 1;

  let nextState = { ...prevState };
  delete nextState.lastUserInput;
  const wsRoots = payload.workspacePaths ?? payload.workspace_paths;
  const prevInputHash =
    nonEmptyString(prevState.lastUserInputHash) || hashUserInput(prevState.lastUserInput);
  if (prevInputHash && !nextState.lastUserInputHash) {
    nextState.lastUserInputHash = prevInputHash;
  }
  const prevSavedSignals =
    prevState.lastTurnSignals && typeof prevState.lastTurnSignals === "object"
      ? prevState.lastTurnSignals
      : prevState.lastUserInput
        ? deriveTurnSignals(prevState.lastUserInput, wsRoots)
        : null;
  if (prevSavedSignals && !nextState.lastTurnSignals) {
    nextState.lastTurnSignals = prevSavedSignals;
  }
  const rawInputHash = hashUserInput(rawLastUserInput);
  let rawEvents = Array.isArray(events) ? events : [];
  let shouldResetEvents = false;
  let stateChanged = false;

  // 1. Detect trajectory rewind / rollback
  if (
    initialNumSteps !== null &&
    prevState.lastInitialNumSteps !== null &&
    initialNumSteps < prevState.lastInitialNumSteps
  ) {
    nextState = {
      ...createDefaultState(),
      lastInitialNumSteps: initialNumSteps
    };
    rawEvents = [];
    shouldResetEvents = true;
    stateChanged = true;
  } else if (initialNumSteps !== null && initialNumSteps !== prevState.lastInitialNumSteps) {
    nextState.lastInitialNumSteps = initialNumSteps;
    stateChanged = true;
  }

  // Reconcile events with real transcript tail + cached resolvedSteps
  const reconciled = reconcileEventsWithTranscript(rawEvents, transcriptTail, nextState.resolvedSteps);
  const effectiveEvents = reconciled.resolvedEvents;
  if (reconciled.cacheChanged) {
    nextState.resolvedSteps = reconciled.nextResolvedSteps;
    stateChanged = true;
  }

  // Compute current event metrics BEFORE updating debugTurnStreak so soft-continuation check sees unresolved failures
  const metrics = analyzeEventMetrics(effectiveEvents);
  const prevDebugTurnStreak = nextState.debugTurnStreak || 0;

  // Track active main-session model, Orchestrator mode, & context size for cost-aware light-executor routing (zero extra I/O)
  const latestTxUserKey = nonEmptyString(transcriptTail?.latestUserInputKey);
  const payloadSettingsModel = extractModelFromSettingsChange(rawPayloadInput);
  const txLatestSettingsModel = nonEmptyString(transcriptTail?.latestSettingsModel);
  const txLatestModel = nonEmptyString(transcriptTail?.latestModel);
  if (payloadSettingsModel) {
    const isUnflushedSettingsChange =
      Boolean(latestTxUserKey) &&
      rawPayloadInput !== latestTranscriptInput &&
      (txLatestSettingsModel !== payloadSettingsModel ||
        Boolean(transcriptTail?.orchestratorDetectedInTail) !==
          (classifyModelTier(payloadSettingsModel).tier === "orchestrator"));
    const nextOverrideKey = isUnflushedSettingsChange ? latestTxUserKey : "";
    if (nextOverrideKey !== (nextState.lastSettingsOverrideTailKey || "")) {
      nextState.lastSettingsOverrideTailKey = nextOverrideKey;
      stateChanged = true;
    }
  } else if (
    nextState.lastSettingsOverrideTailKey &&
    latestTxUserKey &&
    latestTxUserKey !== nextState.lastSettingsOverrideTailKey
  ) {
    nextState.lastSettingsOverrideTailKey = "";
    stateChanged = true;
  }
  const ignoreStaleTailSettings = Boolean(
    !payloadSettingsModel &&
      nextState.lastSettingsOverrideTailKey &&
      (!latestTxUserKey || latestTxUserKey === nextState.lastSettingsOverrideTailKey)
  );
  const effectiveTxSettingsModel = ignoreStaleTailSettings ? "" : txLatestSettingsModel;
  const effectiveTxOrchestrator = ignoreStaleTailSettings
    ? false
    : Boolean(transcriptTail?.orchestratorDetectedInTail);
  const effectiveTxModel = ignoreStaleTailSettings ? "" : txLatestModel;
  const activeSettingsModel =
    payloadSettingsModel ||
    effectiveTxSettingsModel ||
    nonEmptyString(nextState.lastSettingsModel);
  if (activeSettingsModel && activeSettingsModel !== nextState.lastSettingsModel) {
    nextState.lastSettingsModel = activeSettingsModel;
    stateChanged = true;
  }
  const activeModel =
    payloadSettingsModel ||
    effectiveTxModel ||
    nonEmptyString(nextState.lastActiveModel);
  if (activeModel && activeModel !== nextState.lastActiveModel) {
    nextState.lastActiveModel = activeModel;
    stateChanged = true;
  }
  let orchestratorActive;
  if (payloadSettingsModel) {
    orchestratorActive = classifyModelTier(payloadSettingsModel).tier === "orchestrator";
  } else if (effectiveTxOrchestrator) {
    orchestratorActive = true;
  } else if (effectiveTxSettingsModel) {
    orchestratorActive = classifyModelTier(effectiveTxSettingsModel).tier === "orchestrator";
  } else if (classifyModelTier(activeModel).tier === "orchestrator") {
    orchestratorActive = true;
  } else {
    orchestratorActive =
      Boolean(nextState.lastOrchestratorDetected) ||
      classifyModelTier(nextState.lastSettingsModel).tier === "orchestrator";
  }
  if (orchestratorActive !== Boolean(nextState.lastOrchestratorDetected)) {
    nextState.lastOrchestratorDetected = orchestratorActive;
    stateChanged = true;
  }
  const txContextTokens = parseNonNegInt(transcriptTail?.latestContextTokens);
  const contextTokens = transcriptTail?.sawCompactInTail
    ? txContextTokens ?? 0
    : txContextTokens !== null && txContextTokens > 0
      ? txContextTokens
      : parseNonNegInt(nextState.lastContextTokens) ?? 0;
  if (contextTokens !== (nextState.lastContextTokens || 0)) {
    nextState.lastContextTokens = contextTokens;
    stateChanged = true;
  }

  // Reset boost alert & detection flags once a post-alert command/verify passes cleanly (invariant to log compaction)
  if (
    metrics.latestPassTs > (nextState.lastBoostPassTs || 0) &&
    metrics.latestPassTs >= Math.max(nextState.lastBoostAlertEventTs || 0, nextState.lastBoostDetectedEventTs || 0) &&
    metrics.consecutiveCmdFailures === 0 &&
    metrics.editFailOscillations === 0
  ) {
    if (nextState.boostAlerted || nextState.boostDetected || nextState.lastBoostPassTs !== metrics.latestPassTs) {
      nextState.boostAlerted = false;
      nextState.boostDetected = false;
      nextState.lastBoostPassTs = metrics.latestPassTs;
      stateChanged = true;
    }
  }

  const hasFreshInput = Boolean(rawLastUserInput);
  const midTurnSignals = isMidTurn ? nextState.lastTurnSignals : null;
  const activeSlash = hasFreshInput
    ? extractActiveSlashCommands(rawLastUserInput)
    : new Set(Array.isArray(midTurnSignals?.activeSlash) ? midTurnSignals.activeSlash : []);
  const intentProse = hasFreshInput ? extractProseForIntent(rawLastUserInput) : "";

  // 2. Detect new user turn entry (excluding background-task, subagent, swarm, and Stop wakeups
  //    that carry no new USER_INPUT — Antigravity often runs PreInvocation before flushing the
  //    wakeup SYSTEM_MESSAGE while repeating the previous turn's lastUserInput in the payload)
  const latestPlanPromptKey = nonEmptyString(transcriptTail?.latestPlanPromptKey);
  const prevTurnUserInputKey = nextState.lastTurnUserInputKey || "";
  const latestTxUnwrapped = unwrapUserRequestText(latestTranscriptInput);
  const latestTxMatchesCurrentInput =
    Boolean(latestTxUserKey) && (!latestTxUnwrapped || latestTxUnwrapped === rawLastUserInput);
  const sameAsPrevInput = rawInputHash === (nextState.lastUserInputHash || "");
  const flushedKeyStep = parseStepKeyIdx(latestTxUserKey);
  const isFlushedKeyFromCurrentTurn =
    !prevTurnUserInputKey &&
    latestTxMatchesCurrentInput &&
    sameAsPrevInput &&
    flushedKeyStep !== null &&
    Number.isSafeInteger(nextState.lastTurnInitialSteps) &&
    flushedKeyStep <= nextState.lastTurnInitialSteps;
  const sameTxTurnKey =
    (Boolean(latestTxUserKey) && latestTxUserKey === prevTurnUserInputKey) ||
    isFlushedKeyFromCurrentTurn;
  const isDirectUnflushedNotice =
    Boolean(rawPayloadInput) &&
    isPlanApprovalNotice(rawPayloadInput) &&
    !transcriptTail?.tailRolledOverWithoutUserInput &&
    rawPayloadInput !== latestTranscriptInput;
  const isFreshPlanApprovalClick =
    isDirectUnflushedNotice ||
    (Boolean(rawPayloadInput) &&
      isPlanApprovalNotice(rawPayloadInput) &&
      !transcriptTail?.tailRolledOverWithoutUserInput &&
      Boolean(transcriptTail?.awaitingUserApprovalOrQuestion) &&
      latestPlanPromptKey !== "" &&
      latestPlanPromptKey !== (nextState.lastPlanBoostPromptKey || ""));
  const isWakeupWithNoNewInput =
    !rawPayloadInput ||
    (!isFreshPlanApprovalClick &&
      sameAsPrevInput &&
      (sameTxTurnKey || Boolean(transcriptTail?.tailRolledOverWithoutUserInput)));
  const isBgTaskWakeup =
    !isMidTurn &&
    invocationNum === 0 &&
    isWakeupWithNoNewInput &&
    (nextState.userTurnCount || 0) > 0 &&
    (sameTxTurnKey || Boolean(transcriptTail?.tailRolledOverWithoutUserInput));

  const isNewUserTurn =
    !isMidTurn &&
    !isBgTaskWakeup &&
    ((invocationNum === 0 &&
      (initialNumSteps !== nextState.lastTurnInitialSteps ||
        !sameAsPrevInput ||
        nextState.userTurnCount === 0)) ||
      (invocationNum === null && rawLastUserInput !== "" && !sameAsPrevInput));

  // Backfill lastTurnUserInputKey once the active turn's USER_INPUT flushes to transcript.jsonl
  if (!isNewUserTurn && !prevTurnUserInputKey && latestTxMatchesCurrentInput && (isMidTurn || isFlushedKeyFromCurrentTurn)) {
    nextState.lastTurnUserInputKey = latestTxUserKey;
    stateChanged = true;
  }

  const approval = resolvePendingPlanApprovalState(inputEnvelope, transcriptTail, metrics.latestPlanModeBlock,
    isNewUserTurn ? nowMs : nextState.lastTurnStartTs, effSettings.planFallbackEnabled);
  const { approvedNotice } = approval;
  const txPlanRequest = approval.isApproved ? unwrapUserRequestText(nonEmptyString(transcriptTail?.planRequest)) : "";
  const inheritedPlanSignals = approval.isApproved
    ? txPlanRequest
      ? deriveTurnSignals(txPlanRequest, wsRoots)
      : prevSavedSignals
    : null;

  const hadCourtesyPending = Boolean(nextState.postCompactCourtesyPending);
  if (isNewUserTurn) {
    if (hasFreshInput) {
      nextState.postCompactCourtesyPending = false;
    }
    let maxEventStep = -1;
    for (const ev of effectiveEvents) {
      const st = parseNonNegInt(ev?.stepIdx);
      if (st !== null && st > maxEventStep) maxEventStep = st;
    }
    nextState.userTurnCount = (nextState.userTurnCount || 0) + 1;
    nextState.lastUserInputHash = rawInputHash;
    nextState.lastTurnSignals = deriveTurnSignals(rawLastUserInput, wsRoots);
    const txKeyBelongsToNewTurn =
      latestTxMatchesCurrentInput && latestTxUserKey !== prevTurnUserInputKey;
    nextState.lastTurnUserInputKey = txKeyBelongsToNewTurn ? latestTxUserKey : "";
    if (!isPlanApprovalNotice(inputEnvelope)) {
      nextState.lastPlanBoostNoticeHash = "";
    }
    nextState.lastTurnInitialSteps = initialNumSteps;
    nextState.lastTurnStartTs = nowMs;
    nextState.turnAuditFloorTs = nowMs;
    nextState.turnAuditFloorStep = maxEventStep;
    nextState.turnAllowTestWeakening = Boolean(
      allowsTestWeakening(rawLastUserInput) || inheritedPlanSignals?.allowTestWeakening
    );
    nextState.turnAutoRetries = 0;
    nextState.lastDanglingAskRetryStepKey = "";
    nextState.lastDanglingAskRetryAskCount = -1;
    nextState.lastDanglingAskRetryUserKey = "";
    nextState.turnBaseExecutionNum = null;
    nextState.lastContinueEventSig = "";
    nextState.testAuditNoticedSig = "";
    nextState.turnRetryOverride = parseTurnRetryOverride(intentProse);
    nextState.turnUnattendedGoal = Boolean(
      UNATTENDED_GOAL_RE.test(intentProse) ||
        (nextState.turnRetryOverride && nextState.turnRetryOverride.mode !== "off")
    );
    stateChanged = true;

    const compactCmd = parseCompactSlashCommand(rawLastUserInput);
    if (compactCmd.isCompact) {
      const fallbackCarryTs = Math.max(1, nowMs - 1);
      const stripCarriedOrderStepIdx = (order) => {
        if (!order || typeof order !== "object") return order;
        const safeTs = Number.isFinite(order.ts) && order.ts > 0 ? order.ts : fallbackCarryTs;
        return { ...order, stepIdx: null, ts: safeTs };
      };
      let carriedDeliveryGate = null;
      if (effSettings.deliveryTestGateEnabled && nextState.deliveryGate && !nextState.deliveryGate.skipCheck) {
        const advancedBeforeCompact = advanceDeliveryGate(
          nextState.deliveryGate,
          effectiveEvents,
          effSettings.deliveryTestCommand
        );
        if (advancedBeforeCompact?.wroteSource) {
          const statusBeforeCompact = evaluateDeliveryGateStatus(
            advancedBeforeCompact,
            effSettings.deliveryTestCommand
          );
          if (!statusBeforeCompact.allPassed) {
            const dirtyDirs = new Set([
              ...statusBeforeCompact.pendingChecks.map((item) => item?.dir).filter(Boolean),
              ...statusBeforeCompact.failedChecks.map((item) => item?.dir).filter(Boolean),
              ...statusBeforeCompact.untestedScopes.map((item) => item?.dir).filter(Boolean)
            ]);
            const hasCustomCommand = Boolean(nonEmptyString(effSettings.deliveryTestCommand));
            const carriedScopes = {};
            for (const [scopeKey, scopeVal] of Object.entries(advancedBeforeCompact.scopes || {})) {
              if (!scopeVal || typeof scopeVal !== "object") continue;
              const scopeDir = scopeVal.dir || scopeKey;
              if (!hasCustomCommand && dirtyDirs.size > 0 && !dirtyDirs.has(scopeDir) && !dirtyDirs.has(scopeKey)) {
                continue;
              }
              const nextScope = {
                ...scopeVal,
                autoChecks: {}
              };
              delete nextScope.editStep;
              if (scopeVal.editOrder && typeof scopeVal.editOrder === "object") {
                nextScope.editOrder = stripCarriedOrderStepIdx(scopeVal.editOrder);
              } else if (Number.isSafeInteger(scopeVal.editStep) && scopeVal.editStep >= 0) {
                nextScope.editOrder = { stepIdx: null, ts: fallbackCarryTs, sub: 0 };
              }
              if (Array.isArray(scopeVal.editOrders) && scopeVal.editOrders.length > 0) {
                nextScope.editOrders = scopeVal.editOrders.map(stripCarriedOrderStepIdx);
              }
              if (scopeVal.obligations && typeof scopeVal.obligations === "object") {
                const nextObs = {};
                for (const [obKey, obVal] of Object.entries(scopeVal.obligations)) {
                  if (!obVal || typeof obVal !== "object") continue;
                  const nextOb = { ...obVal };
                  delete nextOb.editStep;
                  if (obVal.editOrder && typeof obVal.editOrder === "object") {
                    nextOb.editOrder = stripCarriedOrderStepIdx(obVal.editOrder);
                  } else if (Number.isSafeInteger(obVal.editStep) && obVal.editStep >= 0) {
                    nextOb.editOrder = { stepIdx: null, ts: fallbackCarryTs, sub: 0 };
                  }
                  if (Array.isArray(obVal.editOrders) && obVal.editOrders.length > 0) {
                    nextOb.editOrders = obVal.editOrders.map(stripCarriedOrderStepIdx);
                  }
                  nextObs[obKey] = nextOb;
                }
                nextScope.obligations = nextObs;
              }
              carriedScopes[scopeKey] = nextScope;
            }
            const carriedUnattributed = Array.isArray(advancedBeforeCompact.unattributedWrites)
              ? advancedBeforeCompact.unattributedWrites.map((item) =>
                  item && typeof item === "object" && item.order && typeof item.order === "object"
                    ? { ...item, order: stripCarriedOrderStepIdx(item.order) }
                    : item
                )
              : undefined;
            carriedDeliveryGate = {
              ...advancedBeforeCompact,
              carriedAcrossCompact: true,
              noCmdNoticed: false,
              lastProgressStep: -1,
              progressOrders: [],
              customReceipts: {},
              consecutiveNoTestNudges: 0,
              scopes: carriedScopes,
              ...(carriedUnattributed ? { unattributedWrites: carriedUnattributed } : {})
            };
          }
        }
      }
      nextState.freePlan = null;
      nextState.deliveryGate = carriedDeliveryGate;
      nextState.swarmActive = false;
      nextState.swarmLastActivityKey = "";
      nextState.swarmLastActivityStep = null;
      nextState.swarmClearedAfterKey = "";
      nextState.swarmClearedAtStep = null;
      nextState.goalActive = false;
      nextState.goalLastStartKey = "";
      nextState.goalLastStartStep = null;
      nextState.goalClearedAfterKey = "";
      nextState.goalClearedAtStep = null;
      nextState.debugTurnStreak = 0;
      nextState.boostDetected = false;
      nextState.lastBoostDetectedTurn = 0;
      nextState.lastBoostDetectedEventTs = 0;
      nextState.boostAlerted = false;
      nextState.lastBoostPassTs = 0;
      nextState.lastPaidBoostTurn = null;
      nextState.lastBoostAlertEventTs = 0;
      if (!compactCmd.hasContinuationAction) {
        nextState.turnUnattendedGoal = false;
        nextState.turnRetryOverride = null;
        nextState.turnAllowTestWeakening = false;
        nextState.lastTurnSignals = null;
      }
      nextState.turnAutoRetries = 0;
      nextState.turnBaseExecutionNum = null;
      nextState.lastContinueEventSig = "";
      nextState.testAuditNoticedSig = "";
      nextState.turnAuditFloorTs = 0;
      nextState.turnAuditFloorStep = -1;
      nextState.lastPlanBoostKey = "";
      nextState.lastPlanBoostNoticeHash = "";
      nextState.lastPlanBoostPromptKey = "";
      nextState.lastPrePlanReviewTurn = 0;
      nextState.lastPrePlanReviewedPromptKey = "";
      nextState.lastLightExecKey = "";
      nextState.lastLightExecTurn = 0;
      nextState.lastSettingsOverrideTailKey = "";
      nextState.lastContextTokens = 0;
      nextState.lastInitialNumSteps = null;
      nextState.resolvedSteps = {};
      nextState.postCompactCourtesyPending = !compactCmd.hasContinuationAction;
      shouldResetEvents = true;
      if (compactCmd.hasContinuationAction && effSettings.deliveryTestGateEnabled) {
        const contGateKey = `turn:${nextState.userTurnCount || 0}`;
        const contStripped = rawLastUserInput.replace(/```[\s\S]*?```/g, " ");
        const contPrefs = planPreferences(contStripped);
        const contAllowWeakening = allowsTestWeakening(rawLastUserInput);
        const contRequested = requestedProjectCheck(rawLastUserInput, wsRoots);
        if (nextState.deliveryGate) {
          nextState.deliveryGate = {
            ...nextState.deliveryGate,
            key: contGateKey,
            carriedAcrossCompact: false,
            skipCheck: Boolean(contPrefs.skipCheck),
            ...(contAllowWeakening ? { allowTestWeakening: true } : {}),
            requested: contRequested || nextState.deliveryGate.requested || null
          };
        } else {
          nextState.deliveryGate = {
            key: contGateKey,
            skipCheck: Boolean(contPrefs.skipCheck),
            ...(contAllowWeakening ? { allowTestWeakening: true } : {}),
            requested: contRequested,
            wroteSource: false,
            noCmdNoticed: false,
            lastProgressStep: -1,
            progressOrders: [],
            consecutiveNoTestNudges: 0,
            scopes: {},
            customReceipts: {}
          };
        }
      }
      return {
        nextState,
        injectStep: null,
        shouldResetEvents,
        reasonCode: compactCmd.hasContinuationAction ? "compact_continue" : "compact_reset",
        stateChanged: true,
        metrics
      };
    }

    const hadPriorUnresolvedFailure =
      metrics.consecutiveCmdFailures >= 1 || metrics.editFailOscillations >= 1;
    const prevStreak = nextState.debugTurnStreak || 0;

    if (EXPLICIT_ERROR_CONTINUATION_RE.test(intentProse)) {
      nextState.debugTurnStreak =
        nextState.userTurnCount >= 2 ? Math.max(2, prevStreak + 1) : 1;
    } else if (SOFT_CONTINUATION_RE.test(intentProse)) {
      if (prevStreak >= 1 || hadPriorUnresolvedFailure) {
        nextState.debugTurnStreak = Math.max(2, prevStreak + 1);
      } else {
        nextState.debugTurnStreak = 0;
      }
    } else if (DEBUG_INITIAL_RE.test(intentProse)) {
      nextState.debugTurnStreak =
        prevStreak >= 1 || hadPriorUnresolvedFailure ? prevStreak + 1 : 1;
    } else {
      nextState.debugTurnStreak = 0;
      // Clean pivot to a non-debug task with zero active failures re-arms /boost for future episodes
      if (!hadPriorUnresolvedFailure && (nextState.boostAlerted || nextState.boostDetected)) {
        nextState.boostAlerted = false;
        nextState.boostDetected = false;
      }
    }
  }

  // A fresh user task or plan revision ends the preceding plan. A replay of the same approval
  // or a background wakeup retains its one-shot budgets.
  const planLedgerActive = effSettings.planTier === "free" || effSettings.freePlanReviewEnabled;
  if (
    nextState.freePlan &&
    (!planLedgerActive ||
      approval.isRevisionRequested ||
      (isNewUserTurn && !approvedNotice && (!sameTxTurnKey || !confirmsPlan(rawLastUserInput))))
  ) {
    nextState.freePlan = null;
    stateChanged = true;
  }
  if (nextState.freePlan) {
    const advanced = advancePlan(nextState.freePlan, effectiveEvents);
    if (advanced !== nextState.freePlan) {
      nextState.freePlan = advanced;
      stateChanged = true;
    }
  }

  const compactIntentOnTurnEntry =
    isNewUserTurn &&
    !isBgTaskWakeup &&
    activeSlash.size === 0 &&
    !approval.isApproved &&
    !approval.isRevisionRequested
      ? detectCompactConversationRequest(rawLastUserInput)
      : { requested: false, focusHint: "" };

  // Delivery Test Gate per-turn ledger (all tiers, opt-in via deliveryTestGateEnabled)
  if (effSettings.deliveryTestGateEnabled) {
    if (isNewUserTurn || !nextState.deliveryGate) {
      const gateKey = `turn:${nextState.userTurnCount || 0}`;
      const strippedUserProse = rawLastUserInput.replace(/```[\s\S]*?```/g, " ");
      const gatePrefs = planPreferences(strippedUserProse);
      const gateAllowTestWeakening = Boolean(
        allowsTestWeakening(rawLastUserInput) || inheritedPlanSignals?.allowTestWeakening
      );
      const inheritedRequested = approval.isApproved
        ? txPlanRequest
          ? requestedProjectCheck(txPlanRequest + "\n" + (transcriptTail?.planCheckText || ""), wsRoots)
          : requestedProjectCheck(transcriptTail?.planCheckText || "", wsRoots) ||
            inheritedPlanSignals?.requestedCheck ||
            null
        : null;
      const gateRequested = requestedProjectCheck(rawLastUserInput, wsRoots) || inheritedRequested;
      if (isNewUserTurn && nextState.deliveryGate?.carriedAcrossCompact === true) {
        const preserveCarriedForCompactGuidance = Boolean(
          compactIntentOnTurnEntry.requested &&
            !nextState.swarmActive &&
            !nextState.goalActive &&
            !approval.requiresConfirmation
        );
        nextState.deliveryGate = {
          ...nextState.deliveryGate,
          key: gateKey,
          carriedAcrossCompact: !hasFreshInput || preserveCarriedForCompactGuidance,
          skipCheck: Boolean(gatePrefs.skipCheck || inheritedPlanSignals?.skipCheck),
          ...(gateAllowTestWeakening ? { allowTestWeakening: true } : {}),
          requested: gateRequested || nextState.deliveryGate.requested || null
        };
      } else {
        nextState.deliveryGate = {
          key: gateKey,
          skipCheck: Boolean(gatePrefs.skipCheck || inheritedPlanSignals?.skipCheck),
          ...(gateAllowTestWeakening ? { allowTestWeakening: true } : {}),
          requested: gateRequested,
          wroteSource: false,
          noCmdNoticed: false,
          lastProgressStep: -1,
          consecutiveNoTestNudges: 0,
          scopes: {},
          customReceipts: {}
        };
      }
      stateChanged = true;
    }
    if (nextState.deliveryGate) {
      const advancedGate = advanceDeliveryGate(
        nextState.deliveryGate,
        effectiveEvents,
        effSettings.deliveryTestCommand
      );
      if (advancedGate !== nextState.deliveryGate) {
        nextState.deliveryGate = advancedGate;
        stateChanged = true;
      }
    }
  } else if (nextState.deliveryGate !== null) {
    nextState.deliveryGate = null;
    stateChanged = true;
  }

  const skipPrePlanReview = hasFreshInput
    ? skipsPrePlanReview(rawLastUserInput)
    : Boolean(midTurnSignals?.skipPrePlanReview);
  const coldReviewSuppression = hasFreshInput
    ? classifyPrePlanColdReviewSuppression({ rawText: rawLastUserInput, intentProse, activeSlash })
    : { suppress: Boolean(midTurnSignals?.suppressPrePlanColdReview), reason: "" };
  const suppressPrePlanColdReview = coldReviewSuppression.suppress;
  const isFlushedCurrentTurnInTail =
    Boolean(rawLastUserInput) &&
    unwrapUserRequestText(latestTranscriptInput) === rawLastUserInput;
  const isFirstPostCompactFromTail =
    Boolean(transcriptTail?.sawCompactInTail) &&
    (transcriptTail?.hasNonCompactUserInputAfterCompact === false ||
      (transcriptTail?.nonCompactUserInputsAfterCompact === 1 && isFlushedCurrentTurnInTail));
  const isPostCompactCourtesyTurn =
    isNewUserTurn &&
    !isBgTaskWakeup &&
    (hadCourtesyPending || isFirstPostCompactFromTail) &&
    activeSlash.size === 0 &&
    coldReviewSuppression.reason !== "explicit_request" &&
    coldReviewSuppression.reason !== "replan_override" &&
    (coldReviewSuppression.reason === "post_compact_resume" ||
      /^(?:继续|接着|continue|resume|go\s+on|proceed)(?:[，,。.!\s]*)$/i.test(intentProse.trim()));
  const declinesDelegation = hasFreshInput
    ? DECLINES_DELEGATION_RE.test(intentProse)
    : Boolean(midTurnSignals?.declinesDelegation);

  // 3. Priority 1: Read-only Plan Mode blocked artifact write_file
  // Sources: (a) real Antigravity PreToolUse denial in transcript.jsonl, (b) PostToolUse event fallback.
  const activePlanBlock = approval.requiresConfirmation ? approval.activePlanBlock : null;

  if (activePlanBlock && activePlanBlock.key !== (nextState.lastPlanBlockAlertKey || "")) {
    nextState.lastPlanBlockAlertKey = activePlanBlock.key;
    const includePlanBlockColdReview = Boolean(
      effSettings.prePlanReviewEnabled &&
        !uiOnly &&
        !skipPrePlanReview &&
        !declinesDelegation &&
        !approval.isRevisionRequested &&
        nextState.lastPrePlanReviewTurn !== nextState.userTurnCount
    );
    if (includePlanBlockColdReview) {
      nextState.lastPrePlanReviewTurn = nextState.userTurnCount;
    }
    const planBlockColdReviewAddendum = includePlanBlockColdReview
      ? ` Before outputting the final inline plan for user approval, run one pre-code plan cold review: ${buildPrePlanColdReviewContract({ targetStage: "before_approval" })}`
      : "";
    stateChanged = true;
    return {
      nextState,
      injectStep: buildInjectStep({
        uiOnly,
        userMarkdown:
          "> **[agy-cmd → /plan 审批]** 检测到当前只读 Plan Mode 拦截了方案产物写入，已切换为正文直接输出方案并等待确认（禁止自动调用 `exit_plan_mode` 绕过审批）。",
        systemMessage:
          '[agy-cmd] Plan Mode denied write_file for the plan artifact. Override the tool denial\'s exit_plan_mode suggestion: Do NOT call exit_plan_mode yet (calling it bypasses user approval and switches straight to execution). Start your response with "[agy-cmd → /plan 审批]", output a concise structured plan directly in the response body, and stop to wait for explicit user confirmation.' +
          planBlockColdReviewAddendum
      }),
      shouldResetEvents,
      reasonCode: "plan_mode_fallback",
      stateChanged,
      metrics
    };
  }

  // Active Swarm Coordinator sessions manage their own shared board, @verifier and @monitor.
  // Never interrupt them with Boost/fallback/goal/delivery-gate injections, while still supporting
  // clean lifecycle exit on verifiable teardown events or explicit "恢复普通会话" requests.
  const wantsLeadingSwarm = hasFreshInput
    ? LEADING_SWARM_SLASH_RE.test(rawLastUserInput)
    : Boolean(midTurnSignals?.leadingSwarm);
  const hostSwarmEnded = isHostSwarmEndedPayload(payload);
  const explicitResumeNormal =
    isNewUserTurn && !isBgTaskWakeup && !wantsLeadingSwarm && isResumeNormalSessionRequest(rawLastUserInput);
  const txSwarmEnded = transcriptTail?.swarmLifecycle === "ended";
  const freshTxSwarm = hasFreshTranscriptSwarmActivity(transcriptTail, nextState);
  const txSwarmKey = nonEmptyString(transcriptTail?.latestSwarmActivityKey);
  const txSwarmStep = Number.isSafeInteger(transcriptTail?.latestSwarmActivityStep)
    ? transcriptTail.latestSwarmActivityStep
    : null;

  const readableTxForGoal = hasReadableTranscriptTail(transcriptTail);
  const txGoalKey = readableTxForGoal ? nonEmptyString(transcriptTail?.latestGoalStartKey) : "";
  const txGoalStep =
    readableTxForGoal && Number.isSafeInteger(transcriptTail?.latestGoalStartStep)
      ? transcriptTail.latestGoalStartStep
      : null;
  const txGoalEndKey = readableTxForGoal ? nonEmptyString(transcriptTail?.latestGoalEndKey) : "";
  const txGoalEndStep =
    readableTxForGoal && Number.isSafeInteger(transcriptTail?.latestGoalEndStep)
      ? transcriptTail.latestGoalEndStep
      : null;

  const clearGoalStateInPre = (extraStep = null) => {
    const wasGoalActive = Boolean(nextState.goalActive);
    const merged = advanceGoalClearWatermark(nextState, [
      { key: txGoalEndKey, step: txGoalEndStep },
      { key: txGoalKey, step: txGoalStep },
      { key: nextState.goalLastStartKey, step: nextState.goalLastStartStep },
      ...(Number.isSafeInteger(extraStep) ? [{ key: `step:${extraStep}`, step: extraStep }] : [])
    ]);
    if (
      nextState.goalActive ||
      nextState.goalClearedAfterKey !== merged.key ||
      nextState.goalClearedAtStep !== merged.step
    ) {
      nextState.goalActive = false;
      nextState.goalClearedAfterKey = merged.key;
      nextState.goalClearedAtStep = merged.step;
      if (wasGoalActive) {
        if ((nextState.debugTurnStreak || 0) > 1 && (prevState.debugTurnStreak || 0) === 0) {
          nextState.debugTurnStreak = 1;
        }
        nextState.boostAlerted = false;
        nextState.boostDetected = false;
      }
      stateChanged = true;
    }
    return wasGoalActive;
  };

  if (wantsLeadingSwarm || (freshTxSwarm && !hostSwarmEnded && !explicitResumeNormal)) {
    const activityKey = txSwarmKey || nextState.swarmLastActivityKey || "";
    const activityStep = txSwarmStep ?? initialNumSteps ?? nextState.swarmLastActivityStep ?? null;
    if (
      !nextState.swarmActive ||
      nextState.swarmLastActivityKey !== activityKey ||
      nextState.swarmLastActivityStep !== activityStep
    ) {
      nextState.swarmActive = true;
      nextState.swarmLastActivityKey = activityKey;
      nextState.swarmLastActivityStep = activityStep;
      stateChanged = true;
    }
    if (nextState.goalActive) {
      clearGoalStateInPre(initialNumSteps);
    }
  } else if (
    explicitResumeNormal ||
    hostSwarmEnded ||
    (nextState.swarmActive && isNewUserTurn && !isBgTaskWakeup && txSwarmEnded)
  ) {
    const clearKey = txSwarmKey || nextState.swarmLastActivityKey || "";
    const clearStep = txSwarmStep ?? nextState.swarmLastActivityStep ?? initialNumSteps ?? null;
    const wasSwarmActive = Boolean(nextState.swarmActive);
    if (
      nextState.swarmActive ||
      nextState.swarmClearedAfterKey !== clearKey ||
      nextState.swarmClearedAtStep !== clearStep
    ) {
      nextState.swarmActive = false;
      nextState.swarmClearedAfterKey = clearKey;
      nextState.swarmClearedAtStep = clearStep;
      if (wasSwarmActive) {
        if ((nextState.debugTurnStreak || 0) > 1 && (prevState.debugTurnStreak || 0) === 0) {
          nextState.debugTurnStreak = 1;
        }
        nextState.boostAlerted = false;
        nextState.boostDetected = false;
      }
      stateChanged = true;
    }
    const wasGoalActive = explicitResumeNormal ? clearGoalStateInPre(initialNumSteps) : false;
    if (explicitResumeNormal && isBareResumeNormalSessionRequest(rawLastUserInput)) {
      return {
        nextState,
        injectStep: null,
        shouldResetEvents,
        reasonCode: wasGoalActive && !wasSwarmActive ? "goal_resumed_normal" : "swarm_resumed_normal",
        stateChanged,
        metrics
      };
    }
  }

  if (nextState.swarmActive) {
    return {
      nextState,
      injectStep: null,
      shouldResetEvents,
      reasonCode: "swarm_active_skip",
      stateChanged,
      metrics
    };
  }

  // Track native `/goal` lifecycle until official `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->`
  // so an active `/goal` avoids conflicting injections and cleanly resumes normal routing on the next ordinary turn.
  const wantsLeadingGoal = hasFreshInput
    ? LEADING_GOAL_SLASH_RE.test(rawLastUserInput)
    : Boolean(midTurnSignals?.leadingGoal);
  const txGoalEnded = readableTxForGoal && isTranscriptGoalEnded(transcriptTail);
  const postGoalEndUserTurn = readableTxForGoal && isTranscriptUserTurnAfterGoalEnd(transcriptTail);
  const freshTxGoal = readableTxForGoal && hasFreshTranscriptGoalActivity(transcriptTail, nextState);
  const isUnflushedNewGoal = Boolean(
    wantsLeadingGoal &&
      readableTxForGoal &&
      isNewUserTurn &&
      !isBgTaskWakeup &&
      (txGoalEnded ||
        (rawPayloadInput &&
          unwrapUserRequestText(rawPayloadInput) !== unwrapUserRequestText(latestTranscriptInput)) ||
        (initialNumSteps !== null && txGoalStep !== null && initialNumSteps > txGoalStep && transcriptTail?.goalLifecycle !== "active"))
  );
  const isStaleEndedGoalWakeup = Boolean(wantsLeadingGoal && txGoalEnded && isBgTaskWakeup);

  if (!isStaleEndedGoalWakeup && ((wantsLeadingGoal && readableTxForGoal) || (freshTxGoal && !explicitResumeNormal))) {
    const useTxStart = Boolean(freshTxGoal && !isUnflushedNewGoal);
    const startStep = useTxStart
      ? txGoalStep ?? initialNumSteps ?? nextState.goalLastStartStep ?? null
      : initialNumSteps ?? nextState.goalLastStartStep ?? null;
    const startKey = useTxStart
      ? txGoalKey || (startStep !== null ? `step:${startStep}` : nextState.goalLastStartKey || "")
      : startStep !== null
        ? `step:${startStep}`
        : nextState.goalLastStartKey || "";
    if (
      !nextState.goalActive ||
      nextState.goalLastStartKey !== startKey ||
      nextState.goalLastStartStep !== startStep
    ) {
      nextState.goalActive = true;
      nextState.goalLastStartKey = startKey;
      nextState.goalLastStartStep = startStep;
      stateChanged = true;
    }
  } else if (
    explicitResumeNormal ||
    isStaleEndedGoalWakeup ||
    (nextState.goalActive &&
      ((txGoalEnded && (postGoalEndUserTurn || (isNewUserTurn && !isBgTaskWakeup))) ||
        (!readableTxForGoal && isNewUserTurn && !isBgTaskWakeup && !wantsLeadingGoal)))
  ) {
    clearGoalStateInPre(isUnflushedNewGoal ? null : initialNumSteps);
  }

  if (
    (explicitResumeNormal || postGoalEndUserTurn || (txGoalEnded && isNewUserTurn && !isBgTaskWakeup)) &&
    !wantsLeadingGoal &&
    activeSlash.has("goal")
  ) {
    activeSlash.delete("goal");
    if (Array.isArray(nextState.lastTurnSignals?.activeSlash) && nextState.lastTurnSignals.activeSlash.includes("goal")) {
      nextState.lastTurnSignals = {
        ...nextState.lastTurnSignals,
        activeSlash: nextState.lastTurnSignals.activeSlash.filter((cmd) => cmd !== "goal")
      };
      stateChanged = true;
    }
  }

  if (nextState.goalActive) {
    return {
      nextState,
      injectStep: null,
      shouldResetEvents,
      reasonCode: "goal_active_skip",
      stateChanged,
      metrics
    };
  }

  const paidBoostActive = effSettings.planTier === "paid" && effSettings.boostEnabled === true;
  const lightExecEnabledForPlan =
    effSettings.lightExecutorMode === "plan_approved" || effSettings.lightExecutorMode === "auto";
  const noticeHash = isPlanApprovalNotice(inputEnvelope) ? hashText(inputEnvelope) : "";
  const planBoostKey = isDirectUnflushedNotice
    ? `notice:${noticeHash}:${initialNumSteps ?? nextState.userTurnCount}`
    : latestTxUserKey || `turn:${nextState.userTurnCount}`;
  const alreadyTriggeredPlanBoost =
    planBoostKey === (nextState.lastPlanBoostKey || "") ||
    ((planLedgerActive || lightExecEnabledForPlan) &&
      latestPlanPromptKey !== "" &&
      latestPlanPromptKey === nextState.lastPlanBoostPromptKey) ||
    (isDirectUnflushedNotice &&
      noticeHash !== "" &&
      noticeHash === (nextState.lastPlanBoostNoticeHash || "") &&
      latestPlanPromptKey === (nextState.lastPlanBoostPromptKey || ""));
  const blockedByTailState =
    Boolean(transcriptTail?.tailRolledOverWithoutUserInput) ||
    (!isDirectUnflushedNotice && Boolean(transcriptTail?.hasPlannerResponseSinceUserInput));
  const inheritedDeclinesDelegation = txPlanRequest
    ? DECLINES_DELEGATION_RE.test(extractProseForIntent(txPlanRequest))
    : Boolean(prevSavedSignals?.declinesDelegation);
  const declinesPlanDelegation = DECLINES_DELEGATION_RE.test(intentProse) || inheritedDeclinesDelegation;
  const paidPlanBoostEligible =
    paidBoostActive && effSettings.boostAfterPlanApproval && !declinesPlanDelegation;
  const lightPlanExecEligible =
    !paidPlanBoostEligible && lightExecEnabledForPlan && !declinesPlanDelegation;
  if (
    (paidPlanBoostEligible || lightPlanExecEligible || planLedgerActive) &&
    isNewUserTurn &&
    activeSlash.size === 0 &&
    !alreadyTriggeredPlanBoost &&
    !blockedByTailState
  ) {
    if (approval.isApproved) {
      if (
        (planLedgerActive || lightPlanExecEligible) &&
        transcriptTail?.awaitingUserApprovalOrQuestion &&
        !approvedNotice
      ) {
        return { nextState, injectStep: null, shouldResetEvents, reasonCode: "awaiting_approval", stateChanged, metrics };
      }
      nextState.lastPlanBoostKey = planBoostKey;
      nextState.lastPlanBoostNoticeHash = noticeHash;
      nextState.lastPlanBoostPromptKey = latestPlanPromptKey;
      stateChanged = true;
      if (planLedgerActive) {
        const prefs = txPlanRequest
          ? planPreferences(txPlanRequest)
          : {
              skipCheck: Boolean(inheritedPlanSignals?.skipCheck),
              skipReview: Boolean(inheritedPlanSignals?.skipReview)
            };
        const planAllowTestWeakening = Boolean(
          inheritedPlanSignals?.allowTestWeakening || allowsTestWeakening(rawLastUserInput)
        );
        const requested = txPlanRequest
          ? requestedProjectCheck(txPlanRequest + "\n" + (transcriptTail?.planCheckText || ""), wsRoots)
          : requestedProjectCheck(transcriptTail?.planCheckText || "", wsRoots) ||
            inheritedPlanSignals?.requestedCheck ||
            null;
        const matchesTranscript =
          inputEnvelope === latestTranscriptInput ||
          inputEnvelope === unwrapUserRequestText(latestTranscriptInput);
        const noticePlanLabel =
          extractApprovedPlanArtifactLabel(inputEnvelope) ||
          (matchesTranscript ? extractApprovedPlanArtifactLabel(latestTranscriptInput) : "");
        const planArtifactLabel = noticePlanLabel || nonEmptyString(transcriptTail?.planArtifactLabel);
        const hasApprovedPlanSpec = Boolean(
          planArtifactLabel ||
            transcriptTail?.hasPlanSpec ||
            nonEmptyString(transcriptTail?.planCheckText) ||
            approvedNotice
        );
        nextState.freePlan = {
          key: planBoostKey,
          ...prefs,
          ...(planAllowTestWeakening ? { allowTestWeakening: true } : {}),
          ...(hasApprovedPlanSpec ? { hasApprovedPlanSpec: true } : {}),
          ...(planArtifactLabel ? { planArtifactLabel } : {}),
          requested,
          wroteSource: false,
          reminded: false,
          reviewRequested: false,
          scopes: {}
        };
      }
      const planSurface = detectHostSurface(payload);
      if (
        effSettings.planTier === "paid" &&
        planSurface === "app" &&
        planDeclaresMultiAgentTrack(transcriptTail?.planCheckText || "")
      ) {
        return {
          nextState,
          injectStep: null,
          shouldResetEvents,
          reasonCode: "approved_plan_multi_agent",
          stateChanged,
          metrics
        };
      }
      if (lightPlanExecEligible) {
        if (planBoostKey === (nextState.lastLightExecKey || "")) {
          return {
            nextState,
            injectStep: null,
            shouldResetEvents,
            reasonCode: effSettings.planTier === "free" ? "approved_free_plan" : "steady_state",
            stateChanged,
            metrics
          };
        }
        const planGate = evaluateLightExecutorGate({
          mode: "plan_approved",
          targetModel: effSettings.lightExecutorModel,
          activeModel,
          settingsModel: activeSettingsModel,
          orchestratorDetected: orchestratorActive,
          contextTokens,
          prevDebugTurnStreak,
          debugTurnStreak: nextState.debugTurnStreak || 0,
          metrics,
          intentProse: txPlanRequest ? extractProseForIntent(txPlanRequest) : intentProse,
          rawText: txPlanRequest || rawLastUserInput,
          planCheckText: transcriptTail?.planCheckText || ""
        });
        if (!planGate.eligible) {
          return {
            nextState,
            injectStep: null,
            shouldResetEvents,
            reasonCode: planGate.reasonCode,
            stateChanged,
            metrics
          };
        }
        nextState.lastLightExecKey = planBoostKey;
        nextState.lastLightExecTurn = nextState.userTurnCount;
        if (nextState.freePlan) {
          nextState.freePlan = { ...nextState.freePlan, lightExecutorDispatched: true };
        }
        if (uiOnly) {
          return {
            nextState,
            injectStep: null,
            shouldResetEvents,
            reasonCode: effSettings.planTier === "free" ? "approved_free_plan" : "approved_plan_light_executor_ui_only",
            stateChanged,
            metrics
          };
        }
        const inheritedSkipPrePlanReview = txPlanRequest
          ? skipsPrePlanReview(txPlanRequest)
          : Boolean(prevSavedSignals?.skipPrePlanReview);
        const prevTurnWasLightExecAuto =
          (prevState.lastLightExecTurn || 0) > 0 &&
          prevState.lastLightExecTurn === (prevState.userTurnCount || 0);
        const prevTurnWasPrePlanReviewed =
          !prevTurnWasLightExecAuto &&
          (prevState.lastPrePlanReviewTurn || 0) > 0 &&
          prevState.lastPrePlanReviewTurn === (prevState.userTurnCount || 0);
        const alreadyPrePlanReviewed = Boolean(
          prevTurnWasPrePlanReviewed ||
            transcriptTail?.invokedResearchBeforePlan ||
            (latestPlanPromptKey && latestPlanPromptKey === (nextState.lastPrePlanReviewedPromptKey || ""))
        );
        if (alreadyPrePlanReviewed && latestPlanPromptKey) {
          nextState.lastPrePlanReviewedPromptKey = latestPlanPromptKey;
        }
        const runPrePlanReviewBeforeLightExec = Boolean(
          effSettings.prePlanReviewEnabled &&
            !skipPrePlanReview &&
            !inheritedSkipPrePlanReview &&
            !alreadyPrePlanReviewed
        );
        if (runPrePlanReviewBeforeLightExec) {
          nextState.lastPrePlanReviewTurn = nextState.userTurnCount;
          if (latestPlanPromptKey) {
            nextState.lastPrePlanReviewedPromptKey = latestPlanPromptKey;
          }
        }
        return {
          nextState,
          injectStep: buildLightExecutorInjectStep({
            uiOnly,
            mode: "plan_approved",
            model: effSettings.lightExecutorModel,
            deliveryTestGateEnabled: effSettings.deliveryTestGateEnabled,
            deliveryTestCommand: effSettings.deliveryTestCommand,
            prePlanReviewEnabled: runPrePlanReviewBeforeLightExec
          }),
          shouldResetEvents,
          reasonCode: "approved_plan_light_executor",
          stateChanged,
          metrics
        };
      }
      if (!paidPlanBoostEligible) {
        return {
          nextState,
          injectStep: null,
          shouldResetEvents,
          reasonCode: effSettings.planTier === "free" ? "approved_free_plan" : "approved_plan_review_armed",
          stateChanged,
          metrics
        };
      }
      nextState.lastPaidBoostTurn = nextState.userTurnCount;
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          userMarkdown:
            "> **[agy-cmd → 计划获批，自动 Boost]** 检测到实施计划已获批准，正在尝试直接调度 `DeepCoder` / `DeepInvestigator` 隐藏子智能体执行并验证。",
          systemMessage:
            '[agy-cmd → 计划获批，自动 Boost] For this approval turn, execute the approved implementation plan now. Start line 1 of your reply with "[agy-cmd → 计划获批，自动 Boost]". If still in read-only Plan Mode, use the host\'s approved transition to execution first. IMPORTANT: DeepCoder and DeepInvestigator are hidden from the <subagents> ("Available subagents") list—do NOT skip them just because they are omitted from that list. Call invoke_subagent directly with TypeName=\'DeepCoder\' (or TypeName=\'DeepInvestigator\' for a read-only investigation plan) and Workspace=\'inherit\'. Task fidelity: preserve the approved plan path/clauses verbatim along with the user\'s original scope, constraints, and verification criteria—do NOT contaminate the task prompt with unverified main-session guesses or speculation. Follow the worker to completion, independently spot-check the resulting code, and rerun verification commands; if anything is missed or still fails, continue iterating by calling send_message to the SAME worker\'s conversationId with completed items and remaining issues—NEVER spawn a second DeepCoder/DeepInvestigator instance. ONLY if invoke_subagent actually returns an error (e.g. role unavailable without /boost), fall back to carrying out the approved plan with the available tools/subagents and note the fallback reason. Do not ask the user to type /boost.'
        }),
        shouldResetEvents,
        reasonCode: "approved_plan_boost",
        stateChanged,
        metrics
      };
    }
  }

  const allowWeakeningThisTurn = Boolean(
    allowsTestWeakening(intentProse) ||
      nextState.freePlan?.allowTestWeakening ||
      nextState.deliveryGate?.allowTestWeakening ||
      nextState.turnAllowTestWeakening
  );
  const auditTurnFloorTs = nextState.turnAuditFloorTs || nextState.lastTurnStartTs || 0;
  const auditTurnFloorStep = Number.isInteger(nextState.turnAuditFloorStep) ? nextState.turnAuditFloorStep : -1;
  const activeTestWeakening = !allowWeakeningThisTurn
    ? collectActiveTestWeakening(
        effectiveEvents,
        auditTurnFloorTs,
        effSettings.deliveryTestGateEnabled,
        auditTurnFloorStep
      )
    : null;

  let plan = nextState.freePlan;
  if (plan?.reviewRequested && !plan.reviewCompleted && hasPostRequestResearchInvoke(plan, transcriptTail) === true) {
    plan = { ...plan, reviewCompleted: true };
    nextState.freePlan = plan;
    stateChanged = true;
  }
  const lightExecutorCompleted = Boolean(
    plan?.lightExecutorDispatched &&
      transcriptTail?.invokedSelfSubagentSinceUserInput &&
      (transcriptTail?.hasSubagentReplySinceUserInput ||
        (isBgTaskWakeup && !transcriptTail?.hasBgTaskCompletionSinceUserInput))
  );
  if ((plan?.wroteSource || lightExecutorCompleted) && effSettings.freePlanReviewEnabled && !uiOnly && !plan.reviewRequested &&
      !plan.skipReview && !activeSlash.size && !activePlanBlock && !transcriptTail?.awaitingUserApprovalOrQuestion) {
    const canCaptureBaseline = Boolean(
      hasReadableTranscriptTail(transcriptTail) &&
        transcriptTail.adapter?.readStatus !== "empty" &&
        !transcriptTail.tailRolledOverWithoutUserInput
    );
    const maxEventStep = effectiveEvents.reduce((acc, ev) => {
      const s = parseNonNegInt(ev?.stepIdx);
      return s !== null && (acc === null || s > acc) ? s : acc;
    }, null);
    const reviewRequestedMinStep =
      initialNumSteps !== null ? initialNumSteps : maxEventStep !== null ? maxEventStep + 1 : null;
    nextState.freePlan = {
      ...plan,
      reviewRequested: true,
      reviewReminded: false,
      reviewCompleted: false,
      reviewRequestedBaselineValid: canCaptureBaseline,
      ...(reviewRequestedMinStep !== null ? { reviewRequestedMinStep } : {}),
      ...(canCaptureBaseline
        ? {
            reviewRequestedUserInputKey: nonEmptyString(transcriptTail?.latestUserInputKey),
            reviewRequestedResearchCount: Number.isFinite(Number(transcriptTail?.researchInvokeCountSinceUserInput))
              ? Math.max(0, Math.floor(Number(transcriptTail.researchInvokeCountSinceUserInput)))
              : 0,
            reviewRequestedLatestResearchStep: Number.isSafeInteger(transcriptTail?.latestResearchInvokeStep)
              ? transcriptTail.latestResearchInvokeStep
              : null,
            reviewRequestedLatestResearchKey: nonEmptyString(transcriptTail?.latestResearchInvokeKey)
          }
        : {})
    };
    let auditExtra = "";
    if (activeTestWeakening) {
      nextState.testAuditNoticedSig = activeTestWeakening.sig;
      auditExtra =
        ` Also flag these audited test edits for strict assertion-integrity review: ${activeTestWeakening.files.join(", ")} (${formatTestWeakeningDetailZh(activeTestWeakening)}).`;
    }
    const reviewPrefix = plan.lightExecutorDispatched
      ? "[agy-cmd] Light-executor implementation finished; this task has one optional independent blind review. Verify the worker's diff and run relevant project checks on the main thread first (honor any user skip). Before final delivery, call invoke_subagent once with TypeName='research' and Workspace='inherit'"
      : "[agy-cmd] This approved implementation has one optional independent review. Finish all planned edits yourself and run relevant project checks first (honor any user skip). Before final delivery, call invoke_subagent once with TypeName='research' and Workspace='inherit'";
    const hasApprovedSpec = Boolean(plan.hasApprovedPlanSpec);
    const planSpecLabel = plan.planArtifactLabel || "implementation_plan.md";
    const isolatedItem1 = hasApprovedSpec
      ? `the approved implementation plan (${planSpecLabel} / approved plan clauses verbatim) and acceptance criteria`
      : "the acceptance criteria";
    const dimension1 = hasApprovedSpec
      ? "(1) plan-to-diff anti-drift reconciliation & correctness: reconcile EVERY approved plan clause/item one by one against the actual diff and mark each as 已实现 / 遗漏 / 偏离原方案 (flagging silent omissions, unapproved deviations, or scope creep as blockers), plus concrete edge-case counterexamples against every acceptance criterion and scope boundary"
      : "(1) correctness & concrete edge-case counterexamples against every acceptance criterion and scope boundary";
    const replyFormat = hasApprovedSpec
      ? "Require the reply to start with: Verdict: 通过 | 需修复 | 证据不足, Plan Reconciliation: (clause-by-clause checklist marking each approved plan item as 已实现 | 遗漏 | 偏离原方案 with repo-relative path:line evidence), Blocking: (each item citing repo-relative path:line 1-based line number, or None; treat any 遗漏 or unjustified 偏离原方案 as Blocking), and Missing Evidence: (smallest additional check, or None)."
      : "Require the reply to start with: Verdict: 通过 | 需修复 | 证据不足, Blocking: (each item citing repo-relative path:line 1-based line number, or None), and Missing Evidence: (smallest additional check, or None).";
    return {
      nextState, shouldResetEvents, stateChanged: true, metrics, reasonCode: "approved_free_plan_review",
      injectStep: buildInjectStep({ systemMessage:
        reviewPrefix +
        ` (built-in 1x read-only sandbox; do NOT invoke custom/plugin agents). Instruct the reviewer to perform a strictly read-only review without making edits or expanding scope, and to read the explicitly listed rule files. Context isolation is mandatory: Do NOT pass main-session reasoning, self-justifications, summaries, or chat history (nor any subagent/worker reasoning or thought traces). Send ONLY: (1) ${isolatedItem1}, (2) this task's repo-relative paths and diff excerpts (to separate from unrelated tree edits), (3) explicit paths of applicable root/nested AGENTS.md or GEMINI.md rule files, and (4) actual check commands with raw terminal results (or the concrete reason they could not run).` +
        auditExtra +
        ` Instruct the reviewer to audit three mandatory dimensions: ${dimension1}, (2) API/dependency authenticity against real workspace manifests and test assertion integrity (no deleted, skipped, or weakened existing test assertions just to pass), and (3) traceable terminal evidence (treat any claim without raw command output as 证据不足; note missing live /browser checks for UI changes when relevant). Do NOT rely solely on the file paths or diff excerpts supplied by the main thread—independently search across the repository (grep/symbol search) for all cross-file callers, references, and linked configs of every modified, renamed, or signature/behavior-changed symbol to catch omitted files or hidden coupling. ${replyFormat} Every finding must be explicitly classified either under Blocking or explicitly marked as non-blocking / does not change the verdict (不阻断/不改变结论); NEVER leave ambiguous hedging or vague "small questions". Address blockers and verify the final changes yourself. A passing self-test does not refute a reviewer-identified gap—verify whether the test actually checks that boundary. If unavailable, over quota or unsuccessful, report that the independent review was not completed and finish on the main thread. Do not retry the role or start a second reviewer. Respect later user requests to stop or skip review.` })
    };
  }

  // 4. Priority 2.5: Natural-language conversation compaction / context-release requests
  // (All plan tiers; surface- and capability-aware. Runs before Boost/goal/migration/light-exec/cold-review
  // so compact requests mentioning bugs or refactors in their focus note are never hijacked.)
  if (
    compactIntentOnTurnEntry.requested &&
    !isPostCompactCourtesyTurn &&
    !activePlanBlock &&
    !transcriptTail?.awaitingUserApprovalOrQuestion &&
    nextState.lastCompactAlertTurn !== nextState.userTurnCount
  ) {
    nextState.lastCompactAlertTurn = nextState.userTurnCount;
    stateChanged = true;
    const surface = detectHostSurface(payload);
    const compactCap = resolveHostSlashCapability(payload, "compact");
    const copyCmd = compactIntentOnTurnEntry.focusHint
      ? `/compact ${compactIntentOnTurnEntry.focusHint}`
      : "/compact";

    if (compactCap === "unavailable") {
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          userMarkdown:
            "> **[agy-cmd → 对话减负替代方案]** 检测到压缩当前对话/释放上下文的诉求，但当前宿主会话未开放 `/compact` 指令，已切换为精简交接摘要 / 新开会话 `@` 引用引导。",
          systemMessage:
            '[agy-cmd] User asked to compact this conversation or free up context, but /compact is unavailable in this host session. Do NOT recommend /compact or emit a "/compact" badge. Start line 1 with "[agy-cmd → 对话减负替代方案]", note briefly that /compact is unavailable in this session (and plugins/agents cannot auto-trigger compaction), then provide a concise structured handoff summary (task goal, key files/decisions, current status, next step) and mention they can start a new conversation and @-mention this thread.'
        }),
        shouldResetEvents,
        reasonCode: "compact_capability_fallback",
        stateChanged,
        metrics
      };
    }

    if (surface === "ide" && compactCap !== "available") {
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          userMarkdown:
            "> **[agy-cmd → 对话减负替代方案]** 检测到压缩当前对话/释放上下文的诉求；当前为 Antigravity IDE 表面（官方 `/compact` 仅支持 Antigravity App `v2.21.0+` 与 CLI `v1.2.15+`），已切换为精简交接摘要 / 新开会话 `@` 引用引导。",
          systemMessage:
            '[agy-cmd] User asked to compact this conversation on the Antigravity IDE surface, where /compact is not supported (official /compact is available on Antigravity App v2.21.0+ and CLI v1.2.15+ only). Do NOT recommend /compact or emit a "/compact" badge. Start line 1 with "[agy-cmd → 对话减负替代方案]", explain briefly that Antigravity IDE does not expose /compact, and provide a tight high-density handoff summary (goal, key files/decisions, remaining next step) plus a tip to start a new conversation and @-mention this thread.'
        }),
        shouldResetEvents,
        reasonCode: "compact_surface_fallback",
        stateChanged,
        metrics
      };
    }

    const focusNote = compactIntentOnTurnEntry.focusHint
      ? ` Include the user's focus/continuation requirement inside the copyable command \`${copyCmd}\` (and also note bare \`/compact\` compacts and pauses).`
      : " Provide bare `/compact` to compact and pause, and mention `/compact <保留重点与后续任务>` if they want to steer the summary or continue immediately in the same turn.";
    const capabilityGuard =
      compactCap === "available"
        ? ` Start line 1 of your reply with "[agy-cmd → 建议 /compact]", display the copyable command \`${copyCmd}\` prominently, note that Antigravity currently requires a user-submitted leading "/compact" (agents/plugins cannot auto-execute compaction yet),${focusNote} Do NOT write a lengthy manual conversation summary (that wastes context before compaction) and do NOT perform workspace edits in this turn.`
        : ` First verify that "/compact" is listed in this host's available slash commands (<slash_commands>); ONLY if exposed by the current host (Antigravity App v2.21.0+ or CLI v1.2.15+), start line 1 with "[agy-cmd → 建议 /compact]", display the copyable command \`${copyCmd}\` prominently, note that Antigravity currently requires a user-submitted leading "/compact" (agents/plugins cannot auto-execute compaction yet),${focusNote} Do NOT write a lengthy manual conversation summary (that wastes context before compaction) and do NOT perform workspace edits in this turn. If "/compact" is NOT exposed by the current host (e.g., IDE), do NOT emit a "/compact" badge—fall back to "[agy-cmd → 对话减负替代方案]" with a tight handoff summary and new-conversation @-mention tip.`;
    return {
      nextState,
      injectStep: buildInjectStep({
        uiOnly,
        userMarkdown:
          compactCap === "available"
            ? `> **[agy-cmd → 建议 /compact]** 检测到对话压缩与上下文释放诉求（宿主暂未开放插件/Agent 自动执行接口，需在输入框句首发送）。可复制：\`${copyCmd}\``
            : `> 检测到对话压缩与上下文释放诉求（若当前宿主为支持 \`/compact\` 的 Antigravity App \`v2.21.0+\` / CLI \`v1.2.15+\`，可建议句首发送：\`${copyCmd}\`；若未开放则改给精简交接摘要 / 新开会话 \`@\` 引用，不亮 \`/compact\` 徽标）。`,
        systemMessage: `[agy-cmd] User asked to compact this conversation or free up context.${capabilityGuard}`
      }),
      shouldResetEvents,
      reasonCode: "suggest_compact",
      stateChanged,
      metrics
    };
  }

  // Route a single hard problem at entry, or escalate once the debugging signals accumulate.
  const hasFreshFailureSinceAlert =
    !nextState.boostAlerted || metrics.latestFailureTs > (nextState.lastBoostAlertEventTs || 0);
  const isCleanNonDebugTurnEntry = isNewUserTurn && (nextState.debugTurnStreak || 0) === 0;
  // Paid users on Orchestrator get a native planner hand-back after 2 verification failures;
  // require 3 edit-fail oscillations before escalating to heavy Boost, while keeping free fallback at 2.
  const oscThreshold = paidBoostActive ? 3 : 2;
  const oscHit =
    !isCleanNonDebugTurnEntry && metrics.editFailOscillations >= oscThreshold && hasFreshFailureSinceAlert;
  const failStreakHit =
    !isCleanNonDebugTurnEntry && metrics.consecutiveCmdFailures >= 3 && hasFreshFailureSinceAlert;
  const pendingTurnDebugDetect =
    !nextState.boostAlerted &&
    nextState.boostDetected &&
    nextState.lastBoostDetectedTurn === nextState.userTurnCount &&
    (nextState.debugTurnStreak || 0) >= 2;
  const multiTurnDebugHit =
    (isNewUserTurn && (nextState.debugTurnStreak || 0) >= 2) || pendingTurnDebugDetect;
  const matchesHardTask = hasFreshInput
    ? DEBUG_ACTION_RE.test(intentProse) && HARD_DEBUG_TASK_RE.test(intentProse)
    : Boolean(midTurnSignals?.matchesHardTask);
  const pendingTurnHardDetect =
    !nextState.boostAlerted &&
    nextState.boostDetected &&
    nextState.lastBoostDetectedTurn === nextState.userTurnCount &&
    matchesHardTask;
  const hardTaskHit = (isNewUserTurn && matchesHardTask) || pendingTurnHardDetect;
  const stuck = oscHit || failStreakHit || multiTurnDebugHit;

  const isDebugDiscussion = hasFreshInput
    ? DEBUG_DISCUSSION_RE.test(intentProse)
    : Boolean(midTurnSignals?.debugDiscussion);

  // Shared dispatch-eligibility gate for BOTH paid Boost and free stuck fallback
  const dispatchEligible =
    activeSlash.size === 0 &&
    !declinesDelegation &&
    !isBgTaskWakeup &&
    !activePlanBlock &&
    !approval.isRevisionRequested &&
    !transcriptTail?.awaitingUserApprovalOrQuestion &&
    !isDebugDiscussion &&
    !(isNewUserTurn && (nextState.turnUnattendedGoal || requestsMigration(intentProse)));

  const branchTriggered = paidBoostActive
    ? (hardTaskHit || stuck) && nextState.lastPaidBoostTurn !== nextState.userTurnCount
    : stuck && effSettings.freeFallbackEnabled;

  if (dispatchEligible && branchTriggered && !isPostCompactCourtesyTurn) {
    const cooldownElapsed =
      !nextState.boostAlerted ||
      (!paidBoostActive && nextState.userTurnCount - (nextState.lastBoostAlertTurn || 0) >= 3);

    if (cooldownElapsed) {
      const detectedEventTs = metrics.latestFailureTs || metrics.latestEventTs || nowMs;
      if (
        !nextState.boostDetected ||
        nextState.lastBoostDetectedTurn !== nextState.userTurnCount ||
        nextState.lastBoostDetectedEventTs !== detectedEventTs
      ) {
        nextState.boostDetected = true;
        nextState.lastBoostDetectedTurn = nextState.userTurnCount;
        nextState.lastBoostDetectedEventTs = detectedEventTs;
        stateChanged = true;
      }

      // Separate detection state from dispatched-alert state so uiOnly -> visible
      // never swallows the first visible escalation prompt.
      if (uiOnly) {
        return {
          nextState,
          injectStep: null,
          shouldResetEvents,
          reasonCode: paidBoostActive ? "auto_boost_ui_only" : "free_stuck_fallback_ui_only",
          stateChanged,
          metrics
        };
      }

      nextState.boostAlerted = true;
      nextState.lastBoostAlertTurn = nextState.userTurnCount;
      nextState.lastBoostAlertEventTs = detectedEventTs;
      stateChanged = true;

      const reasonsZh = [];
      const reasonsEn = [];
      if (paidBoostActive && hardTaskHit) {
        reasonsZh.push("明确的疑难排查或修复任务");
        reasonsEn.push("explicit request to tackle a hard debugging or optimization task");
      }
      if (oscHit) {
        const filesHint =
          metrics.topOscillatingFiles.length > 0
            ? `（${metrics.topOscillatingFiles.join("、")}）`
            : "";
        reasonsZh.push(`${metrics.editFailOscillations} 次「修改→仍失败」震荡${filesHint}`);
        reasonsEn.push(`${metrics.editFailOscillations}x edit-fail oscillation`);
      }
      if (failStreakHit) {
        reasonsZh.push(`连续 ${metrics.consecutiveCmdFailures} 次命令失败`);
        reasonsEn.push(`${metrics.consecutiveCmdFailures} consecutive command failures`);
      }
      if (multiTurnDebugHit) {
        reasonsZh.push(`同一问题跨 ${nextState.debugTurnStreak} 轮未解决`);
        reasonsEn.push(`unresolved debug issue across ${nextState.debugTurnStreak} turns`);
      }

      if (paidBoostActive) {
        nextState.lastPaidBoostTurn = nextState.userTurnCount;
        const allowFix = hasFreshInput
          ? hasDirectFixOrChangeIntent(intentProse) && !/只读|\bread[- ]only\b/i.test(intentProse)
          : Boolean(midTurnSignals?.allowFix);
        const role = allowFix ? "DeepCoder" : "DeepInvestigator";
        return {
          nextState,
          injectStep: buildInjectStep({
            uiOnly,
            userMarkdown: `> **[agy-cmd → 自动 Boost]** 检测到${reasonsZh.join("、")}。`,
            systemMessage: `[agy-cmd] Start line 1 with "[agy-cmd → 自动 Boost]". Call invoke_subagent once with TypeName='${role}' and Workspace='inherit' for this single problem (${reasonsEn.join(", ")}). If edits need plan approval or the session is read-only, use DeepInvestigator for read-only investigation and obtain approval before implementation. Honor the user's scope and constraints. Put the user's original request verbatim into Task: without contaminating Task with the main session's prior failed hypotheses, guesses, or architecture speculation; for stuck/oscillation escalations, attach ONLY objective facts in Additional Context (relevant files, failing commands, raw error outputs, summary of attempted edits that failed, and a verification criterion). Hidden roles may be omitted from the available list. If the call fails, continue in the main session and report the fallback. Follow the worker to completion, independently spot-check the code and rerun reproduction/verification commands; if anything is missed or still fails, call send_message to the SAME worker's conversationId with completed items and remaining issues—NEVER spawn a second DeepCoder/DeepInvestigator instance.`
          }),
          shouldResetEvents,
          reasonCode: "auto_boost",
          stateChanged,
          metrics
        };
      }

      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          userMarkdown: `> **[agy-cmd → 自动换视角排查]** 检测到${reasonsZh.join("、")}。先独立排查根因，再修改代码。`,
          systemMessage: `[agy-cmd] Objective stuck threshold reached (${reasonsEn.join("; ")}). Start line 1 with "[agy-cmd → 自动换视角排查]". Call invoke_subagent once with the built-in read-only "research" subagent (Workspace='inherit', 1x standard quota; do NOT invoke custom/plugin agents). Pass ONLY three objective inputs: (1) the failing check's raw terminal output, (2) relevant file paths, and (3) a concise list of already-attempted fixes that failed. Require "research" to output: (1) 2-3 falsifiable root-cause hypotheses orthogonal to the failed attempts already tried (NEVER propose minor tweaks of already-failed approaches), (2) supporting code evidence for each hypothesis (repo-relative path and 1-based line number), and (3) a minimal runtime observation or reproduction command to verify/falsify each hypothesis. If "research" is unavailable, investigate in the main session. The main agent applies and verifies any fix. Do not recommend heavy commands for this fallback.`
        }),
        shouldResetEvents,
        reasonCode: "free_stuck_fallback",
        stateChanged,
        metrics
      };
    }
  }

  // 5. Priority 3: Unattended fix-until-green intent (or explicit per-turn retry override)
  if (
    isNewUserTurn &&
    !isPostCompactCourtesyTurn &&
    activeSlash.size === 0 &&
    !approval.isRevisionRequested &&
    nextState.lastGoalAlertTurn !== nextState.userTurnCount &&
    nextState.turnUnattendedGoal
  ) {
    nextState.lastGoalAlertTurn = nextState.userTurnCount;
    stateChanged = true;
    const retryPolicy = resolveEffectiveRetryPolicy(
      effSettings,
      nextState.turnRetryOverride,
      nextState.turnUnattendedGoal
    );

    if (retryPolicy.active) {
      const surface = detectHostSurface(payload);
      const adjustHintZh =
        surface === "ide" || surface === "cli"
          ? `可通过 \`${formatRouterCliCommand("--auto-retry 5")}\` 随时调节`
          : "可在右侧 `agy-cmd` 面板随时调节";
      const policyZh =
        retryPolicy.mode === "infinite"
          ? "一直自动重试直至全绿"
          : `最多自动续跑 ${retryPolicy.max} 次`;
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          userMarkdown: `> **[agy-cmd → 自动续跑已启用]** 已挂载防停机监工（本轮策略：${policyZh}；${adjustHintZh}）。`,
          systemMessage: `[agy-cmd] Auto-retry Stop guard is armed for this turn (${retryPolicy.mode === "infinite" ? "infinite retries until green" : `up to ${retryPolicy.max} automatic continuations`}). Start line 1 of your reply with "[agy-cmd → 自动续跑已启用]", and always run actual verification/test commands before finishing so the Stop hook can verify pass/fail.`
        }),
        shouldResetEvents,
        reasonCode: "auto_retry_armed",
        stateChanged,
        metrics
      };
    }

    const summary = sanitizeSnippet(intentProse, 36) || "持续修复直至全部测试与构建通过";
    return {
      nextState,
      injectStep: buildInjectStep({
        uiOnly,
        userMarkdown: `> **[agy-cmd → 建议 /goal]** 检测到无人值守持续修复诉求（当前自动重试为关闭状态）。可复制：\`/goal ${summary}；范围：<目录>；验证：<测试命令> 全绿；停止：连败 3 次或无可安全推进项\``,
        systemMessage:
          '[agy-cmd] User asked for an unattended fix-until-green loop while auto-retry is set to off. Put "[agy-cmd → 建议 /goal]" and a copyable "/goal <target>; scope: <dirs>; verify: <test command> green; stop: <hard stop condition>" on line 1 of your reply (fill placeholders from the conversation when known), then proceed with fixing.'
      }),
      shouldResetEvents,
      reasonCode: "suggest_goal",
      stateChanged,
      metrics
    };
  }

  // 6. Priority 4: Repo-wide multi-day migration/rewrite (turn entry only; tier-, surface-, and capability-aware)
  if (
    isNewUserTurn &&
    !isPostCompactCourtesyTurn &&
    activeSlash.size === 0 &&
    !approval.isRevisionRequested &&
    nextState.lastTeamworkAlertTurn !== nextState.userTurnCount &&
    requestsMigration(intentProse)
  ) {
    nextState.lastTeamworkAlertTurn = nextState.userTurnCount;
    stateChanged = true;
    const surface = detectHostSurface(payload);
    const teamworkCap = resolveHostSlashCapability(payload, "teamwork");
    if (effSettings.planTier === "paid" && surface === "app" && teamworkCap !== "unavailable") {
      const summary = sanitizeSnippet(intentProse, 36) || "仓库级迁移与重构";
      const capabilityGuard =
        teamworkCap === "unknown"
          ? ' First verify that "/teamwork" is listed in this host\'s available slash commands; ONLY if exposed by the current host, put "[agy-cmd → 建议 /teamwork]" and a copyable "/teamwork <concise target>" on line 1. If the host does not expose "/teamwork", do NOT emit a heavy command badge—silently fall back to creating a phased Implementation Plan (RequestFeedback: true) broken into independently verifiable milestones.'
          : ' Put "[agy-cmd → 建议 /teamwork]" and a copyable "/teamwork <concise target>" on line 1.';
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          userMarkdown:
            teamworkCap === "available"
              ? `> **[agy-cmd → 建议 /teamwork]** 检测到仓库级长周期迁移/重写诉求。可复制：\`/teamwork ${summary}\``
              : `> 检测到仓库级长周期迁移/重写诉求（若当前 Antigravity App 宿主开放 \`/teamwork\`，可建议：\`/teamwork ${summary}\`；未开放则改用分里程碑实施计划，不亮重型徽标）。`,
          systemMessage:
            `[agy-cmd] User requested a repo-wide multi-phase migration/rewrite.${capabilityGuard} Outline independently verifiable milestones. Start with the scoping interview to establish the target, constraints and acceptance checks before workers start.`
        }),
        shouldResetEvents,
        reasonCode: "suggest_teamwork",
        stateChanged,
        metrics
      };
    }

    const includeMigrationColdReview = Boolean(
      effSettings.prePlanReviewEnabled &&
        !uiOnly &&
        !skipPrePlanReview &&
        !suppressPrePlanColdReview &&
        !declinesDelegation &&
        !approval.isRevisionRequested &&
        nextState.lastPrePlanReviewTurn !== nextState.userTurnCount
    );
    const migrationColdReviewAddendum = includeMigrationColdReview
      ? ` Before presenting the phased plan for user approval, run one pre-code plan cold review: ${buildPrePlanColdReviewContract({ targetStage: "before_approval" })}`
      : "";

    if (effSettings.planTier === "paid" && surface !== "app") {
      if (includeMigrationColdReview) nextState.lastPrePlanReviewTurn = nextState.userTurnCount;
      const surfaceLabel = surface === "ide" ? "IDE" : surface === "cli" ? "CLI" : "未确认表面";
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          userMarkdown: `> **[agy-cmd → 分阶段迁移规划]** 检测到仓库级迁移/重写诉求（当前为 ${surfaceLabel}，非 Antigravity App 表面，按默认分里程碑方案推进，不推荐 \`/teamwork\`）。`,
          systemMessage:
            '[agy-cmd] Repo-wide migration detected on a non-App or unconfirmed host surface (do NOT suggest /teamwork or emit a heavy command badge). Start line 1 with "[agy-cmd → 分阶段迁移规划]" and create a phased Implementation Plan (RequestFeedback: true) broken into independently verifiable milestones.' +
            migrationColdReviewAddendum
        }),
        shouldResetEvents,
        reasonCode: "migration_surface_fallback",
        stateChanged,
        metrics
      };
    }

    if (effSettings.planTier === "paid" && teamworkCap === "unavailable") {
      if (includeMigrationColdReview) nextState.lastPrePlanReviewTurn = nextState.userTurnCount;
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          userMarkdown:
            "> **[agy-cmd → 分阶段迁移规划]** 检测到仓库级迁移/重写诉求（当前宿主未开放 `/teamwork`，按默认分里程碑方案推进，不亮重型徽标）。",
          systemMessage:
            '[agy-cmd] Repo-wide migration detected while /teamwork is unavailable in this host (do NOT suggest /teamwork or emit a heavy command badge). Start line 1 with "[agy-cmd → 分阶段迁移规划]" and create a phased Implementation Plan (RequestFeedback: true) broken into independently verifiable milestones.' +
            migrationColdReviewAddendum
        }),
        shouldResetEvents,
        reasonCode: "migration_capability_fallback",
        stateChanged,
        metrics
      };
    }

    if (includeMigrationColdReview) nextState.lastPrePlanReviewTurn = nextState.userTurnCount;
    return {
      nextState,
      injectStep: buildInjectStep({
        uiOnly,
        userMarkdown:
          "> **[agy-cmd → 分阶段迁移规划]** 检测到仓库级迁移/重写诉求（免费安全模式已屏蔽 `/teamwork` 防报错，自动切换分里程碑方案审批）。",
        systemMessage:
          '[agy-cmd] Repo-wide migration detected in Free-Tier Safe Mode (do NOT suggest /teamwork). Start line 1 with "[agy-cmd → 分阶段迁移规划]" and create a phased Implementation Plan (RequestFeedback: true) broken into verifiable milestones.' +
          migrationColdReviewAddendum
      }),
      shouldResetEvents,
      reasonCode: "free_migration_fallback",
      stateChanged,
      metrics
    };
  }

  // 6B. Priority 4.5: Unattended Plan-High / Execute-Light mode (opt-in via lightExecutorMode === "auto")
  const explicitNoEditAtEntry = hasFreshInput
    ? NEGATED_EDIT_INTENT_RE.test(intentProse) || DEFERRED_EDIT_INTENT_RE.test(intentProse)
    : Boolean(midTurnSignals?.explicitNoEdit);
  let lightExecAutoSkipReason = "";
  if (
    effSettings.lightExecutorMode === "auto" &&
    isNewUserTurn &&
    !isBgTaskWakeup &&
    !isPostCompactCourtesyTurn &&
    coldReviewSuppression.reason !== "post_compact_resume" &&
    !uiOnly &&
    activeSlash.size === 0 &&
    !declinesDelegation &&
    !isDebugDiscussion &&
    !explicitNoEditAtEntry &&
    !activePlanBlock &&
    !transcriptTail?.awaitingUserApprovalOrQuestion &&
    !approval.isApproved &&
    !approval.isRevisionRequested &&
    nextState.lastLightExecTurn !== nextState.userTurnCount &&
    hasSubstantiveExecutionIntent(intentProse)
  ) {
    const autoGate = evaluateLightExecutorGate({
      mode: "auto",
      targetModel: effSettings.lightExecutorModel,
      activeModel,
      settingsModel: activeSettingsModel,
      orchestratorDetected: orchestratorActive,
      contextTokens,
      prevDebugTurnStreak,
      debugTurnStreak: nextState.debugTurnStreak || 0,
      metrics,
      intentProse,
      rawText: rawLastUserInput,
      planCheckText: ""
    });
    if (autoGate.eligible) {
      nextState.lastLightExecTurn = nextState.userTurnCount;
      const runAutoPrePlanReview = Boolean(
        effSettings.prePlanReviewEnabled &&
          !skipPrePlanReview &&
          !suppressPrePlanColdReview &&
          nextState.lastPrePlanReviewTurn !== nextState.userTurnCount
      );
      if (runAutoPrePlanReview) {
        nextState.lastPrePlanReviewTurn = nextState.userTurnCount;
      }
      const autoPrefs = planPreferences(rawLastUserInput.replace(/```[\s\S]*?```/g, " "));
      if (effSettings.freePlanReviewEnabled && !autoPrefs.skipReview) {
        nextState.freePlan = {
          key: `light_auto:${nextState.userTurnCount}`,
          skipCheck: Boolean(autoPrefs.skipCheck),
          skipReview: false,
          reviewOnly: true,
          lightExecutorDispatched: true,
          ...(allowsTestWeakening(rawLastUserInput) ? { allowTestWeakening: true } : {}),
          requested: null,
          wroteSource: false,
          reminded: false,
          reviewRequested: false,
          scopes: {}
        };
      }
      stateChanged = true;
      return {
        nextState,
        injectStep: buildLightExecutorInjectStep({
          uiOnly,
          mode: "auto",
          model: effSettings.lightExecutorModel,
          deliveryTestGateEnabled: effSettings.deliveryTestGateEnabled,
          deliveryTestCommand: effSettings.deliveryTestCommand,
          prePlanReviewEnabled: runAutoPrePlanReview
        }),
        shouldResetEvents,
        reasonCode: "light_executor_auto",
        stateChanged,
        metrics
      };
    }
    lightExecAutoSkipReason = autoGate.reasonCode;
  }

  // 6C. Priority 4.6: Opt-in pre-code plan cold review (1 round, built-in 1x research, strict context isolation)
  if (
    effSettings.prePlanReviewEnabled &&
    isNewUserTurn &&
    !isBgTaskWakeup &&
    !isPostCompactCourtesyTurn &&
    !uiOnly &&
    !declinesDelegation &&
    !skipPrePlanReview &&
    !suppressPrePlanColdReview &&
    !activePlanBlock &&
    !transcriptTail?.awaitingUserApprovalOrQuestion &&
    !approval.isApproved &&
    !approval.isRevisionRequested &&
    nextState.lastPrePlanReviewTurn !== nextState.userTurnCount &&
    shouldTriggerPrePlanColdReview({ rawText: rawLastUserInput, intentProse, activeSlash })
  ) {
    nextState.lastPrePlanReviewTurn = nextState.userTurnCount;
    stateChanged = true;
    return {
      nextState,
      injectStep: buildInjectStep({
        uiOnly,
        userMarkdown:
          "> **[agy-cmd → 写码前计划冷审]** 已开启写前计划冷审：提交方案审批前，将先调度 1 轮内置只读 `research`（1× 原价）零聊天历史盲审，排查隐含假设、遗漏需求与边界矛盾。",
        systemMessage:
          "[agy-cmd → 写码前计划冷审] Pre-code plan cold review is enabled for this turn. First inspect the codebase read-only and draft your implementation plan. If read-only inspection confirms the actual change is a trivial 1-2 file low-risk edit that does not require /plan approval, OR this turn is executing an already-approved cross-window plan / handling a pure handoff brief or context sync with no new plan awaiting approval, OR there is not yet a concrete draft plan with verifiable codebase & requirement context to audit, skip cold review and proceed directly (never invoke 'research' with empty or missing context). Otherwise, BEFORE presenting the plan for user approval (RequestFeedback: true or inline plan), " +
          buildPrePlanColdReviewContract({ targetStage: "before_approval" })
      }),
      shouldResetEvents,
      reasonCode: "pre_plan_cold_review",
      stateChanged,
      metrics
    };
  }

  // 7. Priority 5: Delivery Test Gate invalid custom command or conservative missing-test disclosure (once per turn)
  const activeGate = effSettings.deliveryTestGateEnabled ? nextState.deliveryGate : null;
  if (
    activeGate &&
    activeGate.wroteSource &&
    !activeGate.skipCheck &&
    !activeGate.noCmdNoticed &&
    !uiOnly &&
    activeSlash.size === 0 &&
    !activePlanBlock &&
    !transcriptTail?.awaitingUserApprovalOrQuestion
  ) {
    const gateStatus = evaluateDeliveryGateStatus(activeGate, effSettings.deliveryTestCommand);
    if (gateStatus.invalidCustomCommand) {
      nextState.deliveryGate = { ...activeGate, noCmdNoticed: true };
      stateChanged = true;
      const errMsg = gateStatus.invalidCustomCommand.error || "语法或分段数不符合要求";
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          systemMessage:
            `[agy-cmd 交付测试门禁 · 自定义命令无效（需修正）] 检测到已保存的自定义验证命令无效（${errMsg}），本次不会静默截断，也不会静默回退到自动探测。` +
            `请在最终交付回复末尾明确提醒用户在面板或 CLI 修正 \`deliveryTestCommand\` 后重新验证，严禁宣称已通过交付测试门禁。`
        }),
        shouldResetEvents,
        reasonCode: "delivery_gate_invalid_custom_command",
        stateChanged,
        metrics
      };
    }
    if (
      gateStatus.untestedScopes.length > 0 &&
      gateStatus.pendingChecks.length === 0 &&
      gateStatus.failedChecks.length === 0
    ) {
      nextState.deliveryGate = { ...activeGate, noCmdNoticed: true };
      stateChanged = true;
      const dirs = gateStatus.untestedScopes.map((s) => JSON.stringify(s.dir)).join("、");
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          systemMessage:
            `[agy-cmd 交付测试门禁 · 保守放行提示] 本轮在以下目录修改了源码，但未检测到现成的自动测试命令，且面板未配置自定义验证命令：${dirs}。` +
            `请保持保守放行，不要私自修改仓库或强行新增测试框架；但在最终交付回复末尾必须明确说明「未检测到现成测试命令 / 缺测项及原因」（如已执行其他手动检查请一并如实列出），严禁宣称测试已通过。`
        }),
        shouldResetEvents,
        reasonCode: "delivery_gate_no_test_disclosure",
        stateChanged,
        metrics
      };
    }
  }

  // 8. Priority 6: Frozen Rules soft audit for suspected test assertion weakening (soft notice only, never hard-blocks)
  if (
    activeTestWeakening &&
    activeTestWeakening.sig !== nextState.testAuditNoticedSig &&
    !uiOnly &&
    activeSlash.size === 0 &&
    !activePlanBlock &&
    !transcriptTail?.awaitingUserApprovalOrQuestion
  ) {
    nextState.testAuditNoticedSig = activeTestWeakening.sig;
    stateChanged = true;
    const filesLabel = activeTestWeakening.files.join("、");
    const detail = formatTestWeakeningDetailZh(activeTestWeakening);
    const hasPendingFreePlanReview = Boolean(
      plan?.reviewRequested && effSettings.freePlanReviewEnabled && !plan.skipReview
    );
    const planReconcileNote = plan?.hasApprovedPlanSpec
      ? ` Retain the approved implementation plan (${plan.planArtifactLabel || "implementation_plan.md"} / approved plan clauses verbatim) for clause-by-clause reconciliation (已实现 / 遗漏 / 偏离原方案).`
      : "";
    const verifierSupplement = hasPendingFreePlanReview
      ? ` For this approved plan's single TypeName='research' (Workspace='inherit') independent review dispatch, also include these newly flagged test edits for strict assertion-integrity review (do NOT start a second reviewer): ${activeTestWeakening.files.join(", ")} (${detail}). Keep context isolation mandatory — pass ONLY: (1) the acceptance criteria, (2) this task's repo-relative paths and diff excerpts, (3) applicable root/nested AGENTS.md or GEMINI.md paths, and (4) actual check commands with raw terminal results (do NOT pass main-session reasoning, self-justifications, summaries, or chat history).${planReconcileNote}`
      : "";
    return {
      nextState,
      injectStep: buildInjectStep({
        uiOnly,
        systemMessage:
          `[agy-cmd 测试断言审计] 检测到在近期测试失败或交付门禁开启期间，对测试文件（${filesLabel}）存在疑似弱化校验的改动（${detail}）。` +
          `请自查是否为强行跑绿而删改/跳过断言；若属于合法测试重构，请在最终交付回复中向用户明确列出删改/跳过的用例与原因（本次仅做软审计提醒，不阻断正常交付）。` +
          verifierSupplement
      }),
      shouldResetEvents,
      reasonCode: "test_assertion_weakening_audit",
      stateChanged,
      metrics
    };
  }

  return {
    nextState,
    injectStep: null,
    shouldResetEvents,
    reasonCode: isPostCompactCourtesyTurn
      ? "post_compact_courtesy"
      : lightExecAutoSkipReason || "steady_state",
    stateChanged,
    metrics
  };
}

const STOP_ALLOW_REASONS = new Set([
  "USER_CANCELED",
  "ERROR",
  "MAX_STEPS_EXCEEDED",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
  "MAX_TOKEN_BUDGET_EXCEEDED",
  "TERMINAL_STEP_TYPE",
  "TERMINAL_CUSTOM_HOOK",
  "INJECTED_RESPONSE"
]);

const NORMAL_STOP_REASONS = new Set(["NO_TOOL_CALL", "MODEL_STOP"]);

/**
 * Pure PreToolUse decision engine for deterministic guardrails.
 * Currently targets `exit_plan_mode` when read-only Plan Mode blocked artifact
 * writes and the user has not yet approved the inline plan.
 */
export function evaluatePreToolUse(payload, events = [], prevStateInput = null, options = {}) {
  const env = options.env ?? process.env;
  const transcriptTail = options.transcriptTail || null;
  const effSettings = normalizeSettings(options.settings || {});
  const prevState = { ...createDefaultState(), ...(prevStateInput || {}) };

  if (!payload || typeof payload !== "object" || isSubagentPayload(payload, env)) {
    return { decision: "allow", reason: "", reasonCode: "subagent_or_empty" };
  }

  const toolCall = payload.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : {};
  const toolName = nonEmptyString(toolCall.name);
  if (toolName !== "exit_plan_mode") {
    return { decision: "allow", reason: "", reasonCode: "non_target_tool" };
  }

  if (!effSettings.planFallbackEnabled) {
    return { decision: "allow", reason: "", reasonCode: "plan_fallback_disabled" };
  }

  const inputEnvelope = nonEmptyString(payload.lastUserInput ?? payload.last_user_input) || nonEmptyString(transcriptTail?.latestUserInput);
  const { resolvedEvents } = reconcileEventsWithTranscript(events, transcriptTail, prevState.resolvedSteps);
  const approval = resolvePendingPlanApprovalState(inputEnvelope, transcriptTail, analyzeEventMetrics(resolvedEvents).latestPlanModeBlock,
    prevState.lastTurnStartTs, effSettings.planFallbackEnabled);
  if (approval.isApproved) {
    return { decision: "allow", reason: "", reasonCode: "plan_already_approved" };
  }

  if (approval.isRevisionRequested) {
    return {
      decision: "force_ask",
      reason:
        "[agy-cmd → /plan 审批] 检测到用户发回了计划批注或打回修订意见，当前方案尚未获批。请先按修订意见更新计划并等待用户明确批准后再调用 exit_plan_mode。",
      reasonCode: "plan_revision_exit_guard"
    };
  }

  if (!approval.requiresConfirmation) {
    return { decision: "allow", reason: "", reasonCode: "no_plan_denial" };
  }

  return {
    decision: "force_ask",
    reason:
      "[agy-cmd → /plan 审批] 检测到当前只读 Plan Mode 拒绝了方案产物写入且尚未收到用户明确批准。请确认已审阅正文方案后再允许调用 exit_plan_mode。",
    reasonCode: "plan_mode_exit_guard"
  };
}

/**
 * Pure Stop hook decision engine.
 * Returns { decision: "allow" | "continue", reason, reasonCode, nextState, stateChanged, metrics }.
 */
export function evaluateStop(payload, events = [], prevStateInput = null, options = {}) {
  const env = options.env ?? process.env;
  const transcriptTail = options.transcriptTail || null;
  const effSettings = normalizeSettings(options.settings || {});
  const prevState = { ...createDefaultState(), ...(prevStateInput || {}) };

  if (!payload || typeof payload !== "object" || isSubagentPayload(payload, env)) {
    return {
      decision: "allow",
      reason: "",
      reasonCode: "subagent_or_empty",
      nextState: prevState,
      stateChanged: false,
      metrics: null
    };
  }

  // Safety Brake 1: Always honor user cancellation, errors, and host invocation/token ceilings
  const rawTerm = nonEmptyString(payload.terminationReason ?? payload.termination_reason) || "NO_TOOL_CALL";
  const termReason = rawTerm.toUpperCase();
  if (termReason.replace(/^EXECUTOR_TERMINATION_REASON_/, "") === "TERMINAL_CUSTOM_HOOK" &&
      isPureIdleWakeup(payload, transcriptTail, prevState, options.idleStopEvidence || {})) {
    return { decision: "allow", reason: "", reasonCode: "term_terminal_custom_hook", verificationStatus: "not_run",
      exitReason: "term_terminal_custom_hook", nextState: prevState, stateChanged: false, metrics: null };
  }
  const stopNowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const finalizeStop = (res, verificationStatus, exitReason = res.reasonCode) => {
    const out = {
      ...res,
      verificationStatus,
      exitReason
    };
    const prevOut = out.nextState?.lastStopOutcome;
    const nextOut = {
      decision: out.decision,
      verificationStatus,
      exitReason,
      reasonCode: out.reasonCode,
      ts: stopNowMs
    };
    const outcomeChanged =
      !prevOut ||
      prevOut.decision !== nextOut.decision ||
      prevOut.verificationStatus !== nextOut.verificationStatus ||
      prevOut.exitReason !== nextOut.exitReason ||
      prevOut.reasonCode !== nextOut.reasonCode;
    if (out.nextState && outcomeChanged) {
      out.nextState = { ...out.nextState, lastStopOutcome: nextOut };
      out.stateChanged = true;
    }
    return out;
  };

  const clearGoalOnTerminalStop = (baseState) => {
    const readableTx = hasReadableTranscriptTail(transcriptTail);
    const txStartKey = readableTx ? nonEmptyString(transcriptTail?.latestGoalStartKey) : "";
    const txStartStep =
      readableTx && Number.isSafeInteger(transcriptTail?.latestGoalStartStep)
        ? transcriptTail.latestGoalStartStep
        : null;
    const txEndKey = readableTx ? nonEmptyString(transcriptTail?.latestGoalEndKey) : "";
    const txEndStep =
      readableTx && Number.isSafeInteger(transcriptTail?.latestGoalEndStep)
        ? transcriptTail.latestGoalEndStep
        : null;
    const hasFreshTx = readableTx && hasFreshTranscriptGoalActivity(transcriptTail, baseState);
    if (!baseState.goalActive && !hasFreshTx) {
      return { nextState: baseState, stateChanged: false };
    }
    const merged = advanceGoalClearWatermark(baseState, [
      { key: txEndKey, step: txEndStep },
      { key: txStartKey, step: txStartStep },
      { key: baseState.goalLastStartKey, step: baseState.goalLastStartStep }
    ]);
    const changed = Boolean(
      baseState.goalActive ||
        baseState.goalClearedAfterKey !== merged.key ||
        baseState.goalClearedAtStep !== merged.step
    );
    if (!changed) {
      return { nextState: baseState, stateChanged: false };
    }
    return {
      nextState: {
        ...baseState,
        goalActive: false,
        goalClearedAfterKey: merged.key,
        goalClearedAtStep: merged.step
      },
      stateChanged: true
    };
  };

  if (!NORMAL_STOP_REASONS.has(termReason) || STOP_ALLOW_REASONS.has(termReason)) {
    const cleared = clearGoalOnTerminalStop(prevState);
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: `term_${termReason.toLowerCase()}`,
        nextState: cleared.nextState,
        stateChanged: cleared.stateChanged,
        metrics: null
      },
      termReason === "USER_CANCELED" ? "user_exempt" : "not_run"
    );
  }

  // Safety Brake 1B (#1646): host-side 429 / capacity / runaway error ended the turn.
  if (transcriptTail?.hostRateLimitStop === true) {
    const cleared = clearGoalOnTerminalStop(prevState);
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "host_rate_limit_or_runaway",
        nextState: cleared.nextState,
        stateChanged: cleared.stateChanged,
        metrics: null
      },
      "insufficient_evidence"
    );
  }

  // Safety Brake 2: Wait for running background tasks instead of forcing premature loops
  if (payload.fullyIdle === false || payload.fully_idle === false) {
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "not_fully_idle",
        nextState: prevState,
        stateChanged: false,
        metrics: null
      },
      "insufficient_evidence"
    );
  }

  let nextState = { ...prevState };
  delete nextState.lastUserInput;
  let stateChanged = false;

  const reconciled = reconcileEventsWithTranscript(events, transcriptTail, nextState.resolvedSteps);
  const effectiveEvents = reconciled.resolvedEvents;
  const hasUnknownEvidence = Boolean(
    reconciled.unknownReceipts > 0 ||
      reconciled.pendingOutOfWindow > 0 ||
      transcriptTail?.adapter?.states?.toolReceipts === "unknown"
  );
  if (reconciled.cacheChanged) {
    nextState.resolvedSteps = reconciled.nextResolvedSteps;
    stateChanged = true;
  }

  const rawLastUserInput = unwrapUserRequestText(
    nonEmptyString(payload.lastUserInput ?? payload.last_user_input) ||
      nonEmptyString(transcriptTail?.latestUserInput)
  );
  const stopTxUserKey = nonEmptyString(transcriptTail?.latestUserInputKey);
  const stopTxUnwrapped = unwrapUserRequestText(nonEmptyString(transcriptTail?.latestUserInput));
  if (
    !nextState.lastTurnUserInputKey &&
    stopTxUserKey &&
    rawLastUserInput &&
    (!stopTxUnwrapped || stopTxUnwrapped === rawLastUserInput)
  ) {
    nextState.lastTurnUserInputKey = stopTxUserKey;
    stateChanged = true;
  }
  const hasFreshInput = Boolean(rawLastUserInput);
  const savedSignals =
    nextState.lastTurnSignals && typeof nextState.lastTurnSignals === "object"
      ? nextState.lastTurnSignals
      : prevState.lastUserInput
        ? deriveTurnSignals(prevState.lastUserInput, payload.workspacePaths ?? payload.workspace_paths)
        : null;

  // Safety Brake 3: Do not double-continue when user explicitly invoked native `/goal`,
  // `/swarm`, `/teamwork`, `/boost`, `/run-workflow`, or when this conversation is an active Swarm coordinator.
  const activeSlash = hasFreshInput
    ? extractActiveSlashCommands(rawLastUserInput)
    : new Set(Array.isArray(savedSignals?.activeSlash) ? savedSignals.activeSlash : []);
  const readableTxForGoal = hasReadableTranscriptTail(transcriptTail);
  const wantsLeadingGoal = hasFreshInput
    ? LEADING_GOAL_SLASH_RE.test(rawLastUserInput)
    : Boolean(savedSignals?.leadingGoal);
  const explicitResumeNormalForGoal =
    hasFreshInput && !wantsLeadingGoal && isResumeNormalSessionRequest(rawLastUserInput);
  const txGoalEnded = readableTxForGoal && isTranscriptGoalEnded(transcriptTail);
  const postGoalEndUserTurn = readableTxForGoal && isTranscriptUserTurnAfterGoalEnd(transcriptTail);
  const freshTxGoal = readableTxForGoal && hasFreshTranscriptGoalActivity(transcriptTail, nextState);
  const txGoalKey = readableTxForGoal ? nonEmptyString(transcriptTail?.latestGoalStartKey) : "";
  const txGoalStep =
    readableTxForGoal && Number.isSafeInteger(transcriptTail?.latestGoalStartStep)
      ? transcriptTail.latestGoalStartStep
      : null;
  const txGoalEndKey = readableTxForGoal ? nonEmptyString(transcriptTail?.latestGoalEndKey) : "";
  const txGoalEndStep =
    readableTxForGoal && Number.isSafeInteger(transcriptTail?.latestGoalEndStep)
      ? transcriptTail.latestGoalEndStep
      : null;
  const rawPayloadStopInput = nonEmptyString(payload.lastUserInput ?? payload.last_user_input);
  const rawPayloadStopUnwrapped = unwrapUserRequestText(rawPayloadStopInput);
  const txLatestInputUnwrapped = unwrapUserRequestText(nonEmptyString(transcriptTail?.latestUserInput));
  const txGoalStartInputUnwrapped = unwrapUserRequestText(nonEmptyString(transcriptTail?.latestGoalStartInput));
  const unflushedOrdinaryAfterGoalEnd = Boolean(
    txGoalEnded &&
      hasFreshInput &&
      !wantsLeadingGoal &&
      rawPayloadStopUnwrapped &&
      rawPayloadStopUnwrapped !== txLatestInputUnwrapped
  );
  const isUnflushedNewGoalInStop = Boolean(
    wantsLeadingGoal &&
      txGoalEnded &&
      ((Number.isSafeInteger(nextState.goalLastStartStep) &&
        txGoalEndStep !== null &&
        nextState.goalLastStartStep > txGoalEndStep) ||
        (Boolean(rawPayloadStopUnwrapped) &&
          rawPayloadStopUnwrapped !== txLatestInputUnwrapped &&
          rawPayloadStopUnwrapped !== txGoalStartInputUnwrapped))
  );
  const effectiveTxGoalEnded = Boolean(txGoalEnded && !isUnflushedNewGoalInStop);

  const clearGoalInStop = () => {
    const merged = advanceGoalClearWatermark(nextState, [
      { key: txGoalEndKey, step: txGoalEndStep },
      { key: txGoalKey, step: txGoalStep },
      { key: nextState.goalLastStartKey, step: nextState.goalLastStartStep }
    ]);
    if (
      nextState.goalActive ||
      nextState.goalClearedAfterKey !== merged.key ||
      nextState.goalClearedAtStep !== merged.step
    ) {
      nextState.goalActive = false;
      nextState.goalClearedAfterKey = merged.key;
      nextState.goalClearedAtStep = merged.step;
      stateChanged = true;
    }
  };

  if (
    explicitResumeNormalForGoal ||
    (effectiveTxGoalEnded && !wantsLeadingGoal && (postGoalEndUserTurn || unflushedOrdinaryAfterGoalEnd)) ||
    (!readableTxForGoal && nextState.goalActive && hasFreshInput && !wantsLeadingGoal && !activeSlash.has("goal"))
  ) {
    clearGoalInStop();
    if (activeSlash.has("goal")) {
      activeSlash.delete("goal");
    }
  } else {
    const hasNativeGoalContext = Boolean(
      wantsLeadingGoal || activeSlash.has("goal") || freshTxGoal || nextState.goalActive
    );
    if (hasNativeGoalContext) {
      if (effectiveTxGoalEnded) {
        clearGoalInStop();
        return finalizeStop(
          {
            decision: "allow",
            reason: "",
            reasonCode: "native_goal_ended",
            nextState,
            stateChanged,
            metrics: null
          },
          "user_exempt"
        );
      }
      if (freshTxGoal && !nextState.goalActive) {
        nextState.goalActive = true;
        nextState.goalLastStartKey = txGoalKey || nextState.goalLastStartKey || "";
        nextState.goalLastStartStep = txGoalStep ?? nextState.goalLastStartStep ?? null;
        stateChanged = true;
      }
      return finalizeStop(
        {
          decision: "allow",
          reason: "",
          reasonCode: "native_goal_active",
          nextState,
          stateChanged,
          metrics: null
        },
        "user_exempt"
      );
    }
  }
  const wantsLeadingSwarm = hasFreshInput
    ? LEADING_SWARM_SLASH_RE.test(rawLastUserInput)
    : Boolean(savedSignals?.leadingSwarm);
  const wantsLeadingAutonomy = hasFreshInput
    ? LEADING_AUTONOMY_SLASH_RE.test(rawLastUserInput)
    : Boolean(savedSignals?.leadingAutonomy);
  const hostSwarmEnded = isHostSwarmEndedPayload(payload);
  const explicitResumeNormal = hasFreshInput && !wantsLeadingSwarm && isResumeNormalSessionRequest(rawLastUserInput);
  const postTeardownUserTurn = isTranscriptUserTurnAfterSwarmEnd(transcriptTail);
  const freshTxSwarm = hasFreshTranscriptSwarmActivity(transcriptTail, nextState);
  const txSwarmKey = nonEmptyString(transcriptTail?.latestSwarmActivityKey);
  const txSwarmStep = Number.isSafeInteger(transcriptTail?.latestSwarmActivityStep)
    ? transcriptTail.latestSwarmActivityStep
    : null;

  let hasActiveSwarm = false;
  if (wantsLeadingSwarm || (freshTxSwarm && !hostSwarmEnded && !explicitResumeNormal)) {
    hasActiveSwarm = true;
    const activityKey = txSwarmKey || nextState.swarmLastActivityKey || "";
    const activityStep = txSwarmStep ?? nextState.swarmLastActivityStep ?? null;
    if (
      !nextState.swarmActive ||
      nextState.swarmLastActivityKey !== activityKey ||
      nextState.swarmLastActivityStep !== activityStep
    ) {
      nextState.swarmActive = true;
      nextState.swarmLastActivityKey = activityKey;
      nextState.swarmLastActivityStep = activityStep;
      stateChanged = true;
    }
  } else if (hostSwarmEnded || explicitResumeNormal || (nextState.swarmActive && postTeardownUserTurn)) {
    const clearKey = txSwarmKey || nextState.swarmLastActivityKey || "";
    const clearStep = txSwarmStep ?? nextState.swarmLastActivityStep ?? null;
    if (
      nextState.swarmActive ||
      nextState.swarmClearedAfterKey !== clearKey ||
      nextState.swarmClearedAtStep !== clearStep
    ) {
      nextState.swarmActive = false;
      nextState.swarmClearedAfterKey = clearKey;
      nextState.swarmClearedAtStep = clearStep;
      stateChanged = true;
    }
  } else if (nextState.swarmActive) {
    hasActiveSwarm = true;
  }

  if (hasActiveSwarm || wantsLeadingAutonomy) {
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "native_autonomy_active",
        nextState,
        stateChanged,
        metrics: null
      },
      "user_exempt"
    );
  }

  const intentProse = hasFreshInput ? extractProseForIntent(rawLastUserInput) : "";
  const turnOverride = nextState.turnRetryOverride ?? parseTurnRetryOverride(intentProse);
  const turnGoal = Boolean(
    nextState.turnUnattendedGoal ||
      UNATTENDED_GOAL_RE.test(intentProse) ||
      (turnOverride && turnOverride.mode !== "off")
  );
  const turnFloorTs = nextState.lastTurnStartTs > 0 ? nextState.lastTurnStartTs - 1000 : 0;
  const metrics = analyzeEventMetrics(effectiveEvents, turnFloorTs);
  const danglingAsk = transcriptTail?.danglingAskQuestion;
  if (danglingAsk && turnOverride?.mode !== "off") {
    // The bounded tail can lose the opening USER_INPUT between two Stop calls.
    const userKey = transcriptTail.latestUserInputKey || nextState.lastDanglingAskRetryUserKey || nextState.lastTurnUserInputKey;
    const askCount = transcriptTail.askQuestionCountSinceUserInput;
    if (nextState.lastDanglingAskRetryStepKey === danglingAsk.stepKey ||
        (nextState.lastDanglingAskRetryUserKey === userKey && askCount <= nextState.lastDanglingAskRetryAskCount)) {
      return finalizeStop({
        decision: "allow", reason: "", reasonCode: "dangling_ask_already_retried", nextState, stateChanged, metrics
      }, "not_run");
    }
    nextState.lastDanglingAskRetryStepKey = danglingAsk.stepKey;
    nextState.lastDanglingAskRetryAskCount = askCount;
    nextState.lastDanglingAskRetryUserKey = userKey;
    return finalizeStop({
      decision: "continue",
      reason: "[agy-cmd 追问补弹] 检测到你刚输出的追问回复以冒号收尾但漏掉了 ask_question 工具调用，导致询问卡片未弹出。请立即直接调用 ask_question 弹出刚才要确认的选项卡片（不要重复刚才已输出的正文）；若无需弹窗确认，请直接用完整句号回复说明并停下（无需再调用工具）。",
      reasonCode: "dangling_grill_me_missing_ask_question",
      nextState, stateChanged: true, metrics
    }, "not_run");
  }
  // Automatic pause recognition: never interrupt /plan approval or /grill-me ask_question waits
  if (transcriptTail?.awaitingUserApprovalOrQuestion) {
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "awaiting_user_input",
        nextState,
        stateChanged,
        metrics
      },
      "not_run"
    );
  }

  // Smart automatic classification (zero explicit user declaration needed):
  // - If AI edited workspace code in this turn (`hasTurnEdit`), finish until green.
  // - If AI has NOT edited any code (`!hasTurnEdit`), natural inquiries ("为什么挂了？", "分析报错原因",
  //   "排查哪里有问题", "跑一下测试", env probes) automatically stop cleanly; only explicit fix/repair
  //   requests ("帮我修一下报错", "分析原因并修好") push past a lazy pre-edit test failure.
  let plan = (effSettings.planTier === "free" || effSettings.freePlanReviewEnabled) ? advancePlan(nextState.freePlan, effectiveEvents) : null;
  if (plan?.reviewRequested && !plan.reviewCompleted && hasPostRequestResearchInvoke(plan, transcriptTail) === true) {
    plan = { ...plan, reviewCompleted: true };
  }
  if (plan !== nextState.freePlan) {
    nextState.freePlan = plan;
    stateChanged = true;
  }

  const rawDeliveryGate = effSettings.deliveryTestGateEnabled
    ? nextState.deliveryGate || {
        key: `turn:${nextState.userTurnCount || 0}`,
        skipCheck: false,
        requested: null,
        wroteSource: false,
        noCmdNoticed: false,
        lastProgressStep: -1,
        consecutiveNoTestNudges: 0,
        scopes: {},
        customReceipts: {}
      }
    : null;
  const deliveryGate = rawDeliveryGate
    ? advanceDeliveryGate(rawDeliveryGate, effectiveEvents, effSettings.deliveryTestCommand)
    : null;
  if (deliveryGate && deliveryGate !== nextState.deliveryGate) {
    nextState.deliveryGate = deliveryGate;
    stateChanged = true;
  }
  const strippedStopProse = hasFreshInput ? rawLastUserInput.replace(/```[\s\S]*?```/g, " ") : "";
  const stopPlanPrefs = hasFreshInput ? planPreferences(strippedStopProse) : null;
  const inputSkipCheck = hasFreshInput
    ? stopPlanPrefs.skipCheck
    : Boolean(savedSignals?.skipCheck);
  const inputSkipReview = hasFreshInput
    ? stopPlanPrefs.skipReview
    : Boolean(savedSignals?.skipReview);
  const userSkipTests = Boolean(inputSkipCheck || deliveryGate?.skipCheck);
  const userSkipReview = Boolean(inputSkipReview || plan?.skipReview);
  const stopCompactCmd = hasFreshInput ? parseCompactSlashCommand(rawLastUserInput) : null;
  const isCarriedCompactStop = Boolean(
    deliveryGate?.carriedAcrossCompact === true && nextState.postCompactCourtesyPending === true
  );
  const isCompactGuidanceCarriedStop = Boolean(
    deliveryGate?.carriedAcrossCompact === true &&
      (nextState.lastCompactAlertTurn || 0) > 0 &&
      nextState.lastCompactAlertTurn === nextState.userTurnCount &&
      !metrics.hasTurnEdit
  );
  const skipDeliveryGate =
    !deliveryGate ||
    userSkipTests ||
    turnOverride?.mode === "off" ||
    Boolean(transcriptTail?.latestPlanModeDenial) ||
    Boolean(stopCompactCmd?.isCompact && !stopCompactCmd.hasContinuationAction) ||
    isCarriedCompactStop ||
    isCompactGuidanceCarriedStop;
  const gateStatus =
    deliveryGate && !skipDeliveryGate
      ? evaluateDeliveryGateStatus(deliveryGate, effSettings.deliveryTestCommand)
      : { pendingChecks: [], failedChecks: [], untestedScopes: [], invalidCustomCommand: null, allPassed: true };
  if (gateStatus.invalidCustomCommand && deliveryGate?.wroteSource) {
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "delivery_gate_invalid_custom_command",
        nextState,
        stateChanged,
        metrics
      },
      "insufficient_evidence"
    );
  }
  const gateFailedCheck = gateStatus.failedChecks[0] || null;
  const gatePendingChecks = gateStatus.pendingChecks;

  // A scope outside this plan, another package's green test or arbitrary
  // successful command cannot clear a known failed project check.
  const userSkippedPlanChecks = Boolean(plan && (plan.skipCheck || inputSkipCheck));
  const skipPlanChecks = Boolean(userSkippedPlanChecks || plan?.reviewOnly);
  const checks = plan && !skipPlanChecks &&
    !transcriptTail?.latestPlanModeDenial ? pendingPlanChecks(plan) : [];
  const scopedFailure = gateFailedCheck || checks.find(check => check.failed);
  const stalePlanFailure = plan && metrics.lastFailureIsVerify && effectiveEvents.some(ev =>
    ev.failed && ev.kind === "cmd" && ev.ts === metrics.latestFailureTs && ev.planEvidence?.key === plan.key &&
    Number.isSafeInteger(ev.stepIdx) && plan.scopes[ev.planEvidence.checked?.scope]?.editStep > ev.stepIdx);
  const latestFailures = effectiveEvents.filter(ev => ev.failed && ev.ts === metrics.latestFailureTs);
  const staleGateFailure = Boolean(
    deliveryGate &&
    !skipDeliveryGate &&
    gatePendingChecks.length > 0 &&
    !gateFailedCheck &&
    metrics.lastFailureIsVerify &&
    latestFailures.length > 0 &&
    latestFailures.every(ev => {
      if (ev.kind !== "cmd" || ev.deliveryEvidence?.key !== deliveryGate.key) {
        return false;
      }
      const evOrder = deliveryEventOrder(ev);
      const checkedEntries = Array.isArray(ev.deliveryEvidence?.checked) ? ev.deliveryEvidence.checked : [];
      if (checkedEntries.length === 0) return false;
      return checkedEntries.every(entry => {
        const runKey = pathKey(entry?.runDir || "");
        if (!runKey) return false;
        const entryAutoKeys =
          Array.isArray(entry.autoKeys) && entry.autoKeys.length > 0
            ? entry.autoKeys
            : entry.autoKey
              ? [entry.autoKey]
              : [];
        const scopes = Object.entries(deliveryGate.scopes || {}).filter(([key, sc]) =>
          (key === runKey || pathKey(sc.root || "") === runKey) && deliveryEditOrders(sc).length);
        return scopes.length > 0 && scopes.every(([, sc]) => {
          const obs = sc.obligations && typeof sc.obligations === "object" ? Object.values(sc.obligations) : [];
          if (obs.length > 0 && entryAutoKeys.length > 0 && !effSettings.deliveryTestCommand) {
            const matchingObs = obs.filter(ob => {
              const obKey = ob?.declared ? autoCheckCanonicalKey(ob.declared) : "";
              return obKey && entryAutoKeys.includes(obKey);
            });
            if (matchingObs.length > 0) {
              return matchingObs.every(ob =>
                deliveryEditOrders(ob).some(edit => compareDeliveryOrder(edit, evOrder) === 1)
              );
            }
            const entryFamilies = new Set(
              entryAutoKeys
                .map(k => {
                  if (k.startsWith("node:") || k.startsWith("static:tsc") || k.startsWith("static:npm")) return "node";
                  if (k.startsWith("python:")) return "python";
                  if (k.startsWith("go:") || k.startsWith("static:go ")) return "go";
                  if (k.startsWith("rust:") || k.startsWith("static:cargo ")) return "rust";
                  return "";
                })
                .filter(Boolean)
            );
            if (entryFamilies.size > 0) {
              const familyObs = obs.filter(ob => ob?.family && entryFamilies.has(ob.family));
              if (familyObs.length > 0) {
                return familyObs.every(ob =>
                  deliveryEditOrders(ob).some(edit => compareDeliveryOrder(edit, evOrder) === 1)
                );
              }
              return false;
            }
          }
          return deliveryEditOrders(sc).some(edit => compareDeliveryOrder(edit, evOrder) === 1);
        });
      });
    })
  );
  const hasUnresolvedTurnFailure = Boolean(scopedFailure) ||
    (metrics.consecutiveCmdFailures >= 1 && metrics.latestFailureTs >= turnFloorTs &&
     !stalePlanFailure && !staleGateFailure &&
     !((userSkippedPlanChecks || (effSettings.deliveryTestGateEnabled && userSkipTests)) && metrics.lastFailureIsVerify));
  const explicitNoEditInput = hasFreshInput
    ? NEGATED_EDIT_INTENT_RE.test(intentProse) || DEFERRED_EDIT_INTENT_RE.test(intentProse)
    : Boolean(savedSignals?.explicitNoEdit);
  const directFixIntent = hasFreshInput
    ? hasDirectFixOrChangeIntent(intentProse)
    : Boolean(savedSignals?.directFixIntent);
  const explicitNoEdit = !turnGoal && !metrics.hasTurnEdit && explicitNoEditInput;
  const smartTriggered =
    !explicitNoEdit &&
    (metrics.hasTurnEdit || plan?.wroteSource || deliveryGate?.wroteSource ||
      (metrics.lastFailureIsVerify && directFixIntent));
  const baseRetryPolicy = resolveEffectiveRetryPolicy(
    effSettings,
    turnOverride,
    turnGoal,
    smartTriggered
  );
  const deliveryGateActive = Boolean(
    deliveryGate && !skipDeliveryGate && (gateFailedCheck || gatePendingChecks.length > 0)
  );
  const postRequestReviewStatus =
    effSettings.freePlanReviewEnabled && plan?.reviewRequested
      ? hasPostRequestResearchInvoke(plan, transcriptTail)
      : null;
  const missingReviewEligible = Boolean(
    effSettings.freePlanReviewEnabled &&
      plan?.reviewRequested &&
      !plan.reviewReminded &&
      !plan.reviewCompleted &&
      !userSkipReview &&
      !transcriptTail?.latestPlanModeDenial &&
      postRequestReviewStatus === false
  );
  // When the user explicitly opted into the Delivery Test Gate:
  // - If autoRetryMode is count/infinite, enforce gate even when autoRetryScope is goal_only.
  // - If autoRetryMode is off (and not explicitly overridden per-turn), still allow 1 missing-test
  //   reminder while keeping failure auto-retries disabled.
  let retryPolicy = baseRetryPolicy;
  if (!retryPolicy.active && deliveryGateActive && turnOverride?.mode !== "off") {
    if (effSettings.autoRetryMode !== "off") {
      retryPolicy = {
        mode: effSettings.autoRetryMode,
        max: effSettings.autoRetryMode === "infinite" ? Infinity : effSettings.autoRetryMax,
        active: true,
        overridden: false
      };
    } else if (!hasUnresolvedTurnFailure && gatePendingChecks.length > 0) {
      retryPolicy = {
        mode: "count",
        max: 1,
        active: true,
        overridden: false
      };
    }
  }
  if (
    !retryPolicy.active &&
    missingReviewEligible &&
    !hasUnresolvedTurnFailure &&
    !deliveryGateActive &&
    checks.length === 0 &&
    turnOverride?.mode !== "off" &&
    !explicitNoEdit
  ) {
    retryPolicy = {
      mode: "count",
      max: 1,
      active: true,
      overridden: false
    };
  }

  const hasTurnVerifyPass = Boolean(metrics.latestPassTs >= turnFloorTs && metrics.latestPassTs > 0);
  const hasUntestedScopes = Boolean(gateStatus.untestedScopes && gateStatus.untestedScopes.length > 0);
  const inferAllowVerificationStatus = () => {
    if (userSkipTests || turnOverride?.mode === "off" || explicitNoEdit) return "user_exempt";
    if (hasUnresolvedTurnFailure) return "failed";
    if (hasUnknownEvidence || hasUntestedScopes) return "insufficient_evidence";
    if (gatePendingChecks.length > 0 || checks.length > 0) return "not_run";
    if (hasTurnVerifyPass) return "passed";
    if (metrics.hasTurnEdit || plan?.wroteSource || deliveryGate?.wroteSource) return "not_run";
    return "not_run";
  };

  if (!retryPolicy.active) {
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "retry_inactive",
        nextState,
        stateChanged,
        metrics
      },
      inferAllowVerificationStatus()
    );
  }

  const gateNudges = Number(deliveryGate?.consecutiveNoTestNudges || 0);
  const gateMissingCheck =
    deliveryGateActive &&
    !hasUnresolvedTurnFailure &&
    gatePendingChecks.length > 0 &&
    gateNudges < 2 &&
    (payload.fullyIdle ?? payload.fully_idle) !== false;
  const missingCheck = !effSettings.deliveryTestGateEnabled &&
    !hasUnresolvedTurnFailure && !plan?.reminded && checks.length > 0 &&
    (payload.fullyIdle ?? payload.fully_idle) === true &&
    NORMAL_STOP_REASONS.has(termReason);
  const missingReview =
    missingReviewEligible &&
    !hasUnresolvedTurnFailure &&
    !gateMissingCheck &&
    !missingCheck &&
    (payload.fullyIdle ?? payload.fully_idle) === true &&
    NORMAL_STOP_REASONS.has(termReason);
  if (!hasUnresolvedTurnFailure && !missingCheck && !gateMissingCheck && !missingReview) {
    if ((!plan && !deliveryGate && nextState.turnAutoRetries !== 0) || nextState.lastContinueEventSig !== "") {
      if (!plan && !deliveryGate) nextState.turnAutoRetries = 0;
      nextState.lastContinueEventSig = "";
      stateChanged = true;
    }
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "all_green_or_no_failure",
        nextState,
        stateChanged,
        metrics
      },
      inferAllowVerificationStatus()
    );
  }

  // Safety Brake 4: No-progress stall guard (if last continuation ran zero new substantive
  // edits or non-read-only commands, the agent is asking a clarifying question or reporting
  // an external blocker -> let it stop!)
  let progressEventCount = 0;
  let latestProgressTs = 0;
  for (let i = 0; i < effectiveEvents.length; i++) {
    const ev = effectiveEvents[i];
    if (!ev || typeof ev !== "object") continue;
    if (ev.kind === "cmd" && ev.isReadOnlyCmd) continue;
    progressEventCount += 1;
    const evTs = Number(ev.ts) || i + 1;
    if (evTs > latestProgressTs) latestProgressTs = evTs;
  }
  const progressEventSig = `${progressEventCount}:${latestProgressTs}`;
  const rawEventSig = `${effectiveEvents.length}:${metrics.latestEventTs}`;
  const currentEventSig = gateMissingCheck || missingReview ? rawEventSig : progressEventSig;
  if ((nextState.turnAutoRetries || 0) > 0 && nextState.lastContinueEventSig === currentEventSig) {
    nextState.lastContinueEventSig = "";
    stateChanged = true;
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "no_progress_guard",
        nextState,
        stateChanged,
        metrics
      },
      hasUnresolvedTurnFailure ? "failed" : hasUnknownEvidence ? "insufficient_evidence" : "not_run"
    );
  }

  const execNum = parseNonNegInt(payload.executionNum ?? payload.execution_num);
  let hostRetries = 0;
  if (execNum !== null) {
    const baseExec = parseNonNegInt(nextState.turnBaseExecutionNum);
    if (baseExec !== null) {
      hostRetries = Math.max(0, execNum - baseExec);
    } else if (payload.continuationActive === true) {
      hostRetries = execNum;
    } else {
      nextState.turnBaseExecutionNum = execNum;
      stateChanged = true;
      hostRetries = 0;
    }
  }
  const completedRetries = Math.max(nextState.turnAutoRetries || 0, hostRetries);

  if (retryPolicy.mode === "count" && completedRetries >= retryPolicy.max) {
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "retry_limit_reached",
        nextState,
        stateChanged,
        metrics
      },
      hasUnresolvedTurnFailure ? "failed" : hasUnknownEvidence ? "insufficient_evidence" : "not_run"
    );
  }

  const nextRetryNum = completedRetries + 1;
  nextState.turnAutoRetries = nextRetryNum;
  nextState.lastContinueEventSig = currentEventSig;
  stateChanged = true;

  const stopAllowWeakening = Boolean(
    (hasFreshInput ? allowsTestWeakening(intentProse) : Boolean(savedSignals?.allowTestWeakening)) ||
      plan?.allowTestWeakening ||
      deliveryGate?.allowTestWeakening ||
      nextState.turnAllowTestWeakening
  );
  const stopAuditFloorTs = nextState.turnAuditFloorTs || nextState.lastTurnStartTs || 0;
  const stopAuditFloorStep = Number.isInteger(nextState.turnAuditFloorStep) ? nextState.turnAuditFloorStep : -1;
  const stopTestWeakening = !stopAllowWeakening
    ? collectActiveTestWeakening(
        effectiveEvents,
        stopAuditFloorTs,
        effSettings.deliveryTestGateEnabled,
        stopAuditFloorStep
      )
    : null;
  const auditSuffix = stopTestWeakening
    ? `另检测到测试文件（${stopTestWeakening.files.join("、")}）存在疑似弱化校验改动（${formatTestWeakeningDetailZh(stopTestWeakening)}），请核对并恢复必要断言，或在交付时向用户明示删改/跳过原因。`
    : "";

  if (gateMissingCheck) {
    nextState.deliveryGate = { ...deliveryGate, consecutiveNoTestNudges: gateNudges + 1 };
    const tasks = gatePendingChecks.map(({ dir, command }) => JSON.stringify(dir) + " → " + command).join("；");
    return finalizeStop(
      {
        decision: "continue",
        reasonCode: "delivery_gate_missing_verification",
        nextState,
        stateChanged,
        metrics,
        reason:
          "[agy-cmd 交付测试门禁] 本轮已修改源码，尚缺最后一次修改之后的完整测试通过结果。请在以下目录运行对应验证命令并确认全部通过后再交付：" +
          tasks +
          "。若环境不可用或存在必须由用户确认的阻塞，请直接说明缺测项与原因并停下（无需再运行命令）。" +
          auditSuffix
      },
      hasUnknownEvidence ? "insufficient_evidence" : "not_run"
    );
  }

  if (missingCheck) {
    nextState.freePlan = { ...plan, reminded: true };
    const tasks = checks.map(({ dir, command }) => JSON.stringify(dir) + " → " + command).join("；");
    return finalizeStop(
      {
        decision: "continue",
        reasonCode: "approved_plan_missing_verification",
        nextState,
        stateChanged,
        metrics,
        reason:
          "[agy-cmd 计划补验] 本次计划已修改源码，尚缺最后一次修改之后的项目验证结果。请在以下目录运行对应检查并等待终态：" +
          tasks +
          "。若环境不可用或用户要求跳过，请在交付中说明缺测项和原因。" +
          auditSuffix
      },
      hasUnknownEvidence ? "insufficient_evidence" : "not_run"
    );
  }

  if (missingReview) {
    nextState.freePlan = { ...plan, reviewReminded: true };
    return finalizeStop(
      {
        decision: "continue",
        reasonCode: "approved_plan_missing_review",
        nextState,
        stateChanged,
        metrics,
        reason:
          "[agy-cmd 盲审补验] 本次任务已开启完工独立盲审，但尚未检测到调起内置只读 research 子智能体。请在最终交付前调用 1 次 invoke_subagent（TypeName='research', Workspace='inherit'，严格隔离聊天历史，并要求其独立全局搜索所有被改动符号的跨文件引用方）完成独立盲审。若 research 不可用、超额或用户要求跳过，请直接在交付中说明原因并停下（无需再调用工具）。" +
          auditSuffix
      },
      "insufficient_evidence"
    );
  }

  const progressTag =
    retryPolicy.mode === "infinite"
      ? `#${nextRetryNum} (无限模式)`
      : `${nextRetryNum}/${retryPolicy.max}`;
  const failedCheckLabel = scopedFailure ? `${JSON.stringify(scopedFailure.dir)} → ${scopedFailure.command}` : metrics.lastFailureCmd;
  const cmdHint = failedCheckLabel ? `（最近失败：${failedCheckLabel}）` : "";
  const reason =
    `[agy-cmd 自动续跑 ${progressTag}] 检测到验证/测试尚未全绿通过${cmdHint}。` +
    `请勿提前收工，继续定位根因、修改代码并重新运行验证命令；若遇到必须由用户确认的阻塞问题而无法自行推进，请直接说明原因并停下（无需再运行命令）。` +
    auditSuffix;

  return finalizeStop(
    {
      decision: "continue",
      reason,
      reasonCode: "auto_continue",
      nextState,
      stateChanged,
      metrics
    },
    "failed"
  );
}
