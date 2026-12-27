#!/usr/bin/env node
/**
 * agy-cmd PostToolUse hook:
 * Records lightweight edit & command/verification outcomes to an append-only
 * per-conversation JSONL log under PLUGIN_DATA so PreInvocation can detect
 * objective failure streaks, edit<->fail oscillations, and read-only Plan Mode
 * artifact write refusals with zero steady-state token overhead.
 * Always outputs `{}` and never blocks tool execution.
 */
import path from "node:path";
import {
  hasActiveUpdateMarker,
  isDirectRun,
  isSubagentPayload,
  isTrackableToolPayload,
  parseHookPayload,
  readStdin,
  resolveConversationId,
  resolvePluginRootDir,
  resolveStateDir,
  UPDATE_MARKER_NAME
} from "./lib/common.mjs";

let _depsPromise = null;
function loadPostToolUseDeps() {
  if (!_depsPromise) {
    _depsPromise = Promise.all([
      import("./lib/detector-facts.mjs"),
      import("./lib/settings.mjs"),
      import("./lib/state.mjs"),
      import("./lib/transcript.mjs")
    ]).then(([facts, settings, state, transcript]) => ({ facts, settings, state, transcript }));
  }
  return _depsPromise;
}

export async function runPostToolUse(rawInput, env = process.env, nowMs = Date.now()) {
  if (hasActiveUpdateMarker(path.join(resolvePluginRootDir(), UPDATE_MARKER_NAME))) {
    return {};
  }
  const payload = parseHookPayload(rawInput);
  if (!payload || isSubagentPayload(payload, env) || !isTrackableToolPayload(payload)) {
    return {};
  }

  const { facts, settings: settingsMod, state: stateMod, transcript } = await loadPostToolUseDeps();
  const stateDir = resolveStateDir(env);
  const convId = resolveConversationId(payload, env);
  let transcriptPath = transcript.rawTranscriptPath(payload);
  const stepIdx = facts.parseNonNegInt(payload.stepIdx ?? payload.step_idx);
  const hasInlineResponse = Boolean(
    payload.toolResponse || payload.tool_response || payload.response || payload.result || payload.output
  );
  const needsTailStep = Boolean(transcriptPath && stepIdx !== null && !hasInlineResponse);

  let preloadedTailRaw = null;
  if (transcriptPath) {
    const workerId = transcript.resolveWorkerTranscriptIdentity(transcriptPath, {
      stateDir,
      convId,
      nowMs,
      includeTailRaw: needsTailStep
    });
    if (workerId.isSubagent) {
      return {};
    }
    if (workerId.source === "missing") {
      transcriptPath = "";
    } else {
      preloadedTailRaw = workerId._tailRaw || null;
    }
  }

  const transcriptStep = transcriptPath && needsTailStep
    ? transcript.findTranscriptStep(transcriptPath, stepIdx, { preloadedTailRaw })
    : null;

  if (!convId) {
    return {};
  }
  const settings = settingsMod.readSettings(stateDir);
  const state = stateMod.readState(stateDir, convId);
  const effectiveDeliveryGate = settingsMod.isEffectiveDeliveryGateEnabled(settings);
  const deliveryGate = effectiveDeliveryGate
    ? state.deliveryGate || { key: `turn:${state.userTurnCount || 0}`, requested: null }
    : null;
  const events = facts.classifyToolEvents(payload, nowMs, {
    transcriptStep,
    hasTranscriptPath: Boolean(transcriptPath),
    plan: state.freePlan,
    deliveryGate,
    deliveryTestCommand: settings.deliveryTestCommand,
    turnStubBaselines: state.turnStubBaselines
  });
  if (events.length === 0) {
    return {};
  }

  try {
    stateMod.appendEvents(stateDir, convId, events);
  } catch {
    // Fail-open: never disrupt Antigravity tool execution
  }
  return {};
}

async function main() {
  const raw = await readStdin(1000);
  const out = await runPostToolUse(raw, process.env);
  process.stdout.write(JSON.stringify(out) + "\n");
}

if (isDirectRun(import.meta.url)) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
