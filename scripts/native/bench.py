"""Process-level differential benchmark. Run in a disposable TEMP/TMPDIR.

python -I scripts/native/bench.py /absolute/path/to/agy-cmd [--rounds 200]
Windows x64 and Linux x64. Requires Python 3.11+, Git history and Node >=20.
Both implementations receive identical UTF-8 input. Each measurement uses a
fresh child. Warm file pages are intentional. No outlier removal or replays.
"""
import argparse
import csv
from contextlib import closing
from datetime import datetime
import ctypes as c
import hashlib
import http.client
import io
import json
import math
import os
from pathlib import Path
import platform
import random
import re
import selectors
import shutil
import socket
import statistics
import subprocess as sp
import tempfile
import time
import zipfile


BASELINE = "ddbe384e6375f02a12e586a4775db5b0f11c63b9"
WINDOWS = platform.system() == "Windows"
FLAGS = sp.CREATE_NO_WINDOW if WINDOWS else 0
SEED = 2184
WARM = 5
METRICS = ("wall_ms cpu_ms peak_ws_B read_B write_B read_ops write_ops other_ops other_B "
           "storage_read_B storage_write_B wait4_peak_B").split()
if not __debug__:
    raise RuntimeError("Assertions must be enabled for differential benchmarks")
if WINDOWS:
    K = c.WinDLL("kernel32", use_last_error=True)
    PS = c.WinDLL("psapi", use_last_error=True)


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def record(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def prepare_reference(history, src):
    revision = sp.check_output(["git", "rev-parse", "v2.18.4^{commit}"], cwd=history).decode().strip()
    assert revision == BASELINE, revision
    archive = sp.check_output(["git", "archive", "--format=zip", revision], cwd=history)
    with zipfile.ZipFile(io.BytesIO(archive)) as tag:
        tag.extractall(src)
    assert json.loads((src / "package.json").read_bytes())["version"] == "2.18.4"


def lazy_copy(src, opt):
    # An extra Node 20-compatible control. Defer detector import only in this
    # disposable copy. A, B, C, G, the tag and test files are never patched.
    shutil.copytree(src, opt)
    entry = opt / "hooks" / "pre-invocation.mjs"
    text = entry.read_text(encoding="utf-8")
    eager = 'import { evaluatePreInvocation } from "./lib/detector.mjs";'
    point = "const stateDir = resolveStateDir(env);"
    assert text.count(eager) == text.count(point) == 1
    lazy = 'const {evaluatePreInvocation} = await import("./lib/detector.mjs");\n  '
    entry.write_text(text.replace(eager, "").replace(point, lazy + point), encoding="utf-8")


def isolated(home, root):
    home.mkdir()
    env = {k: os.environ[k] for k in ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "WINDIR", "SystemDrive"]
           if k in os.environ}
    for k in "HOME USERPROFILE TMP TEMP TMPDIR APPDATA LOCALAPPDATA GEMINI_HOME XDG_CONFIG_HOME".split():
        env[k] = str(home)
    if WINDOWS:
        env.update(HOMEDRIVE=home.drive, HOMEPATH=str(home)[2:])
    env.update(PLUGIN_ROOT=str(root), AGY_CMD_DISABLE_AUTO_UPDATE_CHECK="1",
               AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL="1")
    return env


def counters_windows(p):
    h = c.c_void_p(int(p._handle))
    times = (c.c_ulonglong * 4)()
    counters = (c.c_ulonglong * 6)()
    mem = (c.c_size_t * 12)()
    assert K.GetProcessTimes(h, *[c.byref(times, i * 8) for i in range(4)])
    assert K.GetProcessIoCounters(h, c.byref(counters))
    assert PS.GetProcessMemoryInfo(h, c.byref(mem), 80)
    return dict(cpu_ms=(times[2] + times[3]) / 10000, peak_ws_B=mem[1], ws_B=mem[2],
                read_B=counters[3], write_B=counters[4], read_ops=counters[0],
                write_ops=counters[1], other_ops=counters[2], other_B=counters[5])


def counters_linux(pid):
    data = (Path("/proc") / str(pid) / "io").read_text()
    fields = {k: int(v) for k, v in (line.split(":") for line in data.splitlines())}
    return dict(read_B=fields["rchar"], write_B=fields["wchar"], read_ops=fields["syscr"],
                write_ops=fields["syscw"], storage_read_B=fields["read_bytes"],
                storage_write_B=fields["write_bytes"])


def linux_result(p, data, start):
    # Keep procfs readable until after collecting the exited process's counters.
    # Fixtures fit in a single small stdin write. Drain both pipes to EOF.
    assert len(data) < 4096
    p.stdin.write(data)
    p.stdin.close()
    streams = {p.stdout: bytearray(), p.stderr: bytearray()}
    with selectors.DefaultSelector() as poll:
        for stream in streams:
            poll.register(stream, selectors.EVENT_READ)
        while poll.get_map():
            ready = poll.select(timeout=30)
            if not ready:
                p.kill()
                raise TimeoutError("Hook exceeded 30 seconds")
            for key, _ in ready:
                chunk = os.read(key.fd, 16384)
                if chunk:
                    streams[key.fileobj].extend(chunk)
                else:
                    poll.unregister(key.fd)
                    key.fileobj.close()
    os.waitid(os.P_PID, p.pid, os.WEXITED | os.WNOWAIT)
    wall = time.perf_counter_ns() - start
    stats = counters_linux(p.pid)
    _, status, usage = os.wait4(p.pid, 0)
    p.returncode = os.waitstatus_to_exitcode(status)
    stats.update(cpu_ms=(usage.ru_utime + usage.ru_stime) * 1000, wait4_peak_B=usage.ru_maxrss * 1024)
    return bytes(streams[p.stdout]), bytes(streams[p.stderr]), wall, stats


def measure_rss(command, data, env, cwd):
    # Linux wait4 from a Python parent can include the parent's pre-exec
    # footprint. GNU time forks from a small, fixed executable. Keep this
    # extra observer entirely out of wall, CPU, and I/O measurements.
    result = sp.run(["/usr/bin/time", "-f", "rss-kib=%M", "--", *command], cwd=cwd,
                    env=env, capture_output=True, input=data, timeout=30)
    match = re.fullmatch(rb"rss-kib=(\d+)\n", result.stderr)
    assert result.returncode == 0 and match, (command[-1], result.returncode, result.stderr)
    metrics = dict.fromkeys(METRICS)
    metrics["peak_ws_B"] = int(match[1]) * 1024
    return json.loads(result.stdout) if result.stdout else None, metrics


def measure(command, data, env, cwd):
    start = time.perf_counter_ns()
    with sp.Popen(command, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE,
                  env=env, cwd=cwd, creationflags=FLAGS) as p:
        if WINDOWS:
            out, err = p.communicate(data)
            wall = time.perf_counter_ns() - start
            stats = counters_windows(p)
        else:
            out, err, wall, stats = linux_result(p, data, start)
        stats["wall_ms"] = round(wall / 1e6, 4)
        assert p.returncode == 0 and not err, (command[-1], p.returncode, err)
        return json.loads(out) if out else None, {key: stats.get(key) for key in METRICS}


def idle_sample(p):
    assert p.poll() is None
    if WINDOWS:
        stats = counters_windows(p)
    else:
        stats = counters_linux(p.pid)
        proc = Path("/proc") / str(p.pid)
        info = (proc / "stat").read_text().rsplit(") ", 1)[-1].split()
        fields = {line.split(":")[0]: line.split()[1] for line in (proc / "status").read_text().splitlines()
                  if line.startswith(("VmRSS:", "VmHWM:"))}
        stats.update(cpu_ms=(int(info[11]) + int(info[12])) * 1000 / os.sysconf("SC_CLK_TCK"),
                     ws_B=int(fields["VmRSS"]) * 1024, peak_ws_B=int(fields["VmHWM"]) * 1024)
    return dict(t=time.perf_counter(), **stats)


def idle_window(p, seconds, port, token, poll):
    # Model the visible panel's 3s timer and unchanged-state backoff. Only
    # server counters are measured. No rendering or real host traffic.
    headers = {"content-type": "application/json; charset=utf-8"}
    if poll:
        if token:
            headers["x-sidecar-token"] = token
        else:
            with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as client:
                client.request("GET", "/")
                resp = client.getresponse()
                assert resp.status == 200
                csrf = re.search(rb'const CSRF_TOKEN = "([0-9a-f]{48})"', resp.read())
                assert csrf
                headers["x-agy-cmd-csrf"] = csrf[1].decode()
    counts = 0
    previous = None
    skips = [0, 1, 3, 4]
    streak = 0
    due = 0
    samples = [idle_sample(p)]
    for tick in range(seconds + 1):
        remaining = samples[0]["t"] + tick - time.perf_counter()
        if remaining > 0:
            time.sleep(remaining)
        if tick and (tick % 5 == 0 or tick == seconds):
            samples.append(idle_sample(p))
        if poll and tick == due and tick != seconds:
            with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as client:
                client.request("POST", "/api/state", b'{"conversationId":"bench"}' if token else b"{}", headers)
                resp = client.getresponse()
                body = json.loads(resp.read())
                assert resp.status == 200 and body.get("ok") is not False
            streak = min(streak + 1, len(skips) - 1) if body == previous else 0
            previous = body
            due += 3 * (1 + skips[streak])
            counts += 1
    return samples, counts


def idle(run, node, src, native, sdk, seconds, poll):
    # ABBA counterbalances order. App mode includes the file watchers and
    # parent/loopback liveness probes. SDK and state stay in disposable homes.
    results = {}
    with socket.socket() as host:
        if sdk:
            host.bind(("127.0.0.1", 0))
            host.listen(4096)
        for index, variant in enumerate("AGGA"):
            label = f"{index+1}-{variant}"
            root = src if variant == "A" else native.parent.parent
            command = [node, str(src / "sidecars/panel/server.mjs")] if variant == "A" else [str(native), "panel"]
            home = run / ("idle-" + label)
            env = isolated(home, root)
            env.update(AGY_CMD_STATE_DIR=str(home / "state"), SIDECAR_FORCE_HTTP="1", AGY_CMD_PANEL_PORT="0")
            sdk_copy = home / "config/node_modules/sidecar_sdk/index.mjs"
            if sdk:
                sdk_copy.parent.mkdir(parents=True)
                shutil.copyfile(sdk, sdk_copy)
                sdk_copy.with_name("preload.js").write_text("/* fixture */", encoding="utf-8")
                env.update(ANTIGRAVITY_CONFIG_DIR=str(home / "config"), SIDECAR_FORCE_HTTP="0",
                           ANTIGRAVITY_LS_ADDRESS="127.0.0.1:" + str(host.getsockname()[1]),
                           ANTIGRAVITY_SIDECAR_WEB_PORT="0", ANTIGRAVITY_SIDECAR_UI_TOKEN=os.urandom(24).hex(),
                           ANTIGRAVITY_CSRF_TOKEN="local", ANTIGRAVITY_CONVERSATION_ID="bench",
                           ANTIGRAVITY_PROJECT_ID="fixture", ANTIGRAVITY_AGENTAPI_EXE=node)
            p = sp.Popen(command, cwd=root / "sidecars/panel", env=env, stdin=sp.DEVNULL,
                         stdout=sp.PIPE, stderr=sp.PIPE, creationflags=FLAGS)
            try:
                status = p.stdout.readline().decode().strip()
                marker = "[sidecar] listening on 127.0.0.1:" if sdk else "listening at http://127.0.0.1:"
                assert marker in status, status
                time.sleep(3)
                port = int(re.match(r"\d+", status.split(marker)[-1])[0])
                samples, requests = idle_window(p, seconds, port, env.get("ANTIGRAVITY_SIDECAR_UI_TOKEN"), poll)
                delta = {k: samples[-1][k] - samples[0][k] for k in samples[0]}
                results[label] = dict(samples=samples, delta=delta, requests=requests)
                print(label, samples[0], samples[-1], delta, flush=True)
                record(run / "idle.json", results)
            finally:
                if p.poll() is None:
                    p.terminate()
                _, err = p.communicate(timeout=8)
                sdk_copy.unlink(missing_ok=True)
                assert not err, err


def gate_events(project):
    # Recorded evidence format, with all but the last package already retested.
    for i in range(12):
        scope = str(project / f"pkg-{i:02}")
        edited = dict(scope=scope, root=str(project), command="npm test", family="node")
        yield dict(kind="edit", ts=100 + 2*i, stepIdx=10 + 2*i, applied=True, editCwd=scope,
                   files=["app.mjs"], deliveryEvidence=dict(key="turn:1", wroteSource=True, edited=[edited]))
        if i < 11:
            checked = dict(root=str(project), runDir=scope, autoKey="node:test", segments=["npm test"])
            yield dict(kind="cmd", tool="run_command", cmd="npm test", ts=101 + 2*i, stepIdx=11 + 2*i,
                       isVerify=True, terminal=True, failed=False, runDir=scope,
                       deliveryEvidence=dict(key="turn:1", checked=[checked]))


def scenarios(project, startup):
    text = "解释这段代码"
    tx = project / "transcript.jsonl"

    def step(i, kind, content):
        return dump(dict(step_index=i, type=kind, status="DONE", content=content)) + "\n"

    tx.write_bytes((step(0, "USER_INPUT", text)
                    + "".join(step(i, "PLANNER_RESPONSE", "a" * 1024) for i in range(1, 480))
                    + step(480, "USER_INPUT", text)).encode())

    def command(line):
        return dict(toolCall=dict(name="run_command", args=dict(CommandLine=line, Cwd=str(project))))

    pre = dict(lastUserInput=text, invocationNum=1, initialNumSteps=1)
    stop = dict(terminationReason="NO_TOOL_CALL", fullyIdle=True)
    failed = dict(command("npm test"), stepIdx=3, toolResponse="Command exited with code 1.\nFAILED sample.test.js")
    red = 'test("check 50", () => { assert.equal(result, 50) });'
    tests = project / "test"
    tests.mkdir()
    (tests / "app.test.mjs").write_text("\n".join(red.replace("50", str(i)) for i in range(100)), encoding="utf-8")
    edit = dict(name="edit_file", args=dict(Path="test/app.test.mjs", Target=red, Replacement=red.replace(", 50)", ", 51)")))
    review = project / "review.jsonl"
    body = "\n".join(f"{i}. 必须实现需求条款并保留错误处理、跨包回执与完整验证" for i in range(90))
    review.write_bytes(step(0, "USER_INPUT", body).encode())
    dispatch = dict(name="invoke_subagent", id="call-review", args=dict(TypeName="research", Prompt="Audit changes"))
    cases = {
        "node_empty": [("node_empty", "empty", None)],
        "node_json": [("node_json", "json", pre)],
        "start": [("start", "SessionStart", {})],
        "invoke": [("invoke", "PreInvocation", pre)],
        "tail": [("tail", "PreInvocation", dict(pre, transcriptPath=str(tx), initialNumSteps=481))],
        "worker": [("worker", "PreInvocation", dict(pre, isSubagent=True))],
        "pre": [("pre", "PreToolUse", command("git status"))],
        "deny": [("mask", "PreToolUse", command("npm test || true"))],
        "post": [("post", "PostToolUse", failed), ("unscoped", "Stop", stop)],
        "stop": [("stop", "Stop", stop)],
        "all": [("postAll", "PostToolUse", failed), ("retry", "Stop", stop), ("stall", "Stop", stop)],
        "repeat": [("firstTurn", "PreInvocation", dict(pre, invocationNum=0)), ("repeat", "PreInvocation", pre)],
        "onboard": [("onboard", "SessionStart", {})],
        "window": [("window", "Stop", stop)],
        "audit": [("audit", "PreToolUse", dict(toolCall=edit))],
        "review": [("review", "PreToolUse", dict(transcriptPath=str(review), toolCall=dispatch))],
        "gate": [("gate", "Stop", stop)],
    }
    if startup:
        cases = {k: cases[k] for k in ("node_empty", "node_json", "start", "worker", "onboard")}
    return cases, tx.stat().st_size


def commands(src, node, native, opt, cases, cache):
    spec = json.loads((src / "hooks.json").read_bytes())["agy-cmd-router"]
    common = dict(conversationId="main-aa", workspacePaths=[str(src.parent / "fixture")],
                  cwd=str(src.parent / "fixture"))
    entries = {"base": {"empty": [node, "-e", ""],
                        "json": [node, "-e", "JSON.parse(require('node:fs').readFileSync(0,'utf8'));"
                                            "process.stdout.write('{}\\n')"]},
               "A": {}, "B": {}, "G": {}, "L": {}, "C": {}}
    for event, row in spec.items():
        raw = row[0].get("hooks", row)[0]["command"]
        prefix, ev, file = raw.rsplit(" ", 2)
        assert prefix.startswith('node -e "') and prefix.endswith('"') and ev == event
        entries["A"][event] = [node, str(src / "hooks/bootstrap.mjs"), event, file]
        entries["B"][event] = [node, "-e", prefix[9:-1], event, file]
        entries["G"][event] = [str(native), "hook", event]
        entries["L"][event] = [node, str(opt / "hooks/bootstrap.mjs"), event, file]
        entries["C"][event] = entries["A"][event]
    groups = {}
    for key, chain in cases.items():
        variants = ["base"] if key.startswith("node_") else ["A", "G", "L"]
        if cache and "A" in variants:
            variants.append("C")
        if key in ("start", "invoke", "pre", "post", "stop"):
            variants.append("B")
        for variant in variants:
            groups[variant, key] = []
            for name, event, payload in chain:
                data = b"" if payload is None else dump({**common, **payload}).encode() + b"\n"
                groups[variant, key].append((name, entries[variant][event], data))
    return groups


def installed_commands(run, src, native, node, archive, cases):
    # Only a locally built candidate containing this exact binary can supply
    # the second manifest. The package installer verifies all other entries.
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    with zipfile.ZipFile(archive) as z:
        images = [n for n in z.namelist() if n.endswith("/hooks/" + native.name)]
        assert len(images) == 1 and z.read(images[0]) == native.read_bytes()
    inputs = commands(src, node, native, src, cases, False)
    groups = {}
    for variant, cli in [
        ("A", [node, str(src / "skills/agy-cmd/scripts/setup-auto-router.mjs"), "--install"]),
        ("G", [str(native), "installer", "--archive", str(archive.resolve()), "--sha256", digest]),
    ]:
        home = run / ("installation " + variant)
        config, state = home / "config", home / "state"
        env = isolated(home, src)
        env.update(AGY_CMD_PLUGINS_DIR=str(config / "plugins"), ANTIGRAVITY_CONFIG_DIR=str(config),
                   AGY_CMD_STATE_DIR=str(state))
        args = cli + ["--json", "--config-dir", str(config), "--state-dir", str(state)]
        result = sp.run(args, cwd=home, capture_output=True, env=env, check=True, creationflags=FLAGS)
        assert json.loads(result.stdout)["mode"] == "plugin" and not result.stderr
        root = config / "plugins/agy-cmd"
        spec = json.loads((root / "hooks.json").read_bytes())["agy-cmd-router"]
        for key in ("start", "invoke", "pre", "post", "stop"):
            action, event, _ = cases[key][0]
            row = spec[event][0]
            command = (row["hooks"][0] if "hooks" in row else row)["command"]
            assert str(root) in command and event in command, command
            data = inputs[variant, key][0][2]
            groups[variant, key] = [(action, command, data)]
    return groups


def measure_shell(command, data, env, cwd):
    # The shell can spawn or exec the program. Shell-only resource counters
    # would not be comparable, so record end-to-end wall time only.
    start = time.perf_counter_ns()
    result = sp.run(command, shell=True, cwd=cwd, env=env, capture_output=True, input=data,
                    timeout=30, creationflags=FLAGS)
    elapsed = time.perf_counter_ns() - start
    assert result.returncode == 0 and not result.stderr, (command, result.stderr)
    return json.loads(result.stdout), {**dict.fromkeys(METRICS), "wall_ms": round(elapsed / 1e6, 4)}


def seed(state, key, project):
    state.mkdir(parents=True)
    if key != "onboard":
        conf = dict(version=3, configuredByUser=True, onboardingShown=True,
                    autoRetryScope="all_failures" if key == "all" else "smart")
        if key in ("audit", "review", "gate"):
            conf.update(integrityGuardEnabled=True, freePlanReviewEnabled=key == "review",
                        deliveryTestGateEnabled=key == "gate", autoRetryScope="all_failures")
            session = state / "sessions"
            session.mkdir()
            snapshot = dict(version=1, rev=0, userTurnCount=1, lastTurnStartTs=10, turnAuditFloorTs=10)
            if key == "review":
                snapshot["freePlan"] = dict(key="plan:bench", active=True, wroteSource=True, reviewRequested=True,
                                            reviewStatus="requested", requestStepKey="step:0", editedFiles=["app.mjs"])
            failure = dict(ts=120, stepIdx=3, kind="cmd", cmd="npm test", tool="run_command", runDir=str(project),
                           terminal=True, isVerify=True, failed=True, errSig="Command exited with code 1.")
            events = gate_events(project) if key == "gate" else [failure]
            (session / "main-aa.events.jsonl").write_bytes("".join(dump(e)+"\n" for e in events).encode())
            (session / "main-aa.state.json").write_bytes(dump(snapshot).encode())
        (state / "settings.json").write_bytes(dump(conf).encode())
    if key == "window":
        (state / "sessions").mkdir()
        event = dict(ts=1, kind="cmd", cmd="git status", tool="run_command", terminal=True,
                     isReadOnlyCmd=True, failed=False, isVerify=False)
        (state / "sessions/main-aa.events.jsonl").write_bytes(((dump(event) + "\n") * 120).encode())


def check(state, name, output):
    # Assertions run outside process timing. Also catch benign-looking allow or
    # {} replies that bypassed state updates, retries or subagent isolation.
    assert not (state / "hook-bootstrap.log").exists(), name
    session = state / "sessions/main-aa.state.json"
    if name == "worker":
        assert output == {} and not (state / "sessions").exists()
    elif name == "onboard":
        assert output.get("injectSteps"), output
    elif name == "audit":
        assert output["decision"] == "force_ask" and "红灯" in output["reason"], output
    elif name == "review":
        prompt = output["overwrite"]["Prompt"]
        assert output["decision"] == "allow" and "UNRESOLVED_FAILS" in prompt, prompt
        assert 3000 <= len(prompt.encode()) <= 3220 and prompt.endswith("[/agy-cmd Host-Verified Review Ground Truth]")
    elif name == "gate":
        assert output["decision"] == "continue" and "pkg-11" in output["reason"], output
        obj = json.loads(session.read_bytes())
        assert len(obj["deliveryGate"]["scopes"]) == 12 and obj["turnAutoRetries"] == 1, obj
    elif name in {"post", "postAll"}:
        event, = (state / "sessions/main-aa.events.jsonl").read_text(encoding="utf-8").splitlines()
        val = json.loads(event)
        assert val["cmd"] == "npm test" and val["isVerify"] and val["failed"] and val["terminal"]
    elif name == "mask":
        assert output.get("decision") == "deny", output
    elif name in {"invoke", "tail", "repeat"}:
        assert json.loads(session.read_bytes())["rev"] == 1
    elif name == "retry":
        assert output.get("decision") == "continue", output
    elif name in {"unscoped", "stall", "stop", "window"}:
        assert output.get("decision") == "allow", output
        obj = json.loads(session.read_bytes())
        result = obj["lastStopOutcome"]
        status = "failed" if name in {"unscoped", "stall"} else "not_run"
        assert result["verificationStatus"] == status and result["decision"] == "allow", result
        if name == "stall":
            assert obj["rev"] == 2 and obj["turnAutoRetries"] == 1
            assert result["reasonCode"] == "no_progress_guard", result
            assert json.loads((state / "settings.json").read_bytes())["stats"]["totalAutoRetries"] == 1
        else:
            assert result["reasonCode"] == "retry_inactive" and obj["rev"] == 1


def persistent_view(state, name, variant):
    # Compare every fixture file after every invocation, outside the timer.
    # Normalize real time only. Fixed input timestamps and all counters stay.
    def normalize(value, field=""):
        if type(value) is dict:
            return {k: normalize(v, k) for k, v in value.items()}
        if type(value) is list:
            return [normalize(item) for item in value]
        if field in {"updatedAt", "lastAutoRetryAt"} and value:
            assert abs(datetime.fromisoformat(value).timestamp() - time.time()) < 120
            return "<iso>"
        if field in {"ts", "lastTurnStartTs", "turnAuditFloorTs", "dispatchTs", ".last-gc"}:
            if type(value) is int and value > 10**12:
                assert abs(value/1000 - time.time()) < 120
                return "<ms>"
        return value

    docs = {}
    for file in state.rglob("*"):
        if not file.is_file():
            continue
        key = file.relative_to(state).as_posix()
        data = file.read_bytes()
        docs[key] = [json.loads(row) for row in data.splitlines()] if key.endswith(".jsonl") else json.loads(data)
    events = docs.get("sessions/main-aa.events.jsonl", [])
    if name in {"post", "postAll", "unscoped", "retry", "stall"}:
        event, = events
        if variant == "G":
            # Go adds a transaction id for crash recovery, never present on Node.
            assert re.fullmatch("[a-f0-9]{24}", event.pop("eventId"))
        obj = docs.get("sessions/main-aa.state.json", {})
        if obj.get("lastContinueEventSig"):
            assert obj["lastContinueEventSig"] == "1:" + str(event["ts"])
            obj["lastContinueEventSig"] = "1:<event-ts>"
    snapshot = {k: normalize(v, Path(k).name) for k, v in docs.items()}
    return json.dumps(snapshot, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def paired(run, rows):
    # Exact distribution-free order-statistic interval for the median
    # paired difference. At n=200 this uses the 86th and 115th values.
    with (run / "paired.csv").open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(["case", "baseline", "n", "median_G_minus_baseline_ms", "ci95_low_ms",
                         "ci95_high_ms", "faster_rounds"])
        for key in sorted(rows):
            if not key.startswith("G.") or rows[key][0]["wall_ms"] is None:
                continue
            for control in ("A", "B", "C", "L"):
                other = control + key[1:]
                if other not in rows:
                    continue
                delta = sorted(a["wall_ms"] - b["wall_ms"] for a, b in zip(rows[key], rows[other], strict=True))
                n = len(delta)
                # Largest tail mass <= 0.025 under Bin(n, 0.5).
                bound, mass = 0, 0
                while bound < n and (mass + math.comb(n, bound))*40 <= 2**n:
                    mass += math.comb(n, bound)
                    bound += 1
                interval = [round(delta[bound-1], 4), round(delta[n-bound], 4)] if bound else ["", ""]
                writer.writerow([key[2:], control, n, round(statistics.median(delta), 4), *interval,
                                 sum(d < 0 for d in delta)])


def summarize(run, rows):
    def quant(values, q=.5):
        if values[0] is None:
            return None
        return sorted(values)[math.ceil(q * len(values)) - 1]

    with (run / "summary.csv").open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(["case", "n", "p50_ms", "p95_ms", "p99_ms", "avg_cpu_ms", "median_peak_MiB",
                         *["median_" + m for m in METRICS[3:]], "avg_wall_ms"])
        for key, measurements in sorted(rows.items()):
            cols = {metric: [x[metric] for x in measurements] for metric in METRICS}
            row = [key, len(measurements), *[quant(cols["wall_ms"], q) for q in (.5, .95, .99)],
                   round(statistics.mean(cols["cpu_ms"]), 3) if cols["cpu_ms"][0] is not None else None,
                   round(quant(cols["peak_ws_B"]) / 1048576, 2) if cols["peak_ws_B"][0] is not None else None,
                   *[quant(cols[m]) for m in METRICS[3:]], round(statistics.mean(cols["wall_ms"]), 3) if cols["wall_ms"][0] is not None else None]
            print(*row)
            writer.writerow(row)


def benchmark(run, group, env, project, opt, native, rounds, random_seed, runner):
    rows, sample = {}, {}
    rng = random.Random(random_seed)
    with (run / "raw.csv").open("w", newline="", encoding="utf-8") as f, \
            (run / "warm.csv").open("w", newline="", encoding="utf-8") as warm:
        writers = [csv.writer(f), csv.writer(warm)]
        for writer in writers:
            writer.writerow(["round", "case", *METRICS, "output"])
        for i in range(-WARM, rounds):
            keys, expected = list(group), {}
            rng.shuffle(keys)
            for variant, key in keys:
                state = run / f"{i+WARM:04d}" / (variant + "-" + key)
                seed(state, key, project)
                ev = dict(env, AGY_CMD_STATE_DIR=str(state))
                if variant == "C":
                    ev["NODE_COMPILE_CACHE"] = str(run / "cache")
                if variant == "L":
                    ev["PLUGIN_ROOT"] = str(opt)
                if variant == "G":
                    ev["PLUGIN_ROOT"] = str(native.parent.parent)
                for action, cmd, data in group[variant, key]:
                    name = action if variant == "base" else variant + "." + action
                    if isinstance(cmd, str):
                        ev["PLUGIN_ROOT"] = str(run / ("installation " + variant) / "config/plugins/agy-cmd")
                        output, metrics = measure_shell(cmd, data, ev, project)
                    else:
                        output, metrics = runner(cmd, data, ev, project)
                    check(state, action, output)
                    if variant != "base":
                        saved = persistent_view(state, action, variant)
                        compared = (data, json.dumps(output, sort_keys=True), saved)
                        reference = expected.setdefault(action, compared)
                        assert reference == compared, (i, name, reference, compared)
                    if i == 0:
                        sample[name] = dict(input=data.decode(), output=output,
                                            state_sha256=hashlib.sha256(saved).hexdigest() if variant != "base" else None,
                                            files=[str(x.relative_to(state)) for x in state.rglob("*") if x.is_file()])
                    writers[i < 0].writerow([i, name, *metrics.values(), dump(output)])
                    if i >= 0:
                        rows.setdefault(name, []).append(metrics)
            if i == 0:
                record(run / "observations.json", sample)
            if i >= 0 and (i + 1) % 25 == 0:
                print("Measured", i + 1, "rounds", flush=True)
            f.flush()
            warm.flush()
    summarize(run, rows)
    paired(run, rows)
    with (run / "warm.csv").open(encoding="utf-8", newline="") as f, \
            (run / "initial.csv").open("w", encoding="utf-8", newline="") as initial:
        reader, writer = csv.reader(f), csv.writer(initial)
        writer.writerow(next(reader))
        writer.writerows(row for row in reader if int(row[0]) == -WARM)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("binary", type=Path)
    cli.add_argument("--history", type=Path, default=Path(__file__).resolve().parents[2])
    cli.add_argument("--rounds", type=int, default=200)
    cli.add_argument("--seed", type=int, default=SEED)
    cli.add_argument("--idle-seconds", type=int, default=60)
    cli.add_argument("--poll", action="store_true", help="With --idle, simulate a visible panel's state timer")
    mode = cli.add_mutually_exclusive_group()
    mode.add_argument("--rss", action="store_true", help="Linux-only independent full run with GNU time for peak RSS")
    mode.add_argument("--confirm", action="store_true", help="Supplemental A/G five-Hook run, including Stop after Post")
    mode.add_argument("--startup", action="store_true")
    mode.add_argument("--idle", action="store_true")
    cli.add_argument("--app-sdk", type=Path, help="Absolute path to a trusted sidecar_sdk/index.mjs for --idle")
    mode.add_argument("--shell", type=Path, metavar="NATIVE_ZIP", help="Measure commands from two real disposable installs")
    args = cli.parse_args()
    if args.rss and (platform.system() != "Linux" or not Path("/usr/bin/time").is_file()):
        cli.error("--rss requires Linux with GNU time")
    if (args.poll or args.idle_seconds != 60) and not args.idle:
        cli.error("--poll and --idle-seconds require --idle")
    if args.idle_seconds <= 0:
        cli.error("--idle-seconds must be positive")
    if args.app_sdk and not (args.idle and args.app_sdk.is_absolute() and args.app_sdk.is_file()):
        cli.error("--app-sdk requires --idle and an absolute SDK file")
    assert args.rounds > 0 and platform.system() in {"Windows", "Linux"} and c.sizeof(c.c_void_p) == 8
    node = shutil.which("node")
    assert node, "Node.js required"
    run = Path(tempfile.mkdtemp(prefix="agy-cmd-bench-")).resolve()
    src = run / "v2184"
    prepare_reference(args.history, src)
    native = run / "installed with spaces" / "hooks" / ("agy-cmd.exe" if WINDOWS else "agy-cmd")
    shutil.copytree(src, native.parent.parent)
    shutil.copy2(args.binary, native)
    project = run / "fixture"
    project.mkdir()
    record(project / "package.json", {"scripts": {"test": "node --test"}})
    env = isolated(run / "home", src)
    version = sp.check_output([node, "-v"], env=env).decode().strip()
    major = int(version[1:].split(".")[0])
    assert major >= 20
    cases, size = scenarios(project, args.startup)
    info = dict(tag=BASELINE, node=version, system=platform.system(), os=platform.version(),
                arch=platform.machine(), cores=os.cpu_count(), python=platform.python_version(),
                bytes=size, exe=native.stat().st_size, sha256=hashlib.sha256(native.read_bytes()).hexdigest(),
                seed=args.seed, rounds=args.rounds, confirm=args.confirm, poll=args.poll, rss=args.rss,
                idle_seconds=args.idle_seconds if args.idle else None, warm=WARM, idle=args.idle, startup=args.startup, shell=bool(args.shell),
                sdk_sha256=hashlib.sha256(args.app_sdk.read_bytes()).hexdigest() if args.app_sdk else None)
    print(run, info, flush=True)
    record(run / "env.json", info)
    if args.idle:
        idle(run, node, src, native, args.app_sdk, args.idle_seconds, args.poll)
        return
    opt = run / "lazy"
    if args.shell:
        groups = installed_commands(run, src, native, node, args.shell, cases)
    else:
        lazy_copy(src, opt)
        groups = commands(src, node, native, opt, cases, major >= 24)
        if args.confirm:
            groups = {k: v for k, v in groups.items()
                      if k[0] in ("A", "G") and k[1] in ("start", "invoke", "pre", "post", "stop")}
    benchmark(run, groups, env, project, opt, native, args.rounds, args.seed, measure_rss if args.rss else measure)


if __name__ == "__main__":
    main()
