#!/usr/bin/env node
/**
 * agy-cmd v5 single lifecycle hook (SessionStart):
 * Injects enabled natural-language rules once at main session start.
 * Zero per-turn/per-tool hot-path hooks, zero session state files, zero transcript scans.
 */
import fs from "node:fs";
import path from "node:path";
import { UPDATE_MARKER_NAME } from "./lib/fs-atomic.mjs";
import {
  isDirectRun,
  isEmptyWorkspacePayload,
  isOrcaWorkerEnv,
  isSubagentPayload,
  parseHookPayload,
  readStdin,
  resolvePluginRootDir,
  resolveStateDir
} from "./lib/paths.mjs";
import { buildSessionStartRules } from "./lib/rules.mjs";
import { readSettings } from "./lib/settings.mjs";

function hasUpdateMarkerFile(pluginRoot) {
  try {
    fs.lstatSync(path.join(pluginRoot, UPDATE_MARKER_NAME));
    return true;
  } catch (err) {
    return err?.code !== "ENOENT";
  }
}

export async function runSessionStart(
  rawInput,
  env = process.env,
  { pluginRoot = resolvePluginRootDir() } = {}
) {
  if (hasUpdateMarkerFile(pluginRoot)) {
    return {};
  }
  const payload = parseHookPayload(rawInput);
  if (!payload || isSubagentPayload(payload, env) || isOrcaWorkerEnv(env) || isEmptyWorkspacePayload(payload)) {
    return {};
  }

  try {
    const stateDir = resolveStateDir(env);
    const settings = readSettings(stateDir);
    const rules = buildSessionStartRules(settings);
    if (rules.length === 0) {
      return {};
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: rules.join("\n\n")
          }
        }
      ]
    };
  } catch {
    return {};
  }
}

async function main() {
  const raw = await readStdin(1000);
  const out = await runSessionStart(raw, process.env);
  process.stdout.write(JSON.stringify(out) + "\n");
}

if (isDirectRun(import.meta.url)) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
