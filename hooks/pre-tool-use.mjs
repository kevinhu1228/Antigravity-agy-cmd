#!/usr/bin/env node
/**
 * agy-cmd PreToolUse hook:
 * Deterministic pre-execution guardrails:
 *   1. `exit_plan_mode`: prevent read-only Plan Mode from silently bypassing plan approval
 *   2. Edit/command tools (`integrityGuardEnabled`): `force_ask` on test weakening/semantic downgrade/
 *      config tampering/red-phase existing-test edits; `deny` on fake-green masked test commands
 *   3. `invoke_subagent` (flat & `Subagents[]`): `allow` + `overwrite` to inject host-verified
 *      Review Ground Truth into target `research` blind-review prompts
 * Always fails open (`{"decision":"allow"}`) on errors or non-target tools.
 */
import path from "node:path";
import {
  CMD_TOOL_NAMES,
  EDIT_TOOL_NAMES,
  hasActiveUpdateMarker,
  isDirectRun,
  isSubagentPayload,
  normalizeBareTool,
  parseHookPayload,
  readStdin,
  resolveConversationId,
  resolvePluginRootDir,
  resolveStateDir,
  UPDATE_MARKER_NAME
} from "./lib/common.mjs";
import { evaluatePreToolUse } from "./lib/detector.mjs";
import { extractInvokeSubagentResearchTargets } from "./lib/integrity-guard.mjs";
import { readSettings } from "./lib/settings.mjs";
import { createDefaultState, readEvents, readState, withSessionLock, writeState } from "./lib/state.mjs";
import {
  inspectTranscriptTail,
  resolveTranscriptPath,
  resolveWorkerTranscriptIdentity
} from "./lib/transcript.mjs";

function isRelevantPreToolCall(payload) {
  const toolCall = payload.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : {};
  const { bareTool, effectiveArgs } = normalizeBareTool(toolCall.name, toolCall.args || {});
  if (!bareTool) return false;
  if (bareTool === "exit_plan_mode") return true;
  if (EDIT_TOOL_NAMES.has(bareTool)) {
    return !(bareTool === "apply_edits" && effectiveArgs.dryRun === true);
  }
  if (CMD_TOOL_NAMES.has(bareTool)) return true;
  if (bareTool === "invoke_subagent") {
    return extractInvokeSubagentResearchTargets(effectiveArgs).kind !== "none";
  }
  return false;
}

export async function runPreToolUse(rawInput, env = process.env, nowMs = Date.now()) {
  if (hasActiveUpdateMarker(path.join(resolvePluginRootDir(), UPDATE_MARKER_NAME))) {
    return { decision: "allow" };
  }
  const payload = parseHookPayload(rawInput);
  if (!payload || isSubagentPayload(payload, env) || !isRelevantPreToolCall(payload)) {
    return { decision: "allow" };
  }

  const stateDir = resolveStateDir(env);
  const convId = resolveConversationId(payload, env);
  const transcriptPath = resolveTranscriptPath(payload);
  let preloadedTailRaw = null;
  if (transcriptPath) {
    const workerId = resolveWorkerTranscriptIdentity(transcriptPath, {
      stateDir,
      convId,
      includeTailRaw: true
    });
    if (workerId.isSubagent) {
      return { decision: "allow" };
    }
    preloadedTailRaw = workerId._tailRaw || null;
  }

  try {
    const settings = readSettings(stateDir);
    const transcriptTail = transcriptPath ? inspectTranscriptTail(transcriptPath, { preloadedTailRaw }) : null;

    const runEval = () => {
      const prevState = convId ? readState(stateDir, convId) : createDefaultState();
      const events = convId ? readEvents(stateDir, convId, { compact: false }) : [];
      const verdict = evaluatePreToolUse(payload, events, prevState, {
        env,
        settings,
        transcriptTail,
        transcriptPath,
        nowMs
      });
      if (convId && verdict.stateChanged && verdict.nextState) {
        writeState(stateDir, convId, verdict.nextState);
      }
      return verdict;
    };

    const verdict = convId ? withSessionLock(stateDir, convId, runEval) : runEval();

    const out = { decision: verdict.decision || "allow" };
    if (verdict.reason) {
      out.reason = verdict.reason;
    }
    if (verdict.overwrite && typeof verdict.overwrite === "object" && Object.keys(verdict.overwrite).length > 0) {
      out.overwrite = verdict.overwrite;
    }
    return out;
  } catch {
    return { decision: "allow" };
  }
}

async function main() {
  const raw = await readStdin(1000);
  const out = await runPreToolUse(raw, process.env);
  process.stdout.write(JSON.stringify(out) + "\n");
}

if (isDirectRun(import.meta.url)) {
  main().catch(() => {
    process.stdout.write('{"decision":"allow"}\n');
  });
}
