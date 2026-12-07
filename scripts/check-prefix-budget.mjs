#!/usr/bin/env node
/**
 * Prefix, skill, and dynamic-injection token/byte budget guard for agy-cmd.
 * Prevents always-on context prefix and on-demand skill docs from silently bloating.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const BUDGETS = Object.freeze({
  rulesAgentsBytes: 2180,
  skillFrontmatterBytes: 240,
  skillMdBytes: 8900,
  maxSingleInjectBytes: 1900
});

function utf8Bytes(str) {
  return Buffer.byteLength(str, "utf8");
}

function normalizeLf(str) {
  return str.replace(/\r\n/g, "\n");
}

function extractNodeRuleBody(jsSrc) {
  const m = jsSrc.match(/export const RULE_BODY = `([\s\S]*?)`;/);
  return m ? m[1].replace(/\\`/g, "`").replace(/\\\$\{/g, "${") : "";
}

async function runBudgetCheck() {
  const failures = [];
  const rows = [];

  const rulesPath = path.join(REPO_ROOT, "rules", "AGENTS.md");
  const skillPath = path.join(REPO_ROOT, "skills", "agy-cmd", "SKILL.md");
  const cliPath = path.join(REPO_ROOT, "skills", "agy-cmd", "scripts", "setup-auto-router.mjs");

  const rulesRaw = normalizeLf(fs.readFileSync(rulesPath, "utf8"));
  const rulesBytes = utf8Bytes(rulesRaw);
  rows.push(["rules/AGENTS.md (always-on)", rulesBytes, BUDGETS.rulesAgentsBytes]);
  if (rulesBytes > BUDGETS.rulesAgentsBytes) {
    failures.push(`rules/AGENTS.md (${rulesBytes} B) exceeds budget (${BUDGETS.rulesAgentsBytes} B)`);
  }

  const cliSrc = normalizeLf(fs.readFileSync(cliPath, "utf8"));
  const cliRuleBody = extractNodeRuleBody(cliSrc);
  if (cliRuleBody !== rulesRaw) {
    failures.push("rules/AGENTS.md does not match RULE_BODY in skills/agy-cmd/scripts/setup-auto-router.mjs");
  }

  const skillRaw = normalizeLf(fs.readFileSync(skillPath, "utf8"));
  const skillBytes = utf8Bytes(skillRaw);
  rows.push(["skills/agy-cmd/SKILL.md (on-demand)", skillBytes, BUDGETS.skillMdBytes]);
  if (skillBytes > BUDGETS.skillMdBytes) {
    failures.push(`skills/agy-cmd/SKILL.md (${skillBytes} B) exceeds budget (${BUDGETS.skillMdBytes} B)`);
  }

  const fmMatch = skillRaw.match(/^---\n([\s\S]*?)\n---/);
  const fmBytes = fmMatch ? utf8Bytes(fmMatch[1]) : 0;
  rows.push(["SKILL.md frontmatter (always-on)", fmBytes, BUDGETS.skillFrontmatterBytes]);
  if (!fmMatch || fmBytes > BUDGETS.skillFrontmatterBytes) {
    failures.push(`SKILL.md frontmatter (${fmBytes} B) exceeds budget (${BUDGETS.skillFrontmatterBytes} B)`);
  }

  // Verify the largest dynamic PreInvocation injections remain within budget
  const { evaluatePreInvocation } = await import("../hooks/lib/detector.mjs");
  const samples = [
    [
      "inject:approved_plan_boost",
      evaluatePreInvocation(
        {
          invocationNum: 0,
          initialNumSteps: 5,
          lastUserInput: "Comments on artifact URI: file:///tmp/implementation_plan.md\nThe user has approved this document.<USER_REQUEST></USER_REQUEST>"
        },
        [],
        null,
        {
          nowMs: 1000,
          settings: { planTier: "paid", boostEnabled: true, boostAfterPlanApproval: true }
        }
      )
    ],
    [
      "inject:light_executor_auto",
      evaluatePreInvocation(
        {
          invocationNum: 0,
          initialNumSteps: 1,
          lastUserInput: "重构 src/a.mjs、src/b.mjs 和 src/c.mjs 的重试策略并补单测"
        },
        [],
        null,
        {
          nowMs: 1000,
          settings: { lightExecutorMode: "auto", lightExecutorModel: "flash" },
          transcriptTail: { latestUserInputKey: "step:0", latestModel: "Gemini 4 Neon (XHigh)" }
        }
      )
    ],
    [
      "inject:pre_plan_cold_review",
      evaluatePreInvocation(
        {
          invocationNum: 0,
          initialNumSteps: 1,
          lastUserInput: "重构 src/a.mjs、src/b.mjs 和 src/c.mjs 的重试策略"
        },
        [],
        null,
        {
          nowMs: 1000,
          settings: { prePlanReviewEnabled: true },
          transcriptTail: { latestUserInputKey: "step:0" }
        }
      )
    ],
    [
      "inject:approved_free_plan_review",
      evaluatePreInvocation(
        {
          invocationNum: 1,
          initialNumSteps: 4,
          lastUserInput: "继续"
        },
        [],
        {
          userTurnCount: 1,
          lastUserInputHash: "",
          freePlan: {
            active: true,
            wroteSource: true,
            hasApprovedPlanSpec: true,
            planArtifactLabel: "implementation_plan.md",
            reviewRequested: false,
            scopes: {}
          }
        },
        {
          nowMs: 1000,
          settings: { freePlanReviewEnabled: true },
          transcriptTail: { latestUserInputKey: "step:0" }
        }
      )
    ]
  ];

  for (const [label, res] of samples) {
    const msg = res?.injectStep?.systemMessage?.systemMessage || "";
    const bytes = utf8Bytes(msg);
    rows.push([label, bytes, BUDGETS.maxSingleInjectBytes]);
    if (!msg) {
      failures.push(`${label} sample did not emit an injection (check test fixture)`);
    } else if (bytes > BUDGETS.maxSingleInjectBytes) {
      failures.push(`${label} (${bytes} B) exceeds budget (${BUDGETS.maxSingleInjectBytes} B)`);
    }
  }

  for (const [label, actual, limit] of rows) {
    const pct = ((actual / limit) * 100).toFixed(1);
    const mark = actual <= limit ? "OK" : "FAIL";
    console.log(`[${mark}] ${label.padEnd(38)} ${String(actual).padStart(5)} / ${String(limit).padStart(5)} B (${pct}%)`);
  }

  if (failures.length > 0) {
    for (const msg of failures) console.error(`ERROR: ${msg}`);
    process.exit(1);
  }
}

runBudgetCheck().catch((err) => {
  console.error(err);
  process.exit(1);
});
