import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeState } from "../hooks/lib/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MCP_SERVER_PATH = path.join(REPO_ROOT, "mcp", "server.mjs");
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;

function makeTmpDir(prefix = "agy-cmd-glama-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanTmpDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function stableSortValue(value) {
  if (Array.isArray(value)) return value.map((item) => stableSortValue(item));
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = stableSortValue(value[key]);
    }
    return out;
  }
  return value;
}

function collectMissingSchemaDescriptions(schemaNode, currentPath = "") {
  const missing = [];
  if (!schemaNode || typeof schemaNode !== "object" || Array.isArray(schemaNode)) {
    return missing;
  }
  if (currentPath) {
    if (typeof schemaNode.description !== "string" || schemaNode.description.trim().length < 15) {
      missing.push(currentPath);
    }
  }
  if (schemaNode.properties && typeof schemaNode.properties === "object") {
    for (const [key, child] of Object.entries(schemaNode.properties)) {
      const nextPath = currentPath ? `${currentPath}.${key}` : key;
      missing.push(...collectMissingSchemaDescriptions(child, nextPath));
    }
  }
  if (schemaNode.items && typeof schemaNode.items === "object" && !Array.isArray(schemaNode.items)) {
    const nextPath = currentPath ? `${currentPath}[]` : "[]";
    missing.push(...collectMissingSchemaDescriptions(schemaNode.items, nextPath));
  }
  return missing;
}

function startNdjsonClient(serverScriptPath, { cwd, env = {}, args = [] } = {}) {
  const childEnv = { ...process.env };
  delete childEnv.AGY_CMD_STATE_DIR;
  delete childEnv.PLUGIN_DATA;
  delete childEnv.ANTIGRAVITY_GEMINI_DIR;
  delete childEnv.GEMINI_HOME;
  Object.assign(childEnv, env);

  const child = spawn(process.execPath, [serverScriptPath, ...args], {
    cwd,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  const stderrChunks = [];
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg && msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  const notify = (method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };

  const request = (method, params = {}, timeoutMs = 10000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout (${method})`));
      }, timeoutMs);
      timer.unref();
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const close = () =>
    new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        rl.close();
        resolve(Buffer.concat(stderrChunks).toString("utf8"));
      };
      child.once("close", finish);
      try {
        child.stdin.end();
      } catch {
        finish();
      }
      setTimeout(() => {
        try {
          child.kill();
        } catch {}
        finish();
      }, 2000).unref();
    });

  return { notify, request, close };
}

test("Glama 1: zero Antigravity prefix tax (no mcp_config.json) and bilingual README badge parity", () => {
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, "mcp_config.json")),
    false,
    "mcp_config.json must NOT exist in repo root so Antigravity Desktop incurs 0 MCP prefix tokens"
  );

  const bundleManifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "sidecars", "panel", "bundle-manifest.json"), "utf8")
  );
  assert.equal(bundleManifest.bundleRootFiles.includes("mcp_config.json"), false);
  assert.equal(bundleManifest.bundleRootFiles.includes("glama.json"), false);
  assert.equal(bundleManifest.bundleRootFiles.includes("Dockerfile"), false);
  assert.equal(bundleManifest.bundleDirs.includes("mcp"), false);

  for (const readmeName of ["README.md", "README.zh-CN.md"]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, readmeName), "utf8");
    assert.ok(
      content.includes("https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd/badges/score.svg"),
      `${readmeName} must display the Antigravity-agy-cmd Glama score badge`
    );
    assert.ok(
      content.includes("(https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd)"),
      `${readmeName} must link to the Antigravity-agy-cmd Glama server page`
    );
  }
});

test("Glama 2: TDQS schema rubric, MCP annotations, and end-to-end sandbox execution via NDJSON (mcp-proxy mode)", async (t) => {
  if (!fs.existsSync(MCP_SERVER_PATH)) {
    t.skip("Release ZIP bundles intentionally exclude standalone MCP server files");
    return;
  }

  const tmpDir = makeTmpDir("agy-cmd-glama-ndjson-");
  t.after(() => cleanTmpDir(tmpDir));

  const client = startNdjsonClient(MCP_SERVER_PATH, {
    cwd: tmpDir,
    args: ["--sandbox-tmp"],
    env: {
      HOME: tmpDir,
      USERPROFILE: tmpDir,
      TMPDIR: tmpDir,
      TEMP: tmpDir,
      TMP: tmpDir
    }
  });

  try {
    const initResp = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {}
    });
    assert.equal(initResp.result?.serverInfo?.name, "agy-cmd");
    assert.equal(initResp.result?.serverInfo?.version, PKG_VERSION);
    assert.ok(
      typeof initResp.result?.instructions === "string" && initResp.result.instructions.length >= 180,
      "MCP initialize must return comprehensive server instructions"
    );

    client.notify("notifications/initialized", {});
    const pingResp = await client.request("ping", {});
    assert.deepEqual(pingResp.result, {});

    const listResp = await client.request("tools/list", {});
    const tools = listResp.result?.tools || [];
    const expectedNames = [
      "cmd_configure",
      "cmd_route_guide",
      "cmd_session_reset",
      "cmd_status",
      "cmd_validate_check_command"
    ];
    assert.deepEqual(
      tools.map((tool) => tool.name),
      expectedNames
    );
    assert.equal(
      JSON.stringify(tools),
      JSON.stringify(tools.map((tool) => stableSortValue(tool))),
      "tools/list must maintain canonical recursive key sorting"
    );

    const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
    const assertStructuredSuccess = (callResp, toolName) => {
      assert.equal(callResp.result?.isError, false, `${toolName} should succeed`);
      const textPayload = JSON.parse(callResp.result?.content?.[0]?.text || "{}");
      assert.ok(
        callResp.result?.structuredContent && typeof callResp.result.structuredContent === "object",
        `${toolName} must return structuredContent matching outputSchema`
      );
      assert.deepEqual(callResp.result.structuredContent, textPayload);
      const requiredOut = toolsByName.get(toolName)?.outputSchema?.required || [];
      for (const reqKey of requiredOut) {
        assert.ok(
          Object.hasOwn(callResp.result.structuredContent, reqKey),
          `${toolName} structuredContent missing required outputSchema field '${reqKey}'`
        );
      }
      return textPayload;
    };

    for (const tool of tools) {
      assert.ok(
        typeof tool.description === "string" && tool.description.length >= 300 && tool.description.length <= 1120,
        `tool ${tool.name} must provide a rich, concise TDQS description (300..1120 chars), got ${tool.description?.length}`
      );
      assert.match(
        tool.description,
        /^[^\n]+\nUse when: [^\n]+\nParams: [^\n]+\nBehavior & output: [^\n]+$/,
        `tool ${tool.name} description must follow the scannable 4-line TDQS layout`
      );
      const useWhenLine = tool.description.split("\n")[1] || "";
      const siblingNames = expectedNames.filter((name) => name !== tool.name);
      assert.ok(
        siblingNames.some((sibling) => useWhenLine.includes(sibling)),
        `tool ${tool.name} Use when line must contrast at least one named sibling tool`
      );
      assert.equal(tool.inputSchema?.additionalProperties, false);
      if (tool.name === "cmd_configure") {
        assert.deepEqual(tool.inputSchema.properties.lightExecutorModel.enum, ["flash", "flash_lite", "same_low"]);
      }
      assert.deepEqual(
        collectMissingSchemaDescriptions(tool.inputSchema, ""),
        [],
        `tool ${tool.name} must document every inputSchema property`
      );
      assert.equal(tool.outputSchema?.type, "object", `tool ${tool.name} must declare an object outputSchema`);
      assert.ok(
        Array.isArray(tool.outputSchema?.required) && tool.outputSchema.required.length > 0,
        `tool ${tool.name} outputSchema must declare required fields`
      );
      assert.deepEqual(
        collectMissingSchemaDescriptions(tool.outputSchema, ""),
        [],
        `tool ${tool.name} must document every outputSchema property`
      );

      const ann = tool.annotations;
      assert.ok(ann && typeof ann === "object");
      assert.ok(typeof ann.title === "string" && ann.title.trim().length >= 12);
      assert.equal(typeof ann.readOnlyHint, "boolean");
      assert.equal(typeof ann.destructiveHint, "boolean");
      assert.equal(typeof ann.idempotentHint, "boolean");
      assert.equal(typeof ann.openWorldHint, "boolean");
      if (ann.readOnlyHint) {
        assert.equal(ann.destructiveHint, false);
      }
    }

    // 1. Read-only cmd_status inside /tmp sandbox
    const statusCall = await client.request("tools/call", {
      name: "cmd_status",
      arguments: {}
    });
    const statusPayload = assertStructuredSuccess(statusCall, "cmd_status");
    assert.equal(statusPayload.ok, true);
    assert.equal(statusPayload.version, PKG_VERSION);
    assert.equal(statusPayload.settings?.planTier, "free");
    assert.equal(statusPayload.autoUpdateCheckEffective, false);
    assert.equal(statusPayload.stateDir, path.join(tmpDir, "agy-cmd-state"));

    // 2. Read-only cmd_validate_check_command (safe && chain vs unsafe shell injection)
    const validCmdCall = await client.request("tools/call", {
      name: "cmd_validate_check_command",
      arguments: { command: "npm run prefix:budget && npm test" }
    });
    const validCmdPayload = assertStructuredSuccess(validCmdCall, "cmd_validate_check_command");
    assert.equal(validCmdPayload.ok, true);
    assert.equal(validCmdPayload.segmentCount, 2);

    const unsafeCmdCall = await client.request("tools/call", {
      name: "cmd_validate_check_command",
      arguments: { command: "npm test; whoami" }
    });
    const unsafeCmdPayload = assertStructuredSuccess(unsafeCmdCall, "cmd_validate_check_command");
    assert.equal(unsafeCmdPayload.ok, false);
    assert.ok(unsafeCmdPayload.errorCode);

    // 3. Atomic cmd_configure (tier promotion, delivery gate, free-tier boost safety, unknown key rejection)
    const cfgPaidCall = await client.request("tools/call", {
      name: "cmd_configure",
      arguments: {
        planTier: "paid",
        autoRetryMode: "count",
        autoRetryMax: 5,
        lightExecutorModel: "same_low",
        deliveryTestGateEnabled: true,
        deliveryTestCommand: "npm test"
      }
    });
    const cfgPaidPayload = assertStructuredSuccess(cfgPaidCall, "cmd_configure");
    assert.equal(cfgPaidPayload.settings?.planTier, "paid");
    assert.equal(cfgPaidPayload.settings?.boostEnabled, true);
    assert.equal(cfgPaidPayload.settings?.autoRetryMax, 5);
    assert.equal(cfgPaidPayload.settings?.lightExecutorModel, "same_low");
    assert.equal(cfgPaidPayload.settings?.deliveryTestGateEnabled, true);
    assert.equal(cfgPaidPayload.settings?.deliveryTestCommand, "npm test");

    const cfgFreeCall = await client.request("tools/call", {
      name: "cmd_configure",
      arguments: { planTier: "free", strictDeliveryMode: true, integrityGuardEnabled: false }
    });
    const cfgFreePayload = assertStructuredSuccess(cfgFreeCall, "cmd_configure");
    assert.equal(cfgFreePayload.settings?.planTier, "free");
    assert.equal(cfgFreePayload.settings?.boostEnabled, false);
    assert.equal(cfgFreePayload.settings?.strictDeliveryMode, true);
    assert.equal(cfgFreePayload.settings?.integrityGuardEnabled, false);
    assert.equal(cfgFreePayload.settings?.deliveryTestGateEnabled, true);
    assert.match(cfgFreePayload.strictDeliveryStatusZh || "", /首次盲审 1 次，未通过最多复审 2 次/);
    assert.equal(cfgFreePayload.integrityGuardStatusZh, "防偷懒硬护栏：关闭");

    const cfgReproCall = await client.request("tools/call", {
      name: "cmd_configure",
      arguments: { reproBeforeFixEnabled: true }
    });
    const cfgReproPayload = assertStructuredSuccess(cfgReproCall, "cmd_configure");
    assert.equal(cfgReproPayload.settings?.reproBeforeFixEnabled, true);
    assert.equal(cfgReproPayload.settings?.antiBloatGuardEnabled, false);

    const cfgAntiCall = await client.request("tools/call", {
      name: "cmd_configure",
      arguments: { antiBloatGuardEnabled: true }
    });
    const cfgAntiPayload = assertStructuredSuccess(cfgAntiCall, "cmd_configure");
    assert.equal(cfgAntiPayload.settings?.reproBeforeFixEnabled, true);
    assert.equal(cfgAntiPayload.settings?.antiBloatGuardEnabled, true);

    const disciplineStatusCall = await client.request("tools/call", {
      name: "cmd_status",
      arguments: {}
    });
    const disciplineStatus = assertStructuredSuccess(disciplineStatusCall, "cmd_status");
    assert.equal(disciplineStatus.settings?.reproBeforeFixEnabled, true);
    assert.equal(disciplineStatus.settings?.antiBloatGuardEnabled, true);

    const cfgDisciplineOffCall = await client.request("tools/call", {
      name: "cmd_configure",
      arguments: { reproBeforeFixEnabled: false, antiBloatGuardEnabled: false }
    });
    const cfgDisciplineOff = assertStructuredSuccess(cfgDisciplineOffCall, "cmd_configure");
    assert.equal(cfgDisciplineOff.settings?.reproBeforeFixEnabled, false);
    assert.equal(cfgDisciplineOff.settings?.antiBloatGuardEnabled, false);

    for (const badDiscipline of [
      { reproBeforeFixEnabled: "yes" },
      { antiBloatGuardEnabled: 1 },
      { confirmRequirementsEnabled: "yes" },
      { externalReviewEnabled: 1 },
      { externalReviewer: "gemini" },
      { externalReviewEffort: "ultra" }
    ]) {
      const badDisciplineCall = await client.request("tools/call", {
        name: "cmd_configure",
        arguments: badDiscipline
      });
      assert.equal(badDisciplineCall.result?.isError, true);
      assert.equal(badDisciplineCall.result?.structuredContent, undefined);
    }

    const cfgExtCall = await client.request("tools/call", {
      name: "cmd_configure",
      arguments: {
        confirmRequirementsEnabled: true,
        externalReviewEnabled: true,
        externalReviewer: "codex",
        externalReviewEffort: "codex_63_ultra"
      }
    });
    const cfgExtPayload = assertStructuredSuccess(cfgExtCall, "cmd_configure");
    assert.equal(cfgExtPayload.settings?.confirmRequirementsEnabled, true);
    assert.equal(cfgExtPayload.settings?.externalReviewEnabled, true);
    assert.equal(cfgExtPayload.settings?.externalReviewer, "codex");
    assert.equal(cfgExtPayload.settings?.externalReviewEffort, "codex_63_ultra");

    const cfgExtOffCall = await client.request("tools/call", {
      name: "cmd_configure",
      arguments: {
        confirmRequirementsEnabled: false,
        externalReviewEnabled: false,
        externalReviewer: "auto",
        externalReviewEffort: "max"
      }
    });
    const cfgExtOffPayload = assertStructuredSuccess(cfgExtOffCall, "cmd_configure");
    assert.equal(cfgExtOffPayload.settings?.confirmRequirementsEnabled, false);
    assert.equal(cfgExtOffPayload.settings?.externalReviewEnabled, false);
    assert.equal(cfgExtOffPayload.settings?.externalReviewer, "auto");
    assert.equal(cfgExtOffPayload.settings?.externalReviewEffort, "max");

    const cfgBadKey = await client.request("tools/call", {
      name: "cmd_configure",
      arguments: { unexpectedField: true }
    });
    assert.equal(cfgBadKey.result?.isError, true);
    assert.equal(cfgBadKey.result?.structuredContent, undefined);

    // 4. Read-only cmd_route_guide with topic, keyword filter, and maxChars UTF-8 JSON safety
    const guideCall = await client.request("tools/call", {
      name: "cmd_route_guide",
      arguments: { topic: "swarm-playbook", query: "Gemini 4", maxChars: 2000 }
    });
    const guidePayload = assertStructuredSuccess(guideCall, "cmd_route_guide");
    assert.equal(guidePayload.ok, true);
    assert.equal(guidePayload.topic, "swarm-playbook");
    assert.ok(guidePayload.matchedSections >= 1);
    assert.match(guidePayload.content, /Gemini 4/i);

    const largeGuideCall = await client.request("tools/call", {
      name: "cmd_route_guide",
      arguments: { topic: "swarm-playbook", maxChars: 12000 }
    });
    const largeGuidePayload = assertStructuredSuccess(largeGuideCall, "cmd_route_guide");
    assert.ok(Buffer.byteLength(largeGuideCall.result.content[0].text, "utf8") <= 16 * 1024);
    assert.equal(largeGuidePayload.ok, true);

    const overviewGuideCall = await client.request("tools/call", {
      name: "cmd_route_guide",
      arguments: { query: "Pre-flight" }
    });
    assert.ok(assertStructuredSuccess(overviewGuideCall, "cmd_route_guide").matchedSections >= 1);

    // 5. cmd_session_reset (resume_normal anti-revival & reset_diagnostics)
    const sandboxStateDir = path.join(tmpDir, "agy-cmd-state");
    const convId = "conv-glama-test-01";
    writeState(sandboxStateDir, convId, {
      userTurnCount: 4,
      lastInitialNumSteps: 12,
      swarmActive: true,
      swarmLastActivityStep: 11,
      goalActive: true,
      goalLastStartStep: 9
    });

    const resetSessionCall = await client.request("tools/call", {
      name: "cmd_session_reset",
      arguments: { action: "resume_normal", conversationId: convId }
    });
    const resetSessionPayload = assertStructuredSuccess(resetSessionCall, "cmd_session_reset");
    assert.equal(resetSessionPayload.ok, true);
    assert.equal(resetSessionPayload.action, "resume_normal");
    assert.equal(resetSessionPayload.activeSession?.swarmActive, false);
    assert.equal(resetSessionPayload.activeSession?.goalActive, false);

    const resetDiagCall = await client.request("tools/call", {
      name: "cmd_session_reset",
      arguments: { action: "reset_diagnostics" }
    });
    const resetDiagPayload = assertStructuredSuccess(resetDiagCall, "cmd_session_reset");
    assert.equal(resetDiagPayload.ok, true);
    assert.equal(resetDiagPayload.action, "reset_diagnostics");

    const resetMissingId = await client.request("tools/call", {
      name: "cmd_session_reset",
      arguments: { action: "resume_normal" }
    });
    assert.equal(resetMissingId.result?.isError, true);
    assert.equal(resetMissingId.result?.structuredContent, undefined);

    // Error handling checks
    const unknownTool = await client.request("tools/call", { name: "nonexistent_tool", arguments: {} });
    assert.equal(unknownTool.error?.code, -32602);

    const unknownMethod = await client.request("unknown/method", {});
    assert.equal(unknownMethod.error?.code, -32601);
  } finally {
    const stderr = await client.close();
    assert.equal(stderr, "", "MCP stdio server must emit 0 bytes on stderr");
  }
});

test("Glama 3: glama.json, .dockerignore, and isolated Dockerfile COPY closure boot check", async (t) => {
  if (!fs.existsSync(MCP_SERVER_PATH)) {
    t.skip("Release ZIP bundles intentionally exclude Glama container files");
    return;
  }

  const glamaJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "glama.json"), "utf8"));
  assert.equal(glamaJson.$schema, "https://glama.ai/mcp/schemas/server.json");
  assert.ok(Array.isArray(glamaJson.maintainers) && glamaJson.maintainers.includes("zou172866"));

  const dockerignore = fs.readFileSync(path.join(REPO_ROOT, ".dockerignore"), "utf8");
  for (const entry of ["assets", "docs", "scripts", "test", "node_modules"]) {
    assert.match(dockerignore, new RegExp(`^${entry}$`, "m"));
  }

  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /HOME=\/tmp\b/);
  assert.match(dockerfile, /AGY_CMD_STATE_DIR=\/tmp\/agy-cmd-state\b/);
  assert.match(dockerfile, /AGY_CMD_DISABLE_AUTO_UPDATE_CHECK=1\b/);
  assert.match(dockerfile, /AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL=1\b/);
  assert.match(dockerfile, /ENTRYPOINT \["node", "\/app\/mcp\/server\.mjs", "--sandbox-tmp"\]/);

  // Reconstruct the exact /app directory produced by Dockerfile COPY instructions
  const tmpContainerRoot = makeTmpDir("agy-cmd-docker-closure-");
  t.after(() => cleanTmpDir(tmpContainerRoot));
  const appDir = path.join(tmpContainerRoot, "app");
  const sandboxTmp = path.join(tmpContainerRoot, "tmp");
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(sandboxTmp, { recursive: true });

  for (const line of dockerfile.split(/\r?\n/)) {
    const copyMatch = line.match(/^COPY\s+(?:--\S+\s+)*(.+)\s+(\S+)\s*$/);
    if (!copyMatch) continue;
    const sources = copyMatch[1].trim().split(/\s+/);
    const destRel = copyMatch[2].replace(/^\.\//, "");
    const destEndsWithSlash = copyMatch[2].endsWith("/") || copyMatch[2] === "./";

    for (const srcRel of sources) {
      const absSrc = path.join(REPO_ROOT, srcRel);
      assert.ok(fs.existsSync(absSrc), `Dockerfile COPY source '${srcRel}' does not exist`);
      const st = fs.statSync(absSrc);
      const targetPath = st.isDirectory()
        ? path.join(appDir, destRel)
        : destEndsWithSlash
          ? path.join(appDir, destRel, path.basename(srcRel))
          : path.join(appDir, destRel);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.cpSync(absSrc, targetPath, { recursive: true });
    }
  }

  const client = startNdjsonClient(path.join(appDir, "mcp", "server.mjs"), {
    cwd: sandboxTmp,
    args: ["--sandbox-tmp"],
    env: {
      HOME: sandboxTmp,
      USERPROFILE: sandboxTmp,
      TMPDIR: sandboxTmp,
      TEMP: sandboxTmp,
      TMP: sandboxTmp
    }
  });

  try {
    const initResp = await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    assert.equal(initResp.result?.serverInfo?.name, "agy-cmd");
    const statusCall = await client.request("tools/call", { name: "cmd_status", arguments: {} });
    assert.equal(statusCall.result?.isError, false);
    const guideCall = await client.request("tools/call", {
      name: "cmd_route_guide",
      arguments: { topic: "commands-matrix" }
    });
    assert.equal(guideCall.result?.isError, false);
  } finally {
    const stderr = await client.close();
    assert.equal(stderr, "");
  }
});

test("Glama 4: Content-Length LSP framing round-trip compatibility", async (t) => {
  if (!fs.existsSync(MCP_SERVER_PATH)) {
    t.skip("Release ZIP bundles intentionally exclude standalone MCP server files");
    return;
  }

  const tmpDir = makeTmpDir("agy-cmd-glama-cl-");
  t.after(() => cleanTmpDir(tmpDir));

  const childEnv = { ...process.env };
  delete childEnv.AGY_CMD_STATE_DIR;
  delete childEnv.PLUGIN_DATA;
  delete childEnv.ANTIGRAVITY_GEMINI_DIR;
  delete childEnv.GEMINI_HOME;
  Object.assign(childEnv, {
    HOME: tmpDir,
    USERPROFILE: tmpDir,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir
  });

  const child = spawn(process.execPath, [MCP_SERVER_PATH, "--sandbox-tmp"], {
    cwd: tmpDir,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  t.after(() => {
    try {
      child.kill();
    } catch {}
  });

  let stdoutBuf = Buffer.alloc(0);
  const frames = [];
  let notifyFrame = null;

  child.stdout.on("data", (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    while (true) {
      const sep = stdoutBuf.indexOf("\r\n\r\n");
      if (sep === -1) break;
      const hdr = stdoutBuf.subarray(0, sep).toString("ascii");
      const m = /content-length:\s*(\d+)/i.exec(hdr);
      assert.ok(m, `Expected Content-Length header, got: ${hdr}`);
      const len = Number.parseInt(m[1], 10);
      if (stdoutBuf.length < sep + 4 + len) break;
      const body = stdoutBuf.subarray(sep + 4, sep + 4 + len).toString("utf8");
      stdoutBuf = stdoutBuf.subarray(sep + 4 + len);
      frames.push(JSON.parse(body));
      notifyFrame?.();
    }
  });

  const nextFrame = () =>
    frames.length > 0
      ? Promise.resolve(frames.shift())
      : new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Content-Length response timeout")), 8000);
          timer.unref();
          notifyFrame = () => {
            if (frames.length > 0) {
              clearTimeout(timer);
              notifyFrame = null;
              resolve(frames.shift());
            }
          };
        });

  const sendFramed = (obj) => {
    const json = JSON.stringify(obj);
    const len = Buffer.byteLength(json, "utf8");
    child.stdin.write(`Content-Length: ${len}\r\n\r\n${json}`);
  };

  sendFramed({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  const initFrame = await nextFrame();
  assert.equal(initFrame.id, 1);
  assert.equal(initFrame.result?.protocolVersion, "2024-11-05");

  sendFramed({ jsonrpc: "2.0", id: 2, method: "ping", params: {} });
  const pingFrame = await nextFrame();
  assert.equal(pingFrame.id, 2);
  assert.deepEqual(pingFrame.result, {});

  child.stdin.end();
});

test("Audit P2-5b: MCP server handles output EPIPE gracefully and waits for buffered writes to drain before exit", async (t) => {
  if (!fs.existsSync(MCP_SERVER_PATH)) {
    t.skip("Release ZIP bundles intentionally exclude standalone MCP server files");
    return;
  }
  const { createAgyCmdMcpServer } = await import(pathToFileURL(MCP_SERVER_PATH).href);
  // 1. EPIPE on output triggers graceful exit without uncaught error
  {
    const input = new EventEmitter();
    const output = new EventEmitter();
    output.write = () => true;
    let exitCount = 0;
    const server = createAgyCmdMcpServer();
    server.listen(input, output, () => {
      exitCount += 1;
    });
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    output.emit("error", epipe);
    assert.equal(exitCount, 1, "EPIPE must trigger graceful exit once");
    output.emit("error", epipe);
    assert.equal(exitCount, 1, "repeated output errors must not double-trigger exit");
  }

  // 2. Buffered large output must finish flushing (write callback) before onExit fires
  {
    const input = new EventEmitter();
    const output = new EventEmitter();
    const written = [];
    const pendingCbs = [];
    output.write = (chunk, _enc, cb) => {
      written.push(chunk);
      if (typeof cb === "function") pendingCbs.push(cb);
      return false;
    };
    let exited = false;
    const server = createAgyCmdMcpServer();
    server.listen(input, output, () => {
      exited = true;
    });
    input.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: {} }) + "\n"));
    input.emit("end");
    await new Promise((r) => setImmediate(r));
    assert.equal(written.length, 1);
    assert.equal(exited, false, "must not exit before output.write flush callback completes");
    pendingCbs.shift()();
    assert.equal(exited, true, "must exit immediately once all pending writes drain");
  }
});
