#!/usr/bin/env python3
"""Compatibility forwarding shim for agy-cmd setup-auto-router.mjs.

Preserves CLI backward compatibility for legacy callers invoking `setup_auto_router.py`
and satisfies `v2.14.x` online self-updater `REQUIRED_FILES` verification, while delegating
all execution to the single-source pure-Node CLI (`setup-auto-router.mjs`).
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys

sys.dont_write_bytecode = True


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    script_dir = os.path.dirname(os.path.realpath(__file__))
    mjs_path = os.path.join(script_dir, "setup-auto-router.mjs")
    if not os.path.isfile(mjs_path):
        print(f"ERROR：未找到纯 Node 主脚本：{mjs_path}", file=sys.stderr)
        return 1

    node_bin = shutil.which("node")
    if not node_bin:
        print("ERROR：agy-cmd 需要 Node.js >= 20，未在 PATH 中检测到 node。", file=sys.stderr)
        return 1

    try:
        res = subprocess.run([node_bin, mjs_path, *args], check=False)
        return int(res.returncode)
    except OSError as exc:
        print(f"ERROR：启动 Node CLI 失败：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
