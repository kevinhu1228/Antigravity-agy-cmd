#!/usr/bin/env node
/**
 * Standalone optional MCP stdio server for agy-cmd (Glama / external MCP clients).
 *
 * Intentionally NOT mounted via mcp_config.json inside Antigravity Desktop so
 * Antigravity sessions incur 0 extra daemon processes and 0 <mcp_servers> prefix tokens.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (Array.isArray(process.argv) && process.argv.includes("--sandbox-tmp")) {
  const tmpRoot = os.tmpdir();
  if (!process.env.AGY_CMD_STATE_DIR) {
    process.env.AGY_CMD_STATE_DIR = path.join(tmpRoot, "agy-cmd-state");
  }
  if (!process.env.AGY_CMD_DISABLE_AUTO_UPDATE_CHECK) {
    process.env.AGY_CMD_DISABLE_AUTO_UPDATE_CHECK = "1";
  }
  if (!process.env.AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL) {
    process.env.AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL = "1";
  }
}

import { inspectCustomCheckCommand } from "../hooks/lib/command-intent.mjs";
import { isDirectRun, nonEmptyString, resolveStateDir } from "../hooks/lib/common.mjs";
import { MAX_DELIVERY_CMD_LEN, MAX_RETRY_MAX, MIN_RETRY_MAX } from "../hooks/lib/settings.mjs";
import {
  buildPanelStatePayload,
  dispatchPanelApi,
  RESET_DIAGNOSTICS_ROUTE,
  RESUME_NORMAL_SESSION_ROUTE
} from "../sidecars/panel/api-handler.mjs";

const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(path.dirname(SELF_PATH), "..");
const MAX_JSONRPC_FRAME_BYTES = 1024 * 1024;
const MAX_TOOL_TEXT_BYTES = 16 * 1024;
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const PKG_VERSION = readPackageVersion();

export const SERVER_INSTRUCTIONS =
  "agy-cmd guardrail & auto-router management MCP server for Google Antigravity Desktop / IDE. " +
  "Use cmd_status first to inspect active retry caps, account tier, Boost and Light-Executor routing, delivery test gate, and session state without side effects. " +
  "Use cmd_validate_check_command before saving custom verification commands via cmd_configure, cmd_route_guide to query official slash-command boundaries and Swarm/Workflow playbooks, and cmd_session_reset to recover normal guardrails or reset host diagnostics.";

export function stableSortObject(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stableSortObject(item));
  }
  if (value && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = stableSortObject(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const GUIDE_TOPICS = Object.freeze({
  overview: {
    relPath: "skills/agy-cmd/SKILL.md",
    title: "agy-cmd Auto-Router Overview & Routing Matrix"
  },
  "commands-matrix": {
    relPath: "skills/agy-cmd/references/desktop-commands-matrix.md",
    title: "Antigravity Desktop Built-in Slash Commands & Free-Tier Matrix"
  },
  "cli-config": {
    relPath: "skills/agy-cmd/references/cli-config.md",
    title: "CLI Configuration Flags & Verification Gates"
  },
  "swarm-playbook": {
    relPath: "skills/agy-cmd/references/swarm-playbook.md",
    title: "Swarm Pre-Flight, False-Edge Veto & 6 Playbooks"
  },
  "workflow-playbook": {
    relPath: "skills/agy-cmd/references/workflow-playbook.md",
    title: "Diamond & Bug-Hunt Workflow Playbook"
  },
  "goal-teamwork-playbook": {
    relPath: "skills/agy-cmd/references/goal-teamwork-playbook.md",
    title: "Long-Horizon Goal, Teamwork, Subagent & Boost Playbook"
  }
});

function splitMarkdownSections(markdown) {
  const normalized = String(markdown || "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const sections = [];
  let currentHeading = "Introduction";
  let currentLines = [];
  let fenceMarker = "";

  for (const line of lines) {
    const fenceMatch = line.match(/^[ \t]*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0];
      if (!fenceMarker) {
        fenceMarker = markerChar;
      } else if (fenceMarker === markerChar) {
        fenceMarker = "";
      }
      currentLines.push(line);
      continue;
    }
    if (!fenceMarker && /^#{1,3}\s+/.test(line)) {
      if (currentLines.length > 0) {
        sections.push({ heading: currentHeading, body: currentLines.join("\n").trim() });
      }
      currentHeading = line.replace(/^#{1,3}\s+/, "").trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.length > 0) {
    sections.push({ heading: currentHeading, body: currentLines.join("\n").trim() });
  }
  return sections.filter((sec) => sec.body.length > 0);
}

function clampUtf8Text(text, maxBytes = MAX_TOOL_TEXT_BYTES) {
  const str = String(text ?? "");
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const suffix = "\n...[truncated to stay within MCP response budget]";
  const budget = Math.max(64, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let sliced = Buffer.from(str, "utf8").subarray(0, budget).toString("utf8");
  sliced = sliced.replace(/\uFFFD+$/, "");
  return `${sliced}${suffix}`;
}

function validateAllowedKeys(args, allowedSet, toolName) {
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) {
      return `Invalid argument '${key}' for ${toolName}. Allowed fields: ${[...allowedSet].join(", ") || "(none)"}.`;
    }
  }
  return "";
}

const PANEL_STATE_OUTPUT_PROPERTIES = Object.freeze({
  ok: {
    type: "boolean",
    description: "True when the status, settings, or maintenance operation succeeded."
  },
  version: {
    type: "string",
    description: "Installed agy-cmd plugin SemVer version read from plugin.json."
  },
  runningVersion: {
    type: "string",
    description: "Active runtime SemVer version of the agy-cmd process."
  },
  autoUpdateCheckEffective: {
    type: "boolean",
    description: "Effective background update-check flag after AGY_CMD_DISABLE_AUTO_UPDATE_CHECK overrides."
  },
  autoUpdateCheckOverrideReason: {
    type: "string",
    description: "Environment override reason for update checks, or empty string when not overridden."
  },
  autoUpdateInstallEffective: {
    type: "boolean",
    description: "Effective background auto-install flag after AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL overrides."
  },
  autoUpdateInstallOverrideReason: {
    type: "string",
    description: "Environment override reason for auto-install, or empty string when not overridden."
  },
  autoUpdateNotice: {
    type: ["object", "null"],
    description: "Details of the last verified automatic plugin update, or null when no notice is active."
  },
  updateRecoveryNeeded: {
    type: "boolean",
    description: "True when an interrupted plugin update marker requires recovery."
  },
  updateRecoveryHasJournal: {
    type: "boolean",
    description: "True when a valid recovery journal exists to repair an interrupted update."
  },
  recoveryCliCommand: {
    type: "string",
    description: "Suggested CLI recovery command when update recovery is available, or empty string."
  },
  settings: {
    type: "object",
    description: "Effective normalized agy-cmd configuration object stored in settings.json."
  },
  starPrompt: {
    type: "object",
    description: "Read-only star-prompt milestone state."
  },
  summaryZh: {
    type: "string",
    description: "Human-readable summary of Stop-hook auto-retry settings."
  },
  deliveryGateStatusZh: {
    type: "string",
    description: "Human-readable summary of the Delivery Test Gate configuration."
  },
  integrityGuardStatusZh: {
    type: "string",
    description: "Human-readable summary of the deterministic anti-shortcut Integrity Guard status (0 extra quota)."
  },
  strictDeliveryStatusZh: {
    type: "string",
    description: "Human-readable summary of Strict Delivery Mode (effective test gate + bounded blind review)."
  },
  lightExecutorStatusZh: {
    type: "string",
    description: "Human-readable summary of Plan-High / Execute-Light delegation settings."
  },
  prePlanReviewStatusZh: {
    type: "string",
    description: "Human-readable summary of pre-plan risk-check settings."
  },
  planReviewStatusZh: {
    type: "string",
    description: "Human-readable summary of post-plan review settings."
  },
  deliveryCommandError: {
    type: "string",
    description: "Validation error message for the saved deliveryTestCommand, or empty string when valid."
  },
  boostStatusZh: {
    type: "string",
    description: "Human-readable summary of planTier and /boost routing status."
  },
  trackedSessions: {
    type: "integer",
    description: "Count of tracked session state files in stateDir."
  },
  activeSession: {
    type: ["object", "null"],
    description: "Matched session state summary (with 12-char truncated conversationId), or null when omitted or unmatched."
  },
  hostDiagnostics: {
    type: "object",
    description: "Aggregated host diagnostics counters by bucket read from diagnostics.json."
  }
});

const RAW_TOOL_DEFINITIONS = [
  {
    name: "cmd_status",
    description: [
      "Inspect effective agy-cmd guardrail settings, routing summaries, update recovery, session count, and host diagnostics without modifying disk state.",
      "Use when: checking config or diagnosing a conversationId before edits. Prefer cmd_configure for edits, cmd_validate_check_command for command checks, cmd_route_guide for playbooks, and cmd_session_reset to reset sessions/diagnostics.",
      "Params: conversationId is optional (activeSession:null if omitted or unmatched). Safe [A-Za-z0-9._-]+ IDs <=96 chars map to sessions/<id>.state.json; other IDs hash to h_<24hex>. Matched activeSession.conversationId truncates to 12 chars.",
      "Behavior & output: never mutates star-prompt or creates missing files (falls back to defaults). State precedence: AGY_CMD_STATE_DIR > plugin_data (or /tmp via --sandbox-tmp); honors AGY_CMD_DISABLE_AUTO_UPDATE_* env. Bad args return isError:true."
    ].join("\n"),
    annotations: {
      title: "Inspect agy-cmd Guardrail Status & Diagnostics",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        conversationId: {
          type: "string",
          maxLength: 128,
          description:
            "Optional Antigravity conversation ID to include active turn retry count, debug streak, /swarm or /goal autonomy state, and last Stop-hook verification outcome."
        }
      }
    },
    outputSchema: {
      type: "object",
      additionalProperties: true,
      required: ["ok", "version", "settings", "trackedSessions", "activeSession", "hostDiagnostics", "stateDir"],
      properties: {
        ...PANEL_STATE_OUTPUT_PROPERTIES,
        stateDir: {
          type: "string",
          description: "Resolved absolute local state directory path inspected by this call."
        }
      }
    }
  },
  {
    name: "cmd_configure",
    description: [
      "Atomically validate and apply a partial settings patch to local agy-cmd auto-router and Stop-hook guardrail state.",
      "Use when: changing tier, Boost, plan-review, Light-Executor, auto-retry, Delivery Test Gate, or update settings. Prefer cmd_validate_check_command to dry-check commands, cmd_status to inspect, and cmd_session_reset to clear sessions.",
      "Params: partial patch (omitted keys preserved; unknown keys fail). Couplings: planTier='free' forces boostEnabled=false; free->paid or boostEnabled=true alone sets paid+boost; strictDeliveryMode enables test gate without mutating deliveryTestGateEnabled; autoRetryMax applies with autoRetryMode='count', lightExecutorModel when lightExecutorMode!='off'; autoUpdateInstall=true enables autoUpdateCheck unless set; empty deliveryTestCommand restores auto-detection.",
      "Behavior & output: locks .settings.lock and validates all fields (including strict deliveryTestCommand && safety) before one atomic write—any error aborts with zero disk changes (isError:true; SETTINGS_LOCK_TIMEOUT retryable, SETTINGS_CORRUPT preserves existing file)."
    ].join("\n"),
    annotations: {
      title: "Configure agy-cmd Routing & Stop-Hook Guardrails",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        planTier: {
          type: "string",
          enum: ["free", "paid"],
          description:
            "Subscription tier guard: 'free' blocks paid-only /boost and /teamwork commands; 'paid' unlocks Pro/Ultra multi-agent and Boost routing."
        },
        boostEnabled: {
          type: "boolean",
          description:
            "Whether to enable automatic Boost subagent dispatch on hard debugging tasks and repeated failures."
        },
        boostAfterPlanApproval: {
          type: "boolean",
          description:
            "Whether approving an implementation plan triggers a single automatic Boost dispatch for implementation."
        },
        prePlanReviewEnabled: {
          type: "boolean",
          description:
            "Whether to run a read-only pre-plan risk check before presenting multi-file implementation plans."
        },
        freePlanReviewEnabled: {
          type: "boolean",
          description:
            "Whether to request a fresh-context read-only review after implementing an approved multi-file plan."
        },
        lightExecutorMode: {
          type: "string",
          enum: ["off", "plan_approved", "auto"],
          description:
            "Plan-High / Execute-Light mode: 'off' stays in main session, 'plan_approved' delegates approved plan execution, and 'auto' also delegates high-context routine edits via built-in 1x self subagent."
        },
        lightExecutorModel: {
          type: "string",
          enum: ["flash", "flash_lite", "same_low"],
          description:
            "Built-in self target: flash (default), flash_lite, or same_low for the current model's Low effort. If unavailable, finish in the main session."
        },
        autoRetryMode: {
          type: "string",
          enum: ["off", "count", "infinite"],
          description:
            "Stop-hook auto-retry mode when verification fails: 'off' disables retries, 'count' retries up to autoRetryMax times, and 'infinite' loops until checks pass or no-progress brake trips."
        },
        autoRetryMax: {
          type: "integer",
          minimum: MIN_RETRY_MAX,
          maximum: MAX_RETRY_MAX,
          description:
            "Maximum consecutive Stop-hook auto-retry attempts per turn when autoRetryMode is 'count' (integer from 1 to 50)."
        },
        autoRetryScope: {
          type: "string",
          enum: ["smart", "all_failures", "goal_only"],
          description:
            "Turn scope for Stop-hook auto-retry: 'smart' covers coding/fix turns while skipping pure Q&A, 'all_failures' retries any failing check, and 'goal_only' restricts retries to /goal turns."
        },
        deliveryTestGateEnabled: {
          type: "boolean",
          description:
            "Whether substantive source-code edits require passing project tests (or deliveryTestCommand) after the final edit before the agent may stop."
        },
        deliveryTestCommand: {
          type: "string",
          maxLength: MAX_DELIVERY_CMD_LEN,
          description:
            "Optional custom single-line verification command or strict && chain (up to 240 chars, e.g. 'npm run typecheck && npm test'); empty string reverts to auto-detected tests."
        },
        integrityGuardEnabled: {
          type: "boolean",
          description:
            "Whether deterministic anti-shortcut guards (default true, 0 extra quota) block fake-green commands, prompt on test/config tampering and red-phase test edits, and catch executable stubs."
        },
        strictDeliveryMode: {
          type: "boolean",
          description:
            "Whether Strict Delivery Mode (default false) activates the effective delivery test gate and blind review (1 initial research pass, up to 2 re-reviews) without altering saved deliveryTestGateEnabled."
        },
        reproBeforeFixEnabled: {
          type: "boolean",
          description:
            "Whether SessionStart injects the reproduce-before-fixing engineering discipline rule into future main sessions (default false)."
        },
        antiBloatGuardEnabled: {
          type: "boolean",
          description:
            "Whether SessionStart injects the anti-over-engineering and full-diff audit discipline rule into future main sessions (default false)."
        },
        confirmRequirementsEnabled: {
          type: "boolean",
          description:
            "Whether SessionStart instructs future main sessions to restate requirements in plain language and await confirmation before editing tasks (default false)."
        },
        externalReviewEnabled: {
          type: "boolean",
          description:
            "Whether SessionStart enables read-only external cross-model plan and post-edit review via local CLI or Orca without replacing execution (default false)."
        },
        externalReviewer: {
          type: "string",
          enum: ["auto", "codex", "claude", "orca"],
          description:
            "External read-only reviewer backend used when externalReviewEnabled is true: 'auto' (default), 'codex', 'claude', or 'orca'."
        },
        externalReviewEffort: {
          type: "string",
          enum: ["max", "default", "codex_63_ultra"],
          description:
            "Reasoning effort policy for external cross-model review: 'max' (default, dynamically selects highest supported non-persistent effort without hardcoding models), 'default' (inherits external tool settings), or 'codex_63_ultra' (explicitly passes gpt-6.3-astra + ultra for Codex with safe fallback)."
        },
        freeFallbackEnabled: {
          type: "boolean",
          description:
            "Whether repeated failures in free-tier mode automatically dispatch a 1x read-only research subagent for fresh-perspective root-cause analysis."
        },
        planFallbackEnabled: {
          type: "boolean",
          description:
            "Whether read-only Plan Mode write denials automatically enforce inline chat plan presentation and block exit_plan_mode bypasses."
        },
        autoUpdateCheck: {
          type: "boolean",
          description:
            "Whether the Sidecar panel checks signed latest.json release manifests in the background."
        },
        autoUpdateInstall: {
          type: "boolean",
          description:
            "Whether verified signed releases are automatically installed in the background when eligible."
        },
        updateSource: {
          type: "string",
          enum: ["auto", "official", "cn"],
          description:
            "Release download channel preference: 'auto' selects by locale, 'official' uses GitHub/jsDelivr directly, and 'cn' prioritizes mirror acceleration with SHA-256 verification."
        },
        resetStats: {
          type: "boolean",
          description:
            "When set to true, resets cumulative totalAutoRetries telemetry counters to zero during the atomic settings update."
        }
      }
    },
    outputSchema: {
      type: "object",
      additionalProperties: true,
      required: ["ok", "version", "settings", "trackedSessions", "hostDiagnostics"],
      properties: {
        ...PANEL_STATE_OUTPUT_PROPERTIES
      }
    }
  },
  {
    name: "cmd_validate_check_command",
    description: [
      "Statically validate and normalize a candidate custom verification command for agy-cmd's Delivery Test Gate without modifying saved settings.",
      "Use when: dry-checking a command or && chain (e.g. 'cd packages/web && npm run lint && npm test') before saving via cmd_configure. Prefer cmd_configure to persist settings or cmd_status to read them.",
      "Params: blank input returns ok:true, empty:true (auto-detect tests). Schema allows <=512 chars so >240-char commands return structured errorCode:'too_long'. 'normalized' trims and collapses unquoted spaces/tabs while keeping quotes; segments[].key strips cd/2>&1, canonicalizes runner aliases (.exe/.cmd, python3->python, npm t->npm test), redacts secrets, and deduplicates (subDir, key).",
      "Behavior & output: purely static (no shell, disk, or network I/O). Deterministic error order: control_chars -> empty -> too_long (>240) -> syntax (rejects |, ||, &, backticks, $(), non-cd ;) -> unsupported_cd -> <=8 segments (too_many_segments/no_command_segment). Rejections return isError:false with ok:false + errorCode; only invalid arg types return isError:true."
    ].join("\n"),
    annotations: {
      title: "Validate Custom Delivery Verification Command",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: {
          type: "string",
          maxLength: 512,
          description:
            "Candidate single-line verification command or && chain to validate against agy-cmd Delivery Test Gate safety rules."
        }
      }
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ok", "empty", "maxLength", "normalized", "segmentCount", "segments", "errorCode", "error"],
      properties: {
        ok: {
          type: "boolean",
          description: "True when the candidate command passed all static safety checks."
        },
        empty: {
          type: "boolean",
          description: "True when the input was empty or whitespace-only (meaning auto-detect project tests)."
        },
        maxLength: {
          type: "integer",
          description: "Maximum permitted normalized command length in characters (240)."
        },
        normalized: {
          type: "string",
          description: "Trimmed command with unquoted spaces/tabs collapsed while preserving quoted substrings."
        },
        segmentCount: {
          type: "integer",
          description: "Count of deduplicated executable segments extracted from the command chain."
        },
        segments: {
          type: "array",
          description: "Ordered deduplicated executable segments parsed from the chain.",
          items: {
            type: "object",
            description: "Parsed executable command segment with display form, normalized key, and subdirectory.",
            additionalProperties: false,
            required: ["raw", "key", "subDir"],
            properties: {
              raw: {
                type: "string",
                description: "Display form of the segment prefixed with its effective cd target when present."
              },
              key: {
                type: "string",
                description: "Canonicalized, secret-redacted matching key for this executable segment."
              },
              subDir: {
                type: "string",
                description: "Effective subdirectory tracked from preceding cd/pushd/Set-Location steps, or empty string."
              }
            }
          }
        },
        errorCode: {
          type: "string",
          description:
            "Machine-readable rejection code (e.g. control_chars, too_long, unsupported_syntax, unsupported_cd, too_many_segments, no_command_segment), or empty string when valid."
        },
        error: {
          type: "string",
          description: "Human-readable validation failure reason, or empty string when valid."
        }
      }
    }
  },
  {
    name: "cmd_route_guide",
    description: [
      "Query agy-cmd's bundled Antigravity Desktop/IDE slash-command matrix, free-tier rules, CLI flag reference, and agent playbooks.",
      "Use when: choosing between main-session work, Subagents, /plan, /grill-me, /boost, /swarm, /run-workflow, /goal, /teamwork, or /compact, or checking CLI flags. Prefer cmd_status for live state, cmd_configure for edits, cmd_validate_check_command for commands, and cmd_session_reset for resets.",
      "Params: query does case-insensitive substring matching on headings and bodies within the chosen topic (blank returns all sections); maxChars truncates post-filter content ('\\n...[truncated]') while keeping full headings.",
      "Behavior & output: reads static local Markdown (no network or state writes). Unmatched queries return ok:true, matchedSections:0, and available headings; output stays <=16 KB UTF-8. Invalid topic/maxChars or missing files return isError:true."
    ].join("\n"),
    annotations: {
      title: "Query Antigravity Command & Multi-Agent Playbooks",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        topic: {
          type: "string",
          default: "overview",
          enum: [
            "overview",
            "commands-matrix",
            "cli-config",
            "swarm-playbook",
            "workflow-playbook",
            "goal-teamwork-playbook"
          ],
          description:
            "Bundled reference card to inspect: 'overview' (routing rules), 'commands-matrix' (slash commands & free-tier parity), 'cli-config' (CLI flags), 'swarm-playbook', 'workflow-playbook', or 'goal-teamwork-playbook'."
        },
        query: {
          type: "string",
          maxLength: 120,
          description:
            "Optional case-insensitive keyword or slash command (e.g. 'swarm', 'compact', 'delivery-test-gate') to filter relevant sections."
        },
        maxChars: {
          type: "integer",
          default: 6000,
          minimum: 400,
          maximum: 12000,
          description:
            "Optional maximum character budget for the returned Markdown excerpt (integer from 400 to 12000)."
        }
      }
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ok", "topic", "title", "query", "matchedSections", "totalSections", "headings", "content"],
      properties: {
        ok: {
          type: "boolean",
          description: "True when the bundled reference guide was loaded successfully."
        },
        topic: {
          type: "string",
          enum: [
            "overview",
            "commands-matrix",
            "cli-config",
            "swarm-playbook",
            "workflow-playbook",
            "goal-teamwork-playbook"
          ],
          description: "Reference card topic that was queried."
        },
        title: {
          type: "string",
          description: "Human-readable title of the queried reference card."
        },
        query: {
          type: "string",
          description: "Normalized lowercase search query, or empty string when unfiltered."
        },
        matchedSections: {
          type: "integer",
          description: "Count of Markdown sections matching query (0 when no section matched)."
        },
        totalSections: {
          type: "integer",
          description: "Total count of Markdown sections in the selected topic."
        },
        headings: {
          type: "array",
          description: "All section headings available in the selected topic.",
          items: {
            type: "string",
            description: "Markdown section heading text."
          }
        },
        content: {
          type: "string",
          description: "Bounded Markdown excerpt (capped by maxChars and 16 KB UTF-8 budget), or available headings list when matchedSections is 0."
        }
      }
    }
  },
  {
    name: "cmd_session_reset",
    description: [
      "Reset an agy-cmd session's /swarm or /goal exemption or zero local host diagnostics without altering guardrail settings.",
      "Use when: restoring Stop-hook/Plan-Mode checks after /swarm or /goal ('resume_normal') or clearing diagnostics buckets ('reset_diagnostics'). Prefer cmd_status to read state, cmd_configure to edit settings, and cmd_route_guide for playbooks.",
      "Params: 'resume_normal' requires non-empty conversationId (safe [A-Za-z0-9._-]+ <=96 chars maps directly; other IDs hash to h_<24hex>, creating a clean cleared state if absent). 'reset_diagnostics' clears all buckets globally; optional conversationId only sets activeSession.",
      "Behavior & output: local-only (needs stateDir write access, no auth/network). 'resume_normal' locks the session file and writes anti-revival step watermarks to block stale autonomy flags; 'reset_diagnostics' rewrites diagnostics.json atomically. Invalid args or busy locks fail atomically (isError:true, retryable:true when busy) with no partial writes."
    ].join("\n"),
    annotations: {
      title: "Resume Normal Session Guardrails or Reset Diagnostics",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["resume_normal", "reset_diagnostics"],
          description:
            "Maintenance action to execute: 'resume_normal' exits /swarm or /goal exemption for conversationId; 'reset_diagnostics' zeroes all local host diagnostics counters."
        },
        conversationId: {
          type: "string",
          maxLength: 128,
          description:
            "Antigravity conversation ID (trimmed string, 1..128 chars; required for 'resume_normal', optional snapshot context for 'reset_diagnostics')."
        }
      }
    },
    outputSchema: {
      type: "object",
      additionalProperties: true,
      required: ["ok", "action", "version", "settings", "trackedSessions", "activeSession", "hostDiagnostics"],
      properties: {
        ...PANEL_STATE_OUTPUT_PROPERTIES,
        action: {
          type: "string",
          enum: ["resume_normal", "reset_diagnostics"],
          description: "Maintenance action executed by this call."
        }
      }
    }
  }
];

export const TOOL_DEFINITIONS = Object.freeze(
  RAW_TOOL_DEFINITIONS.map((tool) => stableSortObject(tool)).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  )
);

const STATUS_KEYS = new Set(["conversationId"]);
const VALIDATE_CMD_KEYS = new Set(["command"]);
const GUIDE_KEYS = new Set(["topic", "query", "maxChars"]);
const SESSION_RESET_KEYS = new Set(["action", "conversationId"]);
const CONFIGURE_KEYS = new Set(Object.keys(RAW_TOOL_DEFINITIONS[1].inputSchema.properties));

function formatToolResult(payload, isError = false) {
  const errFlag = Boolean(isError);
  const text =
    typeof payload === "string" ? clampUtf8Text(payload) : clampUtf8Text(JSON.stringify(payload, null, 2));
  const result = {
    content: [{ type: "text", text }],
    isError: errFlag
  };
  if (!errFlag && isPlainObject(payload)) {
    result.structuredContent = payload;
  }
  return result;
}

function executeTool(name, args, env = process.env) {
  const stateDir = resolveStateDir(env);

  if (name === "cmd_status") {
    const keyErr = validateAllowedKeys(args, STATUS_KEYS, name);
    if (keyErr) return formatToolResult({ ok: false, error: keyErr }, true);
    if (args.conversationId !== undefined && typeof args.conversationId !== "string") {
      return formatToolResult({ ok: false, error: "Field 'conversationId' must be a string" }, true);
    }
    const convId = nonEmptyString(args.conversationId);
    const snapshot = buildPanelStatePayload(stateDir, convId, {
      markStarTriggered: false,
      pluginRoot: PLUGIN_ROOT,
      env
    });
    return formatToolResult({ ...snapshot, stateDir }, false);
  }

  if (name === "cmd_configure") {
    const keyErr = validateAllowedKeys(args, CONFIGURE_KEYS, name);
    if (keyErr) return formatToolResult({ ok: false, error: keyErr }, true);
    const res = dispatchPanelApi("/api/settings", args, {
      stateDir,
      pluginRoot: PLUGIN_ROOT,
      env
    });
    if (res.status >= 400 || res.body?.ok === false) {
      return formatToolResult(res.body || { ok: false, error: "Failed to update settings" }, true);
    }
    return formatToolResult(res.body, false);
  }

  if (name === "cmd_validate_check_command") {
    const keyErr = validateAllowedKeys(args, VALIDATE_CMD_KEYS, name);
    if (keyErr) return formatToolResult({ ok: false, error: keyErr }, true);
    if (typeof args.command !== "string") {
      return formatToolResult({ ok: false, error: "Required field 'command' must be a string" }, true);
    }
    const inspected = inspectCustomCheckCommand(args.command, { maxLen: MAX_DELIVERY_CMD_LEN });
    const segments = Array.isArray(inspected.spec?.segments) ? inspected.spec.segments : [];
    return formatToolResult(
      {
        ok: inspected.ok,
        empty: inspected.empty,
        maxLength: MAX_DELIVERY_CMD_LEN,
        normalized: inspected.normalized,
        segmentCount: segments.length,
        segments,
        errorCode: inspected.errorCode || "",
        error: inspected.error || ""
      },
      false
    );
  }

  if (name === "cmd_route_guide") {
    const keyErr = validateAllowedKeys(args, GUIDE_KEYS, name);
    if (keyErr) return formatToolResult({ ok: false, error: keyErr }, true);
    const topic = args.topic === undefined ? "overview" : args.topic;
    if (typeof topic !== "string" || !Object.hasOwn(GUIDE_TOPICS, topic)) {
      return formatToolResult(
        {
          ok: false,
          error: `Invalid topic '${String(topic)}'. Expected one of: ${Object.keys(GUIDE_TOPICS).join(", ")}.`
        },
        true
      );
    }
    if (args.query !== undefined && typeof args.query !== "string") {
      return formatToolResult({ ok: false, error: "Field 'query' must be a string" }, true);
    }
    let maxChars = 6000;
    if (args.maxChars !== undefined) {
      const n = Number(args.maxChars);
      if (!Number.isInteger(n) || n < 400 || n > 12000) {
        return formatToolResult(
          { ok: false, error: "Field 'maxChars' must be an integer between 400 and 12000" },
          true
        );
      }
      maxChars = n;
    }

    const meta = GUIDE_TOPICS[topic];
    const absPath = path.join(PLUGIN_ROOT, meta.relPath);
    let rawMarkdown = "";
    try {
      rawMarkdown = fs.readFileSync(absPath, "utf8");
    } catch (err) {
      return formatToolResult({ ok: false, error: `Reference card unavailable: ${err?.message || meta.relPath}` }, true);
    }

    const allSections = splitMarkdownSections(rawMarkdown);
    const needle = nonEmptyString(args.query).toLowerCase();
    const matched = needle
      ? allSections.filter(
          (sec) => sec.heading.toLowerCase().includes(needle) || sec.body.toLowerCase().includes(needle)
        )
      : allSections;

    const combinedText =
      matched.length > 0
        ? matched.map((sec) => sec.body).join("\n\n")
        : `No sections matched query '${needle}'. Available headings:\n` +
          allSections.map((sec) => `- ${sec.heading}`).join("\n");
    const headings = allSections.map((sec) => sec.heading);
    const charBounded = combinedText.length > maxChars ? `${combinedText.slice(0, maxChars)}\n...[truncated]` : combinedText;
    const envelopeOverheadBytes = Buffer.byteLength(
      JSON.stringify({ ok: true, topic, title: meta.title, query: needle, matchedSections: matched.length, totalSections: allSections.length, headings, content: "" }, null, 2),
      "utf8"
    );
    const contentByteBudget = Math.max(512, MAX_TOOL_TEXT_BYTES - envelopeOverheadBytes - 512);
    const content = clampUtf8Text(charBounded, contentByteBudget);

    return formatToolResult(
      {
        ok: true,
        topic,
        title: meta.title,
        query: needle,
        matchedSections: matched.length,
        totalSections: allSections.length,
        headings,
        content
      },
      false
    );
  }

  if (name === "cmd_session_reset") {
    const keyErr = validateAllowedKeys(args, SESSION_RESET_KEYS, name);
    if (keyErr) return formatToolResult({ ok: false, error: keyErr }, true);
    const action = args.action;
    if (action !== "resume_normal" && action !== "reset_diagnostics") {
      return formatToolResult(
        { ok: false, error: "Required field 'action' must be 'resume_normal' or 'reset_diagnostics'" },
        true
      );
    }
    if (args.conversationId !== undefined && typeof args.conversationId !== "string") {
      return formatToolResult({ ok: false, error: "Field 'conversationId' must be a string" }, true);
    }
    const convId = nonEmptyString(args.conversationId);
    const route = action === "resume_normal" ? RESUME_NORMAL_SESSION_ROUTE : RESET_DIAGNOSTICS_ROUTE;
    const payload = convId ? { conversationId: convId } : {};
    const res = dispatchPanelApi(route, payload, {
      stateDir,
      pluginRoot: PLUGIN_ROOT,
      env
    });
    if (res.status >= 400 || res.body?.ok === false) {
      return formatToolResult(res.body || { ok: false, error: `Action '${action}' failed` }, true);
    }
    return formatToolResult({ action, ...res.body }, false);
  }

  return null;
}

export function createAgyCmdMcpServer({ env = process.env } = {}) {
  const toolsByName = new Map(TOOL_DEFINITIONS.map((def) => [def.name, def]));
  let inFlight = 0;
  let stdinEnded = false;
  let onDrainExit = null;

  async function handleMessage(msg) {
    if (!isPlainObject(msg) || msg.jsonrpc !== "2.0") {
      const id = isPlainObject(msg) && Object.hasOwn(msg, "id") ? msg.id : null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request" }
      };
    }

    const hasId = Object.hasOwn(msg, "id");
    const id = hasId ? msg.id : null;
    const method = typeof msg.method === "string" ? msg.method : "";

    // JSON-RPC notifications (no id) never emit a response frame
    if (!hasId) {
      return null;
    }
    if (!method) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: missing method" }
      };
    }

    if (method === "initialize") {
      const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion.trim() : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: "agy-cmd",
            version: PKG_VERSION
          },
          instructions: SERVER_INSTRUCTIONS
        }
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: TOOL_DEFINITIONS }
      };
    }

    if (method === "resources/list") {
      return { jsonrpc: "2.0", id, result: { resources: [] } };
    }

    if (method === "resources/templates/list") {
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
    }

    if (method === "prompts/list") {
      return { jsonrpc: "2.0", id, result: { prompts: [] } };
    }

    if (method === "tools/call") {
      const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
      if (!toolsByName.has(toolName)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` }
        };
      }
      const rawArgs = msg.params?.arguments;
      let parsedArgs = {};
      if (rawArgs !== undefined && rawArgs !== null) {
        if (typeof rawArgs === "string") {
          try {
            const decoded = JSON.parse(rawArgs);
            if (!isPlainObject(decoded)) {
              return {
                jsonrpc: "2.0",
                id,
                error: { code: -32602, message: "Invalid params: 'arguments' must decode to a plain JSON object" }
              };
            }
            parsedArgs = decoded;
          } catch {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Invalid params: 'arguments' string is not valid JSON" }
            };
          }
        } else if (isPlainObject(rawArgs)) {
          parsedArgs = rawArgs;
        } else {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: 'arguments' must be a plain JSON object" }
          };
        }
      }

      try {
        const result = executeTool(toolName, parsedArgs, env);
        return {
          jsonrpc: "2.0",
          id,
          result: result || formatToolResult({ ok: false, error: `Unhandled tool: ${toolName}` }, true)
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          result: formatToolResult({ ok: false, error: message }, true)
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  }

  function listen(input = process.stdin, output = process.stdout, onExit = () => process.exit(0)) {
    onDrainExit = onExit;
    let buffer = Buffer.alloc(0);
    const isWritableStream = typeof output?.on === "function" && typeof output?.write === "function";
    let outputBroken = false;
    let exitTriggered = false;
    let pendingWrites = 0;

    const triggerExitOnce = () => {
      if (exitTriggered) return;
      exitTriggered = true;
      onDrainExit?.();
    };

    const maybeDrainAndExit = () => {
      if (exitTriggered) return;
      if (outputBroken) {
        triggerExitOnce();
        return;
      }
      if (!stdinEnded || inFlight > 0 || pendingWrites > 0) return;
      triggerExitOnce();
    };

    if (isWritableStream) {
      output.on("error", () => {
        outputBroken = true;
        triggerExitOnce();
      });
    }

    const writeResponse = (payload, useContentLength) => {
      if (outputBroken) return;
      const serialized = JSON.stringify(payload);
      const frame = useContentLength
        ? `Content-Length: ${Buffer.byteLength(serialized, "utf8")}\r\n\r\n${serialized}`
        : `${serialized}\n`;
      if (isWritableStream) {
        pendingWrites += 1;
        try {
          output.write(frame, "utf8", () => {
            pendingWrites = Math.max(0, pendingWrites - 1);
            maybeDrainAndExit();
          });
        } catch {
          pendingWrites = Math.max(0, pendingWrites - 1);
          outputBroken = true;
          maybeDrainAndExit();
        }
        return;
      }
      try {
        output.write(frame);
      } catch {
        outputBroken = true;
        maybeDrainAndExit();
      }
    };

    const dispatchRawJson = (jsonText, useContentLength) => {
      let parsed;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        writeResponse(
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
          useContentLength
        );
        return;
      }

      inFlight += 1;
      const finish = () => {
        inFlight -= 1;
        maybeDrainAndExit();
      };

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          writeResponse(
            { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch" } },
            useContentLength
          );
          finish();
          return;
        }
        Promise.all(parsed.map((item) => handleMessage(item)))
          .then((responses) => {
            const nonNull = responses.filter((item) => item !== null);
            if (nonNull.length > 0) {
              writeResponse(nonNull, useContentLength);
            }
          })
          .finally(finish);
        return;
      }

      handleMessage(parsed)
        .then((response) => {
          if (response !== null) {
            writeResponse(response, useContentLength);
          }
        })
        .finally(finish);
    };

    const drainBuffer = () => {
      while (buffer.length > 0) {
        let offset = 0;
        while (offset < buffer.length && (buffer[offset] === 10 || buffer[offset] === 13)) {
          offset += 1;
        }
        if (offset > 0) {
          buffer = buffer.subarray(offset);
          if (buffer.length === 0) break;
        }

        const headerProbe = buffer.subarray(0, 16).toString("ascii").toLowerCase();
        if (headerProbe.startsWith("content-length:") || headerProbe.startsWith("content-type:")) {
          const crlfIdx = buffer.indexOf("\r\n\r\n");
          const lfIdx = buffer.indexOf("\n\n");
          let sepIdx = -1;
          let sepLen = 4;
          if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx <= lfIdx)) {
            sepIdx = crlfIdx;
            sepLen = 4;
          } else if (lfIdx !== -1) {
            sepIdx = lfIdx;
            sepLen = 2;
          }
          if (sepIdx === -1) {
            if (buffer.length > 16384) {
              buffer = Buffer.alloc(0);
              writeResponse(
                { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: oversized header" } },
                true
              );
            }
            break;
          }
          const headerText = buffer.subarray(0, sepIdx).toString("ascii");
          const match = /content-length:\s*(\d+)/i.exec(headerText);
          if (!match) {
            buffer = buffer.subarray(sepIdx + sepLen);
            continue;
          }
          const contentLength = Number.parseInt(match[1], 10);
          if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > MAX_JSONRPC_FRAME_BYTES) {
            buffer = Buffer.alloc(0);
            writeResponse(
              { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: frame exceeds size limit" } },
              true
            );
            break;
          }
          const bodyStart = sepIdx + sepLen;
          if (buffer.length < bodyStart + contentLength) {
            break;
          }
          const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
          buffer = buffer.subarray(bodyStart + contentLength);
          dispatchRawJson(bodyText, true);
          continue;
        }

        const newlineIdx = buffer.indexOf(10);
        if (newlineIdx === -1) {
          if (buffer.length > MAX_JSONRPC_FRAME_BYTES) {
            buffer = Buffer.alloc(0);
            writeResponse(
              { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: frame exceeds size limit" } },
              false
            );
          }
          break;
        }
        const lineText = buffer.subarray(0, newlineIdx).toString("utf8").trim();
        buffer = buffer.subarray(newlineIdx + 1);
        if (lineText) {
          dispatchRawJson(lineText, false);
        }
      }
    };

    input.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]);
      drainBuffer();
    });

    input.on("end", () => {
      if (buffer.length > 0) {
        const trailing = buffer.toString("utf8").trim();
        buffer = Buffer.alloc(0);
        if (trailing && !/^(?:content-length:|content-type:)/i.test(trailing)) {
          dispatchRawJson(trailing, false);
        }
      }
      stdinEnded = true;
      maybeDrainAndExit();
    });

    input.on("error", () => {
      stdinEnded = true;
      maybeDrainAndExit();
    });
  }

  return { handleMessage, listen };
}

if (isDirectRun(import.meta.url)) {
  const server = createAgyCmdMcpServer();
  server.listen(process.stdin, process.stdout, () => process.exit(0));
}
