#!/usr/bin/env python3
"""Install, check, sync-verify, configure retry/tier settings, or disable agy-cmd."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
import ctypes
from datetime import datetime, timezone
import hashlib
import json
import math
import ntpath
import os
import posixpath
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

MIN_PYTHON_VERSION = (3, 8)
PLUGIN_NAME = "agy-cmd"
RULE_FILENAME = "agy-auto-router.md"
MIN_RETRY_MAX = 1
MAX_RETRY_MAX = 50
DEFAULT_RETRY_MAX = 3
MAX_DELIVERY_CMD_LEN = 240
MAX_CUSTOM_SEGMENTS = 8
MAX_CHAIN_PARTS = 32
SETTINGS_VERSION = 3
VALID_LIGHT_EXECUTOR_MODES = ("off", "plan_approved", "auto")
VALID_LIGHT_EXECUTOR_MODELS = ("flash", "flash_lite")
VALID_UPDATE_SOURCES = ("auto", "official", "cn")
SETTINGS_LOCK_STALE_SEC = 2.0
SETTINGS_LOCK_DEAD_PID_GRACE_SEC = 0.1
SETTINGS_LOCK_DEFAULT_WAIT_SEC = 1.0
SETTINGS_LOCK_STEP_SEC = 0.008
UPDATE_MARKER_NAME = ".update-in-progress"
UPDATE_JOURNAL_NAME = "journal.json"
UPDATE_WORK_PREFIX = ".agy-cmd-update-"
UPDATE_STALE_MARKER_MS = 10 * 60 * 1000
UPDATE_LOCK_DEAD_PID_GRACE_SEC = 0.2
UPDATE_LOCK_DEFAULT_WAIT_SEC = 10.0
BUNDLE_MANIFEST_REL = "sidecars/panel/bundle-manifest.json"
STANDALONE_RECEIPT_NAME = ".agy-cmd-standalone-files.json"
BUNDLE_ROOT_FILES = (
    "plugin.json",
    "hooks.json",
    "package.json",
    "README.md",
    "README.zh-CN.md",
    "install.ps1",
    "install.sh",
    "LICENSE",
    "SECURITY.md",
)
BUNDLE_DIRS = ("assets", "rules", "hooks", "sidecars", "skills", "test")
PRESERVED_HIDDEN_FILES = {UPDATE_MARKER_NAME, ".gitignore"}
REPLACE_TAIL_FILES = (
    "hooks/bootstrap.mjs",
    "skills/agy-cmd/scripts/setup_auto_router.py",
    "sidecars/panel/server.mjs",
    "plugin.json",
)
DEFAULT_STANDALONE_SKILL_FILES = (
    "SKILL.md",
    "references/desktop-commands-matrix.md",
    "references/multi-agent-playbooks.md",
    "scripts/setup_auto_router.py",
)
DEFAULT_REQUIRED_FILES = (
    "plugin.json",
    "package.json",
    "hooks.json",
    "rules/AGENTS.md",
    "assets/logo.svg",
    "sidecars/panel/sidecar.json",
    "sidecars/panel/bundle-manifest.json",
    "sidecars/panel/server.mjs",
    "sidecars/panel/server-runtime.mjs",
    "sidecars/panel/api-handler.mjs",
    "sidecars/panel/index.html",
    "sidecars/panel/host-liveness.mjs",
    "sidecars/panel/manifest-signature.mjs",
    "sidecars/panel/version-check.mjs",
    "sidecars/panel/update-archive.mjs",
    "sidecars/panel/version-update.mjs",
    "hooks/bootstrap.mjs",
    "hooks/session-start.mjs",
    "hooks/pre-tool-use.mjs",
    "hooks/post-tool-use.mjs",
    "hooks/pre-invocation.mjs",
    "hooks/stop.mjs",
    "hooks/lib/common.mjs",
    "hooks/lib/fs-atomic.mjs",
    "hooks/lib/detector.mjs",
    "hooks/lib/detector-facts.mjs",
    "hooks/lib/detector-ledger.mjs",
    "hooks/lib/diagnostics.mjs",
    "hooks/lib/plan-verification.mjs",
    "hooks/lib/test-audit.mjs",
    "hooks/lib/settings.mjs",
    "hooks/lib/state.mjs",
    "hooks/lib/transcript.mjs",
    "skills/agy-cmd/SKILL.md",
    "skills/agy-cmd/references/desktop-commands-matrix.md",
    "skills/agy-cmd/references/multi-agent-playbooks.md",
    "skills/agy-cmd/scripts/setup_auto_router.py",
)
CD_SEGMENT_RE = re.compile(r"^(?:cd(?:\s+/d)?|pushd|Set-Location(?:\s+-Path)?)\s+(.+)$", re.IGNORECASE)


class SettingsLockTimeoutError(RuntimeError):
    code = "SETTINGS_LOCK_TIMEOUT"
    retryable = True


class SettingsCorruptError(RuntimeError):
    code = "SETTINGS_CORRUPT"
    retryable = False


class UpdateTransactionError(RuntimeError):
    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


def _ensure_supported_python_version() -> None:
    if sys.version_info < MIN_PYTHON_VERSION:
        cur = f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}"
        req = f"{MIN_PYTHON_VERSION[0]}.{MIN_PYTHON_VERSION[1]}"
        raise SystemExit(f"ERROR：agy-cmd 需要 Python >= {req}（当前版本：{cur}）。")

GITHUB_REPO_URL = "https://github.com/zou172866/Antigravity-agy-cmd"
GH_STAR_COMMAND = "gh api -X PUT /user/starred/zou172866/Antigravity-agy-cmd"
GH_AUTH_CHECK_TIMEOUT_SEC = 1.5
STAR_PROMPT_STATES = ("pending", "clicked", "dismissed", "copied_cli")

RULE_FRONTMATTER = """---
trigger: always_on
description: "Auto-route Antigravity native tools and tier-safe lifecycle guards."
---

"""

RULE_BODY = """# Antigravity 自动路由 (agy-cmd)

仅桌面 App/IDE，工作区 `AGENTS.md` 优先。子智能体、Swarm 成员、Workflow Worker 跳过路由，按任务书或留言板执行。

- **顺序**：先澄清阻碍下一步的歧义；纯只读任务免写审批直接选轨，写项目文件先判审批并在方案中标明获批执行轨。仅触发带徽标的动作时首行给 1 个对应徽标；勿复推已用命令，禁推 CLI `/undo`、`/branch`、`/effort`。
- **澄清与审批**：边界未定 → `[agy-cmd → /grill-me 追问]`（用 `ask_question` 合问独立问题）。明确低风险 1～2 文件修改直接做；写前定范围（`apply_edits` 按文件计），改 ≥3 文件、公共接口或高风险 → `[agy-cmd → /plan 审批]`（交 `RequestFeedback: true` 计划，多模块/批量任务在方案内完成准入与车道拆分并标明获批执行轨，获批直启）。只读 Plan Mode 拒写计划时，正文交方案等待，严禁用 `exit_plan_mode` 绕过。
- **执行与重型准入**：默认主会话顺序执行。遇到 ≥5 同质独立项或可并行多模块/多视角候选任务且 `planTier` 未确认时，先读 `agy-cmd` 技能按 `--tier --json` 查档（会话内缓存）；主动启用重型轨须同时满足 `planTier=paid`、Antigravity App、宿主开放该项（查实免费、未知或 IDE 走默认，不亮重型徽标）；App 内点名运行按该项实际权限执行，`/boost`、`/teamwork` 仅限付费，查用法不算点名。
- **多代理轨**：准入后，≥5 同质独立项 → `[agy-cmd → /run-workflow]`（先读 `run-workflow` 直启）；无冲突独立 Lane（只读评审/排障或已获批多模块写入）核对接口与归属后 → `[agy-cmd → /swarm]`（依 `agy-cmd` 技能显式授权直接调 `swarm` 启动，若技能列表含 `swarm_pane` 则先读；未读技能或免费/IDE 禁私调 `swarm`，前后强依赖或紧耦合改动禁止强行并行）。动态网页 → `[agy-cmd → /browser]`；App 交互图表 → `[agy-cmd → /generative_ui]`。
- **排障、验证与长程**：卡壳按钩子指定角色派工（待审/只读仅调查，`[agy-cmd → 自动换视角排查]` 始终只读，主会话验收）。改码或修错后按当前门禁实跑现成检查供 `Stop` 核验。用户点名 `/goal` 且授权不必逐轮询问时，`/grill-me`、`/plan` 及产品决策、破坏性迁移、改外部合同均禁擅自落地，改记待确认清单并跳过以继续其他独立任务（仅主路径受阻、无独立任务或只读 Plan Mode 时停下确认）。
- **按需技能与面板**：重型准入、Swarm 启动授权、调参、重型模板或查指令读 `agy-cmd` 技能。纯查或对比指令勿附面板地址；仅安装引导、调参或要求开面板时附 `[agy-cmd 自动路由](sidecar://agy-cmd/panel/)`。
"""

RULE_CONTENT = RULE_FRONTMATTER + RULE_BODY

POST_INSTALL_REMINDER = """
⚠️ 安装后重要提醒（默认运行在「免费版安全模式」防报错）：
   请在右侧边栏打开【agy-cmd 自动路由】面板（或点击聊天胶囊 sidecar://agy-cmd/panel/）手动确认两项设置：
   1. 自动重试次数：手动切换「不用重试 (0) / 指定次数 (当前默认 3 次) / 一直重试 (∞)」；
   2. Boost 自动接入：当前默认为「免费版（关闭 /boost 提示以防非会员报错）」，如为 Pro/Ultra 会员请手动开启 Boost 自动接入。
""".strip()


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def normalize_lf(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _is_strict_absolute_path(raw: str) -> bool:
    val = raw.strip()
    if not val:
        return False
    p = Path(val)
    if os.name == "nt":
        return p.is_absolute() and bool(p.drive)
    return p.is_absolute()


def resolve_config_dir(custom_root: str | None) -> Path:
    if custom_root:
        root = Path(custom_root).expanduser().resolve()
        if root.exists() and not root.is_dir():
            raise SystemExit(f"ERROR：目标根路径已存在且不是目录：{root}")
        return root

    resolved: Path | None = None
    for env_key in ("ANTIGRAVITY_CONFIG_DIR", "GEMINI_CONFIG_DIR"):
        raw = os.environ.get(env_key, "").strip()
        if _is_strict_absolute_path(raw):
            resolved = Path(raw).resolve()
            break

    if resolved is None:
        antigravity_gemini_dir = os.environ.get("ANTIGRAVITY_GEMINI_DIR", "").strip()
        if _is_strict_absolute_path(antigravity_gemini_dir):
            resolved = Path(antigravity_gemini_dir).resolve() / "config"

    if resolved is None:
        gemini_home = os.environ.get("GEMINI_HOME", "").strip()
        if _is_strict_absolute_path(gemini_home):
            gh = Path(gemini_home).resolve()
            if gh.name.lower() == ".gemini":
                resolved = gh / "config"
            else:
                direct_cfg = gh / "config"
                nested_cfg = gh / ".gemini" / "config"
                if direct_cfg.is_dir() and not nested_cfg.exists():
                    resolved = direct_cfg
                else:
                    resolved = nested_cfg

    if resolved is None:
        home_keys = ("USERPROFILE", "HOME") if os.name == "nt" else ("HOME", "USERPROFILE")
        for key in home_keys:
            raw_home = os.environ.get(key, "").strip()
            if _is_strict_absolute_path(raw_home):
                resolved = Path(raw_home).resolve() / ".gemini" / "config"
                break

    if resolved is None:
        try:
            resolved = Path.home() / ".gemini" / "config"
        except RuntimeError:
            resolved = Path(tempfile.gettempdir()) / ".gemini" / "config"

    if resolved.exists() and not resolved.is_dir():
        raise SystemExit(f"ERROR：目标根路径已存在且不是目录：{resolved}")
    return resolved


def resolve_state_dir(custom_state_dir: str | None = None) -> Path:
    if custom_state_dir:
        return Path(custom_state_dir).expanduser().resolve()
    env_custom = os.environ.get("AGY_CMD_STATE_DIR", "").strip()
    if env_custom:
        return Path(env_custom).expanduser().resolve()
    plugin_data = os.environ.get("PLUGIN_DATA", "").strip()
    if plugin_data:
        resolved = Path(plugin_data).expanduser().resolve()
        if resolved.parent.name.lower() == "plugin_data" and resolved.name.lower() != PLUGIN_NAME:
            return resolved.parent / PLUGIN_NAME
        return resolved
    antigravity_gemini_dir = os.environ.get("ANTIGRAVITY_GEMINI_DIR", "").strip()
    if _is_strict_absolute_path(antigravity_gemini_dir):
        return Path(antigravity_gemini_dir).resolve() / "antigravity" / "plugin_data" / PLUGIN_NAME
    gemini_home = os.environ.get("GEMINI_HOME", "").strip()
    if _is_strict_absolute_path(gemini_home):
        resolved_home = Path(gemini_home).expanduser().resolve()
        gemini_root = resolved_home if resolved_home.name.lower() == ".gemini" else resolved_home / ".gemini"
        return gemini_root / "antigravity" / "plugin_data" / PLUGIN_NAME
    try:
        return Path.home() / ".gemini" / "antigravity" / "plugin_data" / PLUGIN_NAME
    except RuntimeError:
        return Path(tempfile.gettempdir()) / "agy-cmd-state"


def _is_pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    if pid == os.getpid():
        return True
    if os.name == "nt":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        try:
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
            kernel32.GetExitCodeProcess.restype = wintypes.BOOL
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
            if not handle:
                err = ctypes.get_last_error()
                return err == 5  # ERROR_ACCESS_DENIED => process exists
            try:
                exit_code = wintypes.DWORD(0)
                if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                    return exit_code.value == STILL_ACTIVE
                return True
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _read_lock_info(lock_path: Path) -> dict | None:
    try:
        raw = lock_path.read_text(encoding="utf-8").lstrip("\ufeff")
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    return None


def _resolve_settings_lock_wait_sec(max_wait_sec: float | None = None) -> float:
    if max_wait_sec is not None:
        return max(0.0, float(max_wait_sec))
    raw_env = os.environ.get("AGY_CMD_SETTINGS_LOCK_WAIT_MS", "").strip()
    if raw_env:
        try:
            val = float(raw_env)
            if math.isfinite(val) and val >= 0:
                return val / 1000.0
        except ValueError:
            pass
    return SETTINGS_LOCK_DEFAULT_WAIT_SEC


def _is_settings_lock_stale(
    lock_path: Path,
    stale_sec: float,
    pid_alive_fn,
    *,
    dead_pid_grace_sec: float = SETTINGS_LOCK_DEAD_PID_GRACE_SEC,
) -> tuple[bool, str | None]:
    try:
        st = lock_path.stat()
    except OSError:
        return False, None
    now_sec = time.time()
    age_sec = now_sec - st.st_mtime
    info = _read_lock_info(lock_path)
    if info and isinstance(info.get("pid"), int) and not isinstance(info.get("pid"), bool):
        pid = info["pid"]
        tok = info.get("token") if isinstance(info.get("token"), str) else None
        if pid == os.getpid():
            return False, tok
        if not pid_alive_fn(pid):
            if age_sec >= dead_pid_grace_sec:
                return True, tok
            return False, tok
        # Holder PID is alive: never steal the lock purely due to elapsed stale_sec.
        return False, tok
    if age_sec > stale_sec:
        return True, None
    return False, None


def _try_reclaim_stale_settings_lock(
    lock_path: Path,
    expected_token: str | None,
    stale_sec: float,
    pid_alive_fn,
    *,
    dead_pid_grace_sec: float = SETTINGS_LOCK_DEAD_PID_GRACE_SEC,
) -> bool:
    stale, cur_token = _is_settings_lock_stale(
        lock_path, stale_sec, pid_alive_fn, dead_pid_grace_sec=dead_pid_grace_sec
    )
    if not stale:
        return False
    if expected_token is not None and cur_token != expected_token:
        return False
    reclaim_path = lock_path.with_name(f"{lock_path.name}.reclaim.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    try:
        lock_path.rename(reclaim_path)
    except OSError:
        return False
    try:
        reclaim_path.unlink()
    except OSError:
        pass
    return True


@contextmanager
def _with_settings_lock(
    state_dir: Path,
    *,
    max_wait_sec: float | None = None,
    stale_sec: float = SETTINGS_LOCK_STALE_SEC,
    pid_alive_fn=None,
):
    lock_path = state_dir / ".settings.lock"
    wait_sec = _resolve_settings_lock_wait_sec(max_wait_sec)
    alive_fn = pid_alive_fn or _is_pid_alive
    token = secrets.token_hex(8)
    acquired = False

    state_dir.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + wait_sec
    while True:
        try:
            lock_fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                record = json.dumps({"pid": os.getpid(), "token": token, "ts": int(time.time() * 1000)}) + "\n"
                os.write(lock_fd, record.encode("utf-8"))
            except Exception:
                try:
                    os.close(lock_fd)
                except OSError:
                    pass
                lock_fd = -1
                try:
                    lock_path.unlink()
                except OSError:
                    pass
                raise
            finally:
                if lock_fd >= 0:
                    try:
                        os.close(lock_fd)
                    except OSError:
                        pass
            acquired = True
            break
        except FileExistsError:
            stale, stale_tok = _is_settings_lock_stale(lock_path, stale_sec, alive_fn)
            if stale and _try_reclaim_stale_settings_lock(lock_path, stale_tok, stale_sec, alive_fn):
                continue
            if time.monotonic() >= deadline:
                raise SettingsLockTimeoutError(
                    "配置文件当前被其他进程占用（锁等待超时），未执行写入，请稍后重试。"
                )
            time.sleep(SETTINGS_LOCK_STEP_SEC)
        except PermissionError:
            if os.name != "nt" or time.monotonic() >= deadline:
                raise
            time.sleep(SETTINGS_LOCK_STEP_SEC)

    try:
        yield
    finally:
        if acquired:
            try:
                cur = _read_lock_info(lock_path)
                if cur and cur.get("token") == token:
                    lock_path.unlink()
            except OSError:
                pass


def _write_text_lf_atomic(file_path: Path, text: str) -> None:
    file_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", suffix=".tmp", dir=str(file_path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
        last_err: Exception | None = None
        for attempt in range(8):
            try:
                os.replace(tmp_name, file_path)
                last_err = None
                break
            except PermissionError as exc:
                last_err = exc
                if os.name != "nt":
                    raise
                time.sleep(0.01 * (attempt + 1))
        if last_err is not None:
            raise last_err
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def save_json_atomic(file_path: Path, data: dict) -> None:
    serialized = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    _write_text_lf_atomic(file_path, serialized)


def is_gh_cli_authenticated(
    *,
    bin_name: str = "gh",
    args: tuple[str, ...] | list[str] = ("auth", "status"),
    timeout_sec: float = GH_AUTH_CHECK_TIMEOUT_SEC,
    env: dict[str, str] | None = None,
) -> bool:
    try:
        raw_timeout = float(timeout_sec)
    except (TypeError, ValueError):
        raw_timeout = GH_AUTH_CHECK_TIMEOUT_SEC
    effective_timeout = (
        min(GH_AUTH_CHECK_TIMEOUT_SEC, max(0.05, raw_timeout))
        if raw_timeout > 0
        else GH_AUTH_CHECK_TIMEOUT_SEC
    )
    base_env = dict(os.environ if env is None else env)
    base_env["GH_PROMPT_DISABLED"] = "1"
    base_env["NO_COLOR"] = "1"

    has_sep = ("/" in bin_name) or (os.sep in bin_name) or bool(os.altsep and os.altsep in bin_name)
    if has_sep:
        resolved_bin: str | None = bin_name
    else:
        env_path = ""
        for key, val in base_env.items():
            if key.upper() == "PATH" and isinstance(val, str):
                env_path = val
                break
        resolved_bin = shutil.which(bin_name, path=env_path)
        if not resolved_bin:
            return False

    run_kwargs: dict = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "timeout": effective_timeout,
        "env": base_env,
        "check": False,
    }
    if os.name == "nt":
        run_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        res = subprocess.run([resolved_bin, *args], **run_kwargs)
        return bool(res.returncode == 0)
    except Exception:
        return False


def print_star_followup_hint(
    *,
    mode: str = "install",
    gh_authenticated: bool | None = None,
) -> None:
    is_authed = is_gh_cli_authenticated() if gh_authenticated is None else bool(gh_authenticated)
    if mode in ("check", "status", "doctor"):
        print(f"[agy-cmd] 自检通过 · 追踪兼容性更新或点 Star：{GITHUB_REPO_URL}")
        if is_authed:
            print(f"[agy-cmd] 检测到已登录 GitHub CLI（可手动点 Star）：{GH_STAR_COMMAND}")
        return
    print()
    print("[agy-cmd] Antigravity 更新频繁，去 GitHub 点 Star / Watch Releases 防升级失效：")
    print(f"          {GITHUB_REPO_URL}")
    if is_authed:
        print("[agy-cmd] 检测到已登录 GitHub CLI，也可随时在终端手动执行点 Star：")
        print(f"          {GH_STAR_COMMAND}")


def normalize_star_prompt_state(raw: object) -> dict:
    defaults = {
        "state": "pending",
        "triggeredAt": None,
        "resolvedAt": None,
        "milestoneAutoRetries": 0,
    }
    obj = raw
    if isinstance(raw, str):
        trimmed = raw.strip()
        if not trimmed:
            return dict(defaults)
        try:
            obj = json.loads(trimmed)
        except Exception:
            return dict(defaults)
    if not isinstance(obj, dict):
        return dict(defaults)
    src = obj.get("starPrompt") if "starPrompt" in obj else obj
    if not isinstance(src, dict):
        return dict(defaults)
    raw_state = src.get("state")
    state = raw_state if isinstance(raw_state, str) and raw_state in STAR_PROMPT_STATES else "pending"

    def _norm_iso(val: object) -> str | None:
        if not isinstance(val, str):
            return None
        t = val.strip()
        return t if t and len(t) <= 64 else None

    milestone = 0
    raw_count = src.get("milestoneAutoRetries")
    if isinstance(raw_count, (int, float)) and not isinstance(raw_count, bool):
        num_val = float(raw_count)
        if math.isfinite(num_val) and num_val >= 0:
            milestone = int(num_val)
    elif isinstance(raw_count, str) and raw_count.strip():
        try:
            parsed_num = float(raw_count.strip())
            if math.isfinite(parsed_num) and parsed_num >= 0:
                milestone = int(parsed_num)
        except (ValueError, OverflowError):
            pass

    return {
        "state": state,
        "triggeredAt": _norm_iso(src.get("triggeredAt")),
        "resolvedAt": _norm_iso(src.get("resolvedAt")),
        "milestoneAutoRetries": milestone,
    }


def _is_escaped_by_backslash(s: str, idx: int) -> bool:
    count = 0
    j = idx - 1
    while j >= 0 and s[j] == "\\":
        count += 1
        j -= 1
    return (count % 2) == 1


def _collapse_unquoted_whitespace(raw: str) -> str:
    if not isinstance(raw, str) or not raw:
        return ""
    out: list[str] = []
    quote = ""
    pending_space = False
    for i, ch in enumerate(raw):
        if quote:
            out.append(ch)
            if ch == quote and (quote == "'" or not _is_escaped_by_backslash(raw, i)):
                quote = ""
            continue
        if ch in (" ", "\t"):
            if out:
                pending_space = True
            continue
        if pending_space:
            out.append(" ")
            pending_space = False
        if ch in ('"', "'"):
            quote = ch
        out.append(ch)
    return "".join(out)


def _parse_strict_and_chain(raw_cmd: str) -> tuple[list[str] | None, str]:
    s = raw_cmd.strip()
    if not s:
        return [], ""
    parts: list[str] = []
    cur: list[str] = []
    quote = ""
    last_sep = ""
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if quote:
            cur.append(ch)
            if ch == quote and (quote == "'" or not _is_escaped_by_backslash(s, i)):
                quote = ""
            i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            cur.append(ch)
            i += 1
            continue
        if ch == "`" or (ch == "$" and i + 1 < n and s[i + 1] == "("):
            return None, "自定义验证命令不支持命令替换语法（反引号或 $()）"
        if ch == "|":
            return None, "自定义验证命令不支持管道（|）或逻辑或（||）"
        if ch == ";":
            seg = "".join(cur).strip()
            if not seg:
                return None, "自定义验证命令包含空的分号命令段"
            if not CD_SEGMENT_RE.match(seg):
                return None, "自定义验证命令仅允许在 cd/pushd/Set-Location 后使用分号（;），其余多段请使用 && 连接"
            parts.append(seg)
            cur = []
            last_sep = ";"
            if len(parts) > MAX_CHAIN_PARTS:
                return None, f"自定义验证命令分段过多（最多支持 {MAX_CUSTOM_SEGMENTS} 个执行段）"
            i += 1
            continue
        if ch == "&":
            if i + 1 < n and s[i + 1] == "&":
                seg = "".join(cur).strip()
                if not seg:
                    return None, "自定义验证命令包含空的 && 命令段"
                parts.append(seg)
                cur = []
                last_sep = "&&"
                if len(parts) > MAX_CHAIN_PARTS:
                    return None, f"自定义验证命令分段过多（最多支持 {MAX_CUSTOM_SEGMENTS} 个执行段）"
                i += 2
                continue
            if (i > 0 and s[i - 1] == ">") or (i + 1 < n and s[i + 1] == ">"):
                cur.append(ch)
                i += 1
                continue
            return None, "自定义验证命令不支持后台操作符（&）"
        cur.append(ch)
        i += 1
    if quote:
        return None, "自定义验证命令存在未闭合的引号"
    tail = "".join(cur).strip()
    if not tail:
        if last_sep:
            return None, f"自定义验证命令末尾存在悬空的 {last_sep}"
    else:
        parts.append(tail)
        if len(parts) > MAX_CHAIN_PARTS:
            return None, f"自定义验证命令分段过多（最多支持 {MAX_CUSTOM_SEGMENTS} 个执行段）"
    return parts, ""


def inspect_delivery_test_command(raw: object) -> tuple[bool, str, str]:
    if not isinstance(raw, str):
        return False, "", "--delivery-test-cmd 必须是字符串。"
    if re.search(r"[\x00-\x08\x0a-\x1f\x7f]", raw):
        return False, "", "--delivery-test-cmd 仅支持单行命令，不能包含换行或控制字符。"
    cleaned = _collapse_unquoted_whitespace(raw)
    if not cleaned:
        return True, "", ""
    if len(cleaned) > MAX_DELIVERY_CMD_LEN:
        return False, cleaned, f"--delivery-test-cmd 长度不能超过 {MAX_DELIVERY_CMD_LEN} 字符（收到：{len(cleaned)}）。"
    parts, err = _parse_strict_and_chain(cleaned)
    if parts is None:
        return False, cleaned, err
    exec_count = 0
    for part in parts:
        m = CD_SEGMENT_RE.match(part.strip())
        if m:
            raw_target = m.group(1).strip()
            if not raw_target or raw_target == "-" or re.search(r"[$%`*?<>|;]", raw_target):
                return False, cleaned, "自定义验证命令包含不支持的目录切换目标（不支持 -、环境变量或通配符）"
            continue
        seg = re.sub(r"\s+2>&1\s*$", "", part.strip()).strip()
        if not seg:
            return False, cleaned, "自定义验证命令包含空执行段"
        exec_count += 1
        if exec_count > MAX_CUSTOM_SEGMENTS:
            return False, cleaned, f"自定义验证命令最多支持 {MAX_CUSTOM_SEGMENTS} 个执行段（当前超出上限）"
    if exec_count == 0:
        return False, cleaned, "自定义验证命令未包含可执行验证段"
    return True, cleaned, ""


def sanitize_delivery_test_command(raw: object, *, strict: bool = False) -> str:
    if strict:
        ok, cleaned, err = inspect_delivery_test_command(raw)
        if not ok:
            raise SystemExit(f"ERROR：{err}")
        return cleaned
    if not isinstance(raw, str):
        return ""
    cleaned = re.sub(r"[\x00-\x08\x0a-\x1f\x7f]+", " ", raw)
    return _collapse_unquoted_whitespace(cleaned)[:MAX_DELIVERY_CMD_LEN]


def _is_valid_current_settings_version(raw_version: object) -> bool:
    return (
        isinstance(raw_version, int)
        and not isinstance(raw_version, bool)
        and raw_version >= SETTINGS_VERSION
    )


def normalize_auto_update_state(raw: object) -> dict:
    defaults = {
        "lastAutoUpdatedVersion": "",
        "lastAutoUpdatedFrom": "",
        "lastAutoUpdatedAt": "",
        "lastAutoUpdatedUrl": "",
        "lastAutoUpdatedAssetName": "",
        "lastAutoUpdatedSha256": "",
        "failedVersion": "",
        "failedReason": "",
        "failedAt": "",
    }
    if not isinstance(raw, dict):
        return dict(defaults)

    def _norm(val: object, limit: int = 64) -> str:
        return val.strip()[:limit] if isinstance(val, str) else ""

    raw_url = _norm(raw.get("lastAutoUpdatedUrl"), 256)
    raw_sha = _norm(raw.get("lastAutoUpdatedSha256"), 64).lower()
    return {
        "lastAutoUpdatedVersion": _norm(raw.get("lastAutoUpdatedVersion"), 32),
        "lastAutoUpdatedFrom": _norm(raw.get("lastAutoUpdatedFrom"), 32),
        "lastAutoUpdatedAt": _norm(raw.get("lastAutoUpdatedAt"), 64),
        "lastAutoUpdatedUrl": raw_url if raw_url.startswith(f"{GITHUB_REPO_URL}/releases/") else "",
        "lastAutoUpdatedAssetName": _norm(raw.get("lastAutoUpdatedAssetName"), 96),
        "lastAutoUpdatedSha256": raw_sha if re.match(r"^[0-9a-f]{64}$", raw_sha) else "",
        "failedVersion": _norm(raw.get("failedVersion"), 32),
        "failedReason": _norm(raw.get("failedReason"), 64),
        "failedAt": _norm(raw.get("failedAt"), 64),
    }


def default_settings() -> dict:
    return {
        "version": SETTINGS_VERSION,
        "planTier": "free",
        "boostEnabled": False,
        "boostAfterPlanApproval": False,
        "prePlanReviewEnabled": False,
        "freePlanReviewEnabled": False,
        "lightExecutorMode": "off",
        "lightExecutorModel": "flash",
        "autoRetryMode": "count",
        "autoRetryMax": DEFAULT_RETRY_MAX,
        "autoRetryScope": "smart",
        "deliveryTestGateEnabled": False,
        "deliveryTestCommand": "",
        "freeFallbackEnabled": True,
        "planFallbackEnabled": True,
        "autoUpdateCheck": True,
        "autoUpdateInstall": False,
        "updateSource": "auto",
        "autoUpdateState": normalize_auto_update_state(None),
        "configuredByUser": False,
        "onboardingShown": False,
        "stats": {
            "totalAutoRetries": 0,
            "lastAutoRetryAt": "",
            "lastAutoRetryConvId": "",
        },
        "starPrompt": normalize_star_prompt_state(None),
        "updatedAt": "",
    }


def _clamp_retry_max(val: object, fallback: int = DEFAULT_RETRY_MAX) -> int:
    if isinstance(val, bool) or val is None:
        return fallback
    try:
        n = float(val)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return fallback
    if not math.isfinite(n):
        return fallback
    return min(MAX_RETRY_MAX, max(MIN_RETRY_MAX, int(math.floor(n))))


def load_settings(state_dir: Path, *, strict: bool = False) -> dict:
    base = default_settings()
    settings_path = state_dir / "settings.json"
    raw = None
    last_exc: Exception | None = None
    for attempt in range(4):
        try:
            text = settings_path.read_text(encoding="utf-8").lstrip("\ufeff")
            if not text.strip():
                if attempt < 3:
                    time.sleep(0.008 * (attempt + 1))
                    continue
                if strict:
                    raise SettingsCorruptError(
                        f"设置文件为空或暂不可读（为避免覆盖已有配置已中止）：{settings_path}"
                    )
                return default_settings()
            raw = json.loads(text)
            break
        except FileNotFoundError:
            return base
        except PermissionError as exc:
            last_exc = exc
            if attempt < 3:
                time.sleep(0.008 * (attempt + 1))
                continue
            if strict:
                raise SettingsCorruptError(
                    f"无法读取设置文件（为避免覆盖已有配置已中止）：{settings_path}（{exc}）"
                ) from exc
            return default_settings()
        except SettingsCorruptError:
            raise
        except Exception as exc:
            last_exc = exc
            if strict:
                raise SettingsCorruptError(
                    f"设置文件 JSON 无法解析（为避免覆盖已有配置已保留原文件）：{settings_path}（{exc}）"
                ) from exc
            return default_settings()
    if not isinstance(raw, dict):
        if strict:
            raise SettingsCorruptError(
                f"设置文件根节点不是 JSON 对象（为避免覆盖已有配置已保留原文件）：{settings_path}"
            )
        return default_settings()

    allowed_scalar_keys = set(base.keys()) - {"stats", "starPrompt", "autoUpdateState"}
    base.update({k: v for k, v in raw.items() if k in allowed_scalar_keys})
    raw_stats = raw.get("stats") if isinstance(raw.get("stats"), dict) else {}
    raw_total = raw_stats.get("totalAutoRetries", 0)
    total_retries = 0
    if not isinstance(raw_total, bool):
        try:
            num_total = float(raw_total)
            if math.isfinite(num_total) and num_total >= 0:
                total_retries = int(math.floor(num_total))
        except (TypeError, ValueError):
            total_retries = 0
    base["stats"] = {
        "totalAutoRetries": total_retries,
        "lastAutoRetryAt": raw_stats.get("lastAutoRetryAt") if isinstance(raw_stats.get("lastAutoRetryAt"), str) else "",
        "lastAutoRetryConvId": (
            raw_stats.get("lastAutoRetryConvId") if isinstance(raw_stats.get("lastAutoRetryConvId"), str) else ""
        ),
    }
    base["starPrompt"] = normalize_star_prompt_state(raw.get("starPrompt"))
    base["autoUpdateState"] = normalize_auto_update_state(raw.get("autoUpdateState"))
    if (
        raw.get("version") == 1
        and raw.get("configuredByUser") is False
        and raw.get("autoRetryScope") == "goal_only"
    ):
        base["autoRetryScope"] = "smart"
    if not _is_valid_current_settings_version(raw.get("version")):
        base["boostAfterPlanApproval"] = False
    base["version"] = SETTINGS_VERSION

    if base.get("autoRetryMode") not in ("off", "count", "infinite"):
        base["autoRetryMode"] = "count"
    base["autoRetryMax"] = _clamp_retry_max(base.get("autoRetryMax"), DEFAULT_RETRY_MAX)
    if base.get("autoRetryScope") not in ("smart", "all_failures", "goal_only"):
        base["autoRetryScope"] = "smart"
    if base.get("planTier") != "paid":
        base["planTier"] = "free"
        base["boostEnabled"] = False
    else:
        base["boostEnabled"] = base.get("boostEnabled") is True
    base["boostAfterPlanApproval"] = base.get("boostAfterPlanApproval") is True
    base["prePlanReviewEnabled"] = base.get("prePlanReviewEnabled") is True
    base["freePlanReviewEnabled"] = base.get("freePlanReviewEnabled") is True
    if not isinstance(base.get("lightExecutorMode"), str) or base["lightExecutorMode"] not in VALID_LIGHT_EXECUTOR_MODES:
        base["lightExecutorMode"] = "off"
    if not isinstance(base.get("lightExecutorModel"), str) or base["lightExecutorModel"] not in VALID_LIGHT_EXECUTOR_MODELS:
        base["lightExecutorModel"] = "flash"
    base["deliveryTestGateEnabled"] = base.get("deliveryTestGateEnabled") is True
    base["deliveryTestCommand"] = sanitize_delivery_test_command(base.get("deliveryTestCommand"), strict=False)
    base["freeFallbackEnabled"] = (
        base["freeFallbackEnabled"] if isinstance(base.get("freeFallbackEnabled"), bool) else True
    )
    base["planFallbackEnabled"] = (
        base["planFallbackEnabled"] if isinstance(base.get("planFallbackEnabled"), bool) else True
    )
    base["autoUpdateCheck"] = base["autoUpdateCheck"] if isinstance(base.get("autoUpdateCheck"), bool) else True
    base["autoUpdateInstall"] = base.get("autoUpdateInstall") is True
    if not isinstance(base.get("updateSource"), str) or base["updateSource"] not in VALID_UPDATE_SOURCES:
        base["updateSource"] = "auto"
    base["configuredByUser"] = base["configuredByUser"] if isinstance(base.get("configuredByUser"), bool) else False
    base["onboardingShown"] = base["onboardingShown"] if isinstance(base.get("onboardingShown"), bool) else False
    base["updatedAt"] = base["updatedAt"] if isinstance(base.get("updatedAt"), str) else ""
    base["autoUpdateState"] = normalize_auto_update_state(base.get("autoUpdateState"))
    base["starPrompt"] = normalize_star_prompt_state(base.get("starPrompt"))
    return base


def migrate_legacy_settings_if_needed(state_dir: Path) -> bool:
    settings_path = state_dir / "settings.json"
    if not settings_path.is_file():
        return False
    try:
        with _with_settings_lock(state_dir):
            if not settings_path.is_file():
                return False
            raw = json.loads(settings_path.read_text(encoding="utf-8").lstrip("\ufeff"))
            if not isinstance(raw, dict):
                return False
            if _is_valid_current_settings_version(raw.get("version")):
                return False
            migrated = load_settings(state_dir, strict=True)
            save_json_atomic(settings_path, migrated)
            return True
    except Exception:
        return False


def format_settings_summary(settings: dict) -> str:
    mode = settings.get("autoRetryMode", "count")
    raw_scope = settings.get("autoRetryScope", "smart")
    if raw_scope == "all_failures":
        scope = "所有失败均触发"
    elif raw_scope == "goal_only":
        scope = "仅口令触发"
    else:
        scope = "智能无感触发"
    if mode == "off":
        retry_str = "不用重试（已关闭）"
    elif mode == "infinite":
        retry_str = f"一直重试直至全绿（{scope}）"
    else:
        retry_str = f"最多重试 {settings.get('autoRetryMax', DEFAULT_RETRY_MAX)} 次（{scope}）"

    tier = settings.get("planTier", "free")
    boost_on = bool(tier == "paid" and settings.get("boostEnabled"))
    if boost_on:
        tier_str = "Pro/Ultra 会员（已开启 /boost 自动接入）"
    elif tier == "paid":
        tier_str = "Pro/Ultra 会员（已关闭 /boost 自动接入）"
    else:
        tier_str = "免费版默认"
    pre_review_str = "开启（1x research）" if settings.get("prePlanReviewEnabled") is True else "关闭"
    review_str = "开启（1x research）" if settings.get("freePlanReviewEnabled") is True else "关闭"
    if settings.get("deliveryTestGateEnabled") is True:
        custom_cmd = sanitize_delivery_test_command(settings.get("deliveryTestCommand"), strict=False)
        if custom_cmd:
            cmd_ok, _, cmd_err = inspect_delivery_test_command(custom_cmd)
            gate_str = f"开启（自定义：{custom_cmd}）" if cmd_ok else f"开启（自定义命令无效，需修正：{cmd_err}）"
        else:
            gate_str = "开启（自动探测）"
    else:
        gate_str = "关闭"
    light_mode = settings.get("lightExecutorMode", "off")
    light_model = settings.get("lightExecutorModel", "flash")
    if light_mode == "auto":
        light_str = f"全自动一条龙·内置 self({light_model}, 1x)"
    elif light_mode == "plan_approved":
        light_str = f"获批后派工·内置 self({light_model}, 1x)"
    else:
        light_str = "关闭"
    raw_source = settings.get("updateSource", "auto")
    if raw_source == "official":
        update_source_str = "官方 GitHub"
    elif raw_source == "cn":
        update_source_str = "国内镜像优先"
    else:
        update_source_str = "自动（按语言）"
    return (
        f"自动重试={retry_str} | 交付门禁={gate_str} | 套餐档位={tier_str} "
        f"| 写前计划冷审={pre_review_str} | 独立盲审={review_str} | 轻执行={light_str} "
        f"| 更新源={update_source_str}"
    )


def compute_settings_revision(settings: dict) -> str:
    canonical = json.dumps(settings, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


def parse_auto_retry_arg(raw_val: str) -> tuple[str, int | None]:
    v = raw_val.strip().lower()
    if v in ("off", "0", "false", "none", "disable", "disabled", "关闭", "不重试", "不用重试"):
        return "off", None
    if v in ("infinite", "inf", "forever", "unlimited", "-1", "无限", "一直", "一直重试"):
        return "infinite", None
    try:
        n = int(v)
    except ValueError as exc:
        raise SystemExit(
            f"ERROR：无效的 --auto-retry 值 '{raw_val}'（可选：off / 0 / 1..{MAX_RETRY_MAX} / infinite）"
        ) from exc
    if n == 0:
        return "off", None
    if n < MIN_RETRY_MAX or n > MAX_RETRY_MAX:
        raise SystemExit(f"ERROR：重试次数需在 {MIN_RETRY_MAX}..{MAX_RETRY_MAX} 之间（收到：{n}）")
    return "count", n


def apply_settings_cli(
    state_dir: Path,
    auto_retry: str | None,
    retry_scope: str | None,
    plan_tier: str | None,
    boost_flag: str | None,
    pre_plan_review: str | None = None,
    free_plan_review: str | None = None,
    light_executor: str | None = None,
    light_executor_model: str | None = None,
    delivery_test_gate: str | None = None,
    delivery_test_cmd: str | None = None,
    auto_update_check: str | None = None,
    auto_update_install: str | None = None,
    update_source: str | None = None,
    boost_after_plan_approval: str | None = None,
    free_fallback: str | None = None,
    plan_fallback: str | None = None,
    reset_stats: bool = False,
) -> dict:
    with _with_settings_lock(state_dir):
        current = load_settings(state_dir, strict=True)
        prev_tier = current["planTier"]
        if auto_retry is not None:
            mode, count_val = parse_auto_retry_arg(auto_retry)
            current["autoRetryMode"] = mode
            if count_val is not None:
                current["autoRetryMax"] = count_val
        if retry_scope is not None:
            current["autoRetryScope"] = retry_scope
        if plan_tier is not None:
            current["planTier"] = plan_tier
            if plan_tier == "free":
                current["boostEnabled"] = False
            elif plan_tier == "paid" and boost_flag is None and prev_tier == "free":
                current["boostEnabled"] = True
        if boost_flag is not None:
            want_on = boost_flag == "on"
            if want_on and current["planTier"] != "paid":
                if plan_tier == "free":
                    raise SystemExit(
                        "ERROR：免费版模式（--plan-tier free）下不能开启 --boost on，以防触发权限报错。"
                    )
                current["planTier"] = "paid"
            current["boostEnabled"] = want_on
        if boost_after_plan_approval is not None:
            current["boostAfterPlanApproval"] = boost_after_plan_approval == "on"
        if pre_plan_review is not None:
            current["prePlanReviewEnabled"] = pre_plan_review == "on"
        if free_plan_review is not None:
            current["freePlanReviewEnabled"] = free_plan_review == "on"
        if light_executor is not None:
            if light_executor not in VALID_LIGHT_EXECUTOR_MODES:
                raise SystemExit(
                    f"ERROR：无效的 --light-executor 值 '{light_executor}'（可选：off / plan_approved / auto）"
                )
            current["lightExecutorMode"] = light_executor
        if light_executor_model is not None:
            if light_executor_model not in VALID_LIGHT_EXECUTOR_MODELS:
                raise SystemExit(
                    f"ERROR：无效的 --light-executor-model 值 '{light_executor_model}'（仅限内置 self 1x 原价：flash / flash_lite）"
                )
            current["lightExecutorModel"] = light_executor_model
        if delivery_test_gate is not None:
            current["deliveryTestGateEnabled"] = delivery_test_gate == "on"
        if delivery_test_cmd is not None:
            current["deliveryTestCommand"] = sanitize_delivery_test_command(delivery_test_cmd, strict=True)
        if free_fallback is not None:
            current["freeFallbackEnabled"] = free_fallback == "on"
        if plan_fallback is not None:
            current["planFallbackEnabled"] = plan_fallback == "on"
        if auto_update_check is not None:
            current["autoUpdateCheck"] = auto_update_check == "on"
        if auto_update_install is not None:
            want_install = auto_update_install == "on"
            current["autoUpdateInstall"] = want_install
            if want_install and auto_update_check is None and not current.get("autoUpdateCheck", True):
                current["autoUpdateCheck"] = True
        if update_source is not None:
            if update_source not in VALID_UPDATE_SOURCES:
                raise SystemExit(
                    f"ERROR：无效的 --update-source 值 '{update_source}'（可选：auto / official / cn）"
                )
            current["updateSource"] = update_source
        if reset_stats:
            current["stats"] = {
                "totalAutoRetries": 0,
                "lastAutoRetryAt": "",
                "lastAutoRetryConvId": "",
            }

        current["configuredByUser"] = True
        current["onboardingShown"] = True
        current["updatedAt"] = datetime.now(timezone.utc).isoformat()
        save_json_atomic(state_dir / "settings.json", current)
        return current


def load_config_json(config_path: Path) -> tuple[dict, bool]:
    if not config_path.is_file():
        return {}, False
    try:
        raw = config_path.read_text(encoding="utf-8").lstrip("\ufeff")
        data = json.loads(raw)
    except Exception as exc:
        raise SystemExit(f"ERROR：无法解析 {config_path}（为避免损坏配置已中止）：{exc}") from exc
    if not isinstance(data, dict):
        raise SystemExit(f"ERROR：{config_path} 根节点不是 JSON 对象。")
    return data, True


def get_plugin_enabled_state(config_dir: Path) -> tuple[bool, str | None]:
    config_path = config_dir / "config.json"
    if not config_path.is_file():
        return True, None
    try:
        data = json.loads(config_path.read_text(encoding="utf-8").lstrip("\ufeff"))
    except Exception as exc:
        return True, f"config.json 解析失败（{config_path}）：{exc}"
    if not isinstance(data, dict):
        return True, f"config.json 根节点不是 JSON 对象（{config_path}）"
    entry = (data.get("plugins") or {}).get(PLUGIN_NAME)
    if isinstance(entry, dict) and "enabled" in entry:
        return bool(entry["enabled"]), None
    return True, None


def validate_hooks_json(plugin_dir: Path, hooks_path: Path) -> list[str]:
    issues: list[str] = []
    if not hooks_path.is_file():
        return [f"缺少钩子配置文件：{hooks_path}"]
    try:
        data = json.loads(hooks_path.read_text(encoding="utf-8").lstrip("\ufeff"))
    except Exception as exc:
        return [f"钩子配置文件 JSON 无效（{hooks_path}）：{exc}"]
    if not isinstance(data, dict) or not data:
        return [f"钩子配置文件为空或格式无效：{hooks_path}"]

    has_post = False
    has_pre = False
    has_stop = False
    for hook_name, spec in data.items():
        if not isinstance(spec, dict) or spec.get("enabled") is False:
            continue
        pre_tool_groups = spec.get("PreToolUse")
        if pre_tool_groups is not None:
            if not isinstance(pre_tool_groups, list) or not pre_tool_groups:
                issues.append(f"PreToolUse 配置格式无效（{hook_name}）")
            else:
                for grp in pre_tool_groups:
                    if isinstance(grp, dict) and isinstance(grp.get("hooks"), list):
                        for handler in grp["hooks"]:
                            cmd = handler.get("command", "") if isinstance(handler, dict) else ""
                            if cmd:
                                _check_hook_script_exists(plugin_dir, cmd, hook_name, issues)
        post_groups = spec.get("PostToolUse")
        if isinstance(post_groups, list):
            for grp in post_groups:
                if isinstance(grp, dict) and isinstance(grp.get("hooks"), list):
                    for handler in grp["hooks"]:
                        cmd = handler.get("command", "") if isinstance(handler, dict) else ""
                        if cmd:
                            has_post = True
                            _check_hook_script_exists(plugin_dir, cmd, hook_name, issues)
        for flat_event, flag_name in (("SessionStart", "session"), ("PreInvocation", "pre"), ("Stop", "stop")):
            handlers = spec.get(flat_event)
            if isinstance(handlers, list):
                for handler in handlers:
                    if isinstance(handler, dict) and "matcher" in handler:
                        issues.append(f"{flat_event} 应为平铺 handler 数组，不应包含 matcher（{hook_name}）")
                    cmd = handler.get("command", "") if isinstance(handler, dict) else ""
                    if cmd:
                        if flag_name == "pre":
                            has_pre = True
                        elif flag_name == "stop":
                            has_stop = True
                        _check_hook_script_exists(plugin_dir, cmd, hook_name, issues)

    if not has_post:
        issues.append(f"钩子配置缺少有效的 PostToolUse 处理器：{hooks_path}")
    if not has_pre:
        issues.append(f"钩子配置缺少有效的 PreInvocation 处理器：{hooks_path}")
    if not has_stop:
        issues.append(f"钩子配置缺少有效的 Stop 处理器：{hooks_path}")
    return issues


def _load_bundle_manifest(root: Path | None = None) -> dict | None:
    candidates: list[Path] = []
    if root is not None:
        candidates.append(root / BUNDLE_MANIFEST_REL)
    source_root = Path(__file__).resolve().parents[3]
    src_candidate = source_root / BUNDLE_MANIFEST_REL
    if src_candidate not in candidates:
        candidates.append(src_candidate)
    for fp in candidates:
        if fp.is_file() and not fp.is_symlink():
            try:
                data = json.loads(fp.read_text(encoding="utf-8").lstrip("\ufeff"))
                if isinstance(data, dict):
                    return data
            except Exception:
                continue
    return None


def validate_sidecar(plugin_dir: Path) -> list[str]:
    issues: list[str] = []
    panel_dir = plugin_dir / "sidecars" / "panel"
    for req_name in ("sidecar.json", "server.mjs", "index.html"):
        fp = panel_dir / req_name
        if not fp.is_file():
            issues.append(f"缺少右侧边栏面板文件：{fp}")
    checked_sources: list[str] = []
    for entry_name in ("server.mjs", "server-runtime.mjs", "api-handler.mjs", "version-check.mjs", "version-update.mjs"):
        entry_fp = panel_dir / entry_name
        if entry_fp.is_file():
            try:
                checked_sources.append(entry_fp.read_text(encoding="utf-8", errors="replace"))
            except OSError:
                pass
    joined_src = "\n".join(checked_sources)
    for dep_name in (
        "server-runtime.mjs",
        "bundle-manifest.json",
        "api-handler.mjs",
        "host-liveness.mjs",
        "manifest-signature.mjs",
        "version-check.mjs",
        "update-archive.mjs",
        "version-update.mjs",
    ):
        if dep_name in joined_src and not (panel_dir / dep_name).is_file():
            issues.append(f"缺少右侧边栏面板文件：{panel_dir / dep_name}")
    return issues


def validate_required_files(plugin_dir: Path) -> list[str]:
    manifest_fp = plugin_dir / "plugin.json"
    if not manifest_fp.is_file():
        return [f"缺少核心运行文件：{manifest_fp}"]
    try:
        manifest_obj = json.loads(manifest_fp.read_text(encoding="utf-8").lstrip("\ufeff"))
    except Exception:
        return [f"插件清单 JSON 无效：{manifest_fp}"]
    if not isinstance(manifest_obj, dict) or "version" not in manifest_obj:
        # Synthetic minimal skeleton without version metadata
        return []

    bundle_manifest = _load_bundle_manifest(plugin_dir)
    req_list: list[str] = list(DEFAULT_REQUIRED_FILES)
    if bundle_manifest and isinstance(bundle_manifest.get("requiredFiles"), list):
        for rel in bundle_manifest["requiredFiles"]:
            if isinstance(rel, str) and _is_safe_rel_posix(rel) and rel not in req_list:
                req_list.append(rel)

    issues: list[str] = []
    for rel in req_list:
        fp = plugin_dir / rel
        try:
            if fp.is_symlink() or not fp.is_file() or fp.stat().st_size <= 0:
                issues.append(f"缺少或为空的核心运行文件：{fp}")
        except OSError:
            issues.append(f"缺少或无法读取核心运行文件：{fp}")
    return issues


def validate_bundle_sync(plugin_dir: Path) -> list[str]:
    source_root = Path(__file__).resolve().parents[3]
    if not (source_root / "plugin.json").is_file():
        return []
    if source_root.resolve() == plugin_dir.resolve():
        return []
    manifest_fp = plugin_dir / "plugin.json"
    if not manifest_fp.is_file():
        return []
    try:
        manifest_obj = json.loads(manifest_fp.read_text(encoding="utf-8").lstrip("\ufeff"))
    except Exception:
        return [f"插件清单 JSON 无效：{manifest_fp}"]
    if not isinstance(manifest_obj, dict) or "version" not in manifest_obj:
        # Synthetic minimal skeleton without version metadata
        return []

    issues: list[str] = []
    for rel_file in ("plugin.json", "hooks.json", "package.json"):
        src_fp = source_root / rel_file
        dst_fp = plugin_dir / rel_file
        if not src_fp.is_file():
            continue
        if not dst_fp.is_file():
            issues.append(f"缺少插件运行文件：{dst_fp}")
        else:
            src_txt = normalize_lf(src_fp.read_text(encoding="utf-8"))
            dst_txt = normalize_lf(dst_fp.read_text(encoding="utf-8"))
            if src_txt != dst_txt:
                if rel_file == "hooks.json" and _hooks_json_matches_rendered_install(src_txt, dst_txt, plugin_dir):
                    continue
                issues.append(f"插件运行文件与源码仓库存在漂移：{dst_fp}")

    for dir_name in ("assets", "hooks", "sidecars", "skills"):
        src_dir = source_root / dir_name
        if not src_dir.is_dir():
            continue
        for src_fp in sorted(src_dir.rglob("*")):
            if not src_fp.is_file():
                continue
            if "__pycache__" in src_fp.parts or src_fp.suffix in (".pyc", ".pyo"):
                continue
            rel = src_fp.relative_to(source_root)
            dst_fp = plugin_dir / rel
            if not dst_fp.is_file():
                issues.append(f"缺少插件运行文件：{dst_fp}")
                continue
            try:
                src_txt = normalize_lf(src_fp.read_text(encoding="utf-8"))
                dst_txt = normalize_lf(dst_fp.read_text(encoding="utf-8"))
                if src_txt != dst_txt:
                    if rel.as_posix() == "sidecars/panel/sidecar.json" and _sidecar_json_matches_except_pinned_node(
                        src_txt, dst_txt
                    ):
                        continue
                    issues.append(f"插件运行文件与源码仓库存在漂移：{dst_fp}")
            except UnicodeDecodeError:
                if src_fp.read_bytes() != dst_fp.read_bytes():
                    issues.append(f"插件运行文件与源码仓库存在漂移：{dst_fp}")
    return issues


def validate_verifier(plugin_dir: Path) -> list[str]:
    role = plugin_dir / "agents" / "cmd-verifier.md"
    if not role.exists() and not role.is_symlink():
        return []
    try:
        contents = normalize_lf(role.read_text(encoding="utf-8"))
    except (OSError, UnicodeError):
        return [f"无法读取独立复核角色：{role}"]

    # Security-invariant validation (mirrors version-update.mjs):
    # Allows safe read-only tool subsets and optional `commandExecutionPolicy: off`,
    # while rejecting duplicates, unknown keys, write/shell tools, or MCP access.
    if not contents.startswith("---\n"):
        return [f"独立复核角色的只读工具或权限配置无效：{role}"]
    header, divider, _ = contents[4:].partition("\n---\n")
    if not divider:
        return [f"独立复核角色的只读工具或权限配置无效：{role}"]

    allowed_keys = {
        "name",
        "description",
        "mainAgent",
        "subagent",
        "model",
        "inheritMcp",
        "inheritCustomizations",
        "tools",
        "commandExecutionPolicy",
    }
    allowed_models = {"inherit", "flash", "flash_lite", "pro"}
    allowed_tools = {"read_file", "view_file", "grep_search", "find_by_name", "list_dir", "send_message"}

    fields: dict[str, str] = {}
    for line in header.splitlines():
        if ": " not in line:
            return [f"独立复核角色的只读工具或权限配置无效：{role}"]
        key, val = line.split(": ", 1)
        if key not in allowed_keys or key in fields:
            return [f"独立复核角色的只读工具或权限配置无效：{role}"]
        fields[key] = val.strip()

    if (
        not fields.get("description")
        or fields.get("name") != "cmd-verifier"
        or fields.get("mainAgent") != "false"
        or fields.get("subagent") != "true"
        or fields.get("inheritMcp") != "false"
        or fields.get("inheritCustomizations") not in ("true", "false")
        or fields.get("model") not in allowed_models
    ):
        return [f"独立复核角色的只读工具或权限配置无效：{role}"]

    if "commandExecutionPolicy" in fields and fields["commandExecutionPolicy"] != "off":
        return [f"独立复核角色的只读工具或权限配置无效：{role}"]

    try:
        tools = json.loads(fields.get("tools", ""))
    except Exception:
        return [f"独立复核角色的只读工具或权限配置无效：{role}"]
    if not isinstance(tools, list) or not tools or not all(isinstance(t, str) and t in allowed_tools for t in tools):
        return [f"独立复核角色的只读工具或权限配置无效：{role}"]
    return []


HOOK_TRAILING_TARGET_RE = re.compile(
    r"\s+(SessionStart|PreToolUse|PostToolUse|PreInvocation|Stop)\s+([A-Za-z0-9_.-]+\.mjs)\s*$"
)
PINNED_HOOK_WIN_RE = re.compile(
    r'^node\s+"([^"]+)"\s+(SessionStart|PreToolUse|PostToolUse|PreInvocation|Stop)\s+([A-Za-z0-9_.-]+\.mjs)\s*$'
)
PINNED_HOOK_POSIX_RE = re.compile(
    r"^node\s+'((?:[^']|'\\'')+)'\s+(SessionStart|PreToolUse|PostToolUse|PreInvocation|Stop)\s+([A-Za-z0-9_.-]+\.mjs)\s*$"
)


def _quote_bootstrap_script_arg(installed_root: Path | str, *, platform_name: str | None = None) -> str | None:
    root_str = str(installed_root or "")
    if not root_str:
        return None
    plat = platform_name or ("win32" if os.name == "nt" else "posix")
    if plat == "win32":
        if (
            not re.match(r"^[A-Za-z]:[\\/]", root_str)
            or root_str.startswith("\\\\")
            or root_str.startswith("//")
            or re.search(r'[\x00-\x1f\r\n"%!]', root_str)
        ):
            return None
        bootstrap_path = ntpath.normpath(ntpath.join(root_str, "hooks", "bootstrap.mjs"))
        is_safe_win = bool(
            re.match(r"^[A-Za-z]:\\", bootstrap_path)
            and not bootstrap_path.startswith("\\\\")
            and not re.search(r'[\x00-\x1f\r\n"%!]', bootstrap_path)
        )
        return f'"{bootstrap_path}"' if is_safe_win else None
    if not root_str.startswith("/") or root_str.startswith("//") or re.search(r"[\x00-\x1f\r\n]", root_str):
        return None
    bootstrap_path = posixpath.normpath(posixpath.join(root_str, "hooks", "bootstrap.mjs"))
    is_safe_posix = bool(
        bootstrap_path.startswith("/")
        and not bootstrap_path.startswith("//")
        and not re.search(r"[\x00-\x1f\r\n]", bootstrap_path)
    )
    if not is_safe_posix:
        return None
    escaped = bootstrap_path.replace("'", "'\\''")
    return f"'{escaped}'"


def _render_pinned_hooks_manifest(
    hooks_bytes: bytes,
    installed_root: Path | str,
    *,
    platform_name: str | None = None,
) -> bytes:
    quoted_bootstrap = _quote_bootstrap_script_arg(installed_root, platform_name=platform_name)
    if not quoted_bootstrap or not hooks_bytes:
        return hooks_bytes
    try:
        hooks = json.loads(hooks_bytes.decode("utf-8").lstrip("\ufeff"))
    except Exception:
        return hooks_bytes
    if not isinstance(hooks, dict):
        return hooks_bytes
    spec = hooks.get("agy-cmd-router")
    if not isinstance(spec, dict):
        return hooks_bytes

    def rewrite_handler(handler: object, expected_event: str) -> bool:
        if not isinstance(handler, dict) or not isinstance(handler.get("command"), str):
            return False
        m = HOOK_TRAILING_TARGET_RE.search(handler["command"])
        if not m:
            return False
        event_name, script_file = m.group(1), m.group(2)
        if event_name != expected_event or script_file.lower() == "bootstrap.mjs" or ".." in script_file:
            return False
        handler["command"] = f"node {quoted_bootstrap} {event_name} {script_file}"
        return True

    rewritten = 0
    for flat_event in ("SessionStart", "PreInvocation", "Stop"):
        handlers = spec.get(flat_event)
        if not isinstance(handlers, list) or not handlers:
            return hooks_bytes
        for handler in handlers:
            if not rewrite_handler(handler, flat_event):
                return hooks_bytes
            rewritten += 1
    for grouped_event in ("PreToolUse", "PostToolUse"):
        groups = spec.get(grouped_event)
        if groups is None and grouped_event == "PreToolUse":
            continue
        if not isinstance(groups, list) or not groups:
            return hooks_bytes
        for grp in groups:
            if not isinstance(grp, dict) or not isinstance(grp.get("hooks"), list) or not grp["hooks"]:
                return hooks_bytes
            for handler in grp["hooks"]:
                if not rewrite_handler(handler, grouped_event):
                    return hooks_bytes
                rewritten += 1
    if rewritten == 0:
        return hooks_bytes
    return (json.dumps(hooks, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def _hooks_json_matches_rendered_install(src_txt: str, dst_txt: str, plugin_dir: Path) -> bool:
    try:
        dst_obj = json.loads(dst_txt.lstrip("\ufeff"))
    except Exception:
        return False
    if not isinstance(dst_obj, dict):
        return False
    src_bytes = src_txt.encode("utf-8")
    roots_to_try = [plugin_dir.resolve()]
    if plugin_dir not in roots_to_try:
        roots_to_try.append(plugin_dir)
    for root in roots_to_try:
        rendered = _render_pinned_hooks_manifest(src_bytes, root)
        try:
            rendered_obj = json.loads(rendered.decode("utf-8").lstrip("\ufeff"))
        except Exception:
            continue
        if rendered_obj == dst_obj:
            return True
    return False


def _append_unique_issue(issues: list[str], msg: str) -> None:
    if msg not in issues:
        issues.append(msg)


def _check_hook_script_exists(plugin_dir: Path, command: str, hook_name: str, issues: list[str]) -> None:
    checked_any = False
    resolved_root = plugin_dir.resolve()
    resolved_hooks_dir = (resolved_root / "hooks").resolve()

    pinned_win = PINNED_HOOK_WIN_RE.match(command)
    pinned_posix = PINNED_HOOK_POSIX_RE.match(command) if not pinned_win else None
    if pinned_win or pinned_posix:
        checked_any = True
        raw_boot = pinned_win.group(1) if pinned_win else pinned_posix.group(1).replace("'\\''", "'")
        target_script = pinned_win.group(3) if pinned_win else pinned_posix.group(3)
        boot_path = Path(raw_boot).resolve()
        expected_boot = (resolved_hooks_dir / "bootstrap.mjs").resolve()
        if (
            resolved_hooks_dir not in boot_path.parents
            or os.path.normcase(str(boot_path)) != os.path.normcase(str(expected_boot))
            or not boot_path.is_file()
        ):
            _append_unique_issue(issues, f"钩子 {hook_name} 引用的引导脚本不存在或越界：{boot_path}")
        target_path = (plugin_dir / "hooks" / target_script).resolve()
        if (
            target_script.lower() == "bootstrap.mjs"
            or resolved_hooks_dir not in target_path.parents
            or not target_path.is_file()
        ):
            _append_unique_issue(issues, f"钩子 {hook_name} 引用的脚本不存在：{target_path}")
        return

    for dir_seg, file_seg in re.findall(
        r"s0=/([A-Za-z0-9_.-]+)/\.source;s1=/([A-Za-z0-9_.-]+\.(?:m?js|cjs))/\.source",
        command,
    ):
        checked_any = True
        script_path = (plugin_dir / dir_seg / file_seg).resolve()
        if not script_path.is_file():
            _append_unique_issue(issues, f"钩子 {hook_name} 引用的脚本不存在：{script_path}")

    for quoted_rel in re.findall(r"\br\s*=\s*['\"](\.?/?hooks/[A-Za-z0-9_./-]+\.(?:m?js|cjs))['\"]", command):
        checked_any = True
        script_path = (plugin_dir / quoted_rel).resolve()
        if not script_path.is_file():
            _append_unique_issue(issues, f"钩子 {hook_name} 引用的脚本不存在：{script_path}")

    if not checked_any and command.startswith("node -e "):
        m = HOOK_TRAILING_TARGET_RE.search(command)
        if m:
            checked_any = True
            target_script = m.group(2)
            boot_path = (plugin_dir / "hooks" / "bootstrap.mjs").resolve()
            if resolved_hooks_dir not in boot_path.parents or not boot_path.is_file():
                _append_unique_issue(issues, f"钩子 {hook_name} 引用的脚本不存在：{boot_path}")
            target_path = (plugin_dir / "hooks" / target_script).resolve()
            if (
                target_script.lower() == "bootstrap.mjs"
                or resolved_hooks_dir not in target_path.parents
                or not target_path.is_file()
            ):
                _append_unique_issue(issues, f"钩子 {hook_name} 引用的脚本不存在：{target_path}")

    if not checked_any:
        tokens = command.split()
        for tok in tokens:
            cleaned = tok.strip("\"'")
            if cleaned.startswith("./") or cleaned.startswith(".\\"):
                script_path = (plugin_dir / cleaned).resolve()
                if not script_path.is_file():
                    _append_unique_issue(issues, f"钩子 {hook_name} 引用的脚本不存在：{script_path}")


def _make_unique_legacy_skill_backup_dir(config_dir: Path) -> Path:
    backups_root = config_dir / "backups"
    backups_root.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    candidate = backups_root / f"{PLUGIN_NAME}-legacy-skill-{ts}"
    suffix = 1
    while candidate.exists() or candidate.is_symlink():
        candidate = backups_root / f"{PLUGIN_NAME}-legacy-skill-{ts}-{suffix}"
        suffix += 1
    candidate.mkdir(parents=True, exist_ok=False)
    return candidate


def _load_standalone_receipt(receipt_path: Path) -> dict[str, str]:
    try:
        parsed = json.loads(receipt_path.read_text(encoding="utf-8").lstrip("\ufeff"))
    except (FileNotFoundError, OSError, ValueError):
        return {}
    if not isinstance(parsed, dict):
        return {}
    receipt: dict[str, str] = {}
    for rel, digest in parsed.items():
        if (
            isinstance(rel, str)
            and isinstance(digest, str)
            and _is_safe_rel_posix(rel)
            and not Path(rel).drive
            and re.fullmatch(r"[0-9a-f]{64}", digest.strip().lower())
        ):
            receipt[rel] = digest.strip().lower()
    return receipt


def migrate_legacy_duplicate_skill(config_dir: Path, plugin_dir: Path) -> dict | None:
    legacy_skill_dir = config_dir / "skills" / PLUGIN_NAME
    legacy_skill_md = legacy_skill_dir / "SKILL.md"
    plugin_skill_dir = plugin_dir / "skills" / PLUGIN_NAME
    plugin_skill_md = plugin_skill_dir / "SKILL.md"
    if not legacy_skill_md.is_file() or not plugin_skill_md.is_file():
        return None
    if legacy_skill_dir.is_symlink():
        legacy_skill_dir.unlink()
        try:
            (config_dir / STANDALONE_RECEIPT_NAME).unlink()
        except OSError:
            pass
        return {"removedDir": legacy_skill_dir, "backupDir": None, "preservedFiles": []}
    if legacy_skill_dir.resolve() == plugin_skill_dir.resolve():
        return None

    receipt_path = config_dir / STANDALONE_RECEIPT_NAME
    with _with_update_lock(legacy_skill_dir, op="migrate-legacy-skill"):
        if not legacy_skill_md.is_file():
            return None
        if legacy_skill_dir.is_symlink():
            legacy_skill_dir.unlink()
            try:
                receipt_path.unlink()
            except OSError:
                pass
            return {"removedDir": legacy_skill_dir, "backupDir": None, "preservedFiles": []}

        receipt = _load_standalone_receipt(receipt_path)
        to_preserve: list[tuple[str, str, Path]] = []

        def collect_entries(cur_dir: Path) -> None:
            for entry in sorted(cur_dir.iterdir(), key=lambda p: p.name):
                rel_posix = entry.relative_to(legacy_skill_dir).as_posix()
                if entry.is_symlink():
                    to_preserve.append(("symlink", rel_posix, entry))
                    continue
                if entry.is_dir():
                    if entry.name == "__pycache__":
                        continue
                    collect_entries(entry)
                    continue
                if entry.suffix.lower() in (".pyc", ".pyo"):
                    continue
                expected_digest = receipt.get(rel_posix)
                if expected_digest is not None:
                    try:
                        actual_digest = hashlib.sha256(entry.read_bytes()).hexdigest()
                    except OSError:
                        actual_digest = ""
                    if actual_digest == expected_digest:
                        continue
                to_preserve.append(("file", rel_posix, entry))

        collect_entries(legacy_skill_dir)

        backup_dir: Path | None = None
        preserved_files: list[str] = []
        if to_preserve:
            backup_dir = _make_unique_legacy_skill_backup_dir(config_dir)
            for kind, rel_posix, src in to_preserve:
                dst = backup_dir / rel_posix
                dst.parent.mkdir(parents=True, exist_ok=True)
                if kind == "symlink":
                    link_target = os.readlink(src)
                    try:
                        os.symlink(link_target, dst, target_is_directory=src.is_dir())
                    except OSError:
                        (dst.parent / f"{dst.name}.symlink.txt").write_text(link_target + "\n", encoding="utf-8")
                else:
                    raw_bytes = src.read_bytes()
                    dst.write_bytes(raw_bytes)
                    try:
                        shutil.copystat(src, dst)
                    except OSError:
                        pass
                    if not dst.is_file() or dst.stat().st_size != len(raw_bytes):
                        raise OSError(f"备份文件校验失败：{dst}")
                preserved_files.append(rel_posix)
            preserved_files.sort()

        shutil.rmtree(legacy_skill_dir)
        try:
            receipt_path.unlink()
        except FileNotFoundError:
            pass
        except OSError:
            pass

    return {"removedDir": legacy_skill_dir, "backupDir": backup_dir, "preservedFiles": preserved_files}


def remove_legacy_duplicate_skill(config_dir: Path, plugin_dir: Path) -> Path | None:
    migrated = migrate_legacy_duplicate_skill(config_dir, plugin_dir)
    return migrated["removedDir"] if migrated is not None else None


def set_plugin_enabled(config_dir: Path, enabled: bool) -> Path:
    config_path = config_dir / "config.json"
    data, _ = load_config_json(config_path)
    plugins = data.get("plugins")
    if not isinstance(plugins, dict):
        plugins = {}
        data["plugins"] = plugins
    entry = plugins.get(PLUGIN_NAME)
    if not isinstance(entry, dict):
        entry = {}
    entry["enabled"] = bool(enabled)
    plugins[PLUGIN_NAME] = entry
    save_json_atomic(config_path, data)
    return config_path


def _clean_pycache_dirs(root_dir: Path) -> None:
    if not root_dir.is_dir():
        return
    for cache_dir in list(root_dir.rglob("__pycache__")):
        if cache_dir.is_dir():
            shutil.rmtree(cache_dir, ignore_errors=True)


def _is_pinned_node_command(command: object) -> bool:
    if not isinstance(command, str) or not command or re.search(r"[\x00-\x1f\r\n]", command):
        return False
    is_win_node = bool(
        re.match(r"^[A-Za-z]:[\\/]", command)
        and not command.startswith("\\\\")
        and os.path.basename(command.replace("/", "\\")).lower() == "node.exe"
    )
    is_posix_node = bool(
        command.startswith("/")
        and not command.startswith("//")
        and posixpath.basename(command) == "node"
    )
    return is_win_node or is_posix_node


def _preserve_pinned_node_command(sidecar_bytes: bytes, installed_sidecar: dict | None) -> bytes:
    if not isinstance(installed_sidecar, dict):
        return sidecar_bytes
    command = installed_sidecar.get("command")
    if not _is_pinned_node_command(command):
        return sidecar_bytes
    try:
        sidecar = json.loads(sidecar_bytes.decode("utf-8").lstrip("\ufeff"))
        if isinstance(sidecar, dict):
            sidecar["command"] = command
            return (json.dumps(sidecar, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    except Exception:
        pass
    return sidecar_bytes


def _sidecar_json_matches_except_pinned_node(src_txt: str, dst_txt: str) -> bool:
    try:
        src_obj = json.loads(src_txt.lstrip("\ufeff"))
        dst_obj = json.loads(dst_txt.lstrip("\ufeff"))
    except Exception:
        return False
    if not isinstance(src_obj, dict) or not isinstance(dst_obj, dict):
        return False
    if not _is_pinned_node_command(dst_obj.get("command")):
        return False
    src_copy = dict(src_obj)
    dst_copy = dict(dst_obj)
    src_copy.pop("command", None)
    dst_copy.pop("command", None)
    return src_copy == dst_copy


def _is_preserved_local_file(rel_posix: str) -> bool:
    if rel_posix in PRESERVED_HIDDEN_FILES:
        return True
    if re.match(r"^rules/[^/]+\.local\.md$", rel_posix, re.IGNORECASE):
        return True
    return False


def _is_safe_work_dir_name(name: object) -> bool:
    return bool(
        isinstance(name, str)
        and name.startswith(UPDATE_WORK_PREFIX)
        and len(name) > len(UPDATE_WORK_PREFIX)
        and len(name) <= 96
        and "/" not in name
        and "\\" not in name
        and ".." not in name
        and re.match(r"^[A-Za-z0-9._-]+$", name)
    )


def _is_safe_rel_posix(rel: object) -> bool:
    if not isinstance(rel, str) or not rel or rel.startswith("/") or "\\" in rel or "\x00" in rel:
        return False
    parts = rel.split("/")
    return all(part and part not in (".", "..") for part in parts)


def _assert_no_intermediate_symlink(root: Path, rel_posix: str) -> None:
    cur = root
    for part in rel_posix.split("/")[:-1]:
        cur = cur / part
        if not cur.exists() and not cur.is_symlink():
            break
        if cur.is_symlink() or not cur.is_dir():
            raise UpdateTransactionError("pathConflict", f"目录路径存在符号链接或非目录冲突：{rel_posix}")


def _list_live_files(root_dir: Path, current_rel: str = "") -> list[str]:
    abs_dir = root_dir / current_rel if current_rel else root_dir
    if not abs_dir.is_dir():
        return []
    results: list[str] = []
    for entry in sorted(abs_dir.iterdir(), key=lambda p: p.name):
        rel_posix = f"{current_rel}/{entry.name}" if current_rel else entry.name
        if _is_preserved_local_file(rel_posix):
            continue
        if entry.is_dir() and not entry.is_symlink():
            results.extend(_list_live_files(root_dir, rel_posix))
        else:
            results.append(rel_posix)
    return results


def _remove_empty_dirs_recursive(dir_path: Path, root_dir: Path) -> None:
    if not dir_path.is_dir() or dir_path.is_symlink():
        return
    for entry in list(dir_path.iterdir()):
        if entry.is_dir() and not entry.is_symlink():
            _remove_empty_dirs_recursive(entry, root_dir)
    if dir_path.resolve() != root_dir.resolve():
        try:
            if not any(dir_path.iterdir()):
                dir_path.rmdir()
        except OSError:
            pass


def _parse_update_marker(raw: str) -> dict | None:
    try:
        parsed = json.loads(raw.lstrip("\ufeff"))
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    return None


def _evaluate_update_marker_state(
    raw: str,
    mtime_ms: float,
    *,
    now_ms: float | None = None,
    stale_ms: float = UPDATE_STALE_MARKER_MS,
    pid_alive_fn=None,
) -> str:
    cur_ms = time.time() * 1000.0 if now_ms is None else float(now_ms)
    alive_fn = pid_alive_fn or _is_pid_alive
    parsed = _parse_update_marker(raw)
    if parsed:
        if parsed.get("phase") == "recovery":
            return "recovery"
        if parsed.get("phase") == "committed":
            return "committed_stale"
        pid = parsed.get("pid")
        if isinstance(pid, int) and not isinstance(pid, bool):
            alive = pid == os.getpid() or alive_fn(pid)
            started_at = parsed.get("startedAt")
            expired = isinstance(started_at, (int, float)) and not isinstance(started_at, bool) and (
                cur_ms - float(started_at) > stale_ms
            )
            if alive and not expired:
                return "active"
            phase = parsed.get("phase")
            if phase == "staging":
                return "stale"
            if phase == "replacing":
                return "interrupted"
            return "stale"
    return "stale" if (cur_ms - mtime_ms > stale_ms) else "active"


def _write_update_marker(marker_path: Path, record: dict, *, exclusive: bool = False) -> None:
    serialized = json.dumps(record, ensure_ascii=False) + "\n"
    if exclusive:
        fd = os.open(str(marker_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        try:
            os.write(fd, serialized.encode("utf-8"))
        finally:
            try:
                os.close(fd)
            except OSError:
                pass
        return
    _write_text_lf_atomic(marker_path, serialized)


def _move_path(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    last_err: Exception | None = None
    for attempt in range(6):
        try:
            os.replace(str(src), str(dst))
            return
        except PermissionError as exc:
            last_err = exc
            if os.name != "nt":
                raise
            time.sleep(0.01 * (attempt + 1))
        except OSError:
            shutil.move(str(src), str(dst))
            return
    if last_err is not None:
        raise last_err


def _read_plugin_version(root: Path) -> str:
    manifest = root / "plugin.json"
    if not manifest.is_file() or manifest.is_symlink():
        return ""
    try:
        parsed = json.loads(manifest.read_text(encoding="utf-8").lstrip("\ufeff"))
        ver = parsed.get("version") if isinstance(parsed, dict) else ""
        return ver.strip().lstrip("v") if isinstance(ver, str) else ""
    except Exception:
        return ""


def _unlink_with_win_retry(file_path: Path) -> None:
    last_err: Exception | None = None
    max_attempts = 6 if os.name == "nt" else 1
    for attempt in range(max_attempts):
        try:
            file_path.unlink()
            return
        except FileNotFoundError:
            return
        except PermissionError as exc:
            last_err = exc
            if attempt + 1 >= max_attempts:
                raise
            time.sleep(0.012 * (attempt + 1))
    if last_err is not None:
        raise last_err


def _get_update_lock_path(plugin_dir: Path) -> Path:
    return plugin_dir.parent / f".{plugin_dir.name}-update.lock"


@contextmanager
def _with_update_lock(
    plugin_dir: Path,
    *,
    op: str = "recover",
    max_wait_sec: float | None = None,
    stale_sec: float = SETTINGS_LOCK_STALE_SEC,
    pid_alive_fn=None,
):
    lock_path = _get_update_lock_path(plugin_dir)
    alive_fn = pid_alive_fn or _is_pid_alive
    token = secrets.token_hex(8)
    acquired = False

    lock_path.parent.mkdir(parents=True, exist_ok=True)
    wait_sec = UPDATE_LOCK_DEFAULT_WAIT_SEC if max_wait_sec is None else float(max_wait_sec)
    deadline = time.monotonic() + max(0.0, wait_sec)
    while True:
        try:
            lock_fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                record = json.dumps({"pid": os.getpid(), "token": token, "ts": int(time.time() * 1000), "op": op}) + "\n"
                os.write(lock_fd, record.encode("utf-8"))
            except Exception:
                try:
                    os.close(lock_fd)
                except OSError:
                    pass
                lock_fd = -1
                try:
                    lock_path.unlink()
                except OSError:
                    pass
                raise
            finally:
                if lock_fd >= 0:
                    try:
                        os.close(lock_fd)
                    except OSError:
                        pass
            acquired = True
            break
        except FileExistsError:
            stale, stale_tok = _is_settings_lock_stale(
                lock_path, stale_sec, alive_fn, dead_pid_grace_sec=UPDATE_LOCK_DEAD_PID_GRACE_SEC
            )
            if stale and _try_reclaim_stale_settings_lock(
                lock_path, stale_tok, stale_sec, alive_fn, dead_pid_grace_sec=UPDATE_LOCK_DEAD_PID_GRACE_SEC
            ):
                continue
            if time.monotonic() >= deadline:
                raise UpdateTransactionError("busy", "检测到另一进程正在恢复或更新 agy-cmd 插件，请稍后再试。")
            time.sleep(0.015)
        except PermissionError:
            if os.name != "nt" or time.monotonic() >= deadline:
                raise
            time.sleep(0.015)

    try:
        yield
    finally:
        if acquired:
            try:
                cur = _read_lock_info(lock_path)
                if cur and cur.get("token") == token:
                    lock_path.unlink()
            except OSError:
                pass


def _write_recovery_marker_if_owned(marker_path: Path, expected_token: str, record: dict) -> bool:
    if not marker_path.is_file() or marker_path.is_symlink():
        return False
    try:
        raw = marker_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False
    current = _parse_update_marker(raw)
    if expected_token and (not current or current.get("token") != expected_token):
        return False
    payload = dict(record)
    payload["phase"] = "recovery"
    _write_update_marker(marker_path, payload)
    return True


def _unlink_marker_if_owned(marker_path: Path, expected_token: str) -> None:
    if not marker_path.is_file() or marker_path.is_symlink():
        return
    try:
        raw = marker_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return
    current = _parse_update_marker(raw)
    if expected_token and (not current or current.get("token") != expected_token):
        return
    _unlink_with_win_retry(marker_path)


def _assert_not_git_checkout(target_plugin_dir: Path) -> None:
    def _has_git_entry(d: Path) -> bool:
        git_entry = d / ".git"
        return git_entry.exists() or git_entry.is_symlink()

    if _has_git_entry(target_plugin_dir):
        raise UpdateTransactionError(
            "gitCheckout",
            f"检测到目标目录为 Git 检出仓库（含 .git）：{target_plugin_dir}。"
            "为防止覆盖安装删除 Git 历史或本地未跟踪工作，已中止安装；请使用 git pull 更新，或先迁移本地改动。",
        )
    if target_plugin_dir.exists():
        resolved = target_plugin_dir.resolve()
        if _has_git_entry(resolved):
            raise UpdateTransactionError(
                "gitCheckout",
                f"检测到目标目录为 Git 检出仓库（含 .git）：{resolved}。"
                "为防止覆盖安装删除 Git 历史或本地未跟踪工作，已中止安装；请使用 git pull 更新，或先迁移本地改动。",
            )
        is_standard_slot = resolved.name == PLUGIN_NAME and resolved.parent.name == "plugins"
        if not is_standard_slot:
            try:
                home_dir = Path.home().resolve()
            except RuntimeError:
                home_dir = None
            cur = resolved.parent
            while True:
                if home_dir is not None and cur == home_dir:
                    break
                if cur.parent == cur:
                    break
                if _has_git_entry(cur):
                    raise UpdateTransactionError(
                        "gitCheckout",
                        f"检测到目标路径位于 Git 仓库检出目录内（{cur}）。"
                        "为防止覆盖安装影响本地 Git 历史与工作区，已中止安装；请使用 git pull 更新或先迁移本地工作。",
                    )
                cur = cur.parent


def _rollback_from_journal(root: Path, work_dir: Path, journal: dict) -> None:
    ordered_install = journal.get("orderedInstall")
    obsolete_files = journal.get("obsoleteFiles")
    if not isinstance(ordered_install, list) or not isinstance(obsolete_files, list):
        raise UpdateTransactionError("recovery", "恢复清单格式无效。")
    if not all(_is_safe_rel_posix(rel) for rel in ordered_install) or not all(
        _is_safe_rel_posix(rel) for rel in obsolete_files
    ):
        raise UpdateTransactionError("recovery", "恢复清单包含非法路径。")

    stage_dir = work_dir / "next"
    prev_dir = work_dir / "backup" / "prev"
    obsolete_dir = work_dir / "backup" / "obsolete"
    tail_set = set(REPLACE_TAIL_FILES)
    preexisting = journal.get("preexistingPaths")
    preexisting_tail = {
        rel for rel in tail_set if isinstance(preexisting, list) and rel in preexisting
    }

    for rel in reversed(obsolete_files):
        saved = obsolete_dir / rel
        live = root / rel
        if (saved.exists() or saved.is_symlink()) and not (live.exists() or live.is_symlink()):
            _assert_no_intermediate_symlink(root, rel)
            _move_path(saved, live)

    for rel in reversed(ordered_install):
        stage_file = stage_dir / rel
        prev_file = prev_dir / rel
        live_file = root / rel
        has_stage = stage_file.exists() or stage_file.is_symlink()
        has_prev = prev_file.exists() or prev_file.is_symlink()
        has_live = live_file.exists() or live_file.is_symlink()
        if rel in preexisting_tail and not has_prev:
            # Older clients consumed the backup after restoring live, then moved it back to next/ on retry.
            if not has_live:
                if not has_stage:
                    raise UpdateTransactionError("recovery", f"恢复入口缺少原文件和备份：{rel}")
                _assert_no_intermediate_symlink(root, rel)
                _move_path(stage_file, live_file)
            continue
        if rel in tail_set and not has_stage and has_prev:
            _assert_no_intermediate_symlink(root, rel)
            live_file.parent.mkdir(parents=True, exist_ok=True)
            tmp_restore = live_file.parent / f".{live_file.name}.{os.getpid()}.{secrets.token_hex(4)}.restore.tmp"
            try:
                shutil.copy2(prev_file, tmp_restore)
                _move_path(tmp_restore, live_file)
            except Exception:
                try:
                    tmp_restore.unlink()
                except OSError:
                    pass
                raise
            # Keep the original in prev/ until the entire transaction is cleaned up.
            continue
        if not has_stage and has_live:
            _move_path(live_file, stage_file)
        if has_prev and not (live_file.exists() or live_file.is_symlink()):
            _assert_no_intermediate_symlink(root, rel)
            _move_path(prev_file, live_file)

    _remove_empty_dirs_recursive(root, root)
    prev_ver = journal.get("previousVersion")
    if not journal.get("freshInstall") and isinstance(prev_ver, str) and prev_ver:
        if _read_plugin_version(root) != prev_ver.lstrip("v"):
            raise UpdateTransactionError("recovery", "回滚后 plugin.json 版本核验失败。")


def _recover_interrupted_update_unlocked(
    plugin_dir: Path,
    *,
    reclaim_stale: bool = True,
    pid_alive_fn=None,
    now_ms: float | None = None,
) -> dict:
    marker_path = plugin_dir / UPDATE_MARKER_NAME
    if not marker_path.exists() and not marker_path.is_symlink():
        return {"status": "clean"}
    if marker_path.is_symlink() or not marker_path.is_file():
        raise UpdateTransactionError("pathConflict", f"更新标记不是普通文件：{marker_path}")

    st = marker_path.stat()
    raw = marker_path.read_text(encoding="utf-8", errors="replace")
    parsed = _parse_update_marker(raw)
    state = _evaluate_update_marker_state(raw, st.st_mtime * 1000.0, now_ms=now_ms, pid_alive_fn=pid_alive_fn)

    if state == "active":
        raise UpdateTransactionError("busy", "检测到另一进程正在更新/同步 agy-cmd 插件，请稍后再试。")

    work_dir: Path | None = None
    if parsed and _is_safe_work_dir_name(parsed.get("workDirName")):
        candidate = plugin_dir.parent / str(parsed["workDirName"])
        if candidate.is_dir() and not candidate.is_symlink():
            work_dir = candidate

    if state in ("stale", "committed_stale"):
        if not reclaim_stale:
            return {"status": state}
        if work_dir is not None:
            shutil.rmtree(work_dir, ignore_errors=True)
        _unlink_with_win_retry(marker_path)
        return {"status": "cleaned_committed" if state == "committed_stale" else "cleaned_stale"}

    journal: dict | None = None
    if work_dir is not None:
        journal_path = work_dir / UPDATE_JOURNAL_NAME
        if journal_path.is_file() and not journal_path.is_symlink():
            try:
                j_obj = json.loads(journal_path.read_text(encoding="utf-8").lstrip("\ufeff"))
                if (
                    isinstance(j_obj, dict)
                    and isinstance(j_obj.get("orderedInstall"), list)
                    and isinstance(j_obj.get("obsoleteFiles"), list)
                    and (not parsed or not parsed.get("token") or j_obj.get("token") == parsed.get("token"))
                ):
                    journal = j_obj
            except Exception:
                journal = None

    cur_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
    expected_token = str(parsed.get("token") or "") if parsed else ""
    if work_dir is None or journal is None:
        if state == "interrupted":
            rec = dict(parsed or {})
            rec.update({"schemaVersion": 2, "pid": os.getpid(), "startedAt": cur_ms, "phase": "recovery"})
            try:
                _write_recovery_marker_if_owned(marker_path, expected_token, rec)
            except OSError:
                pass
        raise UpdateTransactionError(
            "recovery",
            f"检测到中断的安装事务且缺少完整备份清单，已保持待恢复状态：{marker_path}",
        )

    try:
        _rollback_from_journal(plugin_dir, work_dir, journal)
        _unlink_with_win_retry(marker_path)
        shutil.rmtree(work_dir, ignore_errors=True)
        return {"status": "recovered", "restoredVersion": journal.get("previousVersion") or ""}
    except Exception as exc:
        rec = dict(parsed or {})
        rec.update(
            {
                "schemaVersion": 2,
                "pid": os.getpid(),
                "startedAt": cur_ms,
                "phase": "recovery",
                "workDirName": work_dir.name,
                "journalFile": UPDATE_JOURNAL_NAME,
            }
        )
        try:
            _write_recovery_marker_if_owned(marker_path, expected_token, rec)
        except OSError:
            pass
        raise UpdateTransactionError("recovery", f"中断安装恢复失败，已保留备份目录：{exc}") from exc


def recover_interrupted_update(
    plugin_dir: Path,
    *,
    reclaim_stale: bool = True,
    pid_alive_fn=None,
    now_ms: float | None = None,
    _lock_held: bool = False,
) -> dict:
    if _lock_held:
        return _recover_interrupted_update_unlocked(
            plugin_dir, reclaim_stale=reclaim_stale, pid_alive_fn=pid_alive_fn, now_ms=now_ms
        )
    with _with_update_lock(plugin_dir, op="recover", pid_alive_fn=pid_alive_fn):
        return _recover_interrupted_update_unlocked(
            plugin_dir, reclaim_stale=reclaim_stale, pid_alive_fn=pid_alive_fn, now_ms=now_ms
        )


def check_update_marker_issues(plugin_dir: Path, *, pid_alive_fn=None) -> list[str]:
    marker_path = plugin_dir / UPDATE_MARKER_NAME
    if not marker_path.exists() and not marker_path.is_symlink():
        return []
    if marker_path.is_symlink() or not marker_path.is_file():
        return [f"更新标记文件异常：{marker_path}"]
    try:
        st = marker_path.stat()
        raw = marker_path.read_text(encoding="utf-8", errors="replace")
        state = _evaluate_update_marker_state(raw, st.st_mtime * 1000.0, pid_alive_fn=pid_alive_fn)
    except OSError as exc:
        return [f"无法读取更新标记文件：{marker_path}（{exc}）"]
    if state == "active":
        return [f"插件正在更新中，暂不建议修改或重载：{marker_path}"]
    if state in ("interrupted", "recovery"):
        return [f"检测到未完成或待恢复的插件更新标记（可运行 --install 自动恢复）：{marker_path}"]
    return []


def sync_plugin_bundle_if_needed(
    target_plugin_dir: Path,
    *,
    _fail_after_moves: int | None = None,
    _after_commit_hook=None,
    recovery_info: dict | None = None,
) -> bool:
    """Atomically sync runtime files from a source checkout into target_plugin_dir using the shared update journal."""
    source_root = Path(__file__).resolve().parents[3]
    same_dir = source_root.resolve() == target_plugin_dir.resolve()
    marker_path = target_plugin_dir / UPDATE_MARKER_NAME
    has_marker = marker_path.exists() or marker_path.is_symlink()

    if same_dir:
        # In-place recovery: ALWAYS inspect and recover any unfinished update transaction before returning.
        if has_marker:
            rec = recover_interrupted_update(target_plugin_dir, reclaim_stale=True)
            if isinstance(recovery_info, dict):
                recovery_info.update(rec)
            if marker_path.exists() or marker_path.is_symlink():
                raise UpdateTransactionError("recovery", f"恢复后更新标记仍未清除：{marker_path}")
        if not (source_root / "plugin.json").is_file():
            return False
        # In-place migration (e.g. re-running --install after a <= v2.14.8 self-update that wrote Mode B hooks.json):
        # render pinned Mode A hooks.json atomically for installed non-Git plugin directories.
        is_git = False
        try:
            _assert_not_git_checkout(target_plugin_dir)
        except UpdateTransactionError:
            is_git = True
        hooks_fp = target_plugin_dir / "hooks.json"
        boot_fp = target_plugin_dir / "hooks" / "bootstrap.mjs"
        if (
            not is_git
            and hooks_fp.is_file()
            and not hooks_fp.is_symlink()
            and boot_fp.is_file()
            and not boot_fp.is_symlink()
        ):
            with _with_update_lock(target_plugin_dir, op="update"):
                if not marker_path.exists() and not marker_path.is_symlink():
                    current_bytes = hooks_fp.read_bytes()
                    rendered_bytes = _render_pinned_hooks_manifest(current_bytes, target_plugin_dir.resolve())
                    if rendered_bytes != current_bytes:
                        tmp_fp = target_plugin_dir / f".hooks.json.{os.getpid()}.{secrets.token_hex(4)}.tmp"
                        try:
                            tmp_fp.write_bytes(rendered_bytes)
                            os.replace(tmp_fp, hooks_fp)
                        finally:
                            if tmp_fp.exists():
                                tmp_fp.unlink(missing_ok=True)
        return True

    if not (source_root / "plugin.json").is_file():
        if has_marker:
            rec = recover_interrupted_update(target_plugin_dir, reclaim_stale=True)
            if isinstance(recovery_info, dict):
                recovery_info.update(rec)
            if marker_path.exists() or marker_path.is_symlink():
                raise UpdateTransactionError("recovery", f"恢复后更新标记仍未清除：{marker_path}")
        return False

    # Protect Git source checkouts and local untracked work BEFORE creating temp dirs, markers, or moving any files.
    _assert_not_git_checkout(target_plugin_dir)

    target_plugin_dir.parent.mkdir(parents=True, exist_ok=True)
    if target_plugin_dir.exists() and has_marker:
        rec = recover_interrupted_update(target_plugin_dir, reclaim_stale=True)
        if isinstance(recovery_info, dict):
            recovery_info.update(rec)

    installed_sidecar: dict | None = None
    installed_sidecar_path = target_plugin_dir / "sidecars" / "panel" / "sidecar.json"
    if installed_sidecar_path.is_file() and not installed_sidecar_path.is_symlink():
        try:
            parsed_sc = json.loads(installed_sidecar_path.read_text(encoding="utf-8").lstrip("\ufeff"))
            if isinstance(parsed_sc, dict):
                installed_sidecar = parsed_sc
        except Exception:
            installed_sidecar = None

    previous_version = _read_plugin_version(target_plugin_dir)
    target_version = _read_plugin_version(source_root)
    fresh_install = not (target_plugin_dir / "plugin.json").is_file()

    work_dir = Path(tempfile.mkdtemp(prefix=UPDATE_WORK_PREFIX, dir=str(target_plugin_dir.parent)))
    stage_dir = work_dir / "next"
    backup_dir = work_dir / "backup"
    stage_dir.mkdir(parents=True, exist_ok=True)
    backup_dir.mkdir(parents=True, exist_ok=True)
    keep_work_dir = False

    resolved_target_root = target_plugin_dir.resolve()
    selected_rel_paths: list[str] = []
    try:
        for item_name in BUNDLE_ROOT_FILES:
            src_file = source_root / item_name
            if src_file.is_file():
                dst_file = stage_dir / item_name
                dst_file.parent.mkdir(parents=True, exist_ok=True)
                if item_name == "hooks.json":
                    data = _render_pinned_hooks_manifest(src_file.read_bytes(), resolved_target_root)
                    dst_file.write_bytes(data)
                else:
                    shutil.copy2(src_file, dst_file)
                selected_rel_paths.append(item_name)

        for dir_name in BUNDLE_DIRS:
            src_dir = source_root / dir_name
            if not src_dir.is_dir():
                continue
            for src_fp in sorted(src_dir.rglob("*")):
                if not src_fp.is_file() or src_fp.is_symlink():
                    continue
                if "__pycache__" in src_fp.parts or src_fp.suffix.lower() in (".pyc", ".pyo"):
                    continue
                rel_posix = src_fp.relative_to(source_root).as_posix()
                dst_fp = stage_dir / rel_posix
                dst_fp.parent.mkdir(parents=True, exist_ok=True)
                if rel_posix == "sidecars/panel/sidecar.json":
                    data = _preserve_pinned_node_command(src_fp.read_bytes(), installed_sidecar)
                    dst_fp.write_bytes(data)
                elif rel_posix == "rules/AGENTS.md":
                    with open(dst_fp, "w", encoding="utf-8", newline="\n") as fh:
                        fh.write(RULE_BODY)
                else:
                    shutil.copy2(src_fp, dst_fp)
                selected_rel_paths.append(rel_posix)

        target_plugin_dir.mkdir(parents=True, exist_ok=True)
        token = secrets.token_hex(8)
        base_marker = {
            "schemaVersion": 2,
            "pid": os.getpid(),
            "token": token,
            "source": "python-cli",
            "startedAt": int(time.time() * 1000),
            "previousVersion": previous_version,
            "targetVersion": target_version,
            "workDirName": work_dir.name,
            "journalFile": UPDATE_JOURNAL_NAME,
        }
        with _with_update_lock(target_plugin_dir, op="update"):
            if marker_path.exists() or marker_path.is_symlink():
                recover_interrupted_update(target_plugin_dir, reclaim_stale=True, _lock_held=True)
            try:
                _write_update_marker(marker_path, {**base_marker, "phase": "staging"}, exclusive=True)
            except FileExistsError as exc:
                raise UpdateTransactionError("busy", "检测到另一进程正在更新 agy-cmd 插件，请稍后再试。") from exc

        replacing_started = False
        committed = False
        journal: dict | None = None
        try:
            case_insensitive = os.name == "nt" or sys.platform == "darwin"
            norm_key = (lambda p: p.lower()) if case_insensitive else (lambda p: p)
            selected_keys = {norm_key(rel) for rel in selected_rel_paths}
            live_files = _list_live_files(target_plugin_dir)
            obsolete_files = [rel for rel in live_files if norm_key(rel) not in selected_keys]

            for rel in selected_rel_paths:
                _assert_no_intermediate_symlink(target_plugin_dir, rel)

            tail_set = set(REPLACE_TAIL_FILES)
            selected_set = set(selected_rel_paths)
            tail_ordered = [rel for rel in REPLACE_TAIL_FILES if rel in selected_set]
            ordered_install = [rel for rel in selected_rel_paths if rel not in tail_set] + tail_ordered
            preexisting_paths: list[str] = []
            for rel in ordered_install:
                live = target_plugin_dir / rel
                if live.exists() or live.is_symlink():
                    if live.is_dir() and not live.is_symlink():
                        raise UpdateTransactionError("pathConflict", f"目标文件位置已被目录占用：{rel}")
                    preexisting_paths.append(rel)

            journal = {
                "schemaVersion": 2,
                "token": token,
                "source": "python-cli",
                "previousVersion": previous_version,
                "targetVersion": target_version,
                "freshInstall": fresh_install,
                "orderedInstall": ordered_install,
                "preexistingPaths": preexisting_paths,
                "obsoleteFiles": obsolete_files,
            }
            _write_text_lf_atomic(work_dir / UPDATE_JOURNAL_NAME, json.dumps(journal, indent=2, ensure_ascii=False) + "\n")
            _write_update_marker(marker_path, {**base_marker, "phase": "replacing"})
            replacing_started = True

            moves_done = 0
            for rel in ordered_install:
                incoming = stage_dir / rel
                live = target_plugin_dir / rel
                if live.exists() or live.is_symlink():
                    if live.is_dir() and not live.is_symlink():
                        raise UpdateTransactionError("pathConflict", f"目标文件位置已被目录占用：{rel}")
                    saved = backup_dir / "prev" / rel
                    if rel in tail_set:
                        saved.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(live, saved)
                    else:
                        _move_path(live, saved)
                        moves_done += 1
                        if _fail_after_moves is not None and moves_done >= _fail_after_moves:
                            raise RuntimeError("Injected move failure for recovery testing")
                _move_path(incoming, live)
                moves_done += 1
                if _fail_after_moves is not None and moves_done >= _fail_after_moves:
                    raise RuntimeError("Injected move failure for recovery testing")

            for rel in obsolete_files:
                live = target_plugin_dir / rel
                if (live.exists() or live.is_symlink()) and not (live.is_dir() and not live.is_symlink()):
                    _move_path(live, backup_dir / "obsolete" / rel)
                    moves_done += 1
                    if _fail_after_moves is not None and moves_done >= _fail_after_moves:
                        raise RuntimeError("Injected move failure for recovery testing")

            _remove_empty_dirs_recursive(target_plugin_dir, target_plugin_dir)
            _clean_pycache_dirs(target_plugin_dir)
            _write_update_marker(marker_path, {**base_marker, "phase": "committed"})
            committed = True
            if callable(_after_commit_hook):
                _after_commit_hook()
            try:
                with _with_update_lock(target_plugin_dir, op="cleanup"):
                    _unlink_marker_if_owned(marker_path, token)
            except OSError as exc:
                raise UpdateTransactionError("locked", f"更新已提交，但清理更新标记失败：{marker_path}（{exc}）") from exc
            return True
        except Exception as exc:
            if committed:
                raise
            try:
                if replacing_started and journal is not None:
                    _rollback_from_journal(target_plugin_dir, work_dir, journal)
                with _with_update_lock(target_plugin_dir, op="cleanup"):
                    _unlink_marker_if_owned(marker_path, token)
            except Exception as rb_exc:
                keep_work_dir = True
                try:
                    with _with_update_lock(target_plugin_dir, op="cleanup"):
                        _write_recovery_marker_if_owned(
                            marker_path,
                            token,
                            {**base_marker, "startedAt": int(time.time() * 1000), "phase": "recovery"},
                        )
                except (OSError, UpdateTransactionError):
                    pass
                raise UpdateTransactionError(
                    "recovery", f"安装失败且自动回滚失败，已保留备份目录 {work_dir}：{rb_exc}"
                ) from exc
            raise
    finally:
        if not keep_work_dir:
            shutil.rmtree(work_dir, ignore_errors=True)


def _iter_skill_files(skill_root: Path) -> list[Path]:
    if not skill_root.is_dir():
        return []
    files: list[Path] = []
    for fp in sorted(skill_root.rglob("*")):
        if not fp.is_file() or fp.is_symlink():
            continue
        if "__pycache__" in fp.parts or fp.suffix.lower() in (".pyc", ".pyo"):
            continue
        files.append(fp)
    return files


def sync_skill_if_needed(config_dir: Path) -> str | None:
    skill_source = Path(__file__).resolve().parent.parent
    target_skill_dir = config_dir / "skills" / PLUGIN_NAME
    if skill_source.resolve() == target_skill_dir.resolve():
        return None
    if not (skill_source / "SKILL.md").is_file():
        return None
    if target_skill_dir.is_symlink():
        raise UpdateTransactionError("pathConflict", f"独立 Skill 目录是符号链接，拒绝覆盖：{target_skill_dir}")
    if (target_skill_dir / ".git").exists() or (target_skill_dir / ".git").is_symlink():
        raise UpdateTransactionError("gitCheckout", f"独立 Skill 目录位于 Git 仓库中，拒绝覆盖：{target_skill_dir}")

    receipt = config_dir / STANDALONE_RECEIPT_NAME
    with _with_update_lock(target_skill_dir, op="standalone"):
        try:
            previous = json.loads(receipt.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            previous = {}
        if not isinstance(previous, dict):
            previous = {}
        installed: dict[str, str] = {}
        for src_fp in _iter_skill_files(skill_source):
            rel_posix = src_fp.relative_to(skill_source).as_posix()
            _assert_no_intermediate_symlink(target_skill_dir, rel_posix)
            dst_fp = target_skill_dir / rel_posix
            dst_fp.parent.mkdir(parents=True, exist_ok=True)
            try:
                text = normalize_lf(src_fp.read_text(encoding="utf-8"))
                _write_text_lf_atomic(dst_fp, text)
            except UnicodeDecodeError:
                if dst_fp.is_symlink():
                    raise UpdateTransactionError("pathConflict", f"独立 Skill 文件是符号链接，拒绝覆盖：{dst_fp}")
                shutil.copy2(src_fp, dst_fp)
            installed[rel_posix] = hashlib.sha256(dst_fp.read_bytes()).hexdigest()

        # Remove retired files only when the last install recorded these exact bytes.
        for rel, digest in previous.items():
            if rel in installed or not _is_safe_rel_posix(rel) or Path(rel).drive or rel == ".gitignore":
                continue
            obsolete = target_skill_dir / rel
            if not obsolete.is_file() or obsolete.is_symlink():
                continue
            # samefile also handles case-only renames on case-insensitive volumes.
            case_variants = (current for current in installed if current.casefold() == rel.casefold())
            if any(obsolete.samefile(target_skill_dir / current) for current in case_variants):
                continue
            _assert_no_intermediate_symlink(target_skill_dir, rel)
            if hashlib.sha256(obsolete.read_bytes()).hexdigest() == digest:
                obsolete.unlink()
        save_json_atomic(receipt, installed)
    return str(target_skill_dir)


def validate_standalone_skill(config_dir: Path) -> list[str]:
    issues: list[str] = []
    skill_source = Path(__file__).resolve().parent.parent
    target_skill_dir = config_dir / "skills" / PLUGIN_NAME
    if not target_skill_dir.is_dir():
        return [f"缺少独立 Skill 目录：{target_skill_dir}"]

    if skill_source.resolve() != target_skill_dir.resolve() and (skill_source / "SKILL.md").is_file():
        for src_fp in _iter_skill_files(skill_source):
            rel = src_fp.relative_to(skill_source)
            dst_fp = target_skill_dir / rel
            if not dst_fp.is_file() or dst_fp.is_symlink():
                issues.append(f"缺少独立 Skill 文件：{dst_fp}")
                continue
            try:
                src_txt = normalize_lf(src_fp.read_text(encoding="utf-8").lstrip("\ufeff"))
                dst_txt = normalize_lf(dst_fp.read_text(encoding="utf-8").lstrip("\ufeff"))
                if src_txt != dst_txt:
                    issues.append(f"独立 Skill 文件与当前版本存在漂移：{dst_fp}")
            except UnicodeDecodeError:
                if src_fp.read_bytes() != dst_fp.read_bytes():
                    issues.append(f"独立 Skill 文件与当前版本存在漂移：{dst_fp}")
        return issues

    bundle_manifest = _load_bundle_manifest()
    req_skill_files = list(DEFAULT_STANDALONE_SKILL_FILES)
    if bundle_manifest and isinstance(bundle_manifest.get("standaloneSkillFiles"), list):
        for rel in bundle_manifest["standaloneSkillFiles"]:
            if isinstance(rel, str) and _is_safe_rel_posix(rel) and rel not in req_skill_files:
                req_skill_files.append(rel)
    for rel in req_skill_files:
        fp = target_skill_dir / rel
        try:
            if fp.is_symlink() or not fp.is_file() or fp.stat().st_size <= 0:
                issues.append(f"缺少或为空的独立 Skill 文件：{fp}")
        except OSError:
            issues.append(f"缺少或无法读取独立 Skill 文件：{fp}")
    return issues


def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    _ensure_supported_python_version()
    parser = argparse.ArgumentParser(
        description="管理 Antigravity agy-cmd 插件、自动续跑次数与套餐档位设置"
    )
    group = parser.add_mutually_exclusive_group(required=False)
    group.add_argument("--install", action="store_true", help="启用并同步 agy-cmd 自动路由规则")
    group.add_argument("--remove", action="store_true", help="停用插件或移除独立自动路由规则")
    group.add_argument("--status", action="store_true", help="查看当前插件、面板、钩子与重试配置状态")
    group.add_argument(
        "--tier",
        action="store_true",
        help="极速只读查询当前账号套餐档位、Boost 开关与配置修订号（跳过安装完整性扫盘）",
    )
    group.add_argument("--sync-check", action="store_true", help="校验磁盘规则、钩子与面板完整性且无漂移")

    parser.add_argument(
        "--auto-retry",
        default=None,
        help="设置自动重试档位：off (或 0) / 1..50 / infinite",
    )
    parser.add_argument(
        "--retry-scope",
        choices=["smart", "all_failures", "goal_only"],
        default=None,
        help="设置自动重试触发范围：smart（默认，智能无感触发）、all_failures（所有失败均触发）或 goal_only（仅口令触发）",
    )
    parser.add_argument(
        "--plan-tier",
        choices=["free", "paid"],
        default=None,
        help="设置账号档位：free（默认防报错）或 paid（Pro/Ultra 会员）",
    )
    parser.add_argument(
        "--boost",
        choices=["on", "off"],
        default=None,
        help="开启或关闭疑难任务与连续失败时的 Boost 自动派工（开启时自动切至 paid 档位）",
    )
    parser.add_argument(
        "--boost-after-plan-approval",
        choices=["on", "off"],
        default=None,
        help="开启或关闭计划获批后自动单次调度 Boost 子智能体（默认关闭，仅 paid+Boost 生效）",
    )
    parser.add_argument(
        "--pre-plan-review",
        choices=["on", "off"],
        default=None,
        help="开启或关闭全套餐写码前计划冷审（默认关闭，审批或派发轻执行前最多 1 轮内置只读 1x research）",
    )
    parser.add_argument(
        "--free-plan-review",
        choices=["on", "off"],
        help="开启或关闭全套餐计划或轻执行完工后的单次独立盲审（内置只读 1x research）",
    )
    parser.add_argument(
        "--light-executor",
        choices=list(VALID_LIGHT_EXECUTOR_MODES),
        default=None,
        help="设置「强规划 · 轻执行」三档：off（关闭）/ plan_approved（计划获批后派内置 self）/ auto（定完方案直接派内置 self）",
    )
    parser.add_argument(
        "--light-executor-model",
        choices=list(VALID_LIGHT_EXECUTOR_MODELS),
        default=None,
        help="设置轻执行内置 self 子智能体模型档位（仅限 1x 原价档：flash 默认 / flash_lite）",
    )
    parser.add_argument(
        "--delivery-test-gate",
        choices=["on", "off"],
        default=None,
        help="开启或关闭交付前强制测试门禁（改后必测，全绿交付；无现成测试时保守放行并说明缺测）",
    )
    parser.add_argument(
        "--delivery-test-cmd",
        default=None,
        help="设置交付测试门禁的自定义验证命令（支持 && 组合；传空字符串清空并回退自动探测）",
    )
    parser.add_argument(
        "--free-fallback",
        choices=["on", "off"],
        default=None,
        help="开启或关闭免费版/关闭 Boost 时的卡壳只读换视角排查（默认开启）",
    )
    parser.add_argument(
        "--plan-fallback",
        choices=["on", "off"],
        default=None,
        help="开启或关闭只读 Plan Mode 拒写方案时的正文审批兜底与 exit_plan_mode 拦截（默认开启）",
    )
    parser.add_argument(
        "--auto-update-check",
        choices=["on", "off"],
        default=None,
        help="开启或关闭右侧边栏启动时自动检查 GitHub Releases 新版本（默认开启）",
    )
    parser.add_argument(
        "--auto-update-install",
        choices=["on", "off"],
        default=None,
        help="开启或关闭发现同主版本且通过 Ed25519 + SHA-256 校验的新版本时静默自动更新（默认关闭）",
    )
    parser.add_argument(
        "--update-source",
        choices=list(VALID_UPDATE_SOURCES),
        default=None,
        help="设置自更新下载源：auto（默认，按语言自动）/ official（仅 GitHub 官方）/ cn（国内加速镜像优先，均强制 Ed25519 + SHA-256 验签）",
    )
    parser.add_argument(
        "--reset-stats",
        action="store_true",
        help="清空累计自动重试统计（不修改账号档位、Boost 或 Star 提醒状态）",
    )
    parser.add_argument(
        "--standalone",
        action="store_true",
        help="强制使用独立规则模式（~/.gemini/config/rules/agy-auto-router.md）",
    )
    parser.add_argument(
        "--config-dir",
        default=None,
        help="可选：指定自定义配置根目录（默认依次读取 ANTIGRAVITY_CONFIG_DIR / GEMINI_CONFIG_DIR / ANTIGRAVITY_GEMINI_DIR / GEMINI_HOME / ~/.gemini/config）",
    )
    parser.add_argument(
        "--state-dir",
        default=None,
        help="可选：指定自定义插件状态目录（默认使用 PLUGIN_DATA）",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="以纯 JSON 格式输出 --tier、--status 或 --sync-check 结果（不包含文本提示）",
    )
    args = parser.parse_args(argv)

    has_settings_mutation = bool(args.reset_stats) or any(
        x is not None
        for x in (
            args.auto_retry,
            args.retry_scope,
            args.plan_tier,
            args.boost,
            args.boost_after_plan_approval,
            args.pre_plan_review,
            args.free_plan_review,
            args.light_executor,
            args.light_executor_model,
            args.delivery_test_gate,
            args.delivery_test_cmd,
            args.free_fallback,
            args.plan_fallback,
            args.auto_update_check,
            args.auto_update_install,
            args.update_source,
        )
    )
    has_lifecycle_action = any((args.install, args.remove, args.status, args.sync_check, args.tier))
    if not has_settings_mutation and not has_lifecycle_action:
        parser.error("请至少指定一项操作（如 --tier / --status / --install / --auto-retry / --plan-tier / --boost / --reset-stats）")

    config_dir = resolve_config_dir(args.config_dir)
    state_dir = resolve_state_dir(args.state_dir)
    plugin_dir = config_dir / "plugins" / PLUGIN_NAME
    plugin_manifest = plugin_dir / "plugin.json"
    plugin_rule_path = plugin_dir / "rules" / "AGENTS.md"
    plugin_hooks_path = plugin_dir / "hooks.json"
    standalone_rule_path = config_dir / "rules" / RULE_FILENAME
    legacy_skill_path = config_dir / "skills" / PLUGIN_NAME / "SKILL.md"
    has_plugin = plugin_manifest.is_file()

    if has_settings_mutation:
        try:
            updated = apply_settings_cli(
                state_dir,
                auto_retry=args.auto_retry,
                retry_scope=args.retry_scope,
                plan_tier=args.plan_tier,
                boost_flag=args.boost,
                pre_plan_review=args.pre_plan_review,
                free_plan_review=args.free_plan_review,
                light_executor=args.light_executor,
                light_executor_model=args.light_executor_model,
                delivery_test_gate=args.delivery_test_gate,
                delivery_test_cmd=args.delivery_test_cmd,
                auto_update_check=args.auto_update_check,
                auto_update_install=args.auto_update_install,
                update_source=args.update_source,
                boost_after_plan_approval=args.boost_after_plan_approval,
                free_fallback=args.free_fallback,
                plan_fallback=args.plan_fallback,
                reset_stats=bool(args.reset_stats),
            )
        except SettingsLockTimeoutError as exc:
            if args.json:
                print(
                    json.dumps(
                        {
                            "ok": False,
                            "code": exc.code,
                            "retryable": True,
                            "error": str(exc),
                        },
                        ensure_ascii=False,
                    )
                )
            else:
                print(f"ERROR：{exc}", file=sys.stderr)
            return 3
        except SettingsCorruptError as exc:
            if args.json:
                print(
                    json.dumps(
                        {
                            "ok": False,
                            "code": exc.code,
                            "retryable": False,
                            "error": str(exc),
                        },
                        ensure_ascii=False,
                    )
                )
            else:
                print(f"ERROR：{exc}", file=sys.stderr)
            return 2
        if not args.json:
            print(f"已更新 agy-cmd 运行设置（{state_dir / 'settings.json'}）：")
            print(f"  {format_settings_summary(updated)}")
        if not has_lifecycle_action:
            if args.json:
                print(json.dumps({"ok": True, "settings": updated}, ensure_ascii=False))
            return 0

    if args.tier:
        settings = load_settings(state_dir)
        use_plugin = has_plugin and not args.standalone
        mode = "plugin" if use_plugin else ("standalone" if standalone_rule_path.is_file() else None)
        payload = {
            "ok": True,
            "mode": mode,
            "planTier": settings["planTier"],
            "boostEnabled": bool(settings["planTier"] == "paid" and settings["boostEnabled"]),
            "configRev": compute_settings_revision(settings),
        }
        if args.json:
            print(json.dumps(payload, ensure_ascii=False))
            return 0
        boost_label = "开启" if payload["boostEnabled"] else "关闭"
        print(
            f"套餐档位：{payload['planTier']} | Boost 自动接入：{boost_label} | 配置修订号：{payload['configRev']}"
        )
        return 0

    if args.status:
        settings = load_settings(state_dir)
        if has_plugin and not args.standalone:
            enabled, cfg_warning = get_plugin_enabled_state(config_dir)
            rule_ok = plugin_rule_path.is_file() and normalize_lf(
                plugin_rule_path.read_text(encoding="utf-8").lstrip("\ufeff")
            ) == normalize_lf(RULE_BODY)
            hook_issues = validate_hooks_json(plugin_dir, plugin_hooks_path)
            sidecar_issues = validate_sidecar(plugin_dir)
            drift_issues = (
                check_update_marker_issues(plugin_dir)
                + validate_verifier(plugin_dir)
                + validate_required_files(plugin_dir)
                + validate_bundle_sync(plugin_dir)
            )
            warnings = list(hook_issues) + list(sidecar_issues) + list(drift_issues)
            if cfg_warning:
                warnings.insert(0, cfg_warning)
            if standalone_rule_path.is_file():
                warnings.append(f"检测到旧版独立规则，可能造成重复注入：{standalone_rule_path}")
            if legacy_skill_path.is_file():
                warnings.append(f"检测到旧版独立 Skill，可能造成重复加载：{legacy_skill_path.parent}")
            healthy = bool(enabled and rule_ok and not warnings)
            if args.json:
                print(
                    json.dumps(
                        {
                            "ok": healthy,
                            "installed": True,
                            "mode": "plugin",
                            "enabled": enabled,
                            "ruleSynced": rule_ok,
                            "pluginDir": str(plugin_dir),
                            "issues": warnings,
                            "settings": settings,
                        },
                        ensure_ascii=False,
                    )
                )
                return 0
            print(f"模式：正式插件（{plugin_dir}）")
            print(f"插件状态：{'已启用' if enabled else '已停用'}")
            if cfg_warning:
                print(f"警告：{cfg_warning}")
            print(
                f"插件规则：{'已同步' if rule_ok else ('存在漂移' if plugin_rule_path.is_file() else '缺失')}（{plugin_rule_path}）"
            )
            print(f"生命周期钩子：{'已配置' if not hook_issues else '异常/缺失'}（{plugin_hooks_path}）")
            print(
                f"右侧边栏面板：{'已就绪 (sidecar://agy-cmd/panel/)' if not sidecar_issues else '缺失文件'}"
            )
            print(f"当前策略：{format_settings_summary(settings)}")
            if not settings.get("configuredByUser"):
                print(POST_INSTALL_REMINDER)
            for issue in [*hook_issues, *sidecar_issues, *drift_issues]:
                print(f"警告：{issue}")
            if standalone_rule_path.is_file():
                print(f"警告：检测到旧版独立规则，可能造成重复注入：{standalone_rule_path}")
            if legacy_skill_path.is_file():
                print(f"警告：检测到旧版独立 Skill，可能造成重复加载：{legacy_skill_path.parent}")
            if healthy:
                print_star_followup_hint(mode="status")
            return 0
        if standalone_rule_path.is_file():
            synced = normalize_lf(standalone_rule_path.read_text(encoding="utf-8").lstrip("\ufeff")) == normalize_lf(
                RULE_CONTENT
            )
            skill_issues = validate_standalone_skill(config_dir)
            standalone_issues = ([] if synced else [f"独立规则存在漂移：{standalone_rule_path}"]) + skill_issues
            standalone_ok = synced and not skill_issues
            if args.json:
                print(
                    json.dumps(
                        {
                            "ok": standalone_ok,
                            "installed": True,
                            "mode": "standalone",
                            "enabled": True,
                            "ruleSynced": synced,
                            "rulePath": str(standalone_rule_path),
                            "issues": standalone_issues,
                        },
                        ensure_ascii=False,
                    )
                )
                return 0
            print(
                f"模式：独立规则 | 状态：已启用（{'已同步' if standalone_ok else '存在漂移或缺失'}，{standalone_rule_path}）"
            )
            for issue in standalone_issues:
                print(f"警告：{issue}")
            if standalone_ok:
                print_star_followup_hint(mode="status")
            return 0
        if args.json:
            print(
                json.dumps(
                    {
                        "ok": False,
                        "installed": False,
                        "mode": None,
                        "enabled": False,
                        "issues": [f"未检测到插件 {plugin_dir} 或独立规则 {standalone_rule_path}"],
                    },
                    ensure_ascii=False,
                )
            )
            return 0
        print(f"状态：未启用（未检测到插件 {plugin_dir} 或独立规则 {standalone_rule_path}）")
        return 0

    if args.sync_check:
        if has_plugin and not args.standalone:
            issues: list[str] = []
            if not plugin_rule_path.is_file():
                issues.append(f"缺少插件规则文件：{plugin_rule_path}")
            else:
                disk = normalize_lf(plugin_rule_path.read_text(encoding="utf-8").lstrip("\ufeff"))
                if disk != normalize_lf(RULE_BODY):
                    issues.append(f"插件规则与脚本 RULE_BODY 存在漂移：{plugin_rule_path}")
            if standalone_rule_path.is_file():
                issues.append(f"存在重复的旧版独立规则：{standalone_rule_path}")
            if legacy_skill_path.is_file():
                issues.append(f"存在重复的旧版独立 Skill：{legacy_skill_path.parent}")
            issues.extend(check_update_marker_issues(plugin_dir))
            issues.extend(validate_hooks_json(plugin_dir, plugin_hooks_path))
            issues.extend(validate_sidecar(plugin_dir))
            issues.extend(validate_verifier(plugin_dir))
            issues.extend(validate_required_files(plugin_dir))
            issues.extend(validate_bundle_sync(plugin_dir))
            if args.json:
                print(
                    json.dumps(
                        {
                            "ok": len(issues) == 0,
                            "installed": True,
                            "mode": "plugin",
                            "pluginDir": str(plugin_dir),
                            "issues": issues,
                        },
                        ensure_ascii=False,
                    )
                )
                return 2 if issues else 0
            if issues:
                for item in issues:
                    print(f"FAIL：{item}")
                return 2
            print(f"OK：插件规则、钩子与右侧面板均已零漂移同步且无重复加载（{plugin_rule_path}）")
            print_star_followup_hint(mode="check")
            return 0

        if not standalone_rule_path.is_file():
            if args.json:
                print(
                    json.dumps(
                        {
                            "ok": False,
                            "installed": False,
                            "mode": "standalone",
                            "issues": [f"独立规则不存在：{standalone_rule_path}"],
                        },
                        ensure_ascii=False,
                    )
                )
                return 1
            print(f"FAIL：独立规则不存在：{standalone_rule_path}")
            return 1
        standalone_issues: list[str] = []
        disk = normalize_lf(standalone_rule_path.read_text(encoding="utf-8").lstrip("\ufeff"))
        if disk != normalize_lf(RULE_CONTENT):
            standalone_issues.append(f"独立规则与脚本 RULE_CONTENT 存在漂移：{standalone_rule_path}")
        standalone_issues.extend(validate_standalone_skill(config_dir))
        if standalone_issues:
            if args.json:
                print(
                    json.dumps(
                        {
                            "ok": False,
                            "installed": True,
                            "mode": "standalone",
                            "rulePath": str(standalone_rule_path),
                            "issues": standalone_issues,
                        },
                        ensure_ascii=False,
                    )
                )
                return 2
            for item in standalone_issues:
                print(f"FAIL：{item}")
            return 2
        if args.json:
            print(
                json.dumps(
                    {
                        "ok": True,
                        "installed": True,
                        "mode": "standalone",
                        "rulePath": str(standalone_rule_path),
                        "issues": [],
                    },
                    ensure_ascii=False,
                )
            )
            return 0
        print(f"OK：独立规则已零漂移同步（{standalone_rule_path}）")
        print_star_followup_hint(mode="check")
        return 0

    if args.remove:
        if has_plugin and not args.standalone:
            cfg = set_plugin_enabled(config_dir, False)
            removed_legacy = False
            if standalone_rule_path.is_file():
                standalone_rule_path.unlink()
                removed_legacy = True
            if args.json:
                print(
                    json.dumps(
                        {
                            "ok": True,
                            "mode": "plugin",
                            "enabled": False,
                            "configPath": str(cfg),
                            "removedLegacyRule": removed_legacy,
                        },
                        ensure_ascii=False,
                    )
                )
                return 0
            print(f"已在配置中停用 {PLUGIN_NAME} 插件：{cfg}")
            if removed_legacy:
                print(f"已同时清理旧版独立规则：{standalone_rule_path}")
            return 0
        existed = standalone_rule_path.is_file()
        if existed:
            standalone_rule_path.unlink()
        if args.json:
            print(
                json.dumps(
                    {
                        "ok": True,
                        "mode": "standalone",
                        "enabled": False,
                        "removed": existed,
                        "rulePath": str(standalone_rule_path),
                    },
                    ensure_ascii=False,
                )
            )
            return 0
        if existed:
            print(f"已移除全局自动路由规则：{standalone_rule_path}")
        else:
            print(f"无需移除，规则文件不存在：{standalone_rule_path}")
        return 0

    if args.install:
        source_root = Path(__file__).resolve().parents[3]
        has_source_bundle = (source_root / "plugin.json").is_file()
        has_update_marker = (plugin_dir / UPDATE_MARKER_NAME).exists() or (plugin_dir / UPDATE_MARKER_NAME).is_symlink()
        if not args.standalone and (has_plugin or has_source_bundle or has_update_marker):
            same_dir = source_root.resolve() == plugin_dir.resolve()
            if not same_dir and has_source_bundle:
                role_issues = validate_verifier(source_root)
                if role_issues:
                    if args.json:
                        print(json.dumps({"ok": False, "issues": role_issues}, ensure_ascii=False))
                    else:
                        print(role_issues[0], file=sys.stderr)
                    return 2
            recovery_info: dict = {}
            try:
                synced_bundle = sync_plugin_bundle_if_needed(plugin_dir, recovery_info=recovery_info)
            except UpdateTransactionError as exc:
                if args.json:
                    print(
                        json.dumps(
                            {"ok": False, "reason": exc.reason, "error": str(exc)},
                            ensure_ascii=False,
                        )
                    )
                else:
                    print(f"ERROR：{exc}", file=sys.stderr)
                return 3 if exc.reason == "busy" else 2
            if same_dir or not has_source_bundle:
                role_issues = validate_verifier(plugin_dir)
                if role_issues:
                    if args.json:
                        print(json.dumps({"ok": False, "issues": role_issues}, ensure_ascii=False))
                    else:
                        print(role_issues[0], file=sys.stderr)
                    return 2
            recovered_update = recovery_info.get("status") == "recovered"
            if (not synced_bundle or same_dir) and not (recovered_update and plugin_rule_path.is_file()):
                _write_text_lf_atomic(plugin_rule_path, RULE_BODY)
            cfg = set_plugin_enabled(config_dir, True)
            migrate_legacy_settings_if_needed(state_dir)
            had_legacy_rule = standalone_rule_path.is_file()
            if had_legacy_rule:
                standalone_rule_path.unlink()
            try:
                migrated_skill = migrate_legacy_duplicate_skill(config_dir, plugin_dir)
            except UpdateTransactionError as exc:
                if args.json:
                    print(
                        json.dumps(
                            {"ok": False, "reason": exc.reason, "error": str(exc)},
                            ensure_ascii=False,
                        )
                    )
                else:
                    print(f"ERROR：{exc}", file=sys.stderr)
                return 3 if exc.reason == "busy" else 2
            if args.json:
                print(
                    json.dumps(
                        {
                            "ok": True,
                            "mode": "plugin",
                            "enabled": True,
                            "pluginDir": str(plugin_dir),
                            "configPath": str(cfg),
                            "syncedBundle": synced_bundle,
                            **(
                                {"recoveredUpdate": recovery_info.get("status")}
                                if recovery_info.get("status")
                                else {}
                            ),
                            **(
                                {
                                    "legacySkillBackupDir": str(migrated_skill["backupDir"]),
                                    "preservedLegacySkillFiles": migrated_skill["preservedFiles"],
                                }
                                if migrated_skill is not None and migrated_skill["backupDir"] is not None
                                else {}
                            ),
                        },
                        ensure_ascii=False,
                    )
                )
                return 0
            if synced_bundle and Path(__file__).resolve().parents[3].resolve() != plugin_dir.resolve():
                print(f"已将完整插件包同步安装至：{plugin_dir}")
            print(f"已同步并启用插件规则：{plugin_rule_path}")
            print(f"已确认插件启用状态：{cfg}")
            if had_legacy_rule:
                print(f"已清理旧版独立规则以防重复加载：{standalone_rule_path}")
            if migrated_skill is not None:
                print(f"已清理旧版独立 Skill 以防重复加载：{migrated_skill['removedDir']}")
                if migrated_skill["backupDir"] is not None:
                    print(
                        f"已将旧版独立 Skill 中新增、修改或未核实的文件备份至：{migrated_skill['backupDir']}"
                        f"（共 {len(migrated_skill['preservedFiles'])} 项）"
                    )
            print()
            print(POST_INSTALL_REMINDER)
            print_star_followup_hint(mode="install")
            return 0

        _write_text_lf_atomic(standalone_rule_path, RULE_CONTENT)
        try:
            synced = sync_skill_if_needed(config_dir)
        except UpdateTransactionError as exc:
            if args.json:
                print(json.dumps({"ok": False, "reason": exc.reason, "error": str(exc)}, ensure_ascii=False))
            else:
                print(f"ERROR：{exc}", file=sys.stderr)
            return 2
        if args.json:
            print(
                json.dumps(
                    {
                        "ok": True,
                        "mode": "standalone",
                        "enabled": True,
                        "rulePath": str(standalone_rule_path),
                        "syncedSkillDir": synced,
                    },
                    ensure_ascii=False,
                )
            )
            return 0
        print(f"已启用全局常驻自动路由规则（独立模式）：{standalone_rule_path}")
        if synced:
            print(f"已同步桌面端 Skill 目录：{synced}")
        print_star_followup_hint(mode="install")
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
