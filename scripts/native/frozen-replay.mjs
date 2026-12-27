// Development only. Keep the reference tests and JS modules at v2.18.4.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyCorpus } from "./corpus.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const baseline = "ddbe384e6375f02a12e586a4775db5b0f11c63b9";
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ref-"));
try {
  const archive = path.join(cwd, "reference.tar");
  execFileSync("git", ["archive", "--output", archive, baseline], { cwd: repo });
  execFileSync("tar", ["-xf", archive], { cwd });
  // Keep the JS panel's HTML fixture frozen. Build Go with its own assets.
  const source = path.join(cwd, "candidate");
  for (const file of ["cmd", "internal", "go.mod", "assets.go", "guide.go", "rules/AGENTS.md",
    "plugin.json", "sidecars/panel/index.html", "sidecars/panel/sidecar.json", "skills/agy-cmd"]) {
    fs.cpSync(path.join(repo, file), path.join(source, file), { recursive: true });
  }
  // The MCP client compares the embedded version with package.json.
  for (const file of ["scripts/native", "plugin.json", "package.json"]) {
    fs.cpSync(path.join(repo, file), path.join(cwd, file), { recursive: true });
  }
  verifyCorpus(cwd);
  for (const args of [["--test", "scripts/native/corpus.test.mjs"],
    ...["budget", "clients", "hooks", "audit", "core", "core --replace", "audit --replace"]
      .map(suite => ["scripts/native/parity.mjs", ...suite.split(" ")])]) {
    console.log("node", ...args);
    const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit", windowsHide: true,
      env: { ...process.env, AGY_CMD_REPLAY_SOURCE: source } });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = 1;
  }
} finally {
  fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 });
}
