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
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);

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

const RAW_TOOL_DEFINITIONS = [
  {
    name: "cmd_status",
    description:
      "Inspect effective agy-cmd guardrail settings, account tier, Boost and Light-Executor routing status, delivery test gate summary, update recovery state, tracked session count, and host diagnostics. " +
      "Use this tool when checking current agy-cmd configuration or diagnosing a specific conversationId before changing settings. " +
      "Precedence: reads from AGY_CMD_STATE_DIR when set, falling back to the platform plugin_data directory (or /tmp sandbox when started with --sandbox-tmp), without mutating star-prompt state. " +
      "Returns a JSON object containing version, settings, human-readable status summaries, trackedSessions, activeSession (when conversationId is matched), and hostDiagnostics.",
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
    }
  },
  {
    name: "cmd_configure",
    description:
      "Atomically validate and update agy-cmd auto-router and Stop-hook guardrail settings in local plugin state. " +
      "Use this tool when toggling free vs paid account tier, changing Stop-hook autoRetryMode or autoRetryMax (1..50), configuring Light-Executor delegation, or enabling the Delivery Test Gate with a custom verification command. " +
      "Precedence: switching planTier to 'free' automatically forces boostEnabled to false to prevent paid-command errors; deliveryTestCommand is strictly validated as a safe single-line && chain before write. " +
      "Returns a JSON object with ok, updated settings, and refreshed status summaries, or a structured validation error.",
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
            "Whether to enable automatic Boost subagent dispatch on hard debugging tasks and repeated failures (requires or promotes planTier to 'paid' unless planTier is explicitly 'free')."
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
          enum: ["flash", "flash_lite"],
          description:
            "Target model tier passed to the built-in 1x self subagent when Light-Executor delegation activates ('flash' or 'flash_lite')."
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
            "Optional custom single-line verification command or strict && chain (up to 240 chars, e.g. 'npm run typecheck && npm test'); pass an empty string to revert to auto-detected project tests."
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
    }
  },
  {
    name: "cmd_validate_check_command",
    description:
      "Validate and normalize a candidate custom verification command string for agy-cmd's Delivery Test Gate without modifying saved settings. " +
      "Use this tool when testing whether a single command or multi-step && chain (such as 'cd packages/web && npm run lint && npm test') satisfies agy-cmd's shell-safety, cd-target, and 240-character rules before calling cmd_configure. " +
      "Precedence: empty or whitespace-only strings return ok:true with empty:true (meaning auto-detect project tests); unsafe shell operators (;, ||, |, &, subshells, redirects other than 2>&1) return ok:false with an explicit errorCode. " +
      "Returns a JSON object with ok, empty, normalized, segmentCount, segments, errorCode, and error.",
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
    }
  },
  {
    name: "cmd_route_guide",
    description:
      "Query agy-cmd's built-in Antigravity Desktop/IDE slash-command matrix, free-tier safety boundaries, CLI flag reference, and multi-agent Swarm/Workflow playbooks. " +
      "Use this tool when deciding between main-session execution, Subagents, /plan, /grill-me, /boost, /swarm, /run-workflow, /goal, /teamwork, or /compact, or when looking up exact CLI flags. " +
      "Precedence: defaults to topic 'overview' when omitted; when 'query' is provided, filters matching Markdown sections case-insensitively and falls back to available section headings if no section matches. " +
      "Returns a JSON object containing topic, title, matchedSections, totalSections, and bounded markdown content.",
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
          enum: [
            "overview",
            "commands-matrix",
            "cli-config",
            "swarm-playbook",
            "workflow-playbook",
            "goal-teamwork-playbook"
          ],
          description:
            "Reference card to inspect: 'overview' (routing rules), 'commands-matrix' (slash commands & free-tier parity), 'cli-config' (26 CLI flags), 'swarm-playbook', 'workflow-playbook', or 'goal-teamwork-playbook'."
        },
        query: {
          type: "string",
          maxLength: 120,
          description:
            "Optional case-insensitive keyword or slash command (e.g. 'swarm', 'compact', 'delivery-test-gate') to filter relevant sections."
        },
        maxChars: {
          type: "integer",
          minimum: 400,
          maximum: 12000,
          description:
            "Optional maximum character budget for the returned Markdown excerpt (integer from 400 to 12000; defaults to 6000)."
        }
      }
    }
  },
  {
    name: "cmd_session_reset",
    description:
      "Perform idempotent recovery maintenance on an agy-cmd conversation session or local host diagnostics counters. " +
      "Use this tool when a conversation finished a /swarm or /goal run and should return to normal Stop-hook and Plan-Mode guardrails ('resume_normal'), or when clearing accumulated host diagnostics buckets ('reset_diagnostics'). " +
      "Precedence: action 'resume_normal' requires a non-empty conversationId and records anti-revival step watermarks so interrupted turns cannot revive stale autonomy flags; 'reset_diagnostics' clears diagnostics.json across host buckets. " +
      "Returns a JSON object with ok, action, and the refreshed panel/session status snapshot.",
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
            "Maintenance action to execute: 'resume_normal' exits /swarm or /goal exemption for conversationId; 'reset_diagnostics' zeroes local host diagnostics counters."
        },
        conversationId: {
          type: "string",
          maxLength: 128,
          description:
            "Target conversation ID (required when action is 'resume_normal'; optional context session ID when action is 'reset_diagnostics')."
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
  const text =
    typeof payload === "string" ? clampUtf8Text(payload) : clampUtf8Text(JSON.stringify(payload, null, 2));
  return {
    content: [{ type: "text", text }],
    isError: Boolean(isError)
  };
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
    const content = combinedText.length > maxChars ? `${combinedText.slice(0, maxChars)}\n...[truncated]` : combinedText;

    return formatToolResult(
      {
        ok: true,
        topic,
        title: meta.title,
        query: needle,
        matchedSections: matched.length,
        totalSections: allSections.length,
        headings: allSections.map((sec) => sec.heading),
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

    const writeResponse = (payload, useContentLength) => {
      const serialized = JSON.stringify(payload);
      try {
        if (useContentLength) {
          const len = Buffer.byteLength(serialized, "utf8");
          output.write(`Content-Length: ${len}\r\n\r\n${serialized}`);
        } else {
          output.write(`${serialized}\n`);
        }
      } catch {}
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
        if (stdinEnded && inFlight === 0) {
          onDrainExit?.();
        }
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
      if (inFlight === 0) {
        onDrainExit?.();
      }
    });

    input.on("error", () => {
      stdinEnded = true;
      if (inFlight === 0) {
        onDrainExit?.();
      }
    });
  }

  return { handleMessage, listen };
}

if (isDirectRun(import.meta.url)) {
  const server = createAgyCmdMcpServer();
  server.listen(process.stdin, process.stdout, () => process.exit(0));
}
