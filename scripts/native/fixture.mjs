// Shared package fixtures. Only the parent harness sees build tools and Node.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repo = fileURLToPath(new URL("../../", import.meta.url));
export const win = process.platform === "win32";
export const current = (win ? "windows" : process.platform) + "-" +
  (process.arch === "x64" ? "amd64" : process.arch);
export const native = "hooks/agy-cmd" + (win ? ".exe" : "");
export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export const json = file => JSON.parse(fs.readFileSync(file, "utf8"));

export function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-candidate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

export function isolate(home) {
  const env = {};
  for (const name of ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "WINDIR"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME"]) {
    env[key] = home;
  }
  env.ANTIGRAVITY_CONFIG_DIR = path.join(home, "config");
  env.AGY_CMD_STATE_DIR = path.join(home, "state");
  env.AGY_CMD_PLUGINS_DIR = path.join(home, "config/plugins");
  return env;
}
