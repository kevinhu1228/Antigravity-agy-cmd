// Offline compatibility check for an explicitly supplied copy. Never resolve
// a live user profile or compact a journal. A clean report is a necessary
// storage check, not a guarantee of identical policy in the older runtime.
import fs from "node:fs";
import path from "node:path";
import { isDirectRun } from "../../hooks/lib/common.mjs";
import { readSettings } from "../../hooks/lib/settings.mjs";
import { readEvents, readState } from "../../hooks/lib/state.mjs";

function read(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error("Unexpected file type");
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}
function object(text) {
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected object");
  return value;
}

function snapshotIssue(root, id, file) {
  const state = object(read(file));
  if (state.version !== 1) return "schema";
  if (state.journalGap || state.journalCheckpoint || state.verificationCarry || state.guardInputHash ||
      state.freePlan?.reviewReminderResets || state.strictReview?.reviewReminderResets) return "native-state";
  if (state.lastTurnSignals?.declinesModelSwitch || state.freePlan?.modelSwitchProhibited ||
      state.strictReview?.modelSwitchProhibited) return "model-limit";
  const old = readState(root, id);
  if (old.rev !== (state.rev ?? 0) || old.sessionForbidsSubagents !== (state.sessionForbidsSubagents ?? false)) return "state";
}

function eventIssue(root, id, file) {
  const events = read(file).split(/\r?\n/).filter(line => line.trim()).map(object);
  if (events.length !== readEvents(root, id, { compact: false }).length) return "legacy-window";
  if (events.some(e => e.lateReceipt || e.wrapperConflict || e.cmdFingerprint || e.verifyFingerprint ||
      e.checkMeta?.some(row => row.cmdFingerprint))) return "native-receipt";
  if (events.some(e => e.evidenceUnknown || e.pending || e.backgroundRunning)) return "unsettled";
}

export function checkCopy(root) {
  if (!path.isAbsolute(root) || !fs.lstatSync(root).isDirectory()) throw new Error("Supply an absolute state copy directory");
  const issues = [];
  const inspect = (name, check) => {
    try {
      const reason = check();
      if (reason) issues.push({ file: name, reason });
    } catch {
      issues.push({ file: name, reason: "unreadable" });
    }
  };
  const files = fs.readdirSync(root);
  if (!files.includes("settings.json") && !files.includes("sessions")) throw new Error("Unrecognized state copy");
  if (files.includes("settings.json")) inspect("settings.json", () => {
    const raw = object(read(path.join(root, "settings.json")));
    readSettings(root, { strict: true });
    if (raw.version > 3) return "schema";
  });
  if (files.some(name => name.endsWith(".lock"))) issues.push({ file: ".", reason: "busy" });
  const dir = path.join(root, "sessions");
  if (files.includes("sessions")) inspect("sessions", () => {
    if (!fs.lstatSync(dir).isDirectory()) return "unreadable";
    for (const name of fs.readdirSync(dir)) inspect(name, () => {
      const file = path.join(dir, name);
      if (name.endsWith(".lock")) return "busy";
      if (name.includes(".quarantine.")) return "quarantine";
      if (name.endsWith(".pending")) {
        if (!fs.lstatSync(file).isDirectory() || fs.readdirSync(file).length) return "pending";
      } else if (name.endsWith(".state.json")) {
        return snapshotIssue(root, name.slice(0, -".state.json".length), file);
      } else if (name.endsWith(".events.jsonl")) {
        return eventIssue(root, name.slice(0, -".events.jsonl".length), file);
      }
    });
  });
  return { ok: !issues.length, issues };
}

if (isDirectRun(import.meta.url)) {
  try {
    const result = checkCopy(process.argv[2] || "");
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch {
    console.error("Usage: node scripts/native/rollback-check.mjs <absolute-path-to-offline-state-copy>");
    process.exitCode = 2;
  }
}
