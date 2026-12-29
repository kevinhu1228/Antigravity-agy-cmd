#!/usr/bin/env node
/**
 * agy-cmd PreInvocation hook:
 * Zero steady-state token overhead (outputs `{}` on normal turns).
 * Dynamically injects a single concise protojson-safe `systemMessage`
 * (`{ systemMessage: { systemMessage: "..." } }`) ONLY when objective thresholds are hit:
 *   1. Read-only Plan Mode blocked artifact `write_file`
 *   2. Hard debugging requests or repeated failures -> dispatch a Boost role when enabled.
 *      Free fallback can delegate read-only investigation on repeated failures.
 *   3. Explicit unattended fix-until-green request -> suggest `/goal`
 *   4. Repo-wide multi-day migration/rewrite -> suggest `/teamwork`
 *   5. Natural-language conversation compaction request -> suggest `/compact` (or IDE/capability fallback)
 */
import path from "node:path";
import {
  detectHostSurface,
  hasActiveUpdateMarker,
  isDirectRun,
  isSubagentPayload,
  isUiOnlyMode,
  parseHookPayload,
  readStdin,
  resolveConversationId,
  resolvePluginRootDir,
  resolveStateDir,
  UPDATE_MARKER_NAME
} from "./lib/common.mjs";
import { evaluatePreInvocation } from "./lib/detector.mjs";
import { detectHostVersion, recordHostDiagnostic } from "./lib/diagnostics.mjs";
import { readSettings } from "./lib/settings.mjs";
import {
  clearEvents,
  createDefaultState,
  maybeGcStaleSessions,
  readEvents,
  readState,
  setIdleWakeupReceipt,
  withSessionLock,
  writeState
} from "./lib/state.mjs";
import {
  inspectTranscriptTail,
  rawTranscriptPath,
  resolveWorkerTranscriptIdentity
} from "./lib/transcript.mjs";

const PLAIN_EXPLAIN_REMINDER_TEXT =
  "宝宝我可能听不懂（思考、排查、写码与验证保持完整专业深度，仅最终回复用通俗大白话讲清）。";

function shouldAppendPlainExplain(payload, decision, settings, uiOnly, prevTurns) {
  if (settings?.plainExplainReminderEnabled !== true || uiOnly || !decision) {
    return false;
  }
  const invocation = payload.invocationNum ?? payload.invocation_num;
  if (invocation !== 0 && invocation !== "0") {
    return false;
  }
  if (decision.reasonCode === "compact_reset") {
    return false;
  }
  const base = decision.shouldResetEvents ? 0 : prevTurns;
  const nextTurns = Number(decision.nextState?.userTurnCount) || 0;
  return nextTurns > base && Boolean(decision.nextState?.lastUserInputHash);
}

function buildPreInvocationOutput(decision, payload, settings, uiOnly, prevTurns) {
  const step = decision?.injectStep || null;
  if (shouldAppendPlainExplain(payload, decision, settings, uiOnly, prevTurns)) {
    const existing = step?.systemMessage?.systemMessage;
    const text =
      typeof existing === "string" && existing
        ? `${existing}\n\n${PLAIN_EXPLAIN_REMINDER_TEXT}`
        : PLAIN_EXPLAIN_REMINDER_TEXT;
    return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
  }
  return step ? { injectSteps: [step] } : {};
}

export async function runPreInvocation(rawInput, env = process.env, nowMs = Date.now()) {
  if (hasActiveUpdateMarker(path.join(resolvePluginRootDir(), UPDATE_MARKER_NAME))) {
    return {};
  }
  const payload = parseHookPayload(rawInput);
  if (!payload || isSubagentPayload(payload, env)) {
    return {};
  }

  const stateDir = resolveStateDir(env);
  const convId = resolveConversationId(payload, env);
  let transcriptPath = rawTranscriptPath(payload);
  let preloadedTailRaw = null;
  if (transcriptPath) {
    const workerId = resolveWorkerTranscriptIdentity(transcriptPath, {
      stateDir,
      convId,
      nowMs,
      includeTailRaw: true
    });
    if (workerId.isSubagent) {
      return {};
    }
    if (workerId.source === "missing") {
      transcriptPath = "";
    } else {
      preloadedTailRaw = workerId._tailRaw || null;
      if (workerId.status === "unknown" && workerId.source !== "fork_window_gap") {
        recordHostDiagnostic(stateDir, {
          surface: detectHostSurface(payload),
          hostVersion: detectHostVersion(payload, env),
          reason: "worker_identity_unknown"
        });
      }
    }
  }
  const uiOnly = isUiOnlyMode(env);

  try {
    const settings = readSettings(stateDir);
    const invocation = payload.invocationNum ?? payload.invocation_num;
    const idleConversationId = invocation === 0 || invocation === "0" ? convId : "";
    const transcriptTail = transcriptPath ? inspectTranscriptTail(transcriptPath, { preloadedTailRaw, idleConversationId }) : null;
    if (transcriptTail?.adapter) {
      const st = transcriptTail.adapter.readStatus;
      if (st === "malformed" || st === "unreadable" || st === "truncated_empty") {
        recordHostDiagnostic(stateDir, {
          surface: detectHostSurface(payload),
          hostVersion: detectHostVersion(payload, env),
          reason: "transcript_parse_unknown"
        });
      } else if (transcriptTail.tailRolledOverWithoutUserInput) {
        recordHostDiagnostic(stateDir, {
          surface: detectHostSurface(payload),
          hostVersion: detectHostVersion(payload, env),
          reason: "transcript_rolled_over_unknown"
        });
      }
    }

    if (!convId) {
      const decision = evaluatePreInvocation(payload, [], createDefaultState(), {
        nowMs,
        env,
        uiOnly,
        settings,
        transcriptTail
      });
      return buildPreInvocationOutput(decision, payload, settings, uiOnly, 0);
    }

    let prevTurns = 0;
    const decision = withSessionLock(stateDir, convId, () => {
      const prevState = readState(stateDir, convId);
      prevTurns = Number(prevState.userTurnCount) || 0;
      const events = readEvents(stateDir, convId);
      const res = evaluatePreInvocation(payload, events, prevState, {
        nowMs,
        env,
        uiOnly,
        settings,
        transcriptTail
      });
      const observedPending = res.reasonCode === "host_idle_wakeup" && transcriptTail?.pendingIdleIds?.length &&
        transcriptTail.idlePlannerBoundary;
      const receiptUpdated = setIdleWakeupReceipt(stateDir, convId, observedPending ? {
        boundary: transcriptTail.idlePlannerBoundary, rev: prevState.rev, observedAt: nowMs
      } : null);
      if (res.shouldResetEvents) {
        clearEvents(stateDir, convId);
      }
      // Invalidate stale evidence by revision if its file could not be removed.
      if (res.stateChanged || (!observedPending && !receiptUpdated)) {
        writeState(stateDir, convId, res.nextState);
      }
      return res;
    });

    maybeGcStaleSessions(stateDir, nowMs, undefined, { activeConvId: convId });

    return buildPreInvocationOutput(decision, payload, settings, uiOnly, prevTurns);
  } catch {
    // Fail-open: never block model invocation
    return {};
  }
}

async function main() {
  const raw = await readStdin(1000);
  const out = await runPreInvocation(raw, process.env);
  process.stdout.write(JSON.stringify(out) + "\n");
}

if (isDirectRun(import.meta.url)) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
