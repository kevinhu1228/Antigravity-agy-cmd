// Development-only parity test. Run node --test scripts/native/sidecar.test.mjs.
// For App mode point AGY_CMD_TEST_SIDECAR_SDK at a trusted development copy
// of sidecar_sdk/index.mjs. No installed host, user config or plugin is probed.
// AGY_CMD_ACCEPTANCE_BIN optionally supplies a prebuilt development binary.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const sdk = process.env.AGY_CMD_TEST_SIDECAR_SDK;
const token = randomBytes(24).toString("hex");
const conv = "fixture-01";
const sibling = { version: 1, rev: 2, userTurnCount: 11, swarmActive: true, goalActive: true };
const preload = "/* fixture preload: 测试 */\n";
let scratch, binary;

function isolated(home) {
  const env = {};
  for (const key of ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "WINDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME"]) {
    env[key] = home;
  }
  return env;
}

before(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sidecar-"));
  binary = process.env.AGY_CMD_ACCEPTANCE_BIN;
  if (!binary) {
    binary = path.join(scratch, process.platform === "win32" ? "agy-cmd.exe" : "agy-cmd");
    const env = {
      ...isolated(scratch), GOCACHE: path.join(scratch, "cache"), GOPATH: path.join(scratch, "gopath"),
      CGO_ENABLED: "0", GOENV: "off", GOWORK: "off", GOPROXY: "off", GOTOOLCHAIN: "local", GOTELEMETRY: "off"
    };
    execFileSync("go", ["build", "-trimpath", "-buildvcs=false", "-o", binary, "./cmd/agy-cmd"], {
      cwd: repo, env, windowsHide: true, stdio: ["ignore", "ignore", "inherit"]
    });
  }
  assert.ok(path.isAbsolute(binary) && fs.statSync(binary).isFile(), "expected an absolute development binary path");
});

after(() => {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
});

function fixture(engine, app) {
  const home = fs.mkdtempSync(path.join(scratch, engine + "-"));
  const config = path.join(home, "config");
  const root = path.join(config, "plugins", "agy-cmd");
  const state = path.join(home, "state");
  for (const dir of ["hooks/lib", "sidecars/panel"]) {
    fs.cpSync(path.join(repo, dir), path.join(root, dir), { recursive: true });
  }
  fs.copyFileSync(path.join(repo, "plugin.json"), path.join(root, "plugin.json"));
  fs.mkdirSync(path.join(state, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(state, "settings.json"), JSON.stringify({
    version: 3, autoUpdateCheck: false, autoUpdateInstall: false, planTier: "free", stats: { totalAutoRetries: 4 }
  }));
  fs.writeFileSync(path.join(state, "sessions", conv + ".state.json"), JSON.stringify({
    version: 1, rev: 6, userTurnCount: 4, turnAutoRetries: 2, debugTurnStreak: 3,
    swarmActive: true, goalActive: true, turnUnattendedGoal: true, lastInitialNumSteps: 10,
    sessionForbidsSubagents: true, deliveryGate: { required: true },
    lastStopOutcome: { decision: "allow", verificationStatus: "failed", exitReason: "review_retry_exhausted", ts: 17123 }
  }));
  fs.writeFileSync(path.join(state, "sessions", "fixture-02.state.json"), JSON.stringify(sibling));
  const env = {
    ...isolated(home), ANTIGRAVITY_CONFIG_DIR: config, AGY_CMD_PLUGINS_DIR: path.dirname(root),
    AGY_CMD_DEV_ROOT: root, AGY_CMD_STATE_DIR: state, AGY_CMD_PANEL_PORT: "0",
    AGY_CMD_DISABLE_AUTO_UPDATE_CHECK: "1", AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL: "1",
    AGY_CMD_DISABLE_LIVENESS_GUARD: "1", SIDECAR_FORCE_HTTP: app ? "0" : "1"
  };
  if (app) {
    assert.ok(path.isAbsolute(sdk) && fs.statSync(sdk).isFile(), "supply the absolute path to sidecar_sdk/index.mjs");
    const sdkRoot = path.join(config, "node_modules", "sidecar_sdk");
    fs.mkdirSync(sdkRoot, { recursive: true });
    fs.copyFileSync(sdk, path.join(sdkRoot, "index.mjs"));
    fs.writeFileSync(path.join(sdkRoot, "preload.js"), preload);
    // Both servers run only this local argv recorder in place of AgentAPI.
    fs.writeFileSync(path.join(home, "agentapi"), [
      'const fs = require("node:fs");',
      'fs.appendFileSync("calls.log", process.argv[2] + "\\n");',
      'console.log(JSON.stringify({ args: process.argv.slice(2), project: process.env.ANTIGRAVITY_PROJECT_ID }));'
    ].join("\n"));
    Object.assign(env, {
      ANTIGRAVITY_SIDECAR_WEB_PORT: "0", ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
      ANTIGRAVITY_CSRF_TOKEN: "local-fixture", ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:0",
      ANTIGRAVITY_CONVERSATION_ID: conv, ANTIGRAVITY_PROJECT_ID: "fixture", ANTIGRAVITY_AGENTAPI_EXE: process.execPath
    });
  }
  return { home, root, env, state };
}

async function launch(t, engine, app) {
  const { home, root, env, state } = fixture(engine, app);
  const [file, args] = engine === "node"
    ? [process.execPath, [path.join(root, "sidecars/panel/server.mjs")]]
    : [binary, ["panel"]];
  const child = spawn(file, args, { cwd: home, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  let output = "", diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", s => { diagnostic = (diagnostic + s).slice(-1024); });
  const addr = app ? /^\[sidecar\] listening on 127\.0\.0\.1:(\d+)\r?$/m
    : /^\[agy-cmd panel\] listening at http:\/\/127\.0\.0\.1:(\d+)\r?$/m;
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(engine + " server did not become ready")), 12_000);
    child.stdout.setEncoding("utf8").on("data", s => {
      output += s;
      if (!output.includes("\n")) return;
      clearTimeout(timeout);
      const n = Number(addr.exec(output)?.[1]);
      if (n > 0 && n <= 65535) resolve(n);
      else reject(new Error(engine + " wrong startup mode or address"));
    });
    closed.then(([code]) => {
      clearTimeout(timeout);
      reject(new Error(engine + " server exited " + code + " " + diagnostic));
    }, reject);
  });
  return { port, home, state, app };
}

function request(server, spec) {
  const { method = "POST", route, headers = {}, auth = true, data = {} } = spec;
  const key = server.app ? "x-sidecar-token" : "x-agy-cmd-csrf";
  const body = method === "GET" ? "" : typeof data === "string" ? data : JSON.stringify(data);
  const fields = { "content-type": "application/json; charset=utf-8" };
  if (auth && method !== "GET") fields[key] = server.app ? token : server.csrf;
  Object.assign(fields, typeof headers === "function" ? headers(server.port) : headers);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: server.port, path: route, method, agent: false,
      headers: fields, signal: AbortSignal.timeout(8_000)
    }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", s => { text += s; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function normalize(server, res) {
  const { status, headers, text } = res;
  const type = headers["content-type"] || "";
  let csp = headers["content-security-policy"], body = text;
  if (type.startsWith("text/html")) {
    const csrf = /const CSRF_TOKEN = "([0-9a-f]{48})"/.exec(text)?.[1];
    assert.ok(csrf, "missing page CSRF token");
    if (server.csrf) assert.equal(server.csrf, csrf);
    server.csrf = csrf;
    body = text.replaceAll(csrf, "<csrf>");
    if (!server.app) {
      const nonce = /'nonce-([\w+/=]+)'/.exec(csp)?.[1];
      assert.ok(nonce && nonce !== server.nonce, "expected a fresh nonce");
      assert.equal(body.split('nonce="' + nonce + '"').length, 3);
      server.nonce = nonce;
      csp = csp.replaceAll(nonce, "<nonce>");
      body = body.replaceAll(nonce, "<nonce>");
    }
    // Compare the full rendered page without printing the UI in failure logs.
    body = createHash("sha256").update(body).digest("hex");
  } else if (type.startsWith("application/json")) {
    body = JSON.parse(text);
    if (body.serverInstanceId) {
      assert.match(body.serverInstanceId, /^[0-9a-f]{16}$/);
      if (server.instance) assert.equal(body.serverInstanceId, server.instance);
      server.instance = body.serverInstanceId;
      body.serverInstanceId = "<instance>";
    }
    if (body.settings?.updatedAt) {
      assert.equal(new Date(body.settings.updatedAt).toISOString(), body.settings.updatedAt);
      body.settings.updatedAt = "<updated>";
    }
    for (const star of [body.settings?.starPrompt, body.starPrompt]) {
      for (const key of ["triggeredAt", "resolvedAt"]) {
        if (!star?.[key]) continue;
        assert.equal(new Date(star[key]).toISOString(), star[key]);
        if (server[key]) assert.equal(star[key], server[key]);
        server[key] = star[key];
        star[key] = "<" + key + ">";
      }
    }
  }
  return { status, body, type, csp, allow: headers.allow, cache: headers["cache-control"], nosniff: headers["x-content-type-options"] };
}

function cases(app) {
  const both = [
    ["page", { method: "GET", route: "/" }],
    ["page reload", { method: "GET", route: "/" }],
    ["preload", { method: "GET", route: "/preload.js" }],
    ["missing route", { method: "GET", route: "/absent" }],
    ["missing API", { route: "/api/absent" }],
    ["wrong method", { method: "GET", route: "/api/state" }],
    ["missing token", { route: "/api/state", auth: false }],
    ["state", { route: "/api/state" }],
    ["switch conversation", { route: "/api/state", data: { conversationId: "fixture-02" } }],
    ["empty body", { route: "/api/state", data: "" }],
    ["malformed body", { route: "/api/state", data: "{bad" }],
    ["array body", { route: "/api/state", data: [] }],
    ["invalid setting", { route: "/api/settings", data: { autoRetryMax: 51 } }],
    ["invalid command", { route: "/api/settings", data: { deliveryTestCommand: "npm test || true" } }],
    ["save settings", { route: "/api/settings", data: { planTier: "paid", boostEnabled: true, autoRetryMax: 4 } }],
    ["onboarding", { route: "/api/dismiss-onboarding" }],
    ["star validation", { route: "/api/star-prompt", data: { state: "unknown" } }],
    ["dismiss star", { route: "/api/star-prompt", data: { state: "dismissed" } }],
    ["replayed dismissal", { route: "/api/star-prompt", data: { state: "dismissed" } }],
    ["resume", { route: "/api/resume-normal-session", data: { conversationId: conv } }],
    ["reset", { route: "/api/reset-diagnostics" }],
    ["disabled version check", { route: "/api/version", data: { mode: "auto" } }],
    ["reject invalid update", { route: "/api/update", data: { version: "invalid" } }],
    ["ack", { route: "/api/auto-update-ack", data: { dismissNotice: true } }],
    ["refresh state", { route: "/api/state", data: { conversationId: conv } }],
    ["sibling state", { route: "/api/state", data: { conversationId: "fixture-02" } }]
  ];
  if (!app) return both.concat([
    ["forbidden host", { route: "/api/state", headers: { host: "example.invalid" } }],
    ["foreign origin", { route: "/api/state", headers: { origin: "https://example.invalid" } }],
    ["foreign referer", { route: "/api/state", headers: { referer: "https://example.invalid/page" } }],
    ["same-site origin", { route: "/api/state", headers: { "sec-fetch-site": "same-site" } }],
    ["localhost origin", { route: "/api/state", headers: p => ({
      host: "localhost:" + p, origin: "http://localhost:" + p, referer: "http://localhost:" + p + "/panel", "sec-fetch-site": "same-origin"
    }) }],
    ["localhost wrong port", { route: "/api/state", headers: p => ({ host: "localhost:" + p, origin: "http://localhost:1" }) }],
    ["different loopback host", { route: "/api/state", headers: p => ({ origin: "http://localhost:" + p }) }],
    ["IPv6 loopback authority", { route: "/api/state", headers: p => ({ host: "[::1]:" + p, origin: "http://[::1]:" + p }) }],
    ["host spoof", { route: "/api/state", headers: p => ({ host: "localhost.invalid:" + p }) }],
    ["invalid CSRF", { route: "/api/state", headers: { "x-agy-cmd-csrf": "invalid" } }],
    ["local webview", { route: "/api/state", headers: { origin: "vscode-webview://fixture/" } }],
    ["unsupported type", { route: "/api/state", headers: { "content-type": "text/plain" } }],
    ["exact size limit", { route: "/api/state", data: "{}" + " ".repeat(32766) }],
    ["size limit", { route: "/api/state", data: "x".repeat(32769) }]
  ]);
  const metadata = "/_sidecar/get-conversation-metadata";
  return both.concat([
    ["query token", { route: "/api/state?token=" + token, auth: false }],
    ["header precedence", { route: "/api/state?token=" + token, headers: { "x-sidecar-token": "incorrect" } }],
    ["query filtering", { route: "/api/reset-diagnostics?token=" + token + "&Token=ignored", auth: false }],
    ["wrong UI token", { route: "/api/settings?token=wrong", auth: false, data: { planTier: "free" } }],
    ["body priority", { route: "/api/settings?planTier=free", data: { planTier: "paid" } }],
    ["unsupported API method", { route: "/api/settings", method: "DELETE" }],
    ["POST page", { route: "/" }],
    ["POST preload", { route: "/preload.js", auth: false }],
    ["null payload", { route: "/api/reset-diagnostics", data: null }],
    ["array payload", { route: "/api/reset-diagnostics", data: ["example"] }],
    ["string payload", { route: "/api/reset-diagnostics", data: '"x"' }],
    ["multiple list keys", { route: "/api/reset-diagnostics", data: ["example", "another", "last"] }],
    ["multiple text keys", { route: "/api/reset-diagnostics", data: '"你好 world"' }],
    ["numeric payload", { route: "/api/reset-diagnostics", data: 42 }],
    ["non-JSON mime", { route: "/api/state", data: { conversationId: "other" }, headers: { "content-type": "text/plain" } }],
    ["32K App state", { route: "/api/state", data: { note: "x".repeat(32769) } }],
    ["duplicate query field", { route: "/api/settings?planTier=free&planTier=paid" }],
    ["trailing slash", { route: "/api/state/" }],
    ["bad conversation", { route: metadata, data: { conversationId: "--flag" } }],
    ["lookup", { route: metadata + "?conversationId=" + conv }],
    ["cached lookup", { route: metadata, data: { conversationId: conv } }],
    ["bad model", { route: "/_sidecar/new-conversation", data: { model: "--test", message: "hello" } }],
    ["send fixture", { route: "/_sidecar/send-message", data: { conversationId: conv, projectId: "test", message: "你好\nline 2" } }],
    ["create fixture", { route: "/_sidecar/new-conversation", data: { title: "有 空 格", model: "mock:low", message: "--fixture" } }]
  ]);
}

for (const app of [false, true]) {
  const skip = app && !sdk ? "set AGY_CMD_TEST_SIDECAR_SDK to exercise the host SDK" : false;
  test(app ? "App SDK versus native panel" : "Standalone Node versus native panel", { skip }, async t => {
    const node = await launch(t, "node", app);
    const go = await launch(t, "go", app);
    for (const [name, spec] of cases(app)) {
      await t.test(name, async () => {
        const expected = normalize(node, await request(node, spec));
        const actual = normalize(go, await request(go, spec));
        // The host's built-in handlers omit the plugin's two safety headers.
        // Require stronger cache and MIME protection on every native route.
        assert.equal(actual.cache, "no-store, no-cache, must-revalidate");
        assert.equal(actual.nosniff, "nosniff");
        if (app && expected.cache === undefined) {
          assert.equal(expected.nosniff, undefined);
          expected.cache = "no-store, no-cache, must-revalidate";
          expected.nosniff = "nosniff";
        }
        if (app && name === "malformed body") {
          // V8's diagnostic changes with Node versions. Keep the host's error
          // shape and status but never echo parser input into a native reply.
          assert.equal(expected.status, 500);
          assert.match(expected.body.error, /JSON/i);
          expected.body.error = "Malformed JSON body";
        }
        assert.deepEqual(actual, expected);
        if (name === "sibling state" || name === "switch conversation") {
          assert.equal(actual.body.activeSession.conversationId, "fixture-02");
          assert.equal(actual.body.activeSession.userTurnCount, sibling.userTurnCount);
          assert.equal(actual.body.activeSession.swarmActive, true);
        }
        if (name === "refresh state") assert.equal(actual.body.activeSession.swarmActive, false);
        if (app && name === "preload") assert.equal(actual.body, preload);
      });
    }
    for (const server of [node, go]) {
      const state = JSON.parse(fs.readFileSync(path.join(server.state, "sessions", conv + ".state.json"), "utf8"));
      assert.equal(fs.readFileSync(path.join(server.state, "sessions", "fixture-02.state.json"), "utf8"), JSON.stringify(sibling));
      assert.equal(state.sessionForbidsSubagents, true);
      assert.equal(state.deliveryGate.required, true);
      assert.equal(state.swarmActive, false);
      assert.equal(state.goalActive, false);
      if (app) assert.deepEqual(fs.readFileSync(path.join(server.home, "calls.log"), "utf8").trim().split("\n"),
        ["get-conversation-metadata", "send-message", "new-conversation"]);
    }
  });
}
