import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { verifyCorpus, completeReplay } from "./corpus.mjs";

test("the original tests, route contracts and JS reference stay at v2.18.4", () => {
  verifyCorpus(fileURLToPath(new URL("../../", import.meta.url)));
});

test("zero failures or all targets reached cannot hide a skipped assertion, child or missing replay", () => {
  const footer = "ℹ tests 212\nℹ pass 212\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n";
  const run = { suite: "core", mode: "compare", calls: 125040, probes: { calls: 14 } };
  assert.equal(completeReplay(run, footer), true);
  assert.equal(completeReplay({ ...run, calls: run.calls - 1 }, footer), false);
  assert.equal(completeReplay({ ...run, probes: { calls: 13 } }, footer), false);
  assert.equal(completeReplay(run, footer.replace("skipped 0", "skipped 1")), false);
  assert.equal(completeReplay(run, footer.replaceAll("212", "211")), false);
  assert.equal(completeReplay(run, ""), false);
  const hooks = { suite: "hooks", mode: "replace", calls: 2209, byExport: {
    "process:PreInvocation": 6, "process:PreToolUse": 4, "process:PostToolUse": 8,
    "process:SessionStart": 5, "process:Stop": 5
  } };
  assert.equal(completeReplay(hooks, footer), true);
  hooks.byExport["process:PostToolUse"]--;
  assert.equal(completeReplay(hooks, footer), false);
});
