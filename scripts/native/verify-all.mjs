// Development and CI only. Node 24+, Go and the complete Git history.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "av-"));
const env = {
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
  TMPDIR: home, TEMP: home, TMP: home, GIT_TERMINAL_PROMPT: "0",
  GOENV: "off", GOWORK: "off", GOPROXY: "off", GOTOOLCHAIN: "local", GOTELEMETRY: "off",
  CGO_ENABLED: "0", GOPATH: path.join(home, "gopath"), GOCACHE: path.join(home, "cache")
};
for (const key of ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "WINDIR", "LANG", "LC_ALL", "GOROOT"]) {
  if (process.env[key]) env[key] = process.env[key];
}
if (env.GOROOT) env.PATH = path.join(env.GOROOT, "bin") + path.delimiter + env.PATH;
function run(exe, ...args) {
  console.log("\n>", exe, ...args);
  execFileSync(exe, args, { cwd, env, stdio: "inherit", windowsHide: true });
}

try {
  run("go", "vet", "./...");
  run("go", "test", "-count=1", "./...", "-v");
  const suites = ["acceptance", "bundle", "launchers", "reviewed-changes", "rollback-check", "roundtrip"];
  run(process.execPath, "--test", "--test-concurrency=2", ...suites.map(name => "scripts/native/" + name + ".test.mjs"));
  run(process.execPath, "scripts/native/cli-parity.mjs");
  run(process.execPath, "scripts/native/frozen-replay.mjs");
} catch (error) {
  console.error("Native verification failed. Isolated diagnostics:", home);
  throw error;
}
fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
