// Optional developer check. Provide absolute paths to TLC 1.8.0 and Java.
// Runs on isolated copies. Does not download tools or edit the checkout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [, , jar, java] = process.argv;
if (!jar || !path.isAbsolute(jar) || !java || !path.isAbsolute(java)) {
  throw new Error("node scripts/native/model-check.mjs /abs/tla2tools.jar /abs/java");
}
assert.equal(createHash("sha256").update(fs.readFileSync(jar)).digest("hex"),
  "9b36e67cd0e1200c7c9cb7cb33ee3b23ace9df55d15e90a9a939f04a5a771ea1", "expected official tla2tools.jar v1.8.0");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmd-tlc-"));
console.log("Evidence directory", root);
const env = { HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root };
for (const k of ["SystemRoot", "WINDIR", "PATH", "LANG", "LC_ALL"]) if (process.env[k]) env[k] = process.env[k];

function check(name, actions, mutations) {
  const src = new URL("../../docs/go-runtime/models/" + name, import.meta.url);
  fs.copyFileSync(new URL(src.href + ".tla"), path.join(root, name + ".tla"));
  const template = fs.readFileSync(new URL(src.href + ".cfg"), "utf8");
  for (const [defect, invariant] of Object.entries({ none: "", ...mutations })) {
    const label = name + "-" + defect;
    const cfg = label + ".cfg";
    fs.writeFileSync(path.join(root, cfg), template.replace('"none"', '"' + defect + '"'));
    const p = spawnSync(java, ["-XX:+UseParallelGC", "-Xmx512m", "-Duser.home=" + root,
      "-Djava.io.tmpdir=" + root, "-XX:-UsePerfData", "-Dutil.ExecutionStatisticsCollector.id=NO_STATISTICS",
      "-cp", jar, "tlc2.TLC", "-noGenerateSpecTE", "-coverage", "1", "-seed", "2184",
      "-workers", "2", "-metadir", "states-" + label, "-config", cfg, name],
      { cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 120000 });
    if (p.error) throw p.error;
    const log = p.stdout + p.stderr;
    fs.writeFileSync(path.join(root, label + ".log"), log);
    if (invariant) {
      assert.equal(p.status, 12, label);
      assert.ok(log.includes("Invariant " + invariant + " is violated"), label);
      assert.match(log, /^State 2: /m);
      console.log(label, "caught", invariant);
    } else {
      assert.equal(p.status, 0, label);
      assert.match(log, /Model checking completed\. No error/);
      for (const action of actions.split(" ")) {
        assert.match(log, new RegExp("^<" + action + " line .*?>: [0-9]+:[1-9][0-9]*$", "m"), action);
      }
      const states = log.match(/[\d,]+ states generated, [\d,]+ distinct states found, 0 states left on queue/);
      assert.ok(states, label);
      console.log(label, states[0]);
    }
  }
}

check("Journal", "Publish Begin Save Replace Remove Crash", {
  uncommitted: "NoLoss", late: "NoLoss", duplicate: "NoDuplicate", checkpoint: "NoReplay"
});
check("Delivery", "Receive Cancel Stop", {
  scope: "NoFalsePass", subset: "NoFalsePass", stale: "NoFalsePass", cancel: "NoRetryAfterCancel",
  budget: "WithinBudget", repeat: "OncePerProgress"
});
