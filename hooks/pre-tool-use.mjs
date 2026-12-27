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
  SUBAGENT_GUARD_TOOLS,
  UPDATE_MARKER_NAME
} from "./lib/common.mjs";
import { evaluatePreToolUse } from "./lib/detector.mjs";
import { readSettings } from "./lib/settings.mjs";
import { createDefaultState, readEvents, readState, withSessionLock, writeState } from "./lib/state.mjs";
import {
  inspectTranscriptTail,
  rawTranscriptPath,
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
  if (SUBAGENT_GUARD_TOOLS.has(bareTool)) return true;
  return false;
}

export async function runPreToolUse(rawInput, env = process.env, nowMs = Date.now()) {
  if (hasActiveUpdateMarker(path.join(resolvePluginRootDir(), UPDATE_MARKER_NAME))) {
    return { decision: "allow" };
  }
  const payload = parseHookPayload(rawInput);
  if (!payload || !isRelevantPreToolCall(payload)) {
    return { decision: "allow" };
  }

  const stateDir = resolveStateDir(env);
  const workerResult = () => {
    const { bareTool } = normalizeBareTool(payload.toolCall.name, payload.toolCall.args);
    if (SUBAGENT_GUARD_TOOLS.has(bareTool)) {
      const verdict = evaluatePreToolUse(payload, [], null, { worker: true, settings: readSettings(stateDir) });
      if (verdict.decision === "deny") return { decision: "deny", reason: verdict.reason };
    }
    return { decision: "allow" };
  };
  if (isSubagentPayload(payload, env)) return workerResult();
  const convId = resolveConversationId(payload, env);
  let transcriptPath = rawTranscriptPath(payload);
  let preloadedTailRaw = null;
  if (transcriptPath) {
    const workerId = resolveWorkerTranscriptIdentity(transcriptPath, {
      stateDir,
      convId,
      includeTailRaw: true
    });
    if (workerId.isSubagent) {
      return workerResult();
    }
    if (workerId.source === "missing") {
      transcriptPath = "";
    } else {
      preloadedTailRaw = workerId._tailRaw || null;
    }
  }

  try {
    const settings = readSettings(stateDir);
    const transcriptTail = transcriptPath ? inspectTranscriptTail(transcriptPath, { preloadedTailRaw }) : null;

    const runEval = ({ persist = true } = {}) => {
      const prevState = convId ? readState(stateDir, convId) : createDefaultState();
      const events = convId ? readEvents(stateDir, convId, { compact: false }) : [];
      const verdict = evaluatePreToolUse(payload, events, prevState, {
        env,
        settings,
        transcriptTail,
        transcriptPath,
        nowMs
      });
      if (persist && convId && verdict.stateChanged && verdict.nextState) {
        try {
          writeState(stateDir, convId, verdict.nextState);
        } catch {
          // Persistence failure must never downgrade an already-computed deny/force_ask verdict to allow
        }
      }
      return verdict;
    };

    let verdict;
    if (convId) {
      try {
        verdict = withSessionLock(stateDir, convId, () => runEval({ persist: true }));
      } catch {
        verdict = runEval({ persist: false });
      }
    } else {
      verdict = runEval({ persist: false });
    }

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
