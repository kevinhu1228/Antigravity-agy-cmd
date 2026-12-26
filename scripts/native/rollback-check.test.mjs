import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { evaluateStop, evaluatePreToolUse } from "../../hooks/lib/detector.mjs";
import { readEvents, readState } from "../../hooks/lib/state.mjs";
import { temporary } from "./fixture.mjs";
import { checkCopy } from "./rollback-check.mjs";

const pass = { ts: 11, stepIdx: 1, kind: "cmd", tool: "run_command", cmd: "npm test", terminal: true, isVerify: true, failed: false };
function fixture(t) {
  const root = temporary(t);
  fs.mkdirSync(path.join(root, "sessions"));
  const base = path.join(root, "sessions", "abc");
  const log = base + ".events.jsonl";
  const snapshot = base + ".state.json";
  fs.writeFileSync(snapshot, JSON.stringify({ version: 1, rev: 3, sessionForbidsSubagents: true }));
  fs.writeFileSync(log, JSON.stringify(pass) + "\n");
  return { root, base, log, snapshot };
}

test("the legacy Stop cannot see an unmerged failure in a copied Go session", t => {
  const { root, base, log } = fixture(t);
  assert.equal(checkCopy(root).ok, true);
  fs.mkdirSync(base + ".pending");
  const pending = path.join(base + ".pending", "fresh.jsonl");
  const failure = { ...pass, cmd: "npm test", ts: 20, stepIdx: 2, failed: true, eventId: "fail" };
  fs.writeFileSync(pending, JSON.stringify(failure) + "\n");
  const state = readState(root, "abc");
  const legacy = readEvents(root, "abc", { compact: false });
  assert.deepEqual(legacy, [pass]);
  assert.equal(evaluateStop({ terminationReason: "NO_TOOL_CALL", fullyIdle: true }, legacy, state, {}).verificationStatus, "passed");
  const check = checkCopy(root);
  assert.equal(check.ok, false);
  assert.ok(check.issues.some(row => row.reason === "pending"));
  assert.equal(fs.readFileSync(log, "utf8"), JSON.stringify(pass) + "\n");
  assert.equal(fs.readFileSync(pending, "utf8"), JSON.stringify(failure) + "\n");
});

test("a downgrade cannot discard the current user's explicit model limit", t => {
  const { root, snapshot } = fixture(t);
  const prior = { version: 1, rev: 3, lastTurnSignals: { declinesModelSwitch: true } };
  const payload = { toolCall: { name: "invoke_subagent", args: { TypeName: "self", Model: "flash", Prompt: "inspect" } } };
  const settings = { lightExecutorMode: "auto" };
  assert.equal(evaluatePreToolUse(payload, [], prior, { settings }).decision, "allow");
  for (const record of [prior, { version: 1, freePlan: { modelSwitchProhibited: true } },
    { version: 1, strictReview: { modelSwitchProhibited: true } }]) {
    fs.writeFileSync(snapshot, JSON.stringify(record));
    assert.equal(checkCopy(root).issues[0]?.reason, "model-limit");
  }
  fs.writeFileSync(snapshot, JSON.stringify({ version: 1, lastTurnSignals: { declinesModelSwitch: false } }));
  assert.equal(checkCopy(root).ok, true);
});

test("checks copied state without compacting, accepting a partial read or printing user content", t => {
  const { root, base, snapshot, log } = fixture(t);
  const refuse = () => {
    const result = checkCopy(root);
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes("privateText"));
  };
  for (const state of [
    "{", "null", "[]",
    ...["guardInputHash", "journalGap", "journalCheckpoint", "verificationCarry"].map(name =>
      JSON.stringify({ version: 1, [name]: "privateText" }))
  ]) {
    fs.writeFileSync(snapshot, state);
    refuse();
  }
  fs.writeFileSync(snapshot, '{"version":1}');
  for (const raw of ["privateText", JSON.stringify({ ...pass, lateReceipt: true }),
      JSON.stringify({ ...pass, cmdFingerprint: "privateText" }), (JSON.stringify(pass) + "\n").repeat(220)]) {
    fs.writeFileSync(log, raw);
    refuse();
    assert.equal(fs.readFileSync(log, "utf8"), raw);
  }
  fs.writeFileSync(log, JSON.stringify(pass));
  assert.equal(checkCopy(root).ok, true);
  fs.writeFileSync(base + ".lock", "privateText");
  refuse();
  fs.unlinkSync(base + ".lock");
  fs.writeFileSync(path.join(root, "settings.json"), "{");
  refuse();
  assert.throws(() => checkCopy(""));
  assert.throws(() => checkCopy("."));
});
