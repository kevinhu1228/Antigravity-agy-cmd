#!/usr/bin/env python3
"""Compatibility forwarding shim for agy-cmd setup-auto-router.mjs.

Preserves CLI backward compatibility for legacy callers invoking `setup_auto_router.py`
and satisfies `v2.14.x` online self-updater `REQUIRED_FILES` verification, while delegating
execution to the local platform binary or the portable Node CLI.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys

sys.dont_write_bytecode = True


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    script_dir = os.path.dirname(os.path.realpath(__file__))
    # A standalone skill carries the executable next to its own scripts.
    skill = os.path.dirname(script_dir)
    plugin = os.path.dirname(os.path.dirname(skill))
    manifest = os.path.join(plugin, "sidecars", "panel", "bundle-manifest.json")
    full = os.path.isfile(manifest)
    rel = "hooks/agy-cmd.exe" if os.name == "nt" else "hooks/agy-cmd"
    native = os.path.join(plugin if full else skill, rel)
    if os.path.isfile(native):
        if os.path.islink(native) or os.path.islink(os.path.dirname(native)):
            return 1
        try:
            record = manifest if full else os.path.join(plugin, ".agy-cmd-standalone-files.json")
            with open(record, encoding="utf-8-sig") as src:
                data = json.load(src)
            if full:
                files = data.get("requiredFiles")
                if not isinstance(files, list) or rel not in files:
                    raise ValueError("Missing native program declaration")
            else:
                with open(native, "rb") as program:
                    if data.get(rel) != hashlib.sha256(program.read()).hexdigest():
                        raise ValueError("Native program differs from installation receipt")
            return subprocess.run([native, *args], check=False).returncode
        except (OSError, ValueError, AttributeError) as exc:
            print(f"ERROR：无法核实或启动原生 CLI：{exc}", file=sys.stderr)
            return 1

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
