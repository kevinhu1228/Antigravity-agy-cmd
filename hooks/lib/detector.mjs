/**
 * Layer 3 (Policy & Facade): Adjudicate PreInvocation, PreToolUse, and Stop hook
 * decisions from extracted facts (detector-facts.mjs) and reconciled ledgers
 * (detector-ledger.mjs), preserving the stable public detector API.
 */
import {
  classifyModelTier,
  CMD_TOOL_NAMES,
  decodeQuotedScalar,
  detectHostSurface,
  EDIT_TOOL_NAMES,
  extractActiveSlashCommands,
  formatRouterCliCommand,
  hasMeaningfulArtifactMeta,
  isBareResumeNormalSessionRequest,
  isBrainArtifactPlanPath,
  isCompactSlashCommand,
  parseCompactSlashCommand,
  isResumeNormalSessionRequest,
  isSubagentPayload,
  nonEmptyString,
  normalizeBareTool,
  normalizeSubagentRole,
  parseMaybeJson,
  resolveHostSlashCapability,
  sanitizeSnippet,
  SUBAGENT_GUARD_TOOLS,
  unwrapUserRequestText
} from "./common.mjs";
import { createDefaultState } from "./state.mjs";
import { isEffectiveDeliveryGateEnabled, normalizeSettings, parseTurnRetryOverride } from "./settings.mjs";
import {
  allowsStubPlaceholder,
  analyzeEditIntegrity,
  buildHostGroundTruthBlock,
  buildResearchPromptOverwrite,
  captureEditToolStubBaselines,
  detectHardFakeGreenCommand,
  detectShellTestFileTampering,
  detectZeroEditFalseCompletion,
  extractInvokeSubagentItems,
  extractInvokeSubagentResearchTargets,
  formatEnhancedWeakeningZh,
  formatRedPhaseFileFingerprint,
  formatWeakeningHitSamplesZh,
  hasLightExecutorSelfTarget,
  hasMultiItemRequirements,
  isTargetFilesInRedPhaseScope,
  isTestEditCoveredByUnbaselined,
  MAX_GROUND_TRUTH_BYTES,
  MAX_REVIEW_REJECT_RETRIES,
  pruneGraduatedUnbaselinedTests,
  recordUnbaselinedTestEdits,
  verifyActiveExecStubsOnDisk
} from "./integrity-guard.mjs";
import {
  extractApprovedPlanArtifactLabel,
  extractModelFromSettingsChange,
  isPlanApprovalNotice,
  readTranscriptUserInputByRef
} from "./transcript.mjs";
import {
  advanceDeliveryGate,
  advancePlan,
  allowsTestWeakening,
  autoCheckCanonicalKey,
  carryDeliveryGateAcrossCompact,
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
  DECLINES_MODEL_SWITCH_RE,
  EXPLICITLY_REQUESTS_LIGHT_SELF_RE,
  FORBIDS_SUBAGENTS_RE,
  deriveTurnSignals,
  detectCompactConversationRequest,
  evaluateLightExecutorGate,
  explicitDelegation,
  EXPLICIT_ERROR_CONTINUATION_RE,
  extractProseForIntent,
  flashContinuationId,
  HARD_DEBUG_TASK_RE,
  hasCodeEditTaskSignal,
  hasDirectFixOrChangeIntent,
  hasExplicitNoEditIntent,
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
  parseLeadingAuthorizedSlashCommand,
  parseNonNegInt,
  requestsMigration,
  requestsUnattendedGoal,
  resolvePendingPlanApprovalState,
  resolveSubagentPolicyDelta,
  sanitizeProseForDebugIntent,
  shouldTriggerPrePlanColdReview,
  SOFT_CONTINUATION_RE,
  unwrapCliFilterCommand
} from "./detector-facts.mjs";
import {
  analyzeEventMetrics,
  collectActiveTestWeakening,
  collectTurnIntegrityFacts,
  formatTestWeakeningDetailZh,
  isEventInTurn,
  reconcileEventsWithTranscript
} from "./detector-ledger.mjs";

export { classifyToolEvents, reconcileEventsWithTranscript, unwrapCliFilterCommand };

const MANUAL_REVIEW = "面板已禁止自动调用子智能体。请在主会话完成修改和测试，保留人工待审状态，不得将未复核记为通过。";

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

function findPostRequestResearchDispatches(ledger, transcriptTail) {
  if (!ledger?.reviewRequested) return { status: "idle", dispatches: [] };
  if (
    !hasReadableTranscriptTail(transcriptTail) ||
    transcriptTail.adapter?.readStatus === "empty"
  ) {
    return { status: "unknown_transcript", dispatches: [] };
  }
  const all = Array.isArray(transcriptTail.researchDispatchesSinceUserInput)
    ? transcriptTail.researchDispatchesSinceUserInput
    : [];
  const rolledOver = Boolean(transcriptTail.tailRolledOverWithoutUserInput);
  const curUserKey = nonEmptyString(transcriptTail.latestUserInputKey);
  const curUserStep = parseStepKeyNumber(curUserKey);
  const baselineInvalid = ledger.reviewRequestedBaselineValid === false;
  const hasBaseline =
    !baselineInvalid &&
    (ledger.reviewRequestedBaselineValid === true ||
      Object.prototype.hasOwnProperty.call(ledger, "reviewRequestedResearchCount") ||
      Object.prototype.hasOwnProperty.call(ledger, "reviewRequestedLatestResearchStep") ||
      Object.prototype.hasOwnProperty.call(ledger, "reviewRequestedLatestResearchKey"));
  if (!hasBaseline && !baselineInvalid) {
    return { status: "unknown_transcript", dispatches: [] };
  }
  const minStep = Number.isSafeInteger(ledger.reviewRequestedMinStep) ? ledger.reviewRequestedMinStep : null;
  const baseStep = Number.isSafeInteger(ledger.reviewRequestedLatestResearchStep)
    ? ledger.reviewRequestedLatestResearchStep
    : null;
  const refStepIdx = Number.isSafeInteger(ledger.requestRef?.stepIdx)
    ? ledger.requestRef.stepIdx
    : parseStepKeyNumber(ledger.requestStepKey);
  if (rolledOver && minStep === null && baseStep === null && refStepIdx === null) {
    return { status: "unknown_transcript", dispatches: [] };
  }
  const baseKey = nonEmptyString(ledger.reviewRequestedLatestResearchKey);
  const baseUserKey = nonEmptyString(ledger.reviewRequestedUserInputKey);
  const baseCount = Number.isFinite(Number(ledger.reviewRequestedResearchCount))
    ? Math.max(0, Math.floor(Number(ledger.reviewRequestedResearchCount)))
    : 0;
  const differentUserTurn = Boolean(curUserKey && baseUserKey && curUserKey !== baseUserKey);

  const hasSteplessBaseline =
    Object.prototype.hasOwnProperty.call(ledger, "reviewRequestedResearchCount") || Boolean(baseKey);
  const matched = [];
  for (let i = 0; i < all.length; i++) {
    const d = all[i];
    if (!d || d.hookDenied) continue;
    const dStep = Number.isSafeInteger(d.stepIdx) ? d.stepIdx : null;
    if (rolledOver) {
      // When USER_INPUT rolled out of the 256 KB tail, match strictly by monotonic step indices.
      if (dStep === null) continue;
      if (refStepIdx !== null && dStep <= refStepIdx) continue;
      if (baseStep !== null) {
        if (dStep > baseStep) matched.push(d);
      } else if (minStep !== null) {
        if (dStep >= minStep) matched.push(d);
      } else if (refStepIdx !== null) {
        matched.push(d);
      }
      continue;
    }
    const stepInTurn = dStep === null || curUserStep === null || dStep > curUserStep;
    if (!stepInTurn) continue;
    if (baselineInvalid) {
      if (minStep !== null && dStep !== null && dStep >= minStep) {
        matched.push(d);
      } else if (minStep === null && baseStep !== null && dStep !== null && dStep > baseStep) {
        matched.push(d);
      } else if (minStep === null && typeof ledger.carriedAcrossCompact === "boolean" && i >= baseCount) {
        matched.push(d);
      } else if (minStep === null && dStep === null && hasSteplessBaseline) {
        if (differentUserTurn) {
          if (!baseKey || d.stepKey !== baseKey) matched.push(d);
        } else if (i >= baseCount && (!baseKey || d.stepKey !== baseKey)) {
          matched.push(d);
        }
      }
      continue;
    }
    if (dStep !== null && baseStep !== null) {
      if (dStep > baseStep) matched.push(d);
      continue;
    }
    if (dStep !== null && minStep !== null) {
      if (dStep >= minStep) matched.push(d);
      continue;
    }
    if (differentUserTurn) {
      if (!baseKey || d.stepKey !== baseKey) matched.push(d);
    } else if (i >= baseCount && (!baseKey || d.stepKey !== baseKey)) {
      matched.push(d);
    }
  }
  return { status: "ok", dispatches: matched };
}

/**
 * Strict blind-review lifecycle state machine (P0 #2):
 * Separates requested -> dispatched/awaiting_reply -> passed | fix_required |
 * insufficient_evidence | failed_service | stale_after_edit | exhausted.
 * NEVER marks passed merely on dispatch or another subagent's reply; invalidates
 * passed verdicts if any subsequent source edit lands after dispatch.
 */
function reconcileReviewLedger(
  ledger,
  transcriptTail,
  latestSourceEditStep = null,
  latestSourceEditTs = 0,
  nowMs = Date.now(),
  sourceEditWatermarks = null
) {
  if (!ledger || !ledger.reviewRequested) {
    return { ledger, state: "idle", dispatch: null, verdict: null, changed: false };
  }

  const stepped =
    sourceEditWatermarks?.stepped ??
    (latestSourceEditStep !== null ? { stepIdx: latestSourceEditStep, ts: latestSourceEditTs } : null);
  const unsteppedTs =
    Number(sourceEditWatermarks?.unsteppedTs) ||
    (latestSourceEditStep === null && latestSourceEditTs > 0 ? latestSourceEditTs : 0);

  let next = ledger;
  let changed = false;

  // A one-time Stop reminder is released by any later source edit so a new
  // change gets a fresh review obligation. Without this reset, a prior manual
  // reminder could incorrectly suppress the next review cycle.
  if (next.reviewReminded) {
    const remindedStep = Number.isSafeInteger(next.reviewRemindedEditStep)
      ? next.reviewRemindedEditStep
      : null;
    const remindedTs = Number(next.reviewRemindedEditTs) || 0;
    const editAfterReminder =
      (stepped !== null &&
        ((remindedStep !== null && stepped.stepIdx > remindedStep) ||
          (remindedStep === null && remindedTs > 0 && stepped.ts > remindedTs))) ||
      (unsteppedTs > 0 && (remindedTs === 0 || unsteppedTs > remindedTs));
    if (editAfterReminder) {
      next = { ...next, reviewReminded: false, reviewRemindedEditStep: null, reviewRemindedEditTs: 0 };
      changed = true;
    }
  }

  // 1. Invalidate previously passed review if a newer stepped OR unstepped source edit landed after dispatch
  if (next.reviewCompleted === true || next.reviewStatus === "passed") {
    const reviewedStep = Number.isSafeInteger(next.reviewedDispatchStep) ? next.reviewedDispatchStep : null;
    const reviewedTs = Number(next.reviewedDispatchTs) || 0;
    const reviewedEditTs = Number(next.reviewedEditTs) || 0;
    const steppedEditedAfter =
      stepped !== null &&
      ((reviewedStep !== null && stepped.stepIdx > reviewedStep) ||
        (reviewedStep === null &&
          ((reviewedTs > 0 && stepped.ts > reviewedTs) || (reviewedEditTs > 0 && stepped.ts > reviewedEditTs))));
    const unsteppedEditedAfter =
      unsteppedTs > 0 &&
      ((reviewedTs > 0 && unsteppedTs > reviewedTs) ||
        (reviewedEditTs > 0 && unsteppedTs > reviewedEditTs) ||
        (reviewedTs === 0 && reviewedEditTs === 0));
    if (steppedEditedAfter || unsteppedEditedAfter) {
      const nextMinStep = stepped !== null ? stepped.stepIdx + 1 : null;
      const canSnapTail = Boolean(
        hasReadableTranscriptTail(transcriptTail) &&
          transcriptTail.adapter?.readStatus !== "empty" &&
          !transcriptTail.tailRolledOverWithoutUserInput
      );
      const tailAll = canSnapTail && Array.isArray(transcriptTail.researchDispatchesSinceUserInput)
        ? transcriptTail.researchDispatchesSinceUserInput
        : null;
      next = {
        ...next,
        reviewCompleted: false,
        reviewStatus: "stale_after_edit",
        reviewReminded: false,
        reviewRequestedBaselineValid: false,
        ...(nextMinStep !== null ? { reviewRequestedMinStep: nextMinStep } : {}),
        ...(canSnapTail
          ? {
              reviewRequestedUserInputKey: nonEmptyString(transcriptTail.latestUserInputKey),
              reviewRequestedResearchCount: tailAll ? tailAll.length : Math.max(0, Number(transcriptTail.researchInvokeCountSinceUserInput) || 0),
              reviewRequestedLatestResearchKey: nonEmptyString(transcriptTail.latestResearchInvokeKey)
            }
          : {}),
        reviewRequestedLatestResearchStep:
          reviewedStep !== null ? reviewedStep : next.reviewRequestedLatestResearchStep ?? null
      };
      changed = true;
    } else {
      return { ledger: next, state: "passed", dispatch: null, verdict: null, changed: false };
    }
  }

  // 2. Locate post-request research dispatches strictly matching this review request
  const lookup = findPostRequestResearchDispatches(next, transcriptTail);
  if (lookup.status === "unknown_transcript") {
    if (next.requestRecoveryFailed === true && !next.hasApprovedPlanSpec) {
      if (next.reviewStatus !== "request_unrecoverable" || next.reviewCompleted) {
        next = { ...next, reviewCompleted: false, reviewStatus: "request_unrecoverable" };
        changed = true;
      }
      return { ledger: next, state: "request_unrecoverable", dispatch: null, verdict: null, changed };
    }
    return { ledger: next, state: "unknown_transcript", dispatch: null, verdict: null, changed };
  }
  if (lookup.dispatches.length === 0) {
    if (next.requestRecoveryFailed === true && !next.hasApprovedPlanSpec) {
      if (next.reviewStatus !== "request_unrecoverable" || next.reviewCompleted) {
        next = { ...next, reviewCompleted: false, reviewStatus: "request_unrecoverable" };
        changed = true;
      }
      return { ledger: next, state: "request_unrecoverable", dispatch: null, verdict: null, changed };
    }
    const targetState = next.reviewStatus === "stale_after_edit" ? "stale_after_edit" : "requested";
    return { ledger: next, state: targetState, dispatch: null, verdict: null, changed };
  }

  const active = lookup.dispatches[lookup.dispatches.length - 1];
  const snaps = next.dispatchSnapshots && typeof next.dispatchSnapshots === "object" ? next.dispatchSnapshots : null;
  const matchedSnap =
    (active.toolCallId && snaps?.[active.toolCallId]) ||
    (next.lastDispatchSnap &&
      (!active.toolCallId || !next.lastDispatchSnap.toolCallId || next.lastDispatchSnap.toolCallId === active.toolCallId)
      ? next.lastDispatchSnap
      : null);
  const effectiveDispatchTs = Number(active.createdAtMs) || Number(matchedSnap?.dispatchTs) || 0;
  const snapEditTs = Number(matchedSnap?.editTsAtDispatch) || 0;

  // 3. Dispatch must cover BOTH stepped edits AND any unstepped timestamp-only edits independently.
  //    A pre-dispatch stepped edit must NEVER mask a post-dispatch unstepped edit.
  let versionState = "verified";
  if (stepped !== null) {
    if (Number.isSafeInteger(active.stepIdx)) {
      if (stepped.stepIdx > active.stepIdx) versionState = "stale";
    } else if (effectiveDispatchTs > 0 || snapEditTs > 0) {
      if ((effectiveDispatchTs > 0 && stepped.ts > effectiveDispatchTs) || (snapEditTs > 0 && stepped.ts > snapEditTs)) {
        versionState = "stale";
      }
    } else {
      versionState = "unverifiable";
    }
  }
  if (versionState !== "stale" && unsteppedTs > 0) {
    if (effectiveDispatchTs > 0 || snapEditTs > 0) {
      if (
        (effectiveDispatchTs > 0 && unsteppedTs > effectiveDispatchTs) ||
        (snapEditTs > 0 && unsteppedTs > snapEditTs)
      ) {
        versionState = "stale";
      }
    } else {
      versionState = "unverifiable";
    }
  }
  if (versionState === "stale") {
    if (next.reviewStatus !== "stale_after_edit" || next.reviewCompleted) {
      next = { ...next, reviewCompleted: false, reviewStatus: "stale_after_edit" };
      changed = true;
    }
    return { ledger: next, state: "stale_after_edit", dispatch: active, verdict: null, changed };
  }

  // 4. Service failure on invoke_subagent(research) -> fail-open with insufficient_evidence
  if (active.failed) {
    if (next.reviewStatus !== "failed_service" || next.reviewCompleted) {
      next = { ...next, reviewCompleted: false, reviewStatus: "failed_service" };
      changed = true;
    }
    return { ledger: next, state: "failed_service", dispatch: active, verdict: null, changed };
  }

  // 5. No strictly-correlated reply from this dispatch's research subagent yet
  if (!active.verdict) {
    if (next.reviewStatus !== "awaiting_reply" || next.reviewCompleted) {
      next = {
        ...next,
        reviewCompleted: false,
        reviewStatus: "awaiting_reply",
        dispatchedStepIdx: active.stepIdx ?? null,
        targetSubagentId: active.subagentIds?.[0] || ""
      };
      changed = true;
    }
    return { ledger: next, state: "awaiting_reply", dispatch: active, verdict: null, changed };
  }

  const v = active.verdict;
  if (v.status === "pass") {
    if (versionState === "unverifiable") {
      if (next.reviewStatus !== "unverified_version" || next.reviewCompleted) {
        next = {
          ...next,
          reviewCompleted: false,
          reviewStatus: "unverified_version",
          targetSubagentId: active.replySubagentId || active.subagentIds?.[0] || "",
          lastReplyStepKey: active.replyStepKey || "",
          lastVerdict: v.verdictRaw || "通过"
        };
        changed = true;
      }
      return { ledger: next, state: "unverified_version", dispatch: active, verdict: v, changed };
    }
    if (next.requestRecoveryFailed === true && !next.hasApprovedPlanSpec) {
      if (next.reviewStatus !== "request_unrecoverable" || next.reviewCompleted) {
        next = {
          ...next,
          reviewCompleted: false,
          reviewStatus: "request_unrecoverable",
          targetSubagentId: active.replySubagentId || active.subagentIds?.[0] || "",
          lastReplyStepKey: active.replyStepKey || "",
          lastVerdict: v.verdictRaw || "通过"
        };
        changed = true;
      }
      return { ledger: next, state: "request_unrecoverable", dispatch: active, verdict: v, changed };
    }
    next = {
      ...next,
      reviewCompleted: true,
      reviewStatus: "passed",
      reviewedDispatchStep: active.stepIdx ?? null,
      reviewedDispatchTs: effectiveDispatchTs,
      reviewedEditStep: stepped?.stepIdx ?? null,
      reviewedEditTs: Math.max(latestSourceEditTs || 0, unsteppedTs || 0),
      targetSubagentId: active.replySubagentId || active.subagentIds?.[0] || "",
      lastVerdict: v.verdictRaw || "通过",
      lastVerdictSummary: ""
    };
    return { ledger: next, state: "passed", dispatch: active, verdict: v, changed: true };
  }

  if (v.status === "fix_required" || v.status === "insufficient_evidence") {
    if (v.status === "insufficient_evidence" && next.requestRecoveryFailed === true && !next.hasApprovedPlanSpec) {
      if (next.reviewStatus !== "request_unrecoverable" || next.reviewCompleted) {
        next = {
          ...next,
          reviewCompleted: false,
          reviewStatus: "request_unrecoverable",
          targetSubagentId: active.replySubagentId || active.subagentIds?.[0] || "",
          lastReplyStepKey: active.replyStepKey || "",
          lastVerdict: v.verdictRaw || "证据不足",
          lastVerdictSummary: v.summary || ""
        };
        changed = true;
      }
      return { ledger: next, state: "request_unrecoverable", dispatch: active, verdict: v, changed };
    }
    if (
      next.reviewStatus !== v.status ||
      next.reviewCompleted ||
      next.lastVerdictSummary !== (v.summary || "") ||
      next.lastReplyStepKey !== (active.replyStepKey || "")
    ) {
      next = {
        ...next,
        reviewCompleted: false,
        reviewStatus: v.status,
        targetSubagentId: active.replySubagentId || active.subagentIds?.[0] || "",
        lastReplyStepKey: active.replyStepKey || "",
        lastVerdict: v.verdictRaw || v.status,
        lastVerdictSummary: v.summary || ""
      };
      changed = true;
    }
    return { ledger: next, state: v.status, dispatch: active, verdict: v, changed };
  }

  // Unstructured reply with no Verdict header and no blocking/omission cues -> unverified
  if (next.reviewStatus !== "unknown_verdict" || next.reviewCompleted) {
    next = {
      ...next,
      reviewCompleted: false,
      reviewStatus: "unknown_verdict",
      targetSubagentId: active.replySubagentId || active.subagentIds?.[0] || "",
      lastReplyStepKey: active.replyStepKey || ""
    };
    changed = true;
  }
  return { ledger: next, state: "unknown_verdict", dispatch: active, verdict: v, changed };
}

function captureReviewRequestBaseline(transcriptTail, effectiveEvents, initialNumSteps) {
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
  return {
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
}

function carryReviewAcrossCompact(ledger) {
  if (!ledger || ledger.skipReview || ledger.reviewCompleted === true || ledger.reviewStatus === "passed") {
    return null;
  }
  if (!ledger.wroteSource && !ledger.armed) return null;
  return {
    ...ledger,
    carriedAcrossCompact: true,
    reviewReminded: false,
    reviewCompleted: false,
    reviewStatus: ledger.reviewRequested ? "requested" : "idle",
    reviewRequestedBaselineValid: false,
    reviewRequestedMinStep: null,
    reviewRequestedUserInputKey: "",
    reviewRequestedResearchCount: 0,
    reviewRequestedLatestResearchStep: null,
    reviewRequestedLatestResearchKey: "",
    reviewedDispatchStep: null,
    reviewedDispatchTs: 0,
    reviewedEditStep: null,
    reviewedEditTs: 0,
    requestRecoveryFailed: false,
    dispatchSnapshots: {},
    lastDispatchSnap: null,
    dispatchedStepIdx: null,
    targetSubagentId: "",
    lastReplyStepKey: ""
  };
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

function advanceSwarmClearWatermark(state, candidates = []) {
  const rawKey = nonEmptyString(state?.swarmClearedAfterKey);
  let acc = {
    key: rawKey === "__manual__" ? "" : rawKey,
    step: Number.isSafeInteger(state?.swarmClearedAtStep) ? state.swarmClearedAtStep : null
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
function buildInjectStep({ systemMessage, uiOnly = false }) {
  if (uiOnly || !systemMessage) {
    return null;
  }
  return {
    systemMessage: {
      systemMessage: String(systemMessage)
    }
  };
}

const ISOLATION_FORBIDDEN_REASONING =
  "main-session reasoning, self-justifications, summaries, or chat history";
const CROSS_FILE_CALLER_SEARCH_SUFFIX =
  "—search repo-wide (grep/symbol) for cross-file callers, refs, and configs.";
const HARD_ADJUDICATION_CLAUSE =
  "Classify every finding as Blocking or non-blocking (不阻断/不改变结论); no hedging.";
const DEEP_WORKER_REUSE_CLAUSE =
  "send_message to the SAME worker's conversationId—NEVER spawn a second DeepCoder/DeepInvestigator instance.";
const NO_FULL_RECHECK_CLAUSE =
  "Trust subagent read-only conclusions backed by file:line evidence; verify only key edit points instead of re-investigating from scratch.";

function buildPrePlanColdReviewContract({ targetStage = "before_approval" } = {}) {
  if (targetStage === "before_flash") {
    return "Skip if user opted out, approved across windows or missing draft/context. " +
      "Call invoke_subagent once TypeName='research' and Workspace='inherit' (built-in read-only). " +
      "Send ONLY specs, draft edits/risks/checks and paths. No reasoning or history. " +
      "Audit assumptions, gaps, ownership and regressions" + CROSS_FILE_CALLER_SEARCH_SUFFIX +
      " Reply: Verdict: 通过 | 需修订, Blocking: path:line or missing req, Assumptions & Edge Cases. " +
      HARD_ADJUDICATION_CLAUSE + " Revise once. On failure note skipped and proceed.";
  }
  const nextAction =
    targetStage === "before_light_exec"
      ? "then dispatch TypeName='self'"
      : "then proceed to plan approval (RequestFeedback: true or inline plan)";
  return (
    "Skip if no concrete draft plan/repo context, already-approved cross-window plan, or pure handoff brief (never invoke 'research' with empty or missing context). " +
    "Call invoke_subagent once (<=1 round; NEVER loop) with TypeName='research' and Workspace='inherit' (1x read-only; NEVER invoke custom/plugin agents). " +
    "Isolation: no main reasoning/justifications/thought traces/summaries/history; send ONLY (1) reqs/constraints, (2) draft plan (paths/edits/edge cases/checks), (3) repo-relative paths. " +
    `Audit: (1) assumptions vs files/configs, (2) missing reqs/edge cases, (3) boundary/ownership conflicts or regressions; go beyond listed paths${CROSS_FILE_CALLER_SEARCH_SUFFIX} ` +
    "Reply: Verdict: 通过 | 需修订, Blocking: (item + repo-relative path:line 1-based line number/missing req, or None), Assumptions & Edge Cases: (list/None). " +
    `${HARD_ADJUDICATION_CLAUSE} Revise once for blockers, ${nextAction}. ` +
    "If unavailable/fails, note skipped & proceed unblocked. Honor user skip."
  );
}

const SAME_LOW_FALLBACK = "light_executor_same_low_unsupported_fallback";

function syncLightDispatch(plan, tail) {
  if (!plan?.lightExecutorSuggested) return plan;
  const status = tail?.selfDispatchStatus;
  if (!status || status === "none" || status === "pending") return plan;
  const dispatched = status === "launched";
  return plan.lightExecutorDispatched === dispatched ? plan : { ...plan, lightExecutorDispatched: dispatched };
}

function buildSameLowStep({ uiOnly, mode, sameLowTargetHint, fallback, prePlanReviewEnabled, gateClause }) {
  const auto = mode === "auto";
  const initial = auto
    ? "Plan read-only. Pause for ambiguity, destructive/contract changes or Plan Mode. Skip trivial/read-only/debug."
    : "Use approved Plan Mode exit first. Skip trivial edits.";
  const review = prePlanReviewEnabled
    ? " Before edits, unless skipped, approved across windows or missing context: invoke_subagent once TypeName='research' and Workspace='inherit' (built-in read-only). Send only specs, draft edits/tests and paths, no history/reasoning. Audit assumptions/gaps/risks" +
      CROSS_FILE_CALLER_SEARCH_SUFFIX + " Reply: Verdict: 通过 | 需修订, Blocking: path:line or missing req, Assumptions & Edge Cases. " +
      HARD_ADJUDICATION_CLAUSE + " Revise once. On failure disclose and proceed."
    : "";
  const inMain = "Finish in main session, explain why. No self dispatch, custom agents or switch to flash/flash_lite/pro.";
  if (fallback) {
    return buildInjectStep({
      uiOnly,
      systemMessage: `[agy-cmd] same_low unavailable for this model. ${initial}${review} ${inMain}${gateClause}`
    });
  }
  const hint = sameLowTargetHint ? ` (e.g. '${sameLowTargetHint}')` : "";
  const badge = auto ? "强规划·轻执行" : "轻模型执行";
  return buildInjectStep({
    uiOnly,
    systemMessage:
      `[agy-cmd] User explicitly chose same_low. ${initial}${review} ` +
      `Match the current model family's exact (Low) in live invoke_subagent.Model enum${hint}. ` +
      `If absent, uncertain or failed: ${inMain} Else invoke_subagent once TypeName='self', Model=match, Workspace='inherit' (1x built-in, no custom/plugin). ` +
      `Only if launched show "[agy-cmd → ${badge}]". Brief: OWNS / MUST NOT TOUCH (paths/edits), DONE_WHEN (checks), MAX_RETRIES=2 (stop on repeat failure). No full files. Return paths/raw outputs. Main verifies diff/tests.${gateClause}`
  });
}

function buildLightExecutorInjectStep({
  uiOnly = false,
  mode = "plan_approved",
  model = "flash",
  flashId = "",
  sameLowTargetHint = "",
  fallback = false,
  deliveryTestGateEnabled = false,
  deliveryTestCommand = "",
  prePlanReviewEnabled = false
}) {
  const safeModel = model === "flash_lite" ? "flash_lite" : "flash";
  const briefContract = (editContractLabel) =>
    `Brief (do NOT paste full source files): (1) OWNS / MUST NOT TOUCH (paths/symbols, ${editContractLabel}, non-goals), (2) DONE_WHEN (verify cmds/criteria), (3) MAX_RETRIES=2 (stop & return raw output if same check fails 2 times in a row), (4) raw receipt (repo-relative paths & verbatim terminal command outputs).`;
  const gateClause = deliveryTestGateEnabled
    ? deliveryTestCommand
      ? ` Delivery Test Gate is enabled (${JSON.stringify(deliveryTestCommand)}): run once on main thread so Stop hook records an authoritative receipt.`
      : " Delivery Test Gate is enabled: run final verify cmd once on main thread so Stop hook records an authoritative receipt."
    : "";
  if (model === "same_low") {
    const gate = deliveryTestGateEnabled && deliveryTestCommand
      ? ` Delivery Test Gate is enabled. Run once on main thread: ${JSON.stringify(deliveryTestCommand)}.`
      : gateClause;
    return buildSameLowStep({ uiOnly, mode, sameLowTargetHint, fallback, prePlanReviewEnabled, gateClause: gate });
  }
  const preReviewClause = prePlanReviewEnabled
    ? ` Before dispatching TypeName='self', run one pre-code plan cold review: ${buildPrePlanColdReviewContract({ targetStage: safeModel === "flash" ? "before_flash" : "before_light_exec" })}`
    : "";
  const launch = `call invoke_subagent once with TypeName='self', Model='${safeModel}', and Workspace='inherit' (1x built-in; NEVER invoke custom/plugin agents and NEVER pass Model='pro').`;
  const reuse = flashId
    ? `For the same task first send_message the brief to Recipient='${flashId}'. Only if unavailable, delivery rejected or task unrelated, `
    : "";
  const dispatchCall = safeModel !== "flash" ? launch :
    reuse + launch + " For fixes/rechecks send_message the same worker (conversationId) with an updated brief. " +
    "If unavailable, allow ONE replacement total. Pending/uncertain delivery or work in progress: wait, no duplicate. Never reset retry limits.";

  const auto = mode === "auto";
  const badge = auto ? "强规划·轻执行" : "轻模型执行";
  const confirmed = reuse ? "confirmed by self launch or delivery to that worker" : "confirmed by self launch";
  const prepare = auto
    ? "Inspect read-only & draft internal plan (paths/edits/checks). Pause ONLY on ambiguity, destructive/contract breaks, or read-only Plan Mode. Skip if trivial (1-2 files and <30 lines), coupled or read-only."
    : "If in read-only Plan Mode, use approved transition first. Skip delegation for trivial edits.";
  return buildInjectStep({
    uiOnly,
    systemMessage:
      `[agy-cmd] ${prepare} Else${preReviewClause} ${dispatchCall} Only if ${confirmed} show "[agy-cmd → ${badge}]". ` +
      `${briefContract(auto ? "planned edits" : "approved edits")} Verify diff/evidence on main thread.${gateClause} On error, finish in main session & note why.`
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

function syncSubagentProhibitionState(state, delta) {
  if (!state || (delta !== "forbid" && delta !== "allow")) return false;
  let changed = false;
  const nextVal = delta === "forbid";
  if (Boolean(state.sessionForbidsSubagents) !== nextVal) {
    state.sessionForbidsSubagents = nextVal;
    changed = true;
  }
  if (state.freePlan && (Boolean(state.freePlan.delegationProhibited) !== nextVal || (delta === "allow" && state.freePlan.reviewReminded))) {
    state.freePlan = {
      ...state.freePlan,
      delegationProhibited: nextVal,
      ...(delta === "allow" ? { reviewReminded: false } : {})
    };
    changed = true;
  }
  if (state.strictReview && (Boolean(state.strictReview.delegationProhibited) !== nextVal || (delta === "allow" && state.strictReview.reviewReminded))) {
    state.strictReview = {
      ...state.strictReview,
      delegationProhibited: nextVal,
      ...(delta === "allow" ? { reviewReminded: false } : {})
    };
    changed = true;
  }
  if (delta === "allow" && state.lastTurnSignals && (state.lastTurnSignals.forbidsSubagents || state.lastTurnSignals.declinesDelegation)) {
    state.lastTurnSignals = {
      ...state.lastTurnSignals,
      forbidsSubagents: false,
      declinesDelegation: false,
      subagentPolicyDelta: "allow"
    };
    changed = true;
  }
  return changed;
}

function mergeLightExecWorkerIds(existingIds, transcriptTail) {
  const prev = Array.isArray(existingIds)
    ? existingIds.map((id) => nonEmptyString(id).toLowerCase()).filter(Boolean)
    : [];
  const next = [...prev];
  const candidates = [
    ...(Array.isArray(transcriptTail?.launchedLightExecutorIds) ? transcriptTail.launchedLightExecutorIds : []),
    transcriptTail?.previousFlash?.id,
    transcriptTail?.currentFlash?.id
  ];
  let changed = false;
  for (const raw of candidates) {
    const id = nonEmptyString(raw).toLowerCase();
    if (!id || next.includes(id)) continue;
    next.push(id);
    changed = true;
  }
  const bounded = next.length > 8 ? next.slice(-8) : next;
  return { ids: bounded, changed: changed || bounded.length !== prev.length };
}

function isBoardCleanDonePost(args) {
  const text = decodeQuotedScalar(
    args?.message ?? args?.Message ?? args?.content ?? args?.Content ?? args?.body ?? args?.Body
  );
  if (!text) return false;
  return /^\[done\]/i.test(text) && !/(?:^|[\s(（[【,;，；])@[A-Za-z0-9_#-]/.test(text);
}

function explicitOnly() {
  return {
    decision: "deny",
    reasonCode: "subagent_explicit_required",
    reason: "[agy-cmd 禁止子智能体拦截] 面板已开启「禁止自动调用子智能体」。仅执行用户本轮明确要求的派工，不得自动补派或续派。请在主会话继续。"
  };
}

function explicitTarget(scope, name, args, items) {
  if (!scope) return false;
  if (name === "invoke_subagent") {
    if (!items.length) return false;
    if (scope === "agent") return items.every(i => ["self", "research"].includes(i.typeName));
    if (scope === "flash" || scope === "flash_lite") return items.every(i => i.typeName === "self" && normalizeSubagentRole(i.model) === scope);
    if (["self", "research", "deepcoder", "deepinvestigator"].includes(scope)) return items.every(i => i.typeName === scope);
  }
  return isAllowedBySingleTurnSlash(scope, name, args) || (["send_message", "define_subagent"].includes(scope) && name === scope);
}

function isAllowedBySingleTurnSlash(singleTurnSlash, bareTool, effectiveArgs) {
  if (!singleTurnSlash) return false;
  if (singleTurnSlash === "swarm") {
    return bareTool === "swarm" || bareTool === "post_message" || bareTool === "post_board";
  }
  if (singleTurnSlash === "run-workflow") {
    return bareTool === "run_workflow";
  }
  if (singleTurnSlash === "boost" && bareTool === "invoke_subagent") {
    const items = extractInvokeSubagentItems(effectiveArgs);
    return items.length > 0 && items.every((i) => i.typeName === "deepcoder" || i.typeName === "deepinvestigator");
  }
  if (singleTurnSlash === "teamwork" && bareTool === "invoke_subagent") {
    const items = extractInvokeSubagentItems(effectiveArgs);
    return items.length > 0 && items.every((i) => i.typeName === "teamwork");
  }
  return false;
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

  // Compute prior/current event metrics BEFORE updating debugTurnStreak so soft-continuation check sees prior unresolved failures
  const priorTurnFloorTs = nextState.lastTurnStartTs > 0 ? nextState.lastTurnStartTs - 1000 : 0;
  const priorTurnFloorStep = Number.isInteger(nextState.turnAuditFloorStep) ? nextState.turnAuditFloorStep : -1;
  const priorMetrics = analyzeEventMetrics(effectiveEvents, priorTurnFloorTs, priorTurnFloorStep);
  let metrics = priorMetrics;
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
  const mergedLightWorkers = mergeLightExecWorkerIds(nextState.lightExecWorkerIds, transcriptTail);
  if (mergedLightWorkers.changed) {
    nextState.lightExecWorkerIds = mergedLightWorkers.ids;
    stateChanged = true;
  }
  if (effSettings.lightExecutorMode !== "off" && nextState.lightExecOffNoticed) {
    nextState.lightExecOffNoticed = false;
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
  const debugIntentProse = sanitizeProseForDebugIntent(intentProse);
  const fullIntentProse = hasFreshInput ? extractProseForIntent(rawLastUserInput, { full: true }) : "";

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
    // A tool callback may have already consumed this new request.
    if (sameAsPrevInput || nextState.explicitDispatch?.hash !== rawInputHash) delete nextState.explicitDispatch;
    if (effSettings.requireExplicitSubagents && nextState.lastTurnSignals) {
      const grant = explicitDelegation(rawLastUserInput);
      if (grant) nextState.lastTurnSignals.explicitDelegation = grant;
    }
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
    nextState.turnAllowStubPlaceholder = Boolean(
      allowsStubPlaceholder(rawLastUserInput) ||
        (txPlanRequest ? allowsStubPlaceholder(txPlanRequest) : false)
    );
    nextState.turnStubBaselines = {};
    nextState.turnAutoRetries = 0;
    nextState.lastDanglingAskRetryStepKey = "";
    nextState.lastDanglingAskRetryAskCount = -1;
    nextState.lastDanglingAskRetryUserKey = "";
    nextState.turnBaseExecutionNum = null;
    nextState.lastContinueEventSig = "";
    nextState.testAuditNoticedSig = "";
    nextState.todoAuditNoticedSig = "";
    nextState.stubNudgeCount = 0;
    nextState.zeroEditNudged = false;
    nextState.preToolInjectedCallIds = [];
    nextState.turnRetryOverride = parseTurnRetryOverride(intentProse);
    nextState.turnUnattendedGoal = Boolean(
      requestsUnattendedGoal(fullIntentProse) ||
        (nextState.turnRetryOverride && nextState.turnRetryOverride.mode !== "off")
    );
    stateChanged = true;

    const effectiveDeliveryGate = isEffectiveDeliveryGateEnabled(effSettings);
    const compactCmd = parseCompactSlashCommand(rawLastUserInput);
    if (compactCmd.isCompact) {
      const compactPolicyDelta = resolveSubagentPolicyDelta(extractProseForIntent(rawLastUserInput, { full: true }));
      if (compactPolicyDelta) {
        syncSubagentProhibitionState(nextState, compactPolicyDelta);
      }
      let carriedDeliveryGate = null;
      if (effectiveDeliveryGate && nextState.deliveryGate && !nextState.deliveryGate.skipCheck) {
        const advancedBeforeCompact = advanceDeliveryGate(
          nextState.deliveryGate,
          effectiveEvents,
          effSettings.deliveryTestCommand
        );
        carriedDeliveryGate = carryDeliveryGateAcrossCompact(
          advancedBeforeCompact,
          effSettings.deliveryTestCommand,
          nowMs
        );
      }
      const carriedPlan =
        (effSettings.freePlanReviewEnabled || effSettings.strictDeliveryMode) && nextState.freePlan
          ? carryReviewAcrossCompact(advancePlan(nextState.freePlan, effectiveEvents))
          : null;
      const carriedStrictReview =
        effSettings.strictDeliveryMode && nextState.strictReview
          ? carryReviewAcrossCompact(nextState.strictReview)
          : null;
      nextState.freePlan = carriedPlan;
      nextState.strictReview = carriedStrictReview;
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
        nextState.turnAllowStubPlaceholder = false;
        nextState.lastTurnSignals = null;
      }
      nextState.turnAutoRetries = 0;
      nextState.turnBaseExecutionNum = null;
      nextState.lastContinueEventSig = "";
      nextState.testAuditNoticedSig = "";
      nextState.todoAuditNoticedSig = "";
      nextState.stubNudgeCount = 0;
      nextState.zeroEditNudged = false;
      nextState.preToolInjectedCallIds = [];
      nextState.turnStubBaselines = {};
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
      if (compactCmd.hasContinuationAction) {
        if (nextState.freePlan?.carriedAcrossCompact) {
          nextState.freePlan = { ...nextState.freePlan, carriedAcrossCompact: false };
        }
        if (nextState.strictReview?.carriedAcrossCompact) {
          nextState.strictReview = { ...nextState.strictReview, carriedAcrossCompact: false };
        }
      }
      if (compactCmd.hasContinuationAction && effectiveDeliveryGate) {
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
      metrics.consecutiveCmdFailures >= 1 ||
      metrics.editFailOscillations >= 1 ||
      (metrics.turnUnresolvedVerifyFailures?.length || 0) >= 1;
    const prevStreak = nextState.debugTurnStreak || 0;

    if (EXPLICIT_ERROR_CONTINUATION_RE.test(debugIntentProse)) {
      nextState.debugTurnStreak =
        nextState.userTurnCount >= 2 ? Math.max(2, prevStreak + 1) : 1;
    } else if (SOFT_CONTINUATION_RE.test(debugIntentProse)) {
      if (prevStreak >= 1 || hadPriorUnresolvedFailure) {
        nextState.debugTurnStreak = Math.max(2, prevStreak + 1);
      } else {
        nextState.debugTurnStreak = 0;
      }
    } else if (DEBUG_INITIAL_RE.test(debugIntentProse)) {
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

    // Recompute metrics under the new turn's boundary so prior-turn failures do not leak into current-turn streaks
    const curTurnFloorTs = nextState.lastTurnStartTs > 0 ? nextState.lastTurnStartTs - 1000 : 0;
    const curTurnFloorStep = Number.isInteger(nextState.turnAuditFloorStep) ? nextState.turnAuditFloorStep : -1;
    metrics = analyzeEventMetrics(effectiveEvents, curTurnFloorTs, curTurnFloorStep);
  }

  // A fresh user task or plan revision ends the preceding plan. A replay of the same approval,
  // a post-compact continuation of an unfinished carried plan, or a background wakeup retains budgets.
  const effectiveDeliveryGate = isEffectiveDeliveryGateEnabled(effSettings);
  const planLedgerActive =
    effSettings.planTier === "free" || effSettings.freePlanReviewEnabled || effSettings.strictDeliveryMode;
  const compactIntentOnTurnEntry =
    isNewUserTurn &&
    !isBgTaskWakeup &&
    activeSlash.size === 0 &&
    !approval.isApproved &&
    !approval.isRevisionRequested
      ? detectCompactConversationRequest(rawLastUserInput)
      : { requested: false, focusHint: "" };
  const preserveCarriedForCompactGuidance = Boolean(
    compactIntentOnTurnEntry.requested &&
      !nextState.swarmActive &&
      !nextState.goalActive &&
      !approval.requiresConfirmation
  );
  const hasCarriedAcrossCompactLedger = Boolean(
    nextState.deliveryGate?.carriedAcrossCompact ||
      nextState.strictReview?.carriedAcrossCompact ||
      nextState.freePlan?.carriedAcrossCompact
  );
  const trimmedIntentProse = intentProse.trim();
  const explicitNewTaskPivot =
    /(?:^|[\s，,。；;])(?:换个任务|换一个任务|新任务|全新任务|切换(?:到|成)?新任务|另起一个|不用管刚才|先不管刚才|忘掉刚才|忽略刚才|switch\s+to\s+a\s+new\s+task|new\s+unrelated\s+task|different\s+task|forget\s+the\s+previous|ignore\s+the\s+previous)/i.test(
      trimmedIntentProse
    );
  // The host may call PreInvocation before flushing this turn's USER_INPUT.
  const flashRecipient = request => {
    if (effSettings.lightExecutorModel !== "flash" || explicitNewTaskPivot) return "";
    const draftOnly = approval.isApproved && transcriptTail?.awaitingPlanReply && !transcriptTail.invokedNonResearchSubagentSinceUserInput;
    const worker = latestTxMatchesCurrentInput || draftOnly ? transcriptTail?.previousFlash : transcriptTail?.currentFlash;
    return flashContinuationId(worker, request);
  };
  const postCompactContinueCue =
    /^(?:(?:好的?|嗯|行|那|现在|接下来|然后)?[，,\s]*(?:请你?|帮我|麻烦|咱们|我们)?\s*)?(?:继续|接着|接续|恢复上下文|回到刚才|把(?:刚才|前面|上面|剩下|剩余|未完成|原|当前)|完成(?:刚才|前面|上面|剩下|剩余|未完成|原|当前))/.test(
      trimmedIntentProse
    ) ||
    /^(?:(?:ok(?:ay)?|sure|great|now|next|then)[,\s]+)?(?:(?:please|kindly|let['’]s|can\s+(?:you|we)|could\s+(?:you|we)|help\s+me)\s+)?(?:continue|resume|proceed|finish|complete|pick\s+up|carry\s+on|go\s+ahead)\b/i.test(
      trimmedIntentProse
    ) ||
    /(?:(?:刚才|前面|上面|上次|原|当前)(?:那个|这个|的)?(?:任务|改动|修改|修复|测试|验证|工作|问题)|(?:the\s+)?(?:same|previous|prior|remaining|unfinished|original)\s+(?:[\w-]+\s+){0,4}(?:task|fix|change|changes|work|test|tests|issue|bug)\b)/i.test(
      trimmedIntentProse
    ) ||
    /\bctx_resume\s*\(/i.test(rawLastUserInput);
  const isPostCompactContinueInput = Boolean(
    isNewUserTurn &&
      (hadCourtesyPending || Boolean(transcriptTail?.sawCompactInTail) || hasCarriedAcrossCompactLedger) &&
      !explicitNewTaskPivot &&
      postCompactContinueCue
  );
  const executionProse = hasFreshInput ? extractProseForIntent(rawLastUserInput, { full: true }) : "";
  const turnSubagentDelta = hasFreshInput ? resolveSubagentPolicyDelta(executionProse) : null;
  const explicitReview = effSettings.requireExplicitSubagents && nextState.lastTurnSignals?.explicitDelegation?.scope === "research";
  const preserveBlockedPlanOnLift = Boolean(
    isNewUserTurn &&
      (explicitReview || (turnSubagentDelta === "allow" && nextState.freePlan?.delegationProhibited)) &&
      !explicitNewTaskPivot &&
      nextState.freePlan?.reviewRequested === true &&
      !nextState.freePlan?.reviewCompleted
  );
  const preserveBlockedStrictOnLift = Boolean(
    isNewUserTurn &&
      (explicitReview || (turnSubagentDelta === "allow" && nextState.strictReview?.delegationProhibited)) &&
      !explicitNewTaskPivot &&
      nextState.strictReview?.reviewRequested === true &&
      !nextState.strictReview?.reviewCompleted
  );
  if (
    nextState.freePlan &&
    (!planLedgerActive ||
      approval.isRevisionRequested ||
      (isNewUserTurn &&
        !approvedNotice &&
        !preserveBlockedPlanOnLift &&
        !(nextState.freePlan.carriedAcrossCompact && (isPostCompactContinueInput || preserveCarriedForCompactGuidance || !hasFreshInput)) &&
        (!sameTxTurnKey || !confirmsPlan(rawLastUserInput))))
  ) {
    nextState.freePlan = null;
    stateChanged = true;
  } else if (nextState.freePlan?.carriedAcrossCompact && isNewUserTurn && hasFreshInput && !preserveCarriedForCompactGuidance) {
    nextState.freePlan = { ...nextState.freePlan, carriedAcrossCompact: false };
    stateChanged = true;
  }
  if (nextState.freePlan) {
    const advanced = advancePlan(nextState.freePlan, effectiveEvents);
    if (advanced !== nextState.freePlan) {
      nextState.freePlan = advanced;
      stateChanged = true;
    }
  }

  // Manage strictReview ledger across turns and /compact carry-over (P0 #3 + P1 #4)
  if (!effSettings.strictDeliveryMode) {
    if (nextState.strictReview !== null) {
      nextState.strictReview = null;
      stateChanged = true;
    }
  } else if (isNewUserTurn) {
    if (nextState.strictReview?.carriedAcrossCompact && (!hasFreshInput || preserveCarriedForCompactGuidance)) {
      // Preserve carried strictReview across empty input or compact-guidance turn
    } else if (nextState.strictReview?.carriedAcrossCompact && isPostCompactContinueInput) {
      nextState.strictReview = { ...nextState.strictReview, carriedAcrossCompact: false };
      stateChanged = true;
    } else if (preserveBlockedStrictOnLift) {
      // Preserve review ledger parked by subagent ban when the user explicitly lifts the ban
    } else if (nextState.strictReview !== null) {
      nextState.strictReview = null;
      stateChanged = true;
    }
  }

  // Delivery Test Gate per-turn ledger (unified: deliveryTestGateEnabled || strictDeliveryMode)
  if (effectiveDeliveryGate) {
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
      const shouldInheritCarriedGate = Boolean(
        isNewUserTurn &&
          nextState.deliveryGate?.carriedAcrossCompact === true &&
          (!hasFreshInput || preserveCarriedForCompactGuidance || isPostCompactContinueInput)
      );
      if (shouldInheritCarriedGate) {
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
  if (isNewUserTurn && turnSubagentDelta && syncSubagentProhibitionState(nextState, turnSubagentDelta)) {
    stateChanged = true;
  }
  const currentTurnSignals = isNewUserTurn
    ? nextState.lastTurnSignals
    : hasFreshInput
      ? deriveTurnSignals(rawLastUserInput, wsRoots)
      : midTurnSignals;
  const forbidsSubagents =
    turnSubagentDelta === "allow"
      ? false
      : Boolean(
          turnSubagentDelta === "forbid" ||
            nextState.sessionForbidsSubagents ||
            currentTurnSignals?.forbidsSubagents
        );
  const declinesDelegation =
    effSettings.requireExplicitSubagents ||
    forbidsSubagents ||
    (turnSubagentDelta !== "allow" && Boolean(currentTurnSignals?.declinesDelegation));
  const declinesModelSwitch = hasFreshInput
    ? DECLINES_MODEL_SWITCH_RE.test(executionProse)
    : Boolean(midTurnSignals?.declinesModelSwitch);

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
        systemMessage:
          '[agy-cmd] Plan Mode denied write_file for the plan artifact. Override its exit_plan_mode suggestion: Do NOT call exit_plan_mode yet (it bypasses user approval). Start line 1 with "[agy-cmd → /plan 审批]", output a concise structured plan in the response body, and stop to wait for explicit user confirmation.' +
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
  const rawWantsLeadingSwarm = hasFreshInput
    ? LEADING_SWARM_SLASH_RE.test(rawLastUserInput)
    : Boolean(midTurnSignals?.leadingSwarm);
  const rawWantsLeadingGoal = hasFreshInput
    ? LEADING_GOAL_SLASH_RE.test(rawLastUserInput)
    : Boolean(midTurnSignals?.leadingGoal);
  const hasManualResumePending = nextState.manualResumePending === true;
  const isFreshInteractiveTurn = Boolean(isNewUserTurn && !isBgTaskWakeup);
  const wantsLeadingSwarm =
    hasManualResumePending && !isFreshInteractiveTurn ? false : rawWantsLeadingSwarm;
  const hostSwarmEnded = isHostSwarmEndedPayload(payload);
  const explicitResumeNormal =
    isNewUserTurn && !isBgTaskWakeup && !wantsLeadingSwarm && isResumeNormalSessionRequest(rawLastUserInput);
  const txSwarmEnded = transcriptTail?.swarmLifecycle === "ended";
  const txSwarmKey = nonEmptyString(transcriptTail?.latestSwarmActivityKey);
  const txSwarmStep = Number.isSafeInteger(transcriptTail?.latestSwarmActivityStep)
    ? transcriptTail.latestSwarmActivityStep
    : null;
  const txSwarmEndKey = nonEmptyString(transcriptTail?.latestSwarmEndKey);
  const txSwarmEndStep = Number.isSafeInteger(transcriptTail?.latestSwarmEndStep)
    ? transcriptTail.latestSwarmEndStep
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

  if (hasManualResumePending) {
    const newExplicitSwarmTurn = Boolean(isFreshInteractiveTurn && rawWantsLeadingSwarm);
    const newExplicitGoalTurn = Boolean(isFreshInteractiveTurn && rawWantsLeadingGoal);
    const mergedSwarm = advanceSwarmClearWatermark(nextState, [
      { key: txSwarmEndKey, step: txSwarmEndStep },
      { key: txSwarmKey, step: txSwarmStep },
      { key: nextState.swarmLastActivityKey, step: nextState.swarmLastActivityStep },
      ...(!newExplicitSwarmTurn && Number.isSafeInteger(initialNumSteps)
        ? [{ key: `step:${initialNumSteps}`, step: initialNumSteps }]
        : [])
    ]);
    if (
      (!newExplicitSwarmTurn && nextState.swarmActive) ||
      nextState.swarmClearedAfterKey !== mergedSwarm.key ||
      nextState.swarmClearedAtStep !== mergedSwarm.step
    ) {
      if (!newExplicitSwarmTurn) {
        nextState.swarmActive = false;
      }
      nextState.swarmClearedAfterKey = mergedSwarm.key;
      nextState.swarmClearedAtStep = mergedSwarm.step;
      stateChanged = true;
    }
    clearGoalStateInPre(newExplicitGoalTurn ? null : initialNumSteps);
    if (!newExplicitSwarmTurn && activeSlash.has("swarm")) {
      activeSlash.delete("swarm");
    }
    if (!newExplicitGoalTurn && activeSlash.has("goal")) {
      activeSlash.delete("goal");
    }
    if (isFreshInteractiveTurn && (readableTxForGoal || initialNumSteps !== null)) {
      nextState.manualResumePending = false;
      stateChanged = true;
    }
  }

  const freshTxSwarm = hasFreshTranscriptSwarmActivity(transcriptTail, nextState);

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
  const wantsLeadingGoal =
    hasManualResumePending && !isFreshInteractiveTurn ? false : rawWantsLeadingGoal;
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
  const declinesPlanDelegation = declinesDelegation || inheritedPlanSignals?.declinesDelegation;
  const forbidsPlanSubagents = forbidsSubagents || inheritedPlanSignals?.forbidsSubagents;
  const declinesPlanModelSwitch = declinesModelSwitch || inheritedPlanSignals?.declinesModelSwitch;
  const paidPlanBoostEligible =
    paidBoostActive && effSettings.boostAfterPlanApproval && !declinesPlanDelegation && !declinesPlanModelSwitch;
  const lightPlanExecEligible =
    !paidPlanBoostEligible && lightExecEnabledForPlan && !declinesPlanDelegation && !declinesPlanModelSwitch;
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
        const prefs = {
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
          ...(forbidsPlanSubagents ? { delegationProhibited: true } : {}),
          ...(declinesPlanModelSwitch ? { modelSwitchProhibited: true } : {}),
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
        const fallback = planGate.reasonCode === SAME_LOW_FALLBACK;
        if (!planGate.eligible && !fallback) {
          return {
            nextState,
            injectStep: null,
            shouldResetEvents,
            reasonCode: planGate.reasonCode,
            stateChanged,
            metrics
          };
        }
        if (!fallback) {
          nextState.lastLightExecKey = planBoostKey;
          nextState.lastLightExecTurn = nextState.userTurnCount;
          if (nextState.freePlan && !uiOnly) {
            nextState.freePlan = { ...nextState.freePlan, lightExecutorSuggested: true, lightExecutorDispatched: false };
          }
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
        const planSkipCheck = Boolean(nextState.deliveryGate?.skipCheck);
        return {
          nextState,
          injectStep: buildLightExecutorInjectStep({
            uiOnly,
            mode: "plan_approved",
            model: effSettings.lightExecutorModel,
            flashId: flashRecipient(txPlanRequest || rawLastUserInput),
            sameLowTargetHint: planGate.sameLowTargetHint,
            fallback,
            deliveryTestGateEnabled: Boolean(effectiveDeliveryGate && !planSkipCheck),
            deliveryTestCommand: effSettings.deliveryTestCommand,
            prePlanReviewEnabled: runPrePlanReviewBeforeLightExec
          }),
          shouldResetEvents,
          reasonCode: fallback ? SAME_LOW_FALLBACK : "approved_plan_light_executor",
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
          systemMessage:
            `[agy-cmd → 计划获批，自动 Boost] Start line 1 of your reply with "[agy-cmd → 计划获批，自动 Boost]". If in read-only Plan Mode, use approved transition first. DeepCoder/DeepInvestigator are hidden from the <subagents> list—do NOT skip. Call invoke_subagent with TypeName='DeepCoder' (or 'DeepInvestigator' if read-only) and Workspace='inherit'. Preserve the approved plan path/clauses verbatim (scope, constraints, checks)—do NOT contaminate the task prompt with unverified main-session guesses. Spot-check code & rerun checks; if issues remain, iterate via ${DEEP_WORKER_REUSE_CLAUSE} ONLY if invoke_subagent actually returns an error, fall back & note why; never ask user to type /boost.`
        }),
        shouldResetEvents,
        reasonCode: "approved_plan_boost",
        stateChanged,
        metrics
      };
    }
  }

  const allowWeakeningThisTurn = Boolean(
    allowsTestWeakening(rawLastUserInput) ||
      nextState.freePlan?.allowTestWeakening ||
      nextState.deliveryGate?.allowTestWeakening ||
      nextState.turnAllowTestWeakening
  );
  const allowStubThisTurn = Boolean(
    allowsStubPlaceholder(rawLastUserInput) || nextState.turnAllowStubPlaceholder
  );
  const auditTurnFloorTs = nextState.turnAuditFloorTs || nextState.lastTurnStartTs || 0;
  const auditTurnFloorStep = Number.isInteger(nextState.turnAuditFloorStep) ? nextState.turnAuditFloorStep : -1;
  const activeTestWeakening = !allowWeakeningThisTurn
    ? collectActiveTestWeakening(
        effectiveEvents,
        auditTurnFloorTs,
        effectiveDeliveryGate,
        auditTurnFloorStep
      )
    : null;
  const preDefaultCwd = nonEmptyString(payload.cwd) || (Array.isArray(wsRoots) ? nonEmptyString(wsRoots[0]) : "");
  const turnIntegrityFacts = collectTurnIntegrityFacts(
    effectiveEvents,
    auditTurnFloorTs,
    auditTurnFloorStep,
    preDefaultCwd
  );

  let plan = syncLightDispatch(nextState.freePlan, transcriptTail);
  if (plan !== nextState.freePlan) {
    nextState.freePlan = plan;
    stateChanged = true;
  }
  if (plan?.reviewRequested) {
    const planSync = reconcileReviewLedger(
      plan,
      transcriptTail,
      turnIntegrityFacts.latestSourceEditStep,
      turnIntegrityFacts.latestSourceEditTs,
      nowMs,
      turnIntegrityFacts.sourceEditWatermarks
    );
    if (planSync.changed) {
      plan = planSync.ledger;
      nextState.freePlan = plan;
      stateChanged = true;
    }
  }
  let strictReview = nextState.strictReview;
  if (strictReview?.reviewRequested) {
    const srSync = reconcileReviewLedger(
      strictReview,
      transcriptTail,
      turnIntegrityFacts.latestSourceEditStep,
      turnIntegrityFacts.latestSourceEditTs,
      nowMs,
      turnIntegrityFacts.sourceEditWatermarks
    );
    if (srSync.changed) {
      strictReview = srSync.ledger;
      nextState.strictReview = strictReview;
      stateChanged = true;
    }
  }
  // Some hosts wake the main session before flushing the worker's reply. This can
  // prompt a review, but never grants a persistent Stop exemption on its own.
  const lightExecutorCompleted = Boolean(
    (plan?.lightExecutorSuggested || plan?.lightExecutorDispatched) &&
      transcriptTail?.invokedSelfSubagentSinceUserInput &&
      transcriptTail.selfDispatchStatus !== "failed" &&
      (transcriptTail.hasSubagentReplySinceUserInput ||
        (isBgTaskWakeup && !transcriptTail.hasBgTaskCompletionSinceUserInput))
  );
  const planReviewEnabled = effSettings.freePlanReviewEnabled || effSettings.strictDeliveryMode;
  if ((plan?.wroteSource || lightExecutorCompleted) && planReviewEnabled && !uiOnly && !plan.reviewRequested &&
      !plan.skipReview && !activeSlash.size && !activePlanBlock && !transcriptTail?.awaitingUserApprovalOrQuestion) {
    const baseline = captureReviewRequestBaseline(transcriptTail, effectiveEvents, initialNumSteps);
    const planReqForHash = txPlanRequest || rawLastUserInput || "";
    nextState.freePlan = {
      ...plan,
      ...(forbidsSubagents ? { delegationProhibited: true } : {}),
      ...(declinesModelSwitch ? { modelSwitchProhibited: true } : {}),
      reviewRequested: true,
      reviewReminded: false,
      reviewCompleted: false,
      reviewStatus: "requested",
      reviewRejectRetries: 0,
      requestHash: hashUserInput(planReqForHash),
      requestStepKey: nonEmptyString(transcriptTail?.planRequestStepKey) || nonEmptyString(transcriptTail?.latestUserInputKey),
      requestRef: transcriptTail?.planRequestRef || transcriptTail?.latestUserInputRef || null,
      editedFiles: turnIntegrityFacts.editedFiles,
      ...baseline
    };
    let auditExtra = "";
    if (activeTestWeakening) {
      nextState.testAuditNoticedSig = activeTestWeakening.sig;
      auditExtra =
        ` Flag strict assertion-integrity review: ${activeTestWeakening.files.join(", ")} (${formatTestWeakeningDetailZh(activeTestWeakening)}).`;
    }
    const reviewIntro = plan.lightExecutorDispatched || lightExecutorCompleted
      ? "Light-executor implementation finished; verify diff/checks first."
      : plan.reviewOnly
        ? "Main-session implementation finished; verify diff/checks first."
        : "Approved plan review; finish edits/checks first.";
    const delegationProhibited = effSettings.requireExplicitSubagents || Boolean(nextState.freePlan.delegationProhibited);
    const reviewPrefix = effSettings.requireExplicitSubagents
      ? `[agy-cmd] ${reviewIntro} ${MANUAL_REVIEW}`
      : delegationProhibited
      ? `[agy-cmd] ${reviewIntro} 用户已明确禁止调用子智能体。独立盲审仍是必需门槛，不得跳过或将未复核改记为通过，请保留人工待审状态。`
      : `[agy-cmd] ${reviewIntro} Call invoke_subagent once with TypeName='research' and Workspace='inherit'`;
    const hasApprovedSpec = Boolean(plan.hasApprovedPlanSpec);
    const planSpecLabel = plan.planArtifactLabel || "implementation_plan.md";
    const isolatedItem1 = hasApprovedSpec
      ? `plan (${planSpecLabel} / approved plan clauses verbatim) & criteria`
      : "acceptance criteria";
    const dimension1 = hasApprovedSpec
      ? "(1) plan-to-diff (mark each clause 已实现 / 遗漏 / 偏离原方案; omissions/unjustified deviations block) & edge cases"
      : "(1) correctness & edge cases vs criteria/boundaries";
    const replyFormat = hasApprovedSpec
      ? "Reply: Verdict: 通过 | 需修复 | 证据不足, Plan Reconciliation: (per clause: 已实现 | 遗漏 | 偏离原方案 + path:line), Blocking: (repo-relative path:line 1-based line number/None), Missing Evidence: (cmd/None)."
      : "Reply: Verdict: 通过 | 需修复 | 证据不足, Blocking: (repo-relative path:line 1-based line number/None), Missing Evidence: (cmd/None).";
    return {
      nextState, shouldResetEvents, stateChanged: true, metrics, reasonCode: "approved_free_plan_review",
      injectStep: buildInjectStep({ systemMessage: delegationProhibited
        ? reviewPrefix + auditExtra
        : reviewPrefix +
          ` (1x; no custom/plugin agents; read-only, no edits/scope expansion). Isolation: no main/subagent/worker reasoning, justifications, thought traces, summaries, or history. Send ONLY: (1) ${isolatedItem1}, (2) repo-relative paths & diff excerpts, (3) root/nested AGENTS.md/GEMINI.md paths, (4) check cmds & raw outputs.` +
          auditExtra +
          ` Audit: ${dimension1}; (2) API/deps, no deleted/skipped/weakened existing test assertions; (3) terminal evidence (unverified=证据不足; note missing /browser for UI); go beyond listed paths/diffs${CROSS_FILE_CALLER_SEARCH_SUFFIX} ${replyFormat} ${HARD_ADJUDICATION_CLAUSE} Fix blockers & verify (passing self-tests don't refute gaps unless testing that boundary). If unavailable/fails: note skipped; max 1; honor user skip.` })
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
          systemMessage:
            '[agy-cmd] User asked to compact/free context, but /compact is unavailable here. Do NOT recommend /compact or emit a "/compact" badge. Start line 1 with "[agy-cmd → 对话减负替代方案]", note /compact is unavailable (agents/plugins cannot auto-compact), give a concise handoff summary (goal, key files/decisions, status, next step), and tip to start a new chat and @-mention this thread.'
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
          systemMessage:
            '[agy-cmd] User asked to compact on Antigravity IDE, where /compact is unsupported (App v2.21.0+ & CLI v1.2.15+ only). Do NOT recommend /compact or emit a "/compact" badge. Start line 1 with "[agy-cmd → 对话减负替代方案]", note IDE lacks /compact, give a tight handoff summary (goal, key files/decisions, next step), and tip to start a new chat and @-mention this thread.'
        }),
        shouldResetEvents,
        reasonCode: "compact_surface_fallback",
        stateChanged,
        metrics
      };
    }

    const focusNote = compactIntentOnTurnEntry.focusHint
      ? ` Show 可复制：\`${copyCmd}\` (bare \`/compact\` compacts & pauses).`
      : " Show 可复制：`/compact` (compacts & pauses) and mention `/compact <保留重点与后续任务>` to steer summary & continue.";
    const capabilityGuard =
      compactCap === "available"
        ? ` Start line 1 with "[agy-cmd → 建议 /compact]", note user must send leading "/compact" (no agent/plugin auto-compact).${focusNote} Do NOT write a lengthy manual conversation summary or edit workspace files this turn.`
        : ` First verify that "/compact" is listed in <slash_commands>; ONLY if exposed (App v2.21.0+ / CLI v1.2.15+), start line 1 with "[agy-cmd → 建议 /compact]", note user must send leading "/compact" (no auto-compact).${focusNote} Do NOT write a lengthy manual conversation summary or edit workspace files. Otherwise (e.g. IDE), do NOT emit a "/compact" badge—use "[agy-cmd → 对话减负替代方案]" with a tight handoff summary & new-chat @-mention tip.`;
    return {
      nextState,
      injectStep: buildInjectStep({
        uiOnly,
        systemMessage: `[agy-cmd] User asked to compact/free context.${capabilityGuard}`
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
  const hasUntestedEdit = Boolean(metrics.hasUntestedEditAfterFailure);
  const oscHit =
    !isCleanNonDebugTurnEntry &&
    !hasUntestedEdit &&
    metrics.editFailOscillations >= oscThreshold &&
    hasFreshFailureSinceAlert;
  const failStreakHit =
    !isCleanNonDebugTurnEntry &&
    !hasUntestedEdit &&
    metrics.consecutiveCmdFailures >= 3 &&
    hasFreshFailureSinceAlert;
  const pendingTurnDebugDetect =
    !nextState.boostAlerted &&
    nextState.boostDetected &&
    nextState.lastBoostDetectedTurn === nextState.userTurnCount &&
    (nextState.debugTurnStreak || 0) >= 2;
  const multiTurnDebugHit =
    (isNewUserTurn && (nextState.debugTurnStreak || 0) >= 2) || pendingTurnDebugDetect;
  const matchesHardTask = hasFreshInput
    ? DEBUG_ACTION_RE.test(intentProse) && HARD_DEBUG_TASK_RE.test(debugIntentProse)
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
    !declinesModelSwitch &&
    !isBgTaskWakeup &&
    !activePlanBlock &&
    !approval.isRevisionRequested &&
    !transcriptTail?.awaitingUserApprovalOrQuestion &&
    !transcriptTail?.latestUserPermissionDenial &&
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
      if (paidBoostActive && hardTaskHit) {
        reasonsZh.push("明确的疑难排查或修复任务");
      }
      if (oscHit) {
        const filesHint =
          metrics.topOscillatingFiles.length > 0
            ? `（${metrics.topOscillatingFiles.join("、")}）`
            : "";
        reasonsZh.push(`${metrics.editFailOscillations} 次「修改→仍失败」震荡${filesHint}`);
      }
      if (failStreakHit) {
        reasonsZh.push(`连续 ${metrics.consecutiveCmdFailures} 次命令失败`);
      }
      if (multiTurnDebugHit) {
        reasonsZh.push(`同一问题跨 ${nextState.debugTurnStreak} 轮未解决`);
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
            systemMessage: `[agy-cmd] Start line 1 with "[agy-cmd → 自动 Boost]" (${reasonsZh.join("、")}). Call invoke_subagent once with TypeName='${role}' and Workspace='inherit' (hidden roles may be omitted from the available list). If edits need plan approval or session is read-only, use DeepInvestigator read-only and obtain approval before implementation. Honor user scope/constraints. Put user's original request verbatim into Task: without contaminating Task with the main session's prior failed hypotheses or guesses; on stuck/oscillation escalations, put ONLY objective facts in Additional Context (files, failing cmds, raw errors, summary of attempted edits that failed, verify criterion). If the call fails, continue in the main session & note fallback. Follow to completion, spot-check code & rerun checks; if anything fails/misses, call ${DEEP_WORKER_REUSE_CLAUSE} ${NO_FULL_RECHECK_CLAUSE}`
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
          systemMessage: `[agy-cmd] Stuck threshold reached (${reasonsZh.join("、")}). Start line 1 with "[agy-cmd → 自动换视角排查]". Call invoke_subagent once with the built-in read-only "research" subagent (Workspace='inherit', 1x quota; no custom/plugin agents). Pass ONLY: (1) failing check raw output, (2) relevant paths, (3) already-attempted fixes that failed. Require "research" to output: (1) 2-3 falsifiable root-cause hypotheses orthogonal to the failed attempts already tried (NEVER propose minor tweaks of already-failed approaches), (2) code evidence (repo-relative path and 1-based line number), (3) minimal runtime observation or reproduction command per hypothesis. If "research" is unavailable, investigate in the main session. Main agent applies & verifies any fix; do not recommend heavy commands. ${NO_FULL_RECHECK_CLAUSE}`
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
          systemMessage: `[agy-cmd] Start line 1 with "[agy-cmd → 自动续跑已启用]". Auto-retry Stop guard armed（${policyZh}；${adjustHintZh}）. Always run actual verification/test commands before finishing so Stop hook records pass/fail.`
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
        systemMessage:
          `[agy-cmd] Unattended fix-until-green requested while auto-retry is off. Put "[agy-cmd → 建议 /goal]" and copyable \`/goal ${summary}；范围：<目录>；验证：<测试命令> 全绿；停止：连败 3 次或无可安全推进项\` on line 1 (fill known placeholders from context), then proceed with fixing.`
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
    if (effSettings.planTier === "paid" && surface === "app" && teamworkCap !== "unavailable" && !declinesDelegation) {
      const summary = sanitizeSnippet(intentProse, 36) || "仓库级迁移与重构";
      const capabilityGuard =
        teamworkCap === "unknown"
          ? ` First verify that "/teamwork" is listed in this host's available slash commands; ONLY if exposed, put "[agy-cmd → 建议 /teamwork]" and copyable \`/teamwork ${summary}\` on line 1. If unexposed, emit NO heavy badge—create a phased Implementation Plan (RequestFeedback: true) with independently verifiable milestones.`
          : ` Put "[agy-cmd → 建议 /teamwork]" and copyable \`/teamwork ${summary}\` on line 1.`;
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          systemMessage:
            `[agy-cmd] Repo-wide multi-phase migration/rewrite requested.${capabilityGuard} Outline independently verifiable milestones & start scoping interview before workers start.`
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
          systemMessage:
            `[agy-cmd] Repo-wide migration on non-App/unconfirmed surface (${surfaceLabel}; do NOT suggest /teamwork or emit a heavy badge). Start line 1 with "[agy-cmd → 分阶段迁移规划]" and create a phased Implementation Plan (RequestFeedback: true) with independently verifiable milestones.` +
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
          systemMessage:
            '[agy-cmd] Repo-wide migration while /teamwork is unavailable (do NOT suggest /teamwork or emit a heavy badge). Start line 1 with "[agy-cmd → 分阶段迁移规划]" and create a phased Implementation Plan (RequestFeedback: true) with independently verifiable milestones.' +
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
        systemMessage:
          '[agy-cmd] Repo-wide migration in Free-Tier Safe Mode (do NOT suggest /teamwork or emit a heavy badge). Start line 1 with "[agy-cmd → 分阶段迁移规划]" and create a phased Implementation Plan (RequestFeedback: true) with independently verifiable milestones.' +
          migrationColdReviewAddendum
      }),
      shouldResetEvents,
      reasonCode: "free_migration_fallback",
      stateChanged,
      metrics
    };
  }

  // 6B. Priority 4.5: Unattended Plan-High / Execute-Light mode (opt-in via lightExecutorMode === "auto")
  // Use the complete request for dispatch, including mid-message restrictions.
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
    !declinesModelSwitch &&
    !isDebugDiscussion &&
    !activePlanBlock &&
    !transcriptTail?.awaitingUserApprovalOrQuestion &&
    !approval.isApproved &&
    !approval.isRevisionRequested &&
    nextState.lastLightExecTurn !== nextState.userTurnCount &&
    hasSubstantiveExecutionIntent(executionProse)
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
      metrics: explicitNewTaskPivot ? metrics : priorMetrics,
      intentProse: executionProse
    });
    const fallback = autoGate.reasonCode === SAME_LOW_FALLBACK;
    if (autoGate.eligible || fallback) {
      if (!fallback) nextState.lastLightExecTurn = nextState.userTurnCount;
      const runAutoPrePlanReview = Boolean(
        effSettings.prePlanReviewEnabled &&
          !skipPrePlanReview &&
          !suppressPrePlanColdReview &&
          nextState.lastPrePlanReviewTurn !== nextState.userTurnCount &&
          (!fallback || shouldTriggerPrePlanColdReview({ rawText: rawLastUserInput, intentProse, activeSlash }))
      );
      if (runAutoPrePlanReview) {
        nextState.lastPrePlanReviewTurn = nextState.userTurnCount;
      }
      const autoPrefs = planPreferences(rawLastUserInput.replace(/```[\s\S]*?```/g, " "));
      if (planReviewEnabled && !autoPrefs.skipReview) {
        nextState.freePlan = {
          key: `light_auto:${nextState.userTurnCount}`,
          skipCheck: Boolean(autoPrefs.skipCheck),
          skipReview: false,
          reviewOnly: true,
          ...(!fallback ? { lightExecutorSuggested: true, lightExecutorDispatched: false } : {}),
          ...(allowsTestWeakening(rawLastUserInput) ? { allowTestWeakening: true } : {}),
          requested: null,
          wroteSource: false,
          reminded: false,
          reviewRequested: false,
          scopes: {}
        };
      }
      const autoSkipCheck = Boolean(nextState.deliveryGate?.skipCheck || autoPrefs.skipCheck);
      stateChanged = true;
      return {
        nextState,
        injectStep: buildLightExecutorInjectStep({
          uiOnly,
          mode: "auto",
          model: effSettings.lightExecutorModel,
          flashId: flashRecipient(rawLastUserInput),
          sameLowTargetHint: autoGate.sameLowTargetHint,
          fallback,
          deliveryTestGateEnabled: Boolean(effectiveDeliveryGate && !autoSkipCheck),
          deliveryTestCommand: effSettings.deliveryTestCommand,
          prePlanReviewEnabled: runAutoPrePlanReview
        }),
        shouldResetEvents,
        reasonCode: fallback ? SAME_LOW_FALLBACK : "light_executor_auto",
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
        systemMessage:
          "[agy-cmd → 写码前计划冷审] Inspect read-only & draft plan first; skip trivial (1-2 low-risk files). Before approval: " +
          buildPrePlanColdReviewContract({ targetStage: "before_approval" })
      }),
      shouldResetEvents,
      reasonCode: "pre_plan_cold_review",
      stateChanged,
      metrics
    };
  }

  // 7. Priority 5: Delivery Test Gate invalid custom command, strict-mode blind review arming, or missing-test disclosure
  const activeGate = effectiveDeliveryGate ? nextState.deliveryGate : null;
  const activeGateStatus =
    activeGate && activeGate.wroteSource && !activeGate.skipCheck
      ? evaluateDeliveryGateStatus(activeGate, effSettings.deliveryTestCommand)
      : null;

  // 7A. Strict Delivery Mode substantive-edit blind review (A2 + A3: >=2 source files, multi-item reqs, or untested scope)
  const turnPrefsForStrict = hasFreshInput ? planPreferences(rawLastUserInput.replace(/```[\s\S]*?```/g, " ")) : null;
  const skipStrictReview = Boolean(
    turnPrefsForStrict?.skipReview || midTurnSignals?.skipReview || nextState.strictReview?.skipReview
  );
  if (
    effSettings.strictDeliveryMode &&
    !plan &&
    !uiOnly &&
    !skipStrictReview &&
    activeSlash.size === 0 &&
    !activePlanBlock &&
    !transcriptTail?.awaitingUserApprovalOrQuestion &&
    !nextState.strictReview?.reviewRequested
  ) {
    const editedCount = turnIntegrityFacts.sourceEditedFiles.length;
    const hasUntestedScope = Boolean(activeGateStatus && activeGateStatus.untestedScopes.length > 0);
    const hasMultiReq = Boolean(hasMultiItemRequirements(rawLastUserInput) && (editedCount >= 1 || activeGate?.wroteSource));
    let armedReason = "";
    if (editedCount >= 2) armedReason = "multi_file";
    else if (hasMultiReq) armedReason = "multi_req";
    else if (hasUntestedScope && (activeGate?.wroteSource || editedCount >= 1)) armedReason = "untested_scope";

    if (armedReason) {
      const baseline = captureReviewRequestBaseline(transcriptTail, effectiveEvents, initialNumSteps);
      nextState.strictReview = {
        key: `strict:${nextState.userTurnCount || 0}`,
        armed: true,
        armedReason,
        wroteSource: true,
        ...(forbidsSubagents ? { delegationProhibited: true } : {}),
        ...(declinesModelSwitch ? { modelSwitchProhibited: true } : {}),
        skipReview: false,
        reviewRequested: true,
        reviewReminded: false,
        reviewCompleted: false,
        reviewStatus: "requested",
        reviewRejectRetries: 0,
        requestHash: hashUserInput(rawLastUserInput || ""),
        requestStepKey: nonEmptyString(transcriptTail?.latestUserInputKey) || nextState.lastTurnUserInputKey || "",
        requestRef: transcriptTail?.latestUserInputRef || null,
        editedFiles: turnIntegrityFacts.editedFiles,
        ...baseline
      };
      const reasonLabelZh =
        armedReason === "untested_scope"
          ? "改动目录缺少自动测试命令（无测兜底盲审）"
          : armedReason === "multi_req"
            ? "多条需求清单逐项核销"
            : `实质跨文件改动（${editedCount} 个文件）`;
      stateChanged = true;
      return {
        nextState,
        injectStep: buildInjectStep({
          uiOnly,
          systemMessage:
            effSettings.requireExplicitSubagents
              ? `[agy-cmd 严格交付盲审] 已触发（${reasonLabelZh}）。${MANUAL_REVIEW}`
              : nextState.strictReview?.delegationProhibited
              ? `[agy-cmd 严格交付盲审] 已触发（${reasonLabelZh}）。你已明确禁止调用子智能体，盲审门槛仍保留且不得记为通过。改完源码并跑通测试后请停留待人工复核，原测试失败、审查否决和审批要求仍有效。`
              : `[agy-cmd 严格交付盲审] 已触发（${reasonLabelZh}）。改完源码并跑通测试后，交付前请调用 1 次 invoke_subagent（TypeName='research', Workspace='inherit'，隔离聊天历史，宿主将自动注入原始需求与改动文件真值清单）。仅当 research 返回 Verdict: 通过且无遗漏/阻断项时方可交付；首次盲审 1 次，若未通过修完最多复审 2 次。用户说「跳过盲审」可豁免。`
        }),
        shouldResetEvents,
        reasonCode: "strict_delivery_review",
        stateChanged,
        metrics
      };
    }
  }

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
    const gateStatus = activeGateStatus || evaluateDeliveryGateStatus(activeGate, effSettings.deliveryTestCommand);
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
      !effSettings.strictDeliveryMode &&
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
      plan?.reviewRequested && planReviewEnabled && !plan.skipReview && !plan.delegationProhibited && !forbidsSubagents && !effSettings.requireExplicitSubagents
    );
    const planReconcileNote = plan?.hasApprovedPlanSpec
      ? ` Retain the approved implementation plan (${plan.planArtifactLabel || "implementation_plan.md"} / approved plan clauses verbatim) for clause-by-clause reconciliation (已实现 / 遗漏 / 偏离原方案).`
      : "";
    const verifierSupplement = hasPendingFreePlanReview
      ? ` For this approved plan's single TypeName='research' (Workspace='inherit') independent review dispatch, also include these newly flagged test edits for strict assertion-integrity review (do NOT start a second reviewer): ${activeTestWeakening.files.join(", ")} (${detail}). Keep context isolation mandatory — pass ONLY: (1) the acceptance criteria, (2) this task's repo-relative paths and diff excerpts, (3) applicable root/nested AGENTS.md or GEMINI.md paths, and (4) actual check commands with raw terminal results (do NOT pass ${ISOLATION_FORBIDDEN_REASONING}).${planReconcileNote}`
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

  // 8B. Priority 6B: Plain TODO comment soft audit notice (P1: executable stubs hard-block at Stop; plain TODOs advise first)
  if (
    effSettings.integrityGuardEnabled &&
    !allowStubThisTurn &&
    turnIntegrityFacts.todoEntries.length > 0 &&
    turnIntegrityFacts.todoSig !== nextState.todoAuditNoticedSig &&
    !uiOnly &&
    activeSlash.size === 0 &&
    !activePlanBlock &&
    !transcriptTail?.awaitingUserApprovalOrQuestion
  ) {
    nextState.todoAuditNoticedSig = turnIntegrityFacts.todoSig;
    stateChanged = true;
    const filesLabel = turnIntegrityFacts.todoEntries.map((t) => `${t.label}(${t.count})`).slice(0, 4).join("、");
    return {
      nextState,
      injectStep: buildInjectStep({
        uiOnly,
        systemMessage:
          `[agy-cmd 占位注释提醒] 检测到本轮在生产代码中新增了 TODO/FIXME/占位注释（${filesLabel}）。请核实是否属于尚未补齐的需求实现；若确为合理延后项，请在交付回复中明确向用户披露（本次仅作提示，不阻断正常交付）。`
      }),
      shouldResetEvents,
      reasonCode: "todo_comment_soft_audit",
      stateChanged,
      metrics
    };
  }

  const hasPriorLightExecActivity = Boolean(
    nextState.lastLightExecTurn > 0 ||
      nextState.lastLightExecKey ||
      nextState.freePlan?.lightExecutorSuggested ||
      nextState.freePlan?.lightExecutorDispatched ||
      (Array.isArray(nextState.lightExecWorkerIds) && nextState.lightExecWorkerIds.length > 0) ||
      (Array.isArray(transcriptTail?.launchedLightExecutorIds) && transcriptTail.launchedLightExecutorIds.length > 0) ||
      transcriptTail?.previousFlash?.id ||
      transcriptTail?.currentFlash?.id
  );
  if (
    effSettings.lightExecutorMode === "off" &&
    hasPriorLightExecActivity &&
    !nextState.lightExecOffNoticed &&
    !uiOnly &&
    !isPostCompactCourtesyTurn &&
    !activePlanBlock &&
    !transcriptTail?.awaitingUserApprovalOrQuestion
  ) {
    nextState.lightExecOffNoticed = true;
    stateChanged = true;
    return {
      nextState,
      injectStep: buildInjectStep({
        uiOnly,
        systemMessage:
          "[agy-cmd] 面板「强规划·轻执行」当前已关闭（仅关轻执行）。请忽略本会话早前的轻执行派工指令，不要再派发降档 self 轻执行子智能体、通过 send_message 复用旧轻执行 worker 或输出「[agy-cmd → 强规划·轻执行]」，直接在主会话完成后续修改（已发生的执行记录与盲审/测试门禁仍保留生效）。"
      }),
      shouldResetEvents,
      reasonCode: "light_executor_disabled_notice",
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

function buildVerificationSummaryForReview(metrics, deliveryGate, deliveryTestCommand) {
  const parts = [];
  if (deliveryGate?.wroteSource) {
    const gs = evaluateDeliveryGateStatus(deliveryGate, deliveryTestCommand);
    if (gs.failedChecks.length > 0) {
      parts.push(`FAILED: ${gs.failedChecks.map((c) => `${c.dir} -> ${c.command}`).join("; ")}`);
    }
    if (gs.pendingChecks.length > 0) {
      parts.push(`PENDING: ${gs.pendingChecks.map((c) => `${c.dir} -> ${c.command}`).join("; ")}`);
    }
    if (gs.untestedScopes.length > 0) {
      parts.push(`UNTESTED_SCOPES: ${gs.untestedScopes.map((s) => s.dir).join(", ")}`);
    }
    if (gs.allPassed && gs.untestedScopes.length === 0) {
      parts.push("Delivery test gate passed after latest edit");
    }
  }
  if (Array.isArray(deliveryGate?.unattributedWrites) && deliveryGate.unattributedWrites.length > 0) {
    parts.push("UNATTRIBUTED_PARTIAL_WRITES: partial apply_edits omitted applied filenames");
  }
  const unresolvedForReview = Array.isArray(metrics?.turnUnresolvedVerifyFailures)
    ? metrics.turnUnresolvedVerifyFailures
    : metrics?.unresolvedVerifyFailures;
  const verifyPassTsForReview =
    metrics?.latestVerifyPassTs !== undefined ? metrics.latestVerifyPassTs : metrics?.latestPassTs;
  if (unresolvedForReview?.length > 0) {
    parts.push(`UNRESOLVED_FAILS: ${unresolvedForReview.map((f) => f.cmd).slice(0, 3).join("; ")}`);
  } else if (parts.length === 0 && verifyPassTsForReview > 0) {
    parts.push("Latest verification command passed");
  }
  return parts.join(" | ") || "No verified test pass recorded yet";
}

/**
 * Pure PreToolUse decision engine for deterministic guardrails:
 *   1. `exit_plan_mode`: read-only Plan Mode approval guard
 *   2. `invoke_subagent` (flat & `Subagents[]`): inject host-verified Ground Truth into target `research` prompt via `overwrite`
 *   3. Edit & command tools (`integrityGuardEnabled`): `force_ask` on test weakening/semantic downgrade/
 *      config tampering/red-phase existing-test edits; `deny` on hard fake-green masked test commands
 */
export function evaluatePreToolUse(payload, events = [], prevStateInput = null, options = {}) {
  const env = options.env ?? process.env;
  const transcriptTail = options.transcriptTail || null;
  const effSettings = normalizeSettings(options.settings || {});
  const prevState = { ...createDefaultState(), ...(prevStateInput || {}) };

  const worker = options.worker || isSubagentPayload(payload, env);
  if (!payload || typeof payload !== "object" || (worker && !effSettings.requireExplicitSubagents)) {
    return { decision: "allow", reason: "", reasonCode: "subagent_or_empty" };
  }

  const toolCall = payload.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : {};
  const { bareTool, effectiveArgs } = normalizeBareTool(toolCall.name, toolCall.args || {});
  if (worker) {
    const action = decodeQuotedScalar(effectiveArgs.action ?? effectiveArgs.Action).toLowerCase();
    const cleanup = (bareTool === "swarm" && ["kill", "status"].includes(action)) ||
      (["post_message", "post_board"].includes(bareTool) && isBoardCleanDonePost(effectiveArgs));
    return SUBAGENT_GUARD_TOOLS.has(bareTool) && !cleanup ? explicitOnly() :
      { decision: "allow", reason: "", reasonCode: "subagent_or_empty" };
  }
  if (!bareTool) {
    return { decision: "allow", reason: "", reasonCode: "non_target_tool" };
  }

  const rawPayloadUserInput = nonEmptyString(payload.lastUserInput ?? payload.last_user_input);
  const rawTxUserInput = nonEmptyString(transcriptTail?.latestUserInput);
  const planInputEnvelope = rawPayloadUserInput || rawTxUserInput;
  const txInputIsStale = Boolean(
    !rawPayloadUserInput &&
      rawTxUserInput &&
      prevState.lastUserInputHash &&
      hashUserInput(unwrapUserRequestText(rawTxUserInput)) !== prevState.lastUserInputHash
  );
  const inputEnvelope = rawPayloadUserInput || (txInputIsStale ? "" : rawTxUserInput);
  const rawUserText = unwrapUserRequestText(inputEnvelope);

  // 1. exit_plan_mode approval guard
  if (bareTool === "exit_plan_mode") {
    if (!effSettings.planFallbackEnabled) {
      return { decision: "allow", reason: "", reasonCode: "plan_fallback_disabled" };
    }
    const { resolvedEvents } = reconcileEventsWithTranscript(events, transcriptTail, prevState.resolvedSteps);
    const approval = resolvePendingPlanApprovalState(
      planInputEnvelope,
      transcriptTail,
      analyzeEventMetrics(resolvedEvents).latestPlanModeBlock,
      prevState.lastTurnStartTs,
      effSettings.planFallbackEnabled
    );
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

  // 2. Subagent / multi-agent deterministic guardrails + invoke_subagent(research) Ground Truth overwrite
  if (SUBAGENT_GUARD_TOOLS.has(bareTool)) {
    const guardState = { ...prevState };
    let guardStateChanged = false;
    const mergedWorkers = mergeLightExecWorkerIds(guardState.lightExecWorkerIds, transcriptTail);
    if (mergedWorkers.changed) {
      guardState.lightExecWorkerIds = mergedWorkers.ids;
      guardStateChanged = true;
    }

    const userProse = rawUserText ? extractProseForIntent(rawUserText, { full: true }) : "";
    const policyDelta = userProse ? resolveSubagentPolicyDelta(userProse) : null;
    if (policyDelta && syncSubagentProhibitionState(guardState, policyDelta)) {
      guardStateChanged = true;
    }
    const sessionForbids =
      policyDelta === "allow"
        ? false
        : Boolean(
            policyDelta === "forbid" ||
              guardState.sessionForbidsSubagents ||
              prevState.lastTurnSignals?.forbidsSubagents ||
              guardState.freePlan?.delegationProhibited ||
              guardState.strictReview?.delegationProhibited
          );
    const singleTurnSlash = rawUserText
      ? parseLeadingAuthorizedSlashCommand(rawUserText)
      : nonEmptyString(prevState.lastTurnSignals?.leadingAuthorizedSlash);

    // 2A. Session-sticky subagent ban (hard deny, runs before blind-review Ground Truth overwrite)
    if (sessionForbids || effSettings.requireExplicitSubagents) {
      if (bareTool === "swarm") {
        const action = decodeQuotedScalar(effectiveArgs.action ?? effectiveArgs.Action).toLowerCase();
        if (action === "kill" || action === "status") {
          return {
            decision: "allow",
            reason: "",
            reasonCode: "swarm_teardown_allowed",
            ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {})
          };
        }
      }
      if ((bareTool === "post_message" || bareTool === "post_board") && isBoardCleanDonePost(effectiveArgs)) {
        return {
          decision: "allow",
          reason: "",
          reasonCode: "swarm_done_post_allowed",
          ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {})
        };
      }
      if (sessionForbids && !isAllowedBySingleTurnSlash(singleTurnSlash, bareTool, effectiveArgs)) {
        if (syncSubagentProhibitionState(guardState, "forbid")) {
          guardStateChanged = true;
        }
        return {
          decision: "deny",
          reason:
            "[agy-cmd 禁止子智能体拦截] 当前会话已禁止调用子智能体或多代理派工，已硬拒绝此次调用。请直接在主会话完成全部操作，不要尝试绕过或改用其他代理/板面派工工具；如需解除，请等待用户明确说「允许调用子智能体」。",
          reasonCode: "subagent_forbidden_denied",
          ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {})
        };
      }
    }

    let dispatch = null;
    if (effSettings.requireExplicitSubagents) {
      const grant = rawUserText ? explicitDelegation(rawUserText)
        : rawPayloadUserInput || rawTxUserInput ? null : prevState.lastTurnSignals?.explicitDelegation;
      const hash = rawUserText ? hashUserInput(rawUserText) : prevState.lastUserInputHash;
      const board = bareTool === "post_message" || bareTool === "post_board";
      const items = bareTool === "invoke_subagent" ? extractInvokeSubagentItems(effectiveArgs) : [];
      const used = hash && guardState.explicitDispatch?.hash === hash ? guardState.explicitDispatch.used : 0;
      const total = used + Math.max(1, items.length);
      const limit = grant?.limit ?? 1;
      const exceeded = limit === 0 ? used > 0 : total > limit;
      if (!hash || !explicitTarget(grant?.scope, bareTool, effectiveArgs, items) || (!board && exceeded)) {
        return { ...explicitOnly(), ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {}) };
      }
      if (!board) dispatch = { hash, used: total };
    }

    // 2B. Light-executor OFF deterministic guard (blocks unsolicited downgraded self & stale light worker reuse)
    if (effSettings.lightExecutorMode === "off" && !sessionForbids) {
      const nativeAutonomyTurn = Boolean(
        guardState.swarmActive ||
          guardState.goalActive ||
          Boolean(singleTurnSlash) ||
          (rawUserText ? LEADING_GOAL_SLASH_RE.test(rawUserText) : Boolean(prevState.lastTurnSignals?.leadingGoal))
      );
      const userRequestsLightSelf = rawUserText
        ? Boolean(policyDelta !== "forbid" && EXPLICITLY_REQUESTS_LIGHT_SELF_RE.test(userProse))
        : Boolean(prevState.lastTurnSignals?.requestsLightSelf);

      if (!nativeAutonomyTurn && !userRequestsLightSelf) {
        if (bareTool === "invoke_subagent") {
          const activeModel =
            nonEmptyString(transcriptTail?.latestModel) || nonEmptyString(prevState.lastActiveModel);
          const settingsModel =
            nonEmptyString(transcriptTail?.latestSettingsModel) || nonEmptyString(prevState.lastSettingsModel);
          if (hasLightExecutorSelfTarget(effectiveArgs, { activeModel, settingsModel })) {
            return {
              decision: "deny",
              reason:
                "[agy-cmd 强规划·轻执行拦截] 面板「强规划·轻执行」当前为关闭（仅关轻执行），禁止未经用户明确要求私自派发降档/轻量 self 子智能体执行。请直接在主会话完成规划与修改，不要输出「[agy-cmd → 强规划·轻执行]」。",
              reasonCode: "light_executor_off_denied",
              ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {})
            };
          }
        } else if (bareTool === "send_message") {
          const recipient = normalizeSubagentRole(effectiveArgs.Recipient ?? effectiveArgs.recipient);
          const knownLightIds = new Set(mergedWorkers.ids);
          if (recipient && knownLightIds.has(recipient)) {
            return {
              decision: "deny",
              reason:
                "[agy-cmd 强规划·轻执行拦截] 面板「强规划·轻执行」当前已关闭，禁止继续通过 send_message 向此前的轻执行 worker 派单。请直接在主会话完成本轮任务。",
              reasonCode: "light_executor_off_send_denied",
              ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {})
            };
          }
        }
      }
    }

    if (dispatch) {
      guardState.explicitDispatch = dispatch;
      guardStateChanged = true;
    }
    if (bareTool !== "invoke_subagent") {
      return {
        decision: "allow",
        reason: "",
        reasonCode: "subagent_guard_allowed",
        ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {})
      };
    }

    const researchTargets = extractInvokeSubagentResearchTargets(effectiveArgs);
    if (researchTargets.kind === "none") {
      return {
        decision: "allow",
        reason: "",
        reasonCode: "non_research_subagent",
        ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {})
      };
    }
    const reviewEnabled = effSettings.freePlanReviewEnabled || effSettings.strictDeliveryMode;
    const activeLedgerKind =
      guardState.freePlan?.reviewRequested && !guardState.freePlan?.reviewCompleted
        ? "freePlan"
        : guardState.strictReview?.reviewRequested && guardState.strictReview?.reviewStatus !== "passed"
          ? "strictReview"
          : "";
    const activeLedger =
      activeLedgerKind === "freePlan"
        ? guardState.freePlan
        : activeLedgerKind === "strictReview"
          ? guardState.strictReview
          : null;
    if (!reviewEnabled || !activeLedger) {
      return {
        decision: "allow",
        reason: "",
        reasonCode: "no_active_blind_review",
        ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {})
      };
    }

    const toolCallId = nonEmptyString(toolCall.id);
    const prevInjectedIds = Array.isArray(guardState.preToolInjectedCallIds) ? guardState.preToolInjectedCallIds : [];
    if (toolCallId && prevInjectedIds.includes(toolCallId)) {
      return {
        decision: "allow",
        reason: "",
        reasonCode: "ground_truth_already_injected",
        ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {})
      };
    }

    const preToolNowMs = Number(options.nowMs) || Date.now();
    const { resolvedEvents } = reconcileEventsWithTranscript(events, transcriptTail, guardState.resolvedSteps);
    const floorTs = guardState.turnAuditFloorTs || guardState.lastTurnStartTs || 0;
    const floorStep = Number.isInteger(guardState.turnAuditFloorStep) ? guardState.turnAuditFloorStep : -1;
    const preToolWsRoots = Array.isArray(payload.workspacePaths ?? payload.workspace_paths)
      ? payload.workspacePaths ?? payload.workspace_paths
      : [];
    const preToolDefaultCwd = nonEmptyString(payload.cwd) || nonEmptyString(preToolWsRoots[0]);
    const metrics = analyzeEventMetrics(resolvedEvents, floorTs, floorStep);
    const turnFacts = collectTurnIntegrityFacts(resolvedEvents, floorTs, floorStep, preToolDefaultCwd);
    const effectiveDeliveryGate = isEffectiveDeliveryGateEnabled(effSettings);
    const advancedGate =
      effectiveDeliveryGate && guardState.deliveryGate
        ? advanceDeliveryGate(guardState.deliveryGate, resolvedEvents, effSettings.deliveryTestCommand)
        : null;
    const activeWeak = collectActiveTestWeakening(resolvedEvents, floorTs, effectiveDeliveryGate, floorStep);

    const editedFiles = [
      ...new Set([
        ...(Array.isArray(activeLedger.editedFiles) ? activeLedger.editedFiles : []),
        ...turnFacts.editedFiles
      ])
    ];
    const reqFromStepKey =
      activeLedger.requestStepKey && transcriptTail?.userInputsByKey?.[activeLedger.requestStepKey]
        ? unwrapUserRequestText(nonEmptyString(transcriptTail.userInputsByKey[activeLedger.requestStepKey]))
        : "";
    const planReqText = unwrapUserRequestText(nonEmptyString(transcriptTail?.planRequest));
    const txLatestReqText = unwrapUserRequestText(nonEmptyString(transcriptTail?.latestUserInput));
    const orderedCandidates =
      activeLedgerKind === "freePlan"
        ? [planReqText, reqFromStepKey, rawUserText, txLatestReqText]
        : [reqFromStepKey, rawUserText, txLatestReqText, planReqText];
    const expectedReqHash = nonEmptyString(activeLedger.requestHash);
    let originalRequest = "";
    if (expectedReqHash) {
      originalRequest = orderedCandidates.find((c) => c && hashUserInput(c) === expectedReqHash) || "";
    } else {
      originalRequest = orderedCandidates.find(Boolean) || "";
    }
    if (!originalRequest) {
      const txPathForRef = nonEmptyString(options.transcriptPath) || nonEmptyString(payload.transcriptPath ?? payload.transcript_path);
      const refForLookup = activeLedger.requestRef || (activeLedger.requestStepKey ? { stepKey: activeLedger.requestStepKey } : null);
      if (txPathForRef) {
        originalRequest = readTranscriptUserInputByRef(txPathForRef, refForLookup, expectedReqHash);
      }
    }
    const requestRecoveryFailed = Boolean(!originalRequest && expectedReqHash);
    const stubSummary = turnFacts.execStubEntries.length > 0
      ? turnFacts.execStubEntries.map((e) => `${e.label}(${e.execStubs.map((s) => s.label).join("/")})`).slice(0, 4).join(", ")
      : "";
    const todoSummary = turnFacts.todoEntries.length > 0
      ? turnFacts.todoEntries.map((t) => `${t.label}(${t.count})`).slice(0, 4).join(", ")
      : "";
    const weakSummary = activeWeak
      ? `${activeWeak.files.join(", ")} (${formatTestWeakeningDetailZh(activeWeak)})`
      : turnFacts.configTampering.length > 0
        ? turnFacts.configTampering.map((c) => `${c.label}: ${c.reasons.join("; ")}`).slice(0, 3).join(" | ")
        : "";

    const gt = buildHostGroundTruthBlock({
      originalRequest,
      requestRecoveryFailed,
      planArtifactLabel: activeLedger.planArtifactLabel || transcriptTail?.planArtifactLabel || "",
      hasApprovedPlanSpec: Boolean(activeLedger.hasApprovedPlanSpec || transcriptTail?.hasPlanSpec),
      editedFiles,
      verificationSummary: buildVerificationSummaryForReview(metrics, advancedGate, effSettings.deliveryTestCommand),
      testWeakeningSummary: weakSummary,
      stubSummary,
      todoSummary,
      maxBytes: MAX_GROUND_TRUTH_BYTES
    });
    const overwrite = buildResearchPromptOverwrite(effectiveArgs, gt.text);
    if (!overwrite) {
      return {
        decision: "allow",
        reason: "",
        reasonCode: "overwrite_not_applicable",
        ...(guardStateChanged ? { nextState: guardState, stateChanged: true } : {})
      };
    }
    const snapRec = {
      toolCallId,
      dispatchTs: preToolNowMs,
      editStepAtDispatch: turnFacts.latestSourceEditStep,
      editTsAtDispatch: Math.max(
        turnFacts.latestSourceEditTs || 0,
        Number(turnFacts.sourceEditWatermarks?.unsteppedTs) || 0
      )
    };
    const prevSnaps =
      activeLedger.dispatchSnapshots && typeof activeLedger.dispatchSnapshots === "object"
        ? activeLedger.dispatchSnapshots
        : {};
    const nextSnapsEntries = Object.entries(prevSnaps).slice(-7);
    if (toolCallId) nextSnapsEntries.push([toolCallId, snapRec]);
    const updatedLedger = {
      ...activeLedger,
      requestRecoveryFailed,
      dispatchSnapshots: Object.fromEntries(nextSnapsEntries),
      lastDispatchSnap: snapRec
    };
    const nextState = {
      ...guardState,
      [activeLedgerKind]: updatedLedger,
      ...(toolCallId ? { preToolInjectedCallIds: [...prevInjectedIds.slice(-15), toolCallId] } : {})
    };
    return {
      decision: "allow",
      reason: "",
      overwrite,
      reasonCode: "research_ground_truth_injected",
      nextState,
      stateChanged: true
    };
  }

  // 3. Deterministic Integrity Guard (default ON, 0 extra model quota)
  if (!effSettings.integrityGuardEnabled) {
    return { decision: "allow", reason: "", reasonCode: "integrity_guard_disabled" };
  }

  const userAllowedTestEdit = Boolean(
    allowsTestWeakening(rawUserText) ||
      prevState.turnAllowTestWeakening ||
      prevState.freePlan?.allowTestWeakening ||
      prevState.deliveryGate?.allowTestWeakening
  );

  // 3A. Command tools: deny hard fake-green commands (NEVER exempted by userAllowedTestEdit); force_ask shell test tamper
  if (CMD_TOOL_NAMES.has(bareTool)) {
    const cmdList = [];
    if (bareTool === "run_command") {
      const raw = unwrapCliFilterCommand(String(effectiveArgs.CommandLine ?? effectiveArgs.commandLine ?? effectiveArgs.command ?? "").trim());
      if (raw) cmdList.push(raw);
    } else if (bareTool === "run_checks") {
      const parsed = Array.isArray(effectiveArgs.commands) ? effectiveArgs.commands : parseMaybeJson(effectiveArgs.commands);
      for (const c of Array.isArray(parsed) ? parsed : []) {
        const raw = unwrapCliFilterCommand(typeof c === "string" ? c : String(c?.command || "").trim());
        if (raw) cmdList.push(raw);
      }
    }
    for (const cmd of cmdList) {
      const fakeGreen = detectHardFakeGreenCommand(cmd);
      if (fakeGreen) {
        return {
          decision: "deny",
          reason: `[agy-cmd 防伪绿拦截] ${fakeGreen.reason}。禁止用掩盖退出码的写法制造假通过，请去掉伪绿后缀按真实退出码运行测试。`,
          reasonCode: "fake_green_command_denied"
        };
      }
    }
    if (!userAllowedTestEdit) {
      for (const cmd of cmdList) {
        const shellTamper = detectShellTestFileTampering(cmd);
        if (shellTamper) {
          return {
            decision: "force_ask",
            reason: `[agy-cmd 测试完整性保护] 检测到 ${shellTamper.reason}。请确认是否允许通过 Shell 修改测试文件。`,
            reasonCode: "shell_test_tamper_guard"
          };
        }
      }
    }
    return { decision: "allow", reason: "", reasonCode: "cmd_integrity_ok" };
  }

  // 3B. Edit tools: test weakening, semantic downgrade, write_file overwrite, config tampering, & red-phase test lock
  if (EDIT_TOOL_NAMES.has(bareTool)) {
    if (bareTool === "apply_edits" && effectiveArgs.dryRun === true) {
      return { decision: "allow", reason: "", reasonCode: "dry_run_skip" };
    }
    const hasArtifactMeta = hasMeaningfulArtifactMeta(effectiveArgs.ArtifactMetadata ?? effectiveArgs.artifactMetadata);
    const targetRaw = String(
      effectiveArgs.Path ?? effectiveArgs.path ?? effectiveArgs.TargetFile ?? effectiveArgs.targetFile ?? ""
    );
    const cleanTargetPath = targetRaw.trim().replace(/^(['"])([\s\S]+)\1$/, "$2").trim();
    // Batch edit tools (`apply_edits`) can touch arbitrary code/test paths inside `edits[]` and
    // never represent Antigravity single-file Artifact or Brain plan writes; empty top-level paths also never exempt.
    const looksLikePlanPath = bareTool !== "apply_edits" && isBrainArtifactPlanPath(targetRaw);
    const targetIsExplicitMarkdown = bareTool !== "apply_edits" && Boolean(cleanTargetPath) && /\.md$/i.test(cleanTargetPath);
    if ((hasArtifactMeta && targetIsExplicitMarkdown) || looksLikePlanPath) {
      return { decision: "allow", reason: "", reasonCode: "edit_exempt" };
    }

    const cwd = nonEmptyString(effectiveArgs.cwd ?? effectiveArgs.Cwd) || nonEmptyString(payload.cwd);
    const wsRoots = Array.isArray(payload.workspacePaths ?? payload.workspace_paths)
      ? payload.workspacePaths ?? payload.workspace_paths
      : [];
    const baselineCapture = captureEditToolStubBaselines(
      bareTool,
      effectiveArgs,
      prevState.turnStubBaselines,
      cwd,
      wsRoots
    );
    const allowWithBaseline = (reasonCode, unbaselinedUpdate = null) => {
      const nextStubsChanged = baselineCapture.changed;
      const nextUnbaselinedChanged = Boolean(unbaselinedUpdate?.changed);
      if (nextStubsChanged || nextUnbaselinedChanged) {
        return {
          decision: "allow",
          reason: "",
          reasonCode,
          nextState: {
            ...prevState,
            ...(nextStubsChanged ? { turnStubBaselines: baselineCapture.baselines } : {}),
            ...(nextUnbaselinedChanged ? { sessionUnbaselinedTests: unbaselinedUpdate.map } : {})
          },
          stateChanged: true
        };
      }
      return { decision: "allow", reason: "", reasonCode };
    };

    if (userAllowedTestEdit) {
      return allowWithBaseline("edit_exempt");
    }

    const integrity = analyzeEditIntegrity(bareTool, effectiveArgs, {
      cwd,
      workspaceRoots: wsRoots,
      allowDiskRead: true
    });
    if (!integrity) {
      return allowWithBaseline("edit_integrity_ok");
    }

    if (integrity.configTampering.length > 0) {
      const details = integrity.configTampering
        .map((c) => `${c.label}（${c.reasons.join("、")}）`)
        .slice(0, 3)
        .join("；");
      return {
        decision: "force_ask",
        reason: `[agy-cmd 校验配置保护] 检测到 AI 正在修改测试/检查配置并疑似放宽通过条件：${details}。请确认是否允许此次修改。`,
        reasonCode: "config_tamper_guard"
      };
    }

    if (integrity.weakening) {
      const filesLabel = integrity.weakening.files.join("、");
      const detail = formatEnhancedWeakeningZh(integrity.weakening);
      const sampleSuffix = formatWeakeningHitSamplesZh(integrity.weakening);
      const allNewFiles =
        Array.isArray(integrity.weakening.entries) &&
        integrity.weakening.entries.length > 0 &&
        integrity.weakening.entries.every((e) => e.writeMode === "new");
      return {
        decision: "force_ask",
        reason: allNewFiles
          ? `[agy-cmd 测试完整性保护] 检测到 AI 新建的测试文件（${filesLabel}）存在跳过或空测试风险：${detail}${sampleSuffix}。请确认是否为合法占位，避免写入不会真正校验的测试。`
          : `[agy-cmd 测试完整性保护] 检测到 AI 正在弱化测试文件（${filesLabel}）：${detail}${sampleSuffix}。请确认是否为合法重构，避免偷偷改松通过条件。`,
        reasonCode: "test_weakening_guard"
      };
    }

    // Reconcile once if we need either unbaselined test graduation or red-phase lock check.
    const hasPrevUnbaselined = Boolean(
      prevState.sessionUnbaselinedTests && Object.keys(prevState.sessionUnbaselinedTests).length > 0
    );
    const rawGuardedExistingTests = integrity.existingTestFiles.filter((f) => !f.strictlyAdditiveSafe);
    let resolvedEvents = null;
    if (hasPrevUnbaselined || rawGuardedExistingTests.length > 0) {
      resolvedEvents = reconcileEventsWithTranscript(events, transcriptTail, prevState.resolvedSteps).resolvedEvents;
    }
    const activeUnbaselined = hasPrevUnbaselined
      ? pruneGraduatedUnbaselinedTests(prevState.sessionUnbaselinedTests, resolvedEvents || [], wsRoots)
      : {};
    const prunedChanged =
      hasPrevUnbaselined &&
      JSON.stringify(activeUnbaselined) !== JSON.stringify(prevState.sessionUnbaselinedTests || {});

    // Exempt test edits targeting only unbaselined session-created test files or newly-added test blocks
    // (before any passing verification in that repo/scope has baselined them).
    const updatedBlocksByKey = new Map();
    const guardedExistingTests = [];
    for (const f of rawGuardedExistingTests) {
      const entryState = activeUnbaselined[f.key];
      const cov = entryState ? isTestEditCoveredByUnbaselined(f, entryState) : { covered: false, updatedBlocks: null };
      if (cov.covered) {
        if (Array.isArray(cov.updatedBlocks)) {
          updatedBlocksByKey.set(f.key, cov.updatedBlocks);
        }
      } else {
        guardedExistingTests.push(f);
      }
    }

    // Red-phase existing test file lock (A1): if unresolved verify failure exists in the same repo/scope,
    // any non-strictly-additive edit to a baselined existing test file requires user confirmation with change fingerprint.
    if (guardedExistingTests.length > 0) {
      const metrics = analyzeEventMetrics(
        resolvedEvents || [],
        prevState.lastTurnStartTs > 0 ? prevState.lastTurnStartTs - 1000 : 0
      );
      const effectiveDeliveryGate = isEffectiveDeliveryGateEnabled(effSettings);
      const failureDirs = [];
      let hasGateFail = false;
      if (effectiveDeliveryGate && prevState.deliveryGate) {
        const gs = evaluateDeliveryGateStatus(
          advanceDeliveryGate(prevState.deliveryGate, resolvedEvents || [], effSettings.deliveryTestCommand),
          effSettings.deliveryTestCommand
        );
        hasGateFail = gs.failedChecks.length > 0;
        for (const fc of gs.failedChecks) {
          failureDirs.push(nonEmptyString(fc?.dir));
        }
      }
      for (const uf of metrics.unresolvedVerifyFailures) {
        failureDirs.push(nonEmptyString(uf?.dir));
      }
      const hasFallbackVerifyFail = metrics.consecutiveCmdFailures > 0 && metrics.lastFailureIsVerify;
      if (hasFallbackVerifyFail && failureDirs.length === 0) {
        let latestFailDir = "";
        const evList = resolvedEvents || [];
        for (let i = evList.length - 1; i >= 0; i--) {
          const ev = evList[i];
          if (ev?.kind === "cmd" && ev.failed && ev.isVerify) {
            latestFailDir = nonEmptyString(ev.runDir);
            break;
          }
        }
        failureDirs.push(latestFailDir);
      }
      const hasAnyRedFailure = Boolean(
        hasGateFail || metrics.unresolvedVerifyFailures.length > 0 || hasFallbackVerifyFail
      );
      const inRedPhase =
        hasAnyRedFailure && isTargetFilesInRedPhaseScope(guardedExistingTests, failureDirs, wsRoots);
      if (inRedPhase) {
        const filesLabel = guardedExistingTests
          .slice(0, 4)
          .map((f) => formatRedPhaseFileFingerprint(f))
          .join("；");
        return {
          decision: "force_ask",
          reason: `[agy-cmd 红灯期测试保护] 当前存在未通过的测试失败，AI 正在修改已有测试文件（${filesLabel}）。请确认不是在偷改预期值或通过条件后再放行。`,
          reasonCode: "red_phase_test_lock"
        };
      }
    }

    const preToolStepIdx = parseNonNegInt(payload.stepIdx ?? payload.step_idx);
    const recordedUnbaselined = recordUnbaselinedTestEdits(activeUnbaselined, integrity, {
      stepIdx: preToolStepIdx,
      nowMs: options.nowMs ?? Date.now(),
      workspaceRoots: wsRoots,
      updatedBlocksByKey
    });
    return allowWithBaseline("edit_integrity_ok", {
      map: recordedUnbaselined.map,
      changed: prunedChanged || recordedUnbaselined.changed
    });
  }

  return { decision: "allow", reason: "", reasonCode: "non_target_tool" };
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
  const fullStopIntentProse = hasFreshInput ? extractProseForIntent(rawLastUserInput, { full: true }) : "";
  const stopSubagentDelta = hasFreshInput ? resolveSubagentPolicyDelta(fullStopIntentProse) : null;
  if (stopSubagentDelta && syncSubagentProhibitionState(nextState, stopSubagentDelta)) {
    stateChanged = true;
  }
  const stopDeclinesDelegation =
    stopSubagentDelta === "allow"
      ? false
      : Boolean(
          stopSubagentDelta === "forbid" ||
            nextState.sessionForbidsSubagents ||
            savedSignals?.forbidsSubagents
        );

  // Safety Brake 3: Do not double-continue when user explicitly invoked native `/goal`,
  // `/swarm`, `/teamwork`, `/boost`, `/run-workflow`, or when this conversation is an active Swarm coordinator.
  const activeSlash = hasFreshInput
    ? extractActiveSlashCommands(rawLastUserInput)
    : new Set(Array.isArray(savedSignals?.activeSlash) ? savedSignals.activeSlash : []);
  const readableTxForGoal = hasReadableTranscriptTail(transcriptTail);
  const manualResumeInStop = nextState.manualResumePending === true;
  const wantsLeadingGoal = manualResumeInStop
    ? false
    : hasFreshInput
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
    manualResumeInStop ||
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
  const wantsLeadingSwarm = manualResumeInStop
    ? false
    : hasFreshInput
      ? LEADING_SWARM_SLASH_RE.test(rawLastUserInput)
      : Boolean(savedSignals?.leadingSwarm);
  const wantsLeadingAutonomy = manualResumeInStop
    ? false
    : hasFreshInput
      ? LEADING_AUTONOMY_SLASH_RE.test(rawLastUserInput)
      : Boolean(savedSignals?.leadingAutonomy);
  const hostSwarmEnded = isHostSwarmEndedPayload(payload);
  const explicitResumeNormal = hasFreshInput && !wantsLeadingSwarm && isResumeNormalSessionRequest(rawLastUserInput);
  const postTeardownUserTurn = isTranscriptUserTurnAfterSwarmEnd(transcriptTail);
  const txSwarmKey = nonEmptyString(transcriptTail?.latestSwarmActivityKey);
  const txSwarmStep = Number.isSafeInteger(transcriptTail?.latestSwarmActivityStep)
    ? transcriptTail.latestSwarmActivityStep
    : null;
  if (manualResumeInStop) {
    const txSwarmEndKey = nonEmptyString(transcriptTail?.latestSwarmEndKey);
    const txSwarmEndStep = Number.isSafeInteger(transcriptTail?.latestSwarmEndStep)
      ? transcriptTail.latestSwarmEndStep
      : null;
    const mergedSwarm = advanceSwarmClearWatermark(nextState, [
      { key: txSwarmEndKey, step: txSwarmEndStep },
      { key: txSwarmKey, step: txSwarmStep },
      { key: nextState.swarmLastActivityKey, step: nextState.swarmLastActivityStep }
    ]);
    if (
      nextState.swarmActive ||
      nextState.swarmClearedAfterKey !== mergedSwarm.key ||
      nextState.swarmClearedAtStep !== mergedSwarm.step
    ) {
      nextState.swarmActive = false;
      nextState.swarmClearedAfterKey = mergedSwarm.key;
      nextState.swarmClearedAtStep = mergedSwarm.step;
      stateChanged = true;
    }
    if (activeSlash.has("swarm")) {
      activeSlash.delete("swarm");
    }
  }
  const freshTxSwarm = hasFreshTranscriptSwarmActivity(transcriptTail, nextState);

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
      requestsUnattendedGoal(fullStopIntentProse) ||
      (turnOverride && turnOverride.mode !== "off")
  );
  const turnFloorTs = nextState.lastTurnStartTs > 0 ? nextState.lastTurnStartTs - 1000 : 0;
  const stopAuditFloorStep = Number.isInteger(nextState.turnAuditFloorStep) ? nextState.turnAuditFloorStep : -1;
  const metrics = analyzeEventMetrics(effectiveEvents, turnFloorTs, stopAuditFloorStep);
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
  // Host tool permission denial (e.g. user clicked Deny and optionally provided an alternative question):
  // when the agent pauses without invoking further tools to answer or ask for confirmation, let Stop allow.
  if (transcriptTail?.latestUserPermissionDenial) {
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "user_denied_tool_permission",
        nextState,
        stateChanged,
        metrics
      },
      "user_exempt"
    );
  }

  const effectiveDeliveryGate = isEffectiveDeliveryGateEnabled(effSettings);
  const planReviewEnabled = effSettings.freePlanReviewEnabled || effSettings.strictDeliveryMode;
  const stopAuditFloorTs = nextState.turnAuditFloorTs || nextState.lastTurnStartTs || 0;
  const stopDefaultCwd =
    nonEmptyString(payload.cwd) ||
    (Array.isArray(payload.workspacePaths ?? payload.workspace_paths)
      ? nonEmptyString((payload.workspacePaths ?? payload.workspace_paths)[0])
      : "");
  const turnIntegrityFacts = collectTurnIntegrityFacts(
    effectiveEvents,
    stopAuditFloorTs,
    stopAuditFloorStep,
    stopDefaultCwd
  );

  let plan =
    effSettings.planTier === "free" || planReviewEnabled
      ? syncLightDispatch(advancePlan(nextState.freePlan, effectiveEvents), transcriptTail)
      : null;
  let planReviewEval = null;
  if (plan?.reviewRequested) {
    planReviewEval = reconcileReviewLedger(
      plan,
      transcriptTail,
      turnIntegrityFacts.latestSourceEditStep,
      turnIntegrityFacts.latestSourceEditTs,
      stopNowMs,
      turnIntegrityFacts.sourceEditWatermarks
    );
    if (planReviewEval.changed) {
      plan = planReviewEval.ledger;
    }
  }
  if (plan !== nextState.freePlan) {
    nextState.freePlan = plan;
    stateChanged = true;
  }

  const rawDeliveryGate = effectiveDeliveryGate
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
  const userSkipReview = Boolean(inputSkipReview || plan?.skipReview || nextState.strictReview?.skipReview);
  const stopCompactCmd = hasFreshInput ? parseCompactSlashCommand(rawLastUserInput) : null;
  const isCarriedCompactStop = Boolean(
    (deliveryGate?.carriedAcrossCompact === true ||
      plan?.carriedAcrossCompact === true ||
      nextState.strictReview?.carriedAcrossCompact === true) &&
      nextState.postCompactCourtesyPending === true
  );
  const isCompactGuidanceCarriedStop = Boolean(
    (deliveryGate?.carriedAcrossCompact === true ||
      plan?.carriedAcrossCompact === true ||
      nextState.strictReview?.carriedAcrossCompact === true) &&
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

  // Arm strictReview at Stop too if substantive edits landed in the final step before Stop
  let strictReview = effSettings.strictDeliveryMode ? nextState.strictReview : null;
  if (
    effSettings.strictDeliveryMode &&
    !plan &&
    !strictReview?.reviewRequested &&
    !userSkipReview &&
    !transcriptTail?.latestPlanModeDenial &&
    !isCarriedCompactStop &&
    !isCompactGuidanceCarriedStop &&
    !(stopCompactCmd?.isCompact && !stopCompactCmd.hasContinuationAction)
  ) {
    const editedCount = turnIntegrityFacts.sourceEditedFiles.length;
    const hasUntestedScope = Boolean(gateStatus.untestedScopes.length > 0 && (deliveryGate?.wroteSource || editedCount >= 1));
    const hasMultiReq = Boolean(hasMultiItemRequirements(rawLastUserInput) && (editedCount >= 1 || deliveryGate?.wroteSource));
    let armedReason = "";
    if (editedCount >= 2) armedReason = "multi_file";
    else if (hasMultiReq) armedReason = "multi_req";
    else if (hasUntestedScope) armedReason = "untested_scope";
    if (armedReason) {
      const baseline = captureReviewRequestBaseline(transcriptTail, effectiveEvents, null);
      strictReview = {
        key: `strict:${nextState.userTurnCount || 0}`,
        armed: true,
        armedReason,
        wroteSource: true,
        ...(stopDeclinesDelegation ? { delegationProhibited: true } : {}),
        skipReview: false,
        reviewRequested: true,
        reviewReminded: false,
        reviewCompleted: false,
        reviewStatus: "requested",
        reviewRejectRetries: 0,
        requestHash: hashUserInput(rawLastUserInput || ""),
        requestStepKey: nonEmptyString(transcriptTail?.latestUserInputKey) || nextState.lastTurnUserInputKey || "",
        requestRef: transcriptTail?.latestUserInputRef || null,
        editedFiles: turnIntegrityFacts.editedFiles,
        ...baseline
      };
      nextState.strictReview = strictReview;
      stateChanged = true;
    }
  }

  let strictReviewEval = null;
  if (strictReview?.reviewRequested) {
    strictReviewEval = reconcileReviewLedger(
      strictReview,
      transcriptTail,
      turnIntegrityFacts.latestSourceEditStep,
      turnIntegrityFacts.latestSourceEditTs,
      stopNowMs,
      turnIntegrityFacts.sourceEditWatermarks
    );
    if (strictReviewEval.changed) {
      strictReview = strictReviewEval.ledger;
      nextState.strictReview = strictReview;
      stateChanged = true;
    }
  }

  // A scope outside this plan, another package's green test or arbitrary
  // successful command cannot clear a known failed project check.
  const userSkippedPlanChecks = Boolean(plan && (plan.skipCheck || inputSkipCheck));
  const skipPlanChecks = Boolean(userSkippedPlanChecks || plan?.reviewOnly);
  const checks = plan && !skipPlanChecks &&
    !transcriptTail?.latestPlanModeDenial ? pendingPlanChecks(plan) : [];
  const scopedFailure = gateFailedCheck || checks.find(check => check.failed);
  const stalePlanFailure = plan && metrics.lastFailureIsVerify && effectiveEvents.some(ev => {
    if (!(ev.failed && ev.kind === "cmd" && ev.ts === metrics.latestFailureTs && ev.planEvidence?.key === plan.key && Number.isSafeInteger(ev.stepIdx))) {
      return false;
    }
    const checkedScope = ev.planEvidence.checked?.scope;
    const scopeRec = plan.scopes?.[pathKey(checkedScope)] || plan.scopes?.[checkedScope];
    return scopeRec?.editStep > ev.stepIdx;
  });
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
  const hasScopedUnresolvedVerify = Boolean(
    Array.isArray(metrics.turnUnresolvedVerifyFailures) &&
      metrics.turnUnresolvedVerifyFailures.length > 0 &&
      !stalePlanFailure &&
      !staleGateFailure &&
      !(userSkippedPlanChecks || (effectiveDeliveryGate && userSkipTests))
  );
  const hasUnresolvedTurnFailure = Boolean(scopedFailure) || hasScopedUnresolvedVerify ||
    (metrics.consecutiveCmdFailures >= 1 &&
     metrics.latestFailureTs > 0 &&
     isEventInTurn(metrics.latestFailureStep, metrics.latestFailureTs, turnFloorTs, stopAuditFloorStep) &&
     !stalePlanFailure && !staleGateFailure &&
     !((userSkippedPlanChecks || (effectiveDeliveryGate && userSkipTests)) && metrics.lastFailureIsVerify));
  const explicitNoEditInput = hasFreshInput
    ? hasExplicitNoEditIntent(extractProseForIntent(rawLastUserInput, { full: true }))
    : Boolean(savedSignals?.explicitNoEdit);
  const directFixIntent = hasFreshInput
    ? hasDirectFixOrChangeIntent(intentProse)
    : Boolean(savedSignals?.directFixIntent);
  const isStopDebugDiscussion = hasFreshInput
    ? DEBUG_DISCUSSION_RE.test(intentProse)
    : Boolean(savedSignals?.debugDiscussion);
  const explicitNoEdit = !turnGoal && !metrics.hasTurnEdit && explicitNoEditInput;
  const smartTriggered =
    !explicitNoEdit &&
    (metrics.hasTurnEdit || plan?.wroteSource || deliveryGate?.wroteSource || strictReview?.wroteSource ||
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

  // Active blind-review target (freePlan takes precedence over strictReview)
  const activeReviewKind =
    planReviewEnabled && plan?.reviewRequested
      ? "freePlan"
      : effSettings.strictDeliveryMode && strictReview?.reviewRequested
        ? "strictReview"
        : "";
  const activeReviewLedger = activeReviewKind === "freePlan" ? plan : activeReviewKind === "strictReview" ? strictReview : null;
  const activeReviewEval = activeReviewKind === "freePlan" ? planReviewEval : activeReviewKind === "strictReview" ? strictReviewEval : null;
  const activeReviewState = activeReviewEval?.state || "idle";

  const reviewEnforcementOpen = Boolean(
    activeReviewKind &&
      activeReviewLedger &&
      !userSkipReview &&
      !transcriptTail?.latestPlanModeDenial &&
      !isCarriedCompactStop &&
      !isCompactGuidanceCarriedStop &&
      !(stopCompactCmd?.isCompact && !stopCompactCmd.hasContinuationAction)
  );
  const missingReviewEligible = Boolean(
    reviewEnforcementOpen &&
      !activeReviewLedger.reviewReminded &&
      !activeReviewLedger.reviewCompleted &&
      (activeReviewState === "requested" || activeReviewState === "stale_after_edit")
  );
  const reviewRejectedEligible = Boolean(
    reviewEnforcementOpen &&
      !activeReviewLedger.reviewCompleted &&
      (activeReviewState === "fix_required" || activeReviewState === "insufficient_evidence") &&
      (activeReviewLedger.reviewRejectRetries || 0) < MAX_REVIEW_REJECT_RETRIES
  );
  const reviewExhausted = Boolean(
    reviewEnforcementOpen &&
      !activeReviewLedger.reviewCompleted &&
      (activeReviewState === "fix_required" || activeReviewState === "insufficient_evidence") &&
      (activeReviewLedger.reviewRejectRetries || 0) >= MAX_REVIEW_REJECT_RETRIES
  );

  // P1: Executable stubs hard-block (after bounded disk re-check); plain TODOs only soft-noticed in PreInvocation
  const stopAllowStub = Boolean(
    (hasFreshInput ? allowsStubPlaceholder(rawLastUserInput) : false) || nextState.turnAllowStubPlaceholder
  );
  const stopCwd = nonEmptyString(payload.cwd);
  const stopWsRoots = Array.isArray(payload.workspacePaths ?? payload.workspace_paths)
    ? payload.workspacePaths ?? payload.workspace_paths
    : [];
  const activeExecStubs =
    effSettings.integrityGuardEnabled && !stopAllowStub && turnIntegrityFacts.execStubEntries.length > 0
      ? verifyActiveExecStubsOnDisk(
          turnIntegrityFacts.execStubEntries,
          stopCwd,
          stopWsRoots,
          nextState.turnStubBaselines
        )
      : [];
  const stubBlockEligible = Boolean(
    effSettings.integrityGuardEnabled &&
      activeExecStubs.length > 0 &&
      (nextState.stubNudgeCount || 0) < 2 &&
      !explicitNoEdit &&
      !transcriptTail?.latestPlanModeDenial &&
      (payload.fullyIdle ?? payload.fully_idle) === true &&
      NORMAL_STOP_REASONS.has(termReason)
  );

  // P1: Zero-edit false-completion guard (explicitly exempts delegated subagents & mutating shell commands)
  const hasDelegatedOrShellWork = Boolean(
    (transcriptTail?.hasLaunchedExecutor ??
      (transcriptTail?.invokedSelfSubagentSinceUserInput || transcriptTail?.invokedNonResearchSubagentSinceUserInput)) ||
      plan?.lightExecutorDispatched ||
      turnIntegrityFacts.hasMutatingShellCmd ||
      metrics.hasMutatingShellCmd
  );
  const hasCodeEditSignal = hasFreshInput
    ? hasCodeEditTaskSignal(rawLastUserInput)
    : Boolean(savedSignals?.hasCodeEditTaskSignal);
  const hasSubstantiveEngineeringLedger = Boolean(
    (plan?.key && !plan.reviewOnly) ||
      plan?.wroteSource ||
      Boolean(plan?.requested) ||
      Object.keys(plan?.scopes || {}).length > 0 ||
      deliveryGate?.wroteSource ||
      Boolean(deliveryGate?.requested) ||
      Object.keys(deliveryGate?.scopes || {}).length > 0 ||
      strictReview?.wroteSource ||
      strictReview?.reviewRequested
  );
  const zeroEditFalseCompletionEligible = Boolean(
    effSettings.integrityGuardEnabled &&
      !nextState.zeroEditNudged &&
      directFixIntent &&
      (hasCodeEditSignal || hasSubstantiveEngineeringLedger) &&
      !explicitNoEdit &&
      !isStopDebugDiscussion &&
      !userSkipTests &&
      !(stopCompactCmd?.isCompact && !stopCompactCmd.hasContinuationAction) &&
      !isCarriedCompactStop &&
      !isCompactGuidanceCarriedStop &&
      !nextState.postCompactCourtesyPending &&
      !metrics.hasTurnEdit &&
      !plan?.wroteSource &&
      !deliveryGate?.wroteSource &&
      !hasDelegatedOrShellWork &&
      !hasUnresolvedTurnFailure &&
      !transcriptTail?.latestPlanModeDenial &&
      (payload.fullyIdle ?? payload.fully_idle) === true &&
      NORMAL_STOP_REASONS.has(termReason) &&
      detectZeroEditFalseCompletion(transcriptTail?.latestPlannerText)
  );

  // When the user explicitly opted into Delivery Test Gate / Strict Delivery / Integrity Guard:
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
    (missingReviewEligible || reviewRejectedEligible || stubBlockEligible || zeroEditFalseCompletionEligible) &&
    !hasUnresolvedTurnFailure &&
    !deliveryGateActive &&
    checks.length === 0 &&
    turnOverride?.mode !== "off" &&
    !explicitNoEdit
  ) {
    retryPolicy = {
      mode: "count",
      max: Math.max(1, MAX_REVIEW_REJECT_RETRIES + 1),
      active: true,
      overridden: false
    };
  }

  const hasTurnVerifyPass = Boolean(
    metrics.latestVerifyPassTs > 0 &&
      isEventInTurn(metrics.latestVerifyPassStep, metrics.latestVerifyPassTs, turnFloorTs, stopAuditFloorStep)
  );
  const hasUntestedScopes = Boolean(gateStatus.untestedScopes && gateStatus.untestedScopes.length > 0);
  const hasUnattributedPartialWrites = Boolean(
    turnIntegrityFacts.hasUnattributedPartialWrite ||
      (Array.isArray(gateStatus.unattributedWrites) && gateStatus.unattributedWrites.length > 0) ||
      (Array.isArray(plan?.unattributedWrites) && plan.unattributedWrites.length > 0)
  );
  // Whenever required blind review has not reached a verified `passed` completion,
  // allowing Stop MUST report `insufficient_evidence` (never `passed`!).
  const hasReviewUnverifiedGap = Boolean(
    reviewEnforcementOpen && !activeReviewLedger?.reviewCompleted
  );
  const hasDelegationCoverageGap = Boolean(
    hasDelegatedOrShellWork && !hasTurnVerifyPass && (effectiveDeliveryGate || effSettings.integrityGuardEnabled)
  );
  const inferAllowVerificationStatus = () => {
    if (userSkipTests || turnOverride?.mode === "off" || explicitNoEdit) return "user_exempt";
    if (hasUnresolvedTurnFailure) return "failed";
    if (
      hasUnknownEvidence ||
      hasUntestedScopes ||
      hasUnattributedPartialWrites ||
      hasReviewUnverifiedGap ||
      hasDelegationCoverageGap ||
      turnIntegrityFacts.hasMissingStubBaseline ||
      (turnIntegrityFacts.sawFakeGreenCmd && !hasTurnVerifyPass)
    ) {
      return "insufficient_evidence";
    }
    if (gatePendingChecks.length > 0 || checks.length > 0) return "not_run";
    if (hasTurnVerifyPass) return "passed";
    if (metrics.hasTurnEdit || plan?.wroteSource || deliveryGate?.wroteSource) return "not_run";
    return "not_run";
  };

  const resolveReviewAllowReasonCode = (fallbackCode) => {
    if (reviewEnforcementOpen && !activeReviewLedger?.reviewCompleted) {
      if (activeReviewState === "failed_service") return "review_service_unavailable";
      if (activeReviewState === "awaiting_reply") return "review_reply_unmatched";
      if (activeReviewState === "unknown_verdict") return "review_verdict_unknown";
      if (activeReviewState === "unverified_version") return "review_version_unverified";
      if (activeReviewState === "request_unrecoverable") return "review_request_unrecoverable";
      if (activeReviewState === "stale_after_edit") return "review_stale_after_edit";
      if (reviewExhausted) return "review_retry_exhausted";
    }
    return fallbackCode;
  };

  if (!retryPolicy.active) {
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: resolveReviewAllowReasonCode("retry_inactive"),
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
  const missingCheck = !effectiveDeliveryGate &&
    !hasUnresolvedTurnFailure && !plan?.reminded && checks.length > 0 &&
    (payload.fullyIdle ?? payload.fully_idle) === true &&
    NORMAL_STOP_REASONS.has(termReason);
  const stubMissing =
    stubBlockEligible &&
    !hasUnresolvedTurnFailure &&
    !gateMissingCheck &&
    !missingCheck;
  const zeroEditMissing =
    zeroEditFalseCompletionEligible &&
    !hasUnresolvedTurnFailure &&
    !gateMissingCheck &&
    !missingCheck &&
    !stubMissing;
  const missingReview =
    missingReviewEligible &&
    !hasUnresolvedTurnFailure &&
    !gateMissingCheck &&
    !missingCheck &&
    !stubMissing &&
    !zeroEditMissing &&
    (payload.fullyIdle ?? payload.fully_idle) === true &&
    NORMAL_STOP_REASONS.has(termReason);
  const reviewRejected =
    reviewRejectedEligible &&
    !hasUnresolvedTurnFailure &&
    !gateMissingCheck &&
    !missingCheck &&
    !stubMissing &&
    !zeroEditMissing &&
    !missingReview &&
    (payload.fullyIdle ?? payload.fully_idle) === true &&
    NORMAL_STOP_REASONS.has(termReason);

  if (
    !hasUnresolvedTurnFailure &&
    !missingCheck &&
    !gateMissingCheck &&
    !stubMissing &&
    !zeroEditMissing &&
    !missingReview &&
    !reviewRejected
  ) {
    if ((!plan && !deliveryGate && !strictReview && nextState.turnAutoRetries !== 0) || nextState.lastContinueEventSig !== "") {
      if (!plan && !deliveryGate && !strictReview) nextState.turnAutoRetries = 0;
      nextState.lastContinueEventSig = "";
      stateChanged = true;
    }
    const allowReasonCode = resolveReviewAllowReasonCode("all_green_or_no_failure");
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: allowReasonCode,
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
  const reviewProgressSuffix = `:${transcriptTail?.researchInvokeCountSinceUserInput || 0}:${activeReviewEval?.dispatch?.replyStepKey || ""}:${activeReviewState}`;
  const rawEventSig = `${effectiveEvents.length}:${metrics.latestEventTs}${reviewProgressSuffix}`;
  const currentEventSig =
    gateMissingCheck || missingReview || reviewRejected || stubMissing || zeroEditMissing
      ? rawEventSig
      : progressEventSig;
  if ((nextState.turnAutoRetries || 0) > 0 && nextState.lastContinueEventSig === currentEventSig) {
    // Keep lastContinueEventSig intact until a new user turn or green verify so subsequent
    // system/TTL wakeups with zero new progress stay allowed instead of re-firing retry 2/3.
    return finalizeStop(
      {
        decision: "allow",
        reason: "",
        reasonCode: "no_progress_guard",
        nextState,
        stateChanged,
        metrics
      },
      hasUnresolvedTurnFailure ? "failed" : hasUnknownEvidence || hasReviewUnverifiedGap ? "insufficient_evidence" : "not_run"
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

  const isReviewOrIntegrityContinue = Boolean(missingReview || reviewRejected || stubMissing || zeroEditMissing);
  if (!isReviewOrIntegrityContinue && retryPolicy.mode === "count" && completedRetries >= retryPolicy.max) {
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
    (hasFreshInput ? allowsTestWeakening(rawLastUserInput) : Boolean(savedSignals?.allowTestWeakening)) ||
      plan?.allowTestWeakening ||
      deliveryGate?.allowTestWeakening ||
      nextState.turnAllowTestWeakening
  );
  const stopTestWeakening = !stopAllowWeakening
    ? collectActiveTestWeakening(
        effectiveEvents,
        stopAuditFloorTs,
        effectiveDeliveryGate,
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

  if (stubMissing) {
    nextState.stubNudgeCount = (nextState.stubNudgeCount || 0) + 1;
    const stubDesc = activeExecStubs
      .map((e) => `${e.label}（${e.execStubs.map((s) => s.label).join("、")}）`)
      .slice(0, 4)
      .join("；");
    return finalizeStop(
      {
        decision: "continue",
        reasonCode: "stub_placeholder_detected",
        nextState,
        stateChanged,
        metrics,
        reason:
          `[agy-cmd 空壳占位拦截] 检测到本轮新增的未实现可执行空壳仍残留在磁盘源码中：${stubDesc}。` +
          `禁止带未实现桩代码交差，请补全真实实现并重新验证；若用户确实要求先写骨架/占位，请直接说明原因并停下（无需再改代码）。` +
          auditSuffix
      },
      "failed"
    );
  }

  if (zeroEditMissing) {
    nextState.zeroEditNudged = true;
    return finalizeStop(
      {
        decision: "continue",
        reasonCode: "zero_edit_false_completion",
        nextState,
        stateChanged,
        metrics,
        reason:
          "[agy-cmd 零改动核验] 本轮为明确的代码修改/修复需求，且你在回复中宣称已完成，但宿主未检测到任何实际源码写入记录。请核实并执行真实文件修改与验证；若确实无需修改现有代码，请在回复中明确说明「无需修改」及代码证据后停下。"
      },
      "not_run"
    );
  }

  if (missingReview) {
    const delegationProhibited = Boolean(activeReviewLedger.delegationProhibited || stopDeclinesDelegation);
    const updatedLedger = {
      ...activeReviewLedger,
      ...(delegationProhibited ? { delegationProhibited: true } : {}),
      reviewReminded: true,
      reviewRemindedEditStep: turnIntegrityFacts.latestSourceEditStep ?? null,
      reviewRemindedEditTs: turnIntegrityFacts.latestSourceEditTs || 0
    };
    if (activeReviewKind === "freePlan") nextState.freePlan = updatedLedger;
    else nextState.strictReview = updatedLedger;
    const isStaleAfterEdit = activeReviewState === "stale_after_edit";
    const reasonCode = isStaleAfterEdit
      ? "review_stale_after_edit"
      : activeReviewKind === "freePlan"
        ? "approved_plan_missing_review"
        : "strict_review_missing";
    const reason = effSettings.requireExplicitSubagents
      ? "[agy-cmd 盲审补验] " + MANUAL_REVIEW + auditSuffix
      : delegationProhibited
      ? (isStaleAfterEdit
          ? "[agy-cmd 审后复核] 检测到你在上次盲审派发之后又修改了源码，原盲审结论已失效。你已禁止调用子智能体，本次独立盲审不得跳过或记为通过，请在跑通测试后停下并保留人工待审状态。"
          : "[agy-cmd 盲审补验] 本次任务已开启完工独立盲审，但你已禁止调用子智能体。盲审门槛仍有效，不得跳过或记为通过，请在跑通测试后停下并保留人工待审状态。") +
        auditSuffix
      : isStaleAfterEdit
        ? "[agy-cmd 审后复核] 检测到你在上次盲审派发之后又修改了源码，原盲审结论已失效。请在跑通测试后重新调用 1 次 invoke_subagent（TypeName='research', Workspace='inherit'）核验最新改动并取得 Verdict: 通过后再交付。" +
          auditSuffix
        : "[agy-cmd 盲审补验] 本次任务已开启完工独立盲审，但尚未检测到调起内置只读 research 子智能体。请在最终交付前调用 1 次 invoke_subagent（TypeName='research', Workspace='inherit'，严格隔离聊天历史，并要求其独立全局搜索所有被改动符号的跨文件引用方）完成独立盲审。若 research 不可用、超额或用户要求跳过，请直接在交付中说明原因并停下（无需再调用工具）。" +
          auditSuffix;
    return finalizeStop(
      {
        decision: "continue",
        reasonCode,
        nextState,
        stateChanged,
        metrics,
        reason
      },
      "insufficient_evidence"
    );
  }

  if (reviewRejected) {
    const nextRejectRetries = (activeReviewLedger.reviewRejectRetries || 0) + 1;
    const nextMinStep =
      Number.isSafeInteger(activeReviewEval?.dispatch?.replyStepIdx)
        ? activeReviewEval.dispatch.replyStepIdx + 1
        : Number.isSafeInteger(activeReviewEval?.dispatch?.stepIdx)
          ? activeReviewEval.dispatch.stepIdx + 1
          : null;
    const delegationProhibited = Boolean(activeReviewLedger.delegationProhibited || stopDeclinesDelegation);
    const canSnapTail = Boolean(
      hasReadableTranscriptTail(transcriptTail) &&
        transcriptTail.adapter?.readStatus !== "empty" &&
        !transcriptTail.tailRolledOverWithoutUserInput
    );
    const tailAll = canSnapTail && Array.isArray(transcriptTail.researchDispatchesSinceUserInput)
      ? transcriptTail.researchDispatchesSinceUserInput
      : null;
    const updatedLedger = {
      ...activeReviewLedger,
      ...(delegationProhibited ? { delegationProhibited: true } : {}),
      reviewCompleted: false,
      reviewReminded: false,
      reviewRejectRetries: nextRejectRetries,
      reviewRequestedBaselineValid: false,
      ...(nextMinStep !== null ? { reviewRequestedMinStep: nextMinStep } : {}),
      ...(canSnapTail
        ? {
            reviewRequestedUserInputKey: nonEmptyString(transcriptTail.latestUserInputKey),
            reviewRequestedResearchCount: tailAll
              ? tailAll.length
              : Math.max(0, Number(transcriptTail.researchInvokeCountSinceUserInput) || 0),
            reviewRequestedLatestResearchKey: nonEmptyString(
              activeReviewEval?.dispatch?.stepKey || transcriptTail.latestResearchInvokeKey
            )
          }
        : {}),
      reviewRequestedLatestResearchStep:
        Number.isSafeInteger(activeReviewEval?.dispatch?.stepIdx)
          ? activeReviewEval.dispatch.stepIdx
          : activeReviewLedger.reviewRequestedLatestResearchStep ?? null
    };
    if (activeReviewKind === "freePlan") nextState.freePlan = updatedLedger;
    else nextState.strictReview = updatedLedger;
    const v = activeReviewEval?.verdict;
    const detail = v?.summary ? `（${v.summary}）` : "";
    const contradictoryHint = v?.contradictoryPass ? "（Verdict 虽写通过但仍列有阻断或遗漏项，按未通过处理）" : "";
    const reviewRetryInstruction = effSettings.requireExplicitSubagents
      ? "请逐项补齐实现并复跑完整验证命令。" + MANUAL_REVIEW
      : delegationProhibited
      ? "你已禁止调用子智能体，盲审否决仍有效，不得跳过或记为通过。请逐项补齐实现、复跑完整验证命令，并停下保留人工待审状态。"
      : "禁止带遗漏或阻断项收工，请逐项补齐实现、复跑完整验证命令，并在修复后重新调用 1 次 invoke_subagent（TypeName='research', Workspace='inherit'）取得 Verdict: 通过后再交付。";
    return finalizeStop(
      {
        decision: "continue",
        reasonCode: "review_verdict_rejected",
        nextState,
        stateChanged,
        metrics,
        reason:
          `[agy-cmd 盲审未通过 ${nextRejectRetries}/${MAX_REVIEW_REJECT_RETRIES}] 独立盲审返回 ${v?.verdictRaw || activeReviewState}${contradictoryHint}${detail}。` +
          reviewRetryInstruction +
          auditSuffix
      },
      "failed"
    );
  }

  const progressTag =
    retryPolicy.mode === "infinite"
      ? `#${nextRetryNum} (无限模式)`
      : `${nextRetryNum}/${retryPolicy.max}`;
  const failedCheckLabel = scopedFailure
    ? `${JSON.stringify(scopedFailure.dir)} → ${scopedFailure.command}`
    : metrics.turnUnresolvedVerifyFailures?.[0]?.cmd || metrics.lastFailureCmd;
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
