// HOST_LIVENESS_VERSION = 2  — keep byte-identical across agy-cmd and agy-dart.
import net from "node:net";

export const HOST_LIVENESS_VERSION = 2;

function parseLoopbackTargetInternal(lsAddress) {
  if (typeof lsAddress !== "string") return null;
  const trimmed = lsAddress.trim();
  if (!trimmed || /[\s\x00-\x1f@]/.test(trimmed)) return null;

  let rawHost = "";
  let rawPort = "";
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) return null;
      rawHost = parsed.hostname;
      rawPort = parsed.port;
    } catch {
      return null;
    }
  } else {
    const v6Match = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
    if (v6Match) {
      rawHost = `[${v6Match[1]}]`;
      rawPort = v6Match[2];
    } else {
      const idx = trimmed.lastIndexOf(":");
      if (idx <= 0 || trimmed.indexOf(":") !== idx) return null;
      rawHost = trimmed.slice(0, idx);
      rawPort = trimmed.slice(idx + 1);
    }
  }

  if (!/^\d{1,5}$/.test(rawPort)) return null;
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const lowerHost = rawHost.toLowerCase();
  if (lowerHost === "127.0.0.1") {
    return { host: "127.0.0.1", port, dualStack: false };
  }
  if (lowerHost === "localhost") {
    return { host: "127.0.0.1", port, dualStack: true };
  }
  if (lowerHost === "[::1]" || lowerHost === "::1") {
    return { host: "::1", port, dualStack: false };
  }
  return null;
}

/**
 * Parse a loopback-only Language Server address into `{ host, port }`.
 * Accepts `127.0.0.1:PORT`, `localhost:PORT`, `[::1]:PORT` (with optional `http(s)://` scheme).
 * Rejects non-loopback hosts, userinfo, and out-of-range ports by returning `null`.
 */
export function parseLoopbackPort(lsAddress) {
  const parsed = parseLoopbackTargetInternal(lsAddress);
  return parsed ? { host: parsed.host, port: parsed.port } : null;
}

/**
 * Check whether `pid` is alive via zero-signal `process.kill(pid, 0)`.
 * Returns `true` (alive / EPERM), `false` (ESRCH), or `null` (unavailable / pid <= 1).
 */
export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") return false;
    if (err?.code === "EPERM") return true;
    return null;
  }
}

const PROBE_TIMEOUT_MS = 3000;
const PROBE_CLOSE_TIMEOUT_MS = 1000;

export function probeSingleLoopbackBind(
  port,
  host,
  { createServerFn = net.createServer, probeTimeoutMs = PROBE_TIMEOUT_MS, closeTimeoutMs = PROBE_CLOSE_TIMEOUT_MS } = {}
) {
  return new Promise((resolve) => {
    const srv = createServerFn();
    const sockets = new Set();
    let finishing = false;
    let resolved = false;
    let timeoutId = null;
    let closeTimeoutId = null;

    const resolveOnce = (result) => {
      if (resolved) return;
      resolved = true;
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (closeTimeoutId !== null) {
        clearTimeout(closeTimeoutId);
        closeTimeoutId = null;
      }
      resolve(result);
    };

    const destroyAcceptedSockets = () => {
      for (const sock of sockets) {
        try {
          sock.destroy();
        } catch {}
      }
      sockets.clear();
    };

    srv.on("connection", (sock) => {
      sockets.add(sock);
      sock.once("close", () => {
        sockets.delete(sock);
      });
      try {
        sock.destroy();
      } catch {}
    });

    const finish = (result) => {
      if (finishing) return;
      finishing = true;
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      destroyAcceptedSockets();
      closeTimeoutId = setTimeout(() => {
        destroyAcceptedSockets();
        resolveOnce(result);
      }, closeTimeoutMs);
      closeTimeoutId.unref?.();
      try {
        srv.close(() => {
          destroyAcceptedSockets();
          resolveOnce(result);
        });
      } catch {
        resolveOnce(result);
      }
    };

    timeoutId = setTimeout(() => finish("indeterminate"), probeTimeoutMs);
    timeoutId.unref?.();

    const classifyErr = (err) => {
      if (err?.code === "EADDRINUSE") return "busy";
      if (err?.code === "EAFNOSUPPORT" || err?.code === "EADDRNOTAVAIL") return "unsupported";
      return "indeterminate";
    };

    srv.once("error", (err) => finish(classifyErr(err)));
    srv.once("listening", () => finish("free"));
    try {
      srv.unref?.();
      srv.listen({ port, host, exclusive: true });
      srv.unref?.();
    } catch (err) {
      finish(classifyErr(err));
    }
  });
}

/**
 * Probe whether a loopback port is free using an exclusive bind (zero TCP connect).
 * When `dualStack` is set (or `host === "localhost"`), probes both `127.0.0.1` and `::1`
 * and treats the port as released only when neither stack reports `EADDRINUSE`.
 * Returns `false` on `EADDRINUSE` (host LS still listening), `true` on bind success
 * (immediately closed -> host LS gone), or `null` on indeterminate errors.
 */
export function defaultProbePortFree(targetOrPort, hostArg = "127.0.0.1") {
  let port;
  let host;
  let dualStack = false;
  if (typeof targetOrPort === "string") {
    const parsed = parseLoopbackTargetInternal(targetOrPort);
    if (!parsed) return Promise.resolve(null);
    port = parsed.port;
    host = parsed.host;
    dualStack = parsed.dualStack;
  } else if (targetOrPort && typeof targetOrPort === "object") {
    port = Number(targetOrPort.port);
    host = typeof targetOrPort.host === "string" ? targetOrPort.host : hostArg;
    dualStack = Boolean(targetOrPort.dualStack);
  } else {
    port = Number(targetOrPort);
    host = hostArg;
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(null);
  }
  const lowerHost = typeof host === "string" ? host.trim().toLowerCase() : "";
  if (lowerHost === "localhost") {
    dualStack = true;
    host = "127.0.0.1";
  } else if (lowerHost === "[::1]" || lowerHost === "::1") {
    host = "::1";
  } else if (lowerHost === "127.0.0.1") {
    host = "127.0.0.1";
  } else {
    return Promise.resolve(null);
  }

  if (dualStack) {
    return Promise.all([
      probeSingleLoopbackBind(port, "127.0.0.1"),
      probeSingleLoopbackBind(port, "::1")
    ]).then(([v4, v6]) => {
      if (v4 === "busy" || v6 === "busy") return false;
      if (v4 === "free" && v6 === "free") return true;
      if ((v4 === "free" && v6 === "unsupported") || (v6 === "free" && v4 === "unsupported")) {
        return true;
      }
      return null;
    });
  }

  return probeSingleLoopbackBind(port, host).then((state) => {
    if (state === "busy") return false;
    if (state === "free") return true;
    return null;
  });
}

export const probeLoopbackPortFree = defaultProbePortFree;

/**
 * Dual-signal (PPID + exclusive loopback bind) host liveness guard for Sidecars (#1663).
 * Fail-open: never fires during grace window, never fires without >=1 prior alive observation,
 * ignores `null` (unavailable) probes without resetting streaks, and invokes `onHostGone` once.
 */
export function createHostLivenessGuard({
  ppid = process.ppid,
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS,
  graceMs = 60_000,
  ppidIntervalMs = 60_000,
  probeIntervalMs = 300_000,
  confirmCount = 2,
  isPidAlive = defaultIsPidAlive,
  probePortFree = defaultProbePortFree,
  onHostGone,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval
} = {}) {
  const requiredConfirms =
    Number.isInteger(confirmCount) && confirmCount >= 1 ? confirmCount : 2;
  const parsedInternal = parseLoopbackTargetInternal(lsAddress);
  const parsedTarget = parsedInternal ? { host: parsedInternal.host, port: parsedInternal.port } : null;
  const isDualStack = Boolean(parsedInternal?.dualStack);

  let started = false;
  let stopped = false;
  let triggered = false;
  let triggerReason = null;
  let bootMs = null;
  let seenPpidAlive = false;
  let seenPortBusy = false;
  let ppidMissStreak = 0;
  let portFreeStreak = 0;
  let ppidTimer = null;
  let probeTimer = null;
  let probeInFlight = false;

  const isInGrace = () => bootMs === null || now() - bootMs < graceMs;

  const stop = () => {
    stopped = true;
    if (ppidTimer !== null) {
      clearIntervalFn(ppidTimer);
      ppidTimer = null;
    }
    if (probeTimer !== null) {
      clearIntervalFn(probeTimer);
      probeTimer = null;
    }
  };

  const trigger = (reason) => {
    if (triggered || stopped) return;
    triggered = true;
    triggerReason = reason;
    stop();
    try {
      onHostGone?.(reason);
    } catch {
      // Fail-open: caller callback errors must not crash timers
    }
  };

  const handlePortResult = (portFree) => {
    if (stopped || triggered) return;
    if (portFree === null || portFree === undefined) {
      return;
    }
    if (portFree === false) {
      seenPortBusy = true;
      portFreeStreak = 0;
      return;
    }
    if (portFree === true) {
      if (isInGrace() || !seenPortBusy) return;
      portFreeStreak += 1;
      if (portFreeStreak >= requiredConfirms) {
        trigger(`ls_port_free:${parsedTarget ? parsedTarget.port : "unknown"}`);
      }
    }
  };

  const checkPort = () => {
    if (stopped || triggered || !parsedTarget || probeInFlight) return;
    let raw;
    try {
      const probeArg = isDualStack
        ? { host: parsedTarget.host, port: parsedTarget.port, dualStack: true }
        : parsedTarget;
      raw = probePortFree(probeArg);
    } catch {
      return;
    }
    if (raw && typeof raw.then === "function") {
      probeInFlight = true;
      raw
        .then((res) => {
          probeInFlight = false;
          handlePortResult(res);
        })
        .catch(() => {
          probeInFlight = false;
        });
    } else {
      handlePortResult(raw);
    }
  };

  const checkPpid = () => {
    if (stopped || triggered) return;
    let alive;
    try {
      alive = isPidAlive(ppid);
    } catch {
      return;
    }
    if (alive === null || alive === undefined) {
      return;
    }
    if (alive === true) {
      seenPpidAlive = true;
      ppidMissStreak = 0;
      return;
    }
    if (alive === false) {
      if (isInGrace() || !seenPpidAlive) return;
      ppidMissStreak += 1;
      if (ppidMissStreak >= requiredConfirms) {
        trigger(`ppid_gone:${ppid}`);
        return;
      }
      // Supplement immediately with a loopback bind probe when PPID reports dead.
      checkPort();
    }
  };

  const api = {
    start() {
      if (started || stopped) return api;
      started = true;
      bootMs = now();
      checkPpid();
      if (parsedTarget) {
        checkPort();
      }
      if (!stopped) {
        ppidTimer = setIntervalFn(checkPpid, ppidIntervalMs);
        ppidTimer?.unref?.();
        if (parsedTarget) {
          probeTimer = setIntervalFn(checkPort, probeIntervalMs);
          probeTimer?.unref?.();
        }
      }
      return api;
    },
    stop,
    state() {
      return {
        version: HOST_LIVENESS_VERSION,
        started,
        stopped,
        triggered,
        triggerReason,
        bootMs,
        seenAlive: seenPpidAlive || seenPortBusy,
        seenPpidAlive,
        seenPortBusy,
        dualStack: isDualStack,
        ppid,
        lsTarget: parsedTarget ? { ...parsedTarget } : null,
        ppidMissStreak,
        portFreeStreak
      };
    }
  };

  return api;
}
