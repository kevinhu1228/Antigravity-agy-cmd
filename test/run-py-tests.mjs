#!/usr/bin/env node
/**
 * Cross-platform Python unittest runner for agy-cmd (uses `-B` to avoid __pycache__ clutter).
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function resolvePython() {
  const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const bin of candidates) {
    const probe = spawnSync(bin, ["-B", "-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)"], {
      stdio: "ignore",
      windowsHide: true
    });
    if (!probe.error && probe.status === 0) {
      return bin;
    }
  }
  return null;
}

const pyBin = resolvePython();
if (!pyBin) {
  console.error("Error: Python 3.8+ is required to run agy-cmd Python tests.");
  process.exit(1);
}

const args = ["-B", "-m", "unittest", "discover", "-s", "test", "-p", "test_*.py", ...process.argv.slice(2)];
const res = spawnSync(pyBin, args, {
  cwd: REPO_ROOT,
  env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  stdio: "inherit",
  windowsHide: true
});

if (res.error) {
  console.error(`Error running ${pyBin}: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
