// Frozen reference for ddbe384. If the corpus evolves, run the unmodified
// baseline first and keep its counts separate from the additional suite.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

function corpusHash(repo) {
  const paths = ["hooks.json", "rules/AGENTS.md", "scripts/check-prefix-budget.mjs"];
  for (const dir of ["test", "hooks"]) {
    for (const file of fs.readdirSync(path.join(repo, dir), { recursive: true })) {
      if (/\.(?:mjs|json)$/.test(file)) paths.push(dir + "/" + file.replaceAll("\\", "/"));
    }
  }
  const hash = createHash("sha256");
  for (const file of paths.sort()) {
    hash.update(file + "\0");
    hash.update(fs.readFileSync(path.join(repo, file), "utf8").replace(/\r\n/g, "\n")).update("\0");
  }
  return hash.digest("hex");
}

export function verifyCorpus(repo) {
  // v3 changes one fixture input in self-update.test.mjs: a same-major
  // update starts at the release candidate. The assertions stay identical.
  const original = "badcbc7298eeeecf428fd80a49fdc84f7bbc0add37ba41016e3c24b7410ff1ba";
  const majorRelease = "9781300b590c79beae2e7e7f9cda6bacbb4b24f1c3eef2f5c1c3b7cc03805b3f";
  if (![original, majorRelease].includes(corpusHash(repo))) {
    throw new Error("v2.18.4 tests, Hook reference, routing rules or budget script changed");
  }
}

// Replacing an entire module skips the original's internal function calls.
// Account for the two modes independently, including real subprocess tests.
const sizes = {
  core: { compare: 125040, replace: 13590, probes: 14 },
  audit: { compare: 38436, replace: 32065, probes: 18 },
  hooks: { replace: 2181 + 28, children: {
    PreInvocation: 6, PreToolUse: 4, PostToolUse: 8, SessionStart: 5, Stop: 5
  } },
  clients: { replace: 95, children: { mcp: 2, cli: 1, panel: 1 } },
  budget: { replace: 33 }
};

export function completeReplay(summary, stdout) {
  const { suite, mode, calls, probes, byExport } = summary;
  const expected = sizes[suite];
  if (!expected || calls !== expected[mode] || (mode === "compare" && probes?.calls !== expected.probes)) return false;
  for (const [child, n] of Object.entries(expected.children || {})) {
    if (byExport?.["process:" + child] !== n) return false;
  }
  if (suite === "budget") return true;
  const footer = Object.fromEntries(Array.from(stdout.matchAll(/^ℹ (tests|pass|fail|cancelled|skipped|todo) (\d+)\r?$/gm),
    ([, key, value]) => [key, Number(value)]));
  const n = suite === "clients" ? 34 : 212;
  return footer.tests === n && footer.pass === n &&
    ["fail", "cancelled", "skipped", "todo"].every(key => footer[key] === 0);
}
