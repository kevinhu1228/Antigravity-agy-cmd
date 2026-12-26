// Public functions not called directly by the original hooks suite.
// This run has a separate strict log. Never add these cases to its counts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function core(root) {
  const { countDistinctFileRefs } = await import("../../hooks/lib/detector-facts.mjs");
  const { normalizeCanonicalToFamily, detectDeliveryProject } = await import("../../hooks/lib/plan-verification.mjs");
  assert.equal(countDistinctFileRefs("src/main.go src/main.go lib/tool.ts"), 2);
  assert.equal(countDistinctFileRefs("https://example.org/main.go \x60\x60\x60app.js\x60\x60\x60"), 0);
  assert.equal(countDistinctFileRefs(""), 0);
  for (const [key, expected] of [
    ["node:--test", "node:test"], ["static:tsc --noEmit", "static:tsc"],
    ["static:go vet ./...", "static:go vet"], ["static:pnpm run t", "node:test"],
    ["static:npm run test:unit", "script:test:unit"], ["pytest", "pytest"], ["", ""]
  ]) assert.equal(normalizeCanonicalToFamily(key), expected);

  const project = path.join(root, "子包 with spaces");
  const src = path.join(project, "src");
  fs.mkdirSync(src, { recursive: true });
  assert.equal(detectDeliveryProject(src, root).command, "");
  fs.writeFileSync(path.join(root, "package.json"), '{"scripts":{"test":"node --test"}}');
  assert.equal(detectDeliveryProject(src, root, new Map(), "index.js").scope, root);
  fs.writeFileSync(path.join(project, "go.mod"), "module example.org/demo\n\ngo 1.24\n");
  assert.equal(detectDeliveryProject(src, root, new Map(), "main.go").command, "");
  fs.writeFileSync(path.join(src, "main_test.go"), "package main\n");
  const nearest = detectDeliveryProject(src, root, new Map(), "main.go");
  assert.equal(nearest.scope, project);
  assert.equal(nearest.command, "go test ./...");
}

async function audit(root) {
  const { resolveFilePathForAudit, extractPurelyAddedTestBlocks, countExecStubsInText, captureFileStubBaseline } =
    await import("../../hooks/lib/integrity-guard.mjs");
  const file = path.join(root, "test sample.py");
  assert.equal(resolveFilePathForAudit('"test sample.py"', root, [root]).absPath, file);
  assert.equal(resolveFilePathForAudit("../outside.py", root, [root]).inWorkspace, false);
  assert.equal(resolveFilePathForAudit("", root, [root]).absPath, "");
  assert.deepEqual(extractPurelyAddedTestBlocks("check(1)", "check(2)"), []);
  assert.equal(extractPurelyAddedTestBlocks("a\nb\n", "a\r\nassert ok\r\nb\r\n").length, 1);
  assert.equal(extractPurelyAddedTestBlocks("a\nb\nc", "first\na\nb\nsecond\nc").length, 2);
  const body = "def work():\n    raise NotImplementedError()\n";
  assert.equal(countExecStubsInText(body, file).length > 0, true);
  assert.deepEqual(countExecStubsInText(body, file + "i"), []);
  assert.deepEqual(countExecStubsInText("const name = 'TODO';", "app.js"), []);
  assert.equal(captureFileStubBaseline(file).existed, false);
  fs.writeFileSync(file, body);
  assert.equal(captureFileStubBaseline(file).tooLarge, false);
  assert.equal(captureFileStubBaseline(file, 1).tooLarge, true);
}

const suite = process.argv[2];
assert.ok(suite === "core" || suite === "audit");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ag-probes-"));
try {
  await (suite === "core" ? core : audit)(root);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
