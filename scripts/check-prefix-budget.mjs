#!/usr/bin/env node
/**
 * UTF-8 byte budget guard for agy-cmd v5:
 * Verifies always-on `rules/AGENTS.md`, `SKILL.md`, on-demand reference cards,
 * and actual `SessionStart` output (all-7-on default and worst-case 160-char custom).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSessionStartRules } from "../hooks/lib/rules.mjs";
import { createDefaultSettings, MAX_EXTERNAL_REVIEWER_CUSTOM_LEN } from "../hooks/lib/settings.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

export const BUDGETS = Object.freeze({
  rulesAgentsBytes: 1200,
  skillFrontmatterBytes: 260,
  skillMdBytes: 4500,
  multiPlaybooksStubBytes: 700,
  maxRefCardBytes: 12600,
  sessionStartAllDefaultBytes: 2150,
  sessionStartAllCustomMaxBytes: 2650
});

export const EXPECTED_REF_FILES = Object.freeze([
  "commands.md",
  "external-review.md",
  "multi-agent-playbooks.md",
  "swarm-playbook.md",
  "workflow-playbook.md"
]);

function utf8Bytes(str) {
  return Buffer.byteLength(str, "utf8");
}

function normalizeLf(str) {
  return str.replace(/\r\n/g, "\n");
}

async function runBudgetCheck() {
  const failures = [];
  const rows = [];

  const rulesRaw = normalizeLf(fs.readFileSync(path.join(REPO_ROOT, "rules", "AGENTS.md"), "utf8"));
  const rulesBytes = utf8Bytes(rulesRaw);
  rows.push(["rules/AGENTS.md (always-on)", rulesBytes, BUDGETS.rulesAgentsBytes]);
  if (rulesBytes === 0 || rulesBytes > BUDGETS.rulesAgentsBytes) {
    failures.push(`rules/AGENTS.md (${rulesBytes} B) outside budget (1..${BUDGETS.rulesAgentsBytes} B)`);
  }

  const skillRaw = normalizeLf(fs.readFileSync(path.join(REPO_ROOT, "skills", "agy-cmd", "SKILL.md"), "utf8"));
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

  const refsDir = path.join(REPO_ROOT, "skills", "agy-cmd", "references");
  const diskRefs = fs.readdirSync(refsDir).filter((f) => f.endsWith(".md")).sort();
  for (const expected of EXPECTED_REF_FILES) {
    if (!diskRefs.includes(expected)) {
      failures.push(`Missing expected reference card: skills/agy-cmd/references/${expected}`);
    }
  }
  for (const name of diskRefs) {
    const raw = normalizeLf(fs.readFileSync(path.join(refsDir, name), "utf8"));
    const bytes = utf8Bytes(raw);
    const limit = name === "multi-agent-playbooks.md" ? BUDGETS.multiPlaybooksStubBytes : BUDGETS.maxRefCardBytes;
    rows.push([`ref:${name}`, bytes, limit]);
    if (!raw.trim() || bytes > limit) {
      failures.push(`skills/agy-cmd/references/${name} (${bytes} B) outside budget (1..${limit} B)`);
    }
    if (name === "multi-agent-playbooks.md") {
      for (const target of ["swarm-playbook.md", "workflow-playbook.md", "external-review.md", "commands.md"]) {
        if (!raw.includes(target)) {
          failures.push(`multi-agent-playbooks.md stub missing link to ${target}`);
        }
      }
    }
  }

  // SessionStart actual output checks: all-off (0 B), all-7-on default, all-7-on worst-case 160-char CJK custom
  const allOffRules = buildSessionStartRules(createDefaultSettings());
  if (allOffRules.length !== 0) {
    failures.push(`Default all-off settings must emit 0 SessionStart rules (got ${allOffRules.length})`);
  }

  const allSevenBase = {
    reproBeforeFixEnabled: true,
    antiBloatGuardEnabled: true,
    confirmRequirementsEnabled: true,
    devWorktreeEnabled: true,
    externalReviewEnabled: true,
    lightExecutorEnabled: true,
    lightExecutorModel: "same_low",
    plainExplainReminderEnabled: true
  };

  const allDefaultRules = buildSessionStartRules({
    ...allSevenBase,
    externalReviewer: "orca",
    externalReviewEffort: "codex_63_ultra"
  });
  if (allDefaultRules.length !== 7) {
    failures.push(`All-7-on max non-custom must emit 7 SessionStart rules (got ${allDefaultRules.length})`);
  }
  const allDefaultBytes = utf8Bytes(allDefaultRules.join("\n\n"));
  rows.push(["SessionStart all-7-on (max non-custom)", allDefaultBytes, BUDGETS.sessionStartAllDefaultBytes]);
  if (allDefaultBytes > BUDGETS.sessionStartAllDefaultBytes) {
    failures.push(
      `SessionStart all-7-on max non-custom (${allDefaultBytes} B) exceeds budget (${BUDGETS.sessionStartAllDefaultBytes} B)`
    );
  }

  const worstCustomRules = buildSessionStartRules({
    ...allSevenBase,
    externalReviewer: "custom",
    externalReviewerCustom: "审".repeat(MAX_EXTERNAL_REVIEWER_CUSTOM_LEN)
  });
  if (worstCustomRules.length !== 7) {
    failures.push(`All-7-on custom max must emit 7 SessionStart rules (got ${worstCustomRules.length})`);
  }
  const worstCustomBytes = utf8Bytes(worstCustomRules.join("\n\n"));
  rows.push(["SessionStart all-7-on (160 CJK custom)", worstCustomBytes, BUDGETS.sessionStartAllCustomMaxBytes]);
  if (worstCustomBytes > BUDGETS.sessionStartAllCustomMaxBytes) {
    failures.push(
      `SessionStart all-7-on custom max (${worstCustomBytes} B) exceeds budget (${BUDGETS.sessionStartAllCustomMaxBytes} B)`
    );
  }

  for (const [label, actual, limit] of rows) {
    const pct = ((actual / limit) * 100).toFixed(1);
    const mark = actual <= limit ? "OK" : "FAIL";
    console.log(`[${mark}] ${label.padEnd(40)} ${String(actual).padStart(5)} / ${String(limit).padStart(5)} B (${pct}%)`);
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
