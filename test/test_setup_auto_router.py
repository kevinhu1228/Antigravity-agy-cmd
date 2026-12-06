#!/usr/bin/env python3
"""Unit tests for agy-cmd setup_auto_router.py, settings CLI, and plugin manifest integrity."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = PLUGIN_ROOT / "skills" / "agy-cmd" / "scripts" / "setup_auto_router.py"
PLUGIN_RULE_PATH = PLUGIN_ROOT / "rules" / "AGENTS.md"
PLUGIN_JSON_PATH = PLUGIN_ROOT / "plugin.json"
HOOKS_JSON_PATH = PLUGIN_ROOT / "hooks.json"

sys.path.insert(0, str(SCRIPT_PATH.parent))
import setup_auto_router as router  # noqa: E402


def run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT_PATH), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )


class TestPluginManifestsAndSync(unittest.TestCase):
    def test_plugin_rule_matches_script_rule_body_exactly(self) -> None:
        disk = router.normalize_lf(PLUGIN_RULE_PATH.read_text(encoding="utf-8"))
        self.assertEqual(disk, router.normalize_lf(router.RULE_BODY))
        self.assertIn("exit_plan_mode", disk)
        self.assertIn("[agy-cmd → /plan 审批]", disk)
        self.assertIn("[agy-cmd → 自动换视角排查]", disk)
        self.assertIn("sidecar://agy-cmd/panel/", disk)
        self.assertIn("Swarm 成员", disk)
        self.assertIn("前后强依赖或紧耦合改动禁止强行并行", disk)
        self.assertIn("[agy-cmd → /swarm]", disk)
        self.assertNotIn("[agy-cmd → 建议 /swarm]", disk)
        self.assertIn("--tier --json", disk)
        self.assertIn("重型准入", disk)
        self.assertIn("纯只读任务免写审批直接选轨", disk)
        self.assertIn("获批执行轨", disk)
        skill = (PLUGIN_ROOT / "skills/agy-cmd/SKILL.md").read_text(encoding="utf-8")
        self.assertIn('model="inherit"', skill)
        self.assertIn("编码选内置 `self`，只读选内置 `research`", skill)
        self.assertNotIn("dart-coder", skill)
        self.assertNotIn("dart-reviewer", skill)
        self.assertNotIn("cmd-verifier", skill)
        self.assertIn("/swarm execute our plan", skill)
        self.assertIn("显式工具调用授权", skill)
        self.assertIn("swarm_pane", skill)
        self.assertIn("两类未知二分法", skill)
        self.assertIn("decision-complete", skill)
        self.assertIn("open_board", skill)
        self.assertIn("用户点名 `/goal` 且授权不必逐轮询问时", disk)
        self.assertIn("待确认清单", disk)
        self.assertIn("Goal · 长程治理闭环", skill)
        playbooks = (PLUGIN_ROOT / "skills/agy-cmd/references/multi-agent-playbooks.md").read_text(encoding="utf-8")
        self.assertIn("**Goal · 长程治理闭环", playbooks)
        self.assertIn("默认省略 `model`", playbooks)
        self.assertIn("新版 Swarm 运行时协议要点", playbooks)
        self.assertIn("open_board", playbooks)
        self.assertIn("#seq", playbooks)
        self.assertIn("GOAL_COMPLETE", playbooks)
        self.assertIn("选模合规", playbooks)
        self.assertIn("flash_lite", playbooks)
        self.assertIn("swarm_pane", playbooks)
        self.assertIn("swarm_monitor", playbooks)
        self.assertIn("改记待确认清单并跳过以继续其他独立任务", disk)
        self.assertIn("若技能列表含 `swarm_pane` 则先读", disk)
        self.assertIn("若技能列表存在 `swarm_pane` 则先读", skill)
        self.assertIn("swarm_monitor", skill)
        self.assertIn("[agy-cmd → 建议 /compact]", skill)
        self.assertIn("/compact <保留重点与后续任务>", skill)
        matrix = (PLUGIN_ROOT / "skills/agy-cmd/references/desktop-commands-matrix.md").read_text(encoding="utf-8")
        self.assertIn("[skip-interview]", matrix)
        self.assertIn("TypeName='teamwork'", matrix)
        self.assertIn("v2.21.0+", matrix)
        self.assertIn("v1.2.15+", matrix)
        self.assertIn("IDE / IDE 扩展不支持", matrix)
        self.assertIn("/compact <保留重点与后续任务>", matrix)
        self.assertFalse((PLUGIN_ROOT / "agents").exists(), "deprecated agents/ dir should be removed from repo")
        detector_src = (PLUGIN_ROOT / "hooks/lib/detector.mjs").read_text(encoding="utf-8")
        self.assertIn("1-based line number", detector_src)
        self.assertIn("existing test assertions", detector_src)
        self.assertNotIn("TypeName='cmd-verifier'", detector_src)
        self.assertNotIn('"dart-reviewer"', detector_src)
        # Standalone installs only get this text. Keep the quota and host gate
        # ahead of the first instruction that emits a heavy command badge.
        heavy_gate = next(line for line in disk.splitlines() if "planTier=paid" in line)
        self.assertIn("Antigravity App", heavy_gate)
        self.assertIn("免费、未知或 IDE", heavy_gate)
        self.assertLess(disk.index(heavy_gate), disk.index("[agy-cmd → /run-workflow]"))
        self.assertLess(disk.index(heavy_gate), disk.index("[agy-cmd → /swarm]"))
        self.assertFalse(disk.startswith("---"))

    def test_plugin_json_hooks_json_and_sidecar_schema(self) -> None:
        plugin_meta = json.loads(PLUGIN_JSON_PATH.read_text(encoding="utf-8"))
        self.assertEqual(plugin_meta["name"], "agy-cmd")
        package = json.loads((PLUGIN_ROOT / "package.json").read_text(encoding="utf-8"))
        self.assertEqual(plugin_meta["version"], package["version"])
        panel = (PLUGIN_ROOT / "sidecars/panel/index.html").read_text(encoding="utf-8")
        self.assertIn(f'<span class="ver-pill">v{package["version"]}</span>', panel)
        self.assertTrue((PLUGIN_ROOT / plugin_meta["logo"]).is_file())

        hooks = json.loads(HOOKS_JSON_PATH.read_text(encoding="utf-8"))
        self.assertIn("agy-cmd-router", hooks)
        spec = hooks["agy-cmd-router"]
        self.assertIsInstance(spec["PreToolUse"], list)
        self.assertEqual(spec["PreToolUse"][0]["matcher"], "exit_plan_mode")
        self.assertIsInstance(spec["PostToolUse"], list)
        self.assertIn("matcher", spec["PostToolUse"][0])
        for flat_ev in ("SessionStart", "PreInvocation", "Stop"):
            self.assertIsInstance(spec[flat_ev], list)
            self.assertIn("command", spec[flat_ev][0])
            self.assertNotIn("matcher", spec[flat_ev][0])
        self.assertEqual(router.validate_hooks_json(PLUGIN_ROOT, HOOKS_JSON_PATH), [])
        self.assertEqual(router.validate_sidecar(PLUGIN_ROOT), [])
        self.assertEqual(router.validate_verifier(PLUGIN_ROOT), [])


class TestSetupAutoRouterCLI(unittest.TestCase):
    def test_installed_verifier_permissions_drift_and_upgrade(self) -> None:
        sample_verifier = (
            "---\n"
            "name: cmd-verifier\n"
            "description: DEPRECATED - do not invoke.\n"
            'tools: ["read_file"]\n'
            "model: inherit\n"
            "inheritCustomizations: true\n"
            "inheritMcp: false\n"
            "mainAgent: false\n"
            "subagent: true\n"
            "---\n\nDeprecated.\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp) / "cfg"
            plugin_dir = cfg_dir / "plugins" / "agy-cmd"
            installed = plugin_dir / "agents" / "cmd-verifier.md"
            install_args = ("--install", "--config-dir", str(cfg_dir), "--state-dir", tmp, "--json")
            self.assertEqual(run_cli(*install_args).returncode, 0)
            self.assertFalse((plugin_dir / "agents").exists())
            self.assertEqual(router.validate_verifier(plugin_dir), [])

            dart_role = cfg_dir / "plugins/agy-dart/agents/dart-reviewer.md"
            dart_role.parent.mkdir(parents=True)
            dart_role.write_text("# existing reviewer\n", encoding="utf-8")

            # If a legacy install still contains agents/cmd-verifier.md, validate_verifier still rejects unsafe edits
            installed.parent.mkdir(parents=True, exist_ok=True)
            installed.write_text(sample_verifier, encoding="utf-8")
            self.assertEqual(router.validate_verifier(plugin_dir), [])
            for bad in (
                sample_verifier.replace('["read_file"]', '["read_file", "run_command"]'),
                sample_verifier.replace("read_file", "raed_file"),
                sample_verifier.replace("inheritMcp: false", "inheritMcp: true"),
                sample_verifier.replace("mainAgent: false", "mainAgent: true"),
                sample_verifier.replace("tools:", "plugins: [agy-dart]\ntools:"),
            ):
                with self.subTest(header=bad.split("---")[1]):
                    installed.write_text(bad, encoding="utf-8")
                    self.assertTrue(router.validate_verifier(plugin_dir))
            check = run_cli("--sync-check", "--config-dir", str(cfg_dir), "--json")
            self.assertEqual(check.returncode, 2)
            self.assertIn("cmd-verifier.md", json.loads(check.stdout)["issues"][0])
            # Re-running --install prunes the obsolete legacy agents/cmd-verifier.md while preserving sibling plugins
            self.assertEqual(run_cli(*install_args).returncode, 0)
            self.assertFalse(installed.exists())
            self.assertFalse((plugin_dir / "agents").exists())
            self.assertEqual(run_cli("--sync-check", "--config-dir", str(cfg_dir), "--json").returncode, 0)
            self.assertEqual(dart_role.read_text(encoding="utf-8"), "# existing reviewer\n")

    def test_free_plan_review_is_independent_of_tier_and_boost(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            path = state / "settings.json"
            for legacy in ({"version": 1}, {"version": 2, "freePlanReviewEnabled": "true"}):
                path.write_text(json.dumps(legacy), encoding="utf-8")
                self.assertFalse(router.load_settings(state)["freePlanReviewEnabled"])

            def set_option(*args: str) -> dict:
                result = run_cli(*args, "--state-dir", tmp, "--json")
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(result.stdout)["settings"]

            enabled = set_option("--free-plan-review", "on")
            self.assertTrue(enabled["freePlanReviewEnabled"])
            self.assertEqual(enabled["planTier"], "free")
            self.assertFalse(enabled["boostEnabled"])
            self.assertIn("独立盲审=开启（1x research）", router.format_settings_summary(enabled))
            self.assertIn("免费版默认", router.format_settings_summary(enabled))
            paid_enabled = set_option("--plan-tier", "paid")
            self.assertTrue(paid_enabled["freePlanReviewEnabled"])
            self.assertIn("独立盲审=开启（1x research）", router.format_settings_summary(paid_enabled))
            free_enabled = set_option("--plan-tier", "free")
            self.assertTrue(free_enabled["freePlanReviewEnabled"])
            free_disabled = set_option("--free-plan-review", "off")
            self.assertFalse(free_disabled["freePlanReviewEnabled"])
            self.assertIn("独立盲审=关闭", router.format_settings_summary(free_disabled))
            paid_disabled = set_option("--plan-tier", "paid")
            self.assertIn("独立盲审=关闭", router.format_settings_summary(paid_disabled))

    def test_delivery_test_gate_and_custom_cmd_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            path = state / "settings.json"
            for legacy in (
                {"version": 1},
                {"version": 2, "deliveryTestGateEnabled": "true", "deliveryTestCommand": "npm test\nrm -rf /"},
            ):
                path.write_text(json.dumps(legacy), encoding="utf-8")
                loaded = router.load_settings(state)
                self.assertFalse(loaded["deliveryTestGateEnabled"])
                self.assertNotIn("\n", loaded["deliveryTestCommand"])

            def set_option(*args: str) -> dict:
                result = run_cli(*args, "--state-dir", tmp, "--json")
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(result.stdout)["settings"]

            on = set_option("--delivery-test-gate", "on", "--delivery-test-cmd", "  npm run typecheck  &&  npm test  ")
            self.assertTrue(on["deliveryTestGateEnabled"])
            self.assertEqual(on["deliveryTestCommand"], "npm run typecheck && npm test")
            self.assertEqual(on["planTier"], "free")
            self.assertFalse(on["boostEnabled"])
            self.assertIn("自定义：npm run typecheck && npm test", router.format_settings_summary(on))

            off = set_option("--delivery-test-gate", "off")
            self.assertFalse(off["deliveryTestGateEnabled"])
            self.assertEqual(off["deliveryTestCommand"], "npm run typecheck && npm test")

            cleared = set_option("--delivery-test-cmd", "")
            self.assertEqual(cleared["deliveryTestCommand"], "")

            bad_multiline = run_cli("--delivery-test-cmd", "npm test\necho bad", "--state-dir", tmp)
            self.assertNotEqual(bad_multiline.returncode, 0)
            bad_long = run_cli("--delivery-test-cmd", "a" * 241, "--state-dir", tmp)
            self.assertNotEqual(bad_long.returncode, 0)

            # Auto-update-check & auto-update-install toggles persist cleanly via CLI
            self.assertTrue(router.load_settings(state)["autoUpdateCheck"])
            self.assertFalse(router.load_settings(state)["autoUpdateInstall"])
            upd_off = set_option("--auto-update-check", "off")
            self.assertFalse(upd_off["autoUpdateCheck"])
            self.assertFalse(router.load_settings(state)["autoUpdateCheck"])
            # Enabling --auto-update-install automatically turns autoUpdateCheck back on
            inst_on = set_option("--auto-update-install", "on")
            self.assertTrue(inst_on["autoUpdateInstall"])
            self.assertTrue(inst_on["autoUpdateCheck"])
            inst_off = set_option("--auto-update-install", "off")
            self.assertFalse(inst_off["autoUpdateInstall"])
            self.assertTrue(inst_off["autoUpdateCheck"])

    def test_legacy_v2_plan_boost_resets_to_false_on_load_and_install(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp) / "cfg"
            st_dir = Path(tmp) / "state"
            p_dir = cfg_dir / "plugins" / "agy-cmd"
            self._create_valid_plugin_skeleton(p_dir)

            # 1. Fresh --install must not prematurely create settings.json
            fresh = run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(fresh.returncode, 0, fresh.stderr)
            self.assertFalse((st_dir / "settings.json").exists())

            # 2. Legacy v2.3.0 settings (and versionless settings) reset boostAfterPlanApproval to False
            #    while preserving planTier, boostEnabled, configuredByUser, and starPrompt
            st_dir.mkdir(parents=True, exist_ok=True)
            legacy_payload = {
                "version": 2,
                "planTier": "paid",
                "boostEnabled": True,
                "boostAfterPlanApproval": True,
                "configuredByUser": True,
                "onboardingShown": True,
                "starPrompt": {
                    "state": "clicked",
                    "triggeredAt": "2026-11-22T00:00:00Z",
                    "resolvedAt": "2026-11-22T00:01:00Z",
                    "milestoneAutoRetries": 3,
                },
                "updatedAt": "2026-11-24T00:00:00Z",
            }
            for sample in (legacy_payload, {k: v for k, v in legacy_payload.items() if k != "version"}):
                (st_dir / "settings.json").write_text(json.dumps(sample) + "\n", encoding="utf-8")
                loaded = router.load_settings(st_dir)
                self.assertEqual(loaded["version"], 3)
                self.assertEqual(loaded["planTier"], "paid")
                self.assertTrue(loaded["boostEnabled"])
                self.assertFalse(loaded["boostAfterPlanApproval"])
                self.assertTrue(loaded["configuredByUser"])
                self.assertEqual(loaded["starPrompt"]["state"], "clicked")

            # --status --json reports migrated v3 state
            (st_dir / "settings.json").write_text(json.dumps(legacy_payload) + "\n", encoding="utf-8")
            st = run_cli("--status", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(st.returncode, 0, st.stderr)
            st_settings = json.loads(st.stdout)["settings"]
            self.assertEqual(st_settings["version"], 3)
            self.assertTrue(st_settings["boostEnabled"])
            self.assertFalse(st_settings["boostAfterPlanApproval"])

            # 3. --install atomically migrates existing legacy v2 settings.json on disk to v3
            upg = run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(upg.returncode, 0, upg.stderr)
            on_disk = json.loads((st_dir / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(on_disk["version"], 3)
            self.assertEqual(on_disk["planTier"], "paid")
            self.assertTrue(on_disk["boostEnabled"])
            self.assertFalse(on_disk["boostAfterPlanApproval"])
            self.assertTrue(on_disk["configuredByUser"])
            self.assertEqual(on_disk["starPrompt"]["state"], "clicked")
            self.assertEqual(on_disk["updatedAt"], "2026-11-24T00:00:00Z")

            # 4. Explicit opt-in at v3 survives load_settings and subsequent --install
            on_disk["boostAfterPlanApproval"] = True
            (st_dir / "settings.json").write_text(json.dumps(on_disk) + "\n", encoding="utf-8")
            self.assertTrue(router.load_settings(st_dir)["boostAfterPlanApproval"])
            re_inst = run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(re_inst.returncode, 0, re_inst.stderr)
            after_reinst = json.loads((st_dir / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(after_reinst["version"], 3)
            self.assertTrue(after_reinst["boostAfterPlanApproval"])

    def _create_valid_plugin_skeleton(self, p_dir: Path) -> None:
        (p_dir / "rules").mkdir(parents=True, exist_ok=True)
        (p_dir / "hooks").mkdir(parents=True, exist_ok=True)
        (p_dir / "sidecars" / "panel").mkdir(parents=True, exist_ok=True)
        (p_dir / "skills" / "agy-cmd").mkdir(parents=True, exist_ok=True)
        (p_dir / "plugin.json").write_text('{"name":"agy-cmd"}\n', encoding="utf-8")
        (p_dir / "skills" / "agy-cmd" / "SKILL.md").write_text("# agy-cmd\n", encoding="utf-8")
        for script_name in (
            "bootstrap.mjs",
            "session-start.mjs",
            "pre-tool-use.mjs",
            "post-tool-use.mjs",
            "pre-invocation.mjs",
            "stop.mjs",
        ):
            (p_dir / "hooks" / script_name).write_text("// stub\n", encoding="utf-8")
        for sc_name in ("sidecar.json", "server.mjs", "index.html"):
            (p_dir / "sidecars" / "panel" / sc_name).write_text("{}\n", encoding="utf-8")
        (p_dir / "hooks.json").write_text(
            json.dumps(
                {
                    "agy-cmd-router": {
                        "SessionStart": [{"type": "command", "command": "node ./hooks/session-start.mjs"}],
                        "PostToolUse": [
                            {"matcher": "run_command", "hooks": [{"type": "command", "command": "node ./hooks/post-tool-use.mjs"}]}
                        ],
                        "PreInvocation": [{"type": "command", "command": "node ./hooks/pre-invocation.mjs"}],
                        "Stop": [{"type": "command", "command": "node ./hooks/stop.mjs"}],
                    }
                }
            )
            + "\n",
            encoding="utf-8",
        )

    def test_plugin_mode_install_prints_panel_reminder_and_cleans_duplicates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp) / "cfg"
            st_dir = Path(tmp) / "state"
            p_dir = cfg_dir / "plugins" / "agy-cmd"
            self._create_valid_plugin_skeleton(p_dir)
            (p_dir / "rules" / "AGENTS.md").write_text("stale drifted rule\n", encoding="utf-8")

            legacy_rule = cfg_dir / "rules" / "agy-auto-router.md"
            legacy_rule.parent.mkdir(parents=True)
            legacy_rule.write_text("old rule\n", encoding="utf-8")
            legacy_skill = cfg_dir / "skills" / "agy-cmd" / "SKILL.md"
            legacy_skill.parent.mkdir(parents=True)
            legacy_skill.write_text("old skill\n", encoding="utf-8")

            chk_bad = run_cli("--sync-check", "--config-dir", str(cfg_dir))
            self.assertEqual(chk_bad.returncode, 2)

            inst = run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(inst.returncode, 0, inst.stderr)
            self.assertIn("安装后重要提醒", inst.stdout)
            self.assertIn("sidecar://agy-cmd/panel/", inst.stdout)
            self.assertFalse(legacy_rule.exists())
            self.assertFalse(legacy_skill.exists())

            chk_ok = run_cli("--sync-check", "--config-dir", str(cfg_dir))
            self.assertEqual(chk_ok.returncode, 0, chk_ok.stdout)

            # Before user configures settings, --status ALSO prints the reminder
            st = run_cli("--status", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(st.returncode, 0)
            self.assertIn("免费版默认", st.stdout)
            self.assertIn("安装后重要提醒", st.stdout)

            rem = run_cli("--remove", "--config-dir", str(cfg_dir))
            self.assertEqual(rem.returncode, 0)
            cfg_after = json.loads((cfg_dir / "config.json").read_text(encoding="utf-8"))
            self.assertFalse(cfg_after["plugins"]["agy-cmd"]["enabled"])

    def test_settings_cli_auto_retry_and_tier_flags(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            st_dir = Path(tmp) / "state"

            # Set retry to 5 (default retry_scope should be smart)
            r1 = run_cli("--auto-retry", "5", "--state-dir", str(st_dir))
            self.assertEqual(r1.returncode, 0, r1.stderr)
            self.assertIn("智能无感触发", r1.stdout)
            s1 = json.loads((st_dir / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(s1["autoRetryMode"], "count")
            self.assertEqual(s1["autoRetryMax"], 5)
            self.assertEqual(s1["autoRetryScope"], "smart")
            self.assertEqual(s1["planTier"], "free")
            self.assertFalse(s1["boostEnabled"])
            self.assertTrue(s1["configuredByUser"])

            # Switch retry-scope explicitly to goal_only and back to smart
            r_scope = run_cli("--retry-scope", "goal_only", "--state-dir", str(st_dir))
            self.assertEqual(r_scope.returncode, 0, r_scope.stderr)
            self.assertEqual(
                json.loads((st_dir / "settings.json").read_text(encoding="utf-8"))["autoRetryScope"],
                "goal_only",
            )
            r_smart = run_cli("--retry-scope", "smart", "--state-dir", str(st_dir))
            self.assertEqual(r_smart.returncode, 0, r_smart.stderr)
            self.assertEqual(
                json.loads((st_dir / "settings.json").read_text(encoding="utf-8"))["autoRetryScope"],
                "smart",
            )

            # Set retry to infinite + enable boost (auto-promotes to paid)
            r2 = run_cli("--auto-retry", "infinite", "--boost", "on", "--state-dir", str(st_dir))
            self.assertEqual(r2.returncode, 0, r2.stderr)
            s2 = json.loads((st_dir / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(s2["autoRetryMode"], "infinite")
            self.assertEqual(s2["planTier"], "paid")
            self.assertTrue(s2["boostEnabled"])

            # Set retry off + switch back to free (forces boostEnabled False)
            r3 = run_cli("--auto-retry", "off", "--plan-tier", "free", "--state-dir", str(st_dir))
            self.assertEqual(r3.returncode, 0, r3.stderr)
            s3 = json.loads((st_dir / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(s3["autoRetryMode"], "off")
            self.assertEqual(s3["planTier"], "free")
            self.assertFalse(s3["boostEnabled"])

    def test_invalid_or_empty_hooks_json_fails_sync_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp)
            p_dir = cfg_dir / "plugins" / "agy-cmd"
            self._create_valid_plugin_skeleton(p_dir)
            (p_dir / "rules" / "AGENTS.md").write_text(router.RULE_BODY, encoding="utf-8")
            (p_dir / "hooks.json").write_text("{}\n", encoding="utf-8")
            chk = run_cli("--sync-check", "--config-dir", str(cfg_dir))
            self.assertEqual(chk.returncode, 2)

            self._create_valid_plugin_skeleton(p_dir)
            (p_dir / "hooks" / "stop.mjs").unlink()
            chk2 = run_cli("--sync-check", "--config-dir", str(cfg_dir))
            self.assertEqual(chk2.returncode, 2)
            self.assertIn("脚本不存在", chk2.stdout)

    def test_standalone_mode_and_malformed_config_protection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp)
            inst = run_cli("--install", "--standalone", "--config-dir", str(cfg_dir))
            self.assertEqual(inst.returncode, 0, inst.stderr)
            chk = run_cli("--sync-check", "--standalone", "--config-dir", str(cfg_dir))
            self.assertEqual(chk.returncode, 0, chk.stdout)
            rem = run_cli("--remove", "--standalone", "--config-dir", str(cfg_dir))
            self.assertEqual(rem.returncode, 0)

            p_dir = cfg_dir / "plugins" / "agy-cmd"
            self._create_valid_plugin_skeleton(p_dir)
            bad_cfg = cfg_dir / "config.json"
            bad_cfg.write_text("{broken json", encoding="utf-8")
            inst2 = run_cli("--install", "--config-dir", str(cfg_dir))
            self.assertNotEqual(inst2.returncode, 0)
            self.assertEqual(bad_cfg.read_text(encoding="utf-8"), "{broken json")


class TestStarFollowupCliAndState(unittest.TestCase):
    def _create_valid_plugin_skeleton(self, p_dir: Path) -> None:
        TestSetupAutoRouterCLI()._create_valid_plugin_skeleton(p_dir)

    def test_normalize_star_prompt_state_and_settings_preservation(self) -> None:
        for bad in (None, "", "{bad", [], {"starPrompt": "bad"}, {"state": "evil", "milestoneAutoRetries": -3, "milestone": True}):
            self.assertEqual(
                router.normalize_star_prompt_state(bad),
                {
                    "state": "pending",
                    "triggeredAt": None,
                    "resolvedAt": None,
                    "milestoneAutoRetries": 0,
                },
            )
        self.assertEqual(
            router.normalize_star_prompt_state(
                {
                    "starPrompt": {
                        "state": "copied_cli",
                        "triggeredAt": "2026-11-22T01:00:00Z",
                        "resolvedAt": "2026-11-22T01:05:00Z",
                        "milestoneAutoRetries": 4,
                    }
                }
            ),
            {
                "state": "copied_cli",
                "triggeredAt": "2026-11-22T01:00:00Z",
                "resolvedAt": "2026-11-22T01:05:00Z",
                "milestoneAutoRetries": 4,
            },
        )
        # Bool and non-finite floats/strings must fail-open to milestoneAutoRetries=0
        for edge in (True, "Infinity", "-Infinity", "inf", "nan", float("inf"), float("-inf"), float("nan")):
            self.assertEqual(
                router.normalize_star_prompt_state({"milestoneAutoRetries": edge})["milestoneAutoRetries"],
                0,
            )

    def test_gh_cli_auth_timeout_fail_open_and_followup_hint_formatting(self) -> None:
        import io
        import time
        from contextlib import redirect_stdout

        self.assertFalse(router.is_gh_cli_authenticated(bin_name="definitely-missing-gh-xyz-999"))
        # Must respect custom env PATH even in-process on Windows (no parent PATH leak)
        no_gh_env = dict(router.os.environ)
        no_gh_env["PATH"] = str(PLUGIN_ROOT / "nonexistent-bin-dir")
        no_gh_env["Path"] = str(PLUGIN_ROOT / "nonexistent-bin-dir")
        self.assertFalse(router.is_gh_cli_authenticated(bin_name="gh", env=no_gh_env))
        self.assertFalse(
            router.is_gh_cli_authenticated(bin_name=sys.executable, args=["-c", "import sys; sys.exit(1)"])
        )
        self.assertTrue(
            router.is_gh_cli_authenticated(bin_name=sys.executable, args=["-c", "import sys; sys.exit(0)"])
        )

        t0 = time.monotonic()
        slow = router.is_gh_cli_authenticated(
            bin_name=sys.executable,
            args=["-c", "import time; time.sleep(5)"],
            timeout_sec=0.2,
        )
        elapsed = time.monotonic() - t0
        self.assertFalse(slow)
        self.assertLess(elapsed, 1.5)

        buf_no_gh = io.StringIO()
        with redirect_stdout(buf_no_gh):
            router.print_star_followup_hint(mode="install", gh_authenticated=False)
        self.assertIn(router.GITHUB_REPO_URL, buf_no_gh.getvalue())
        self.assertNotIn(router.GH_STAR_COMMAND, buf_no_gh.getvalue())

        buf_with_gh = io.StringIO()
        with redirect_stdout(buf_with_gh):
            router.print_star_followup_hint(mode="check", gh_authenticated=True)
        self.assertIn(router.GITHUB_REPO_URL, buf_with_gh.getvalue())
        self.assertIn(router.GH_STAR_COMMAND, buf_with_gh.getvalue())

    def test_stripped_path_install_check_status_json_isolation_and_non_interactive(self) -> None:
        import os

        stripped_env = dict(os.environ)
        stripped_env.pop("PATH", None)
        stripped_env.pop("Path", None)
        py_dir = str(Path(sys.executable).resolve().parent)
        stripped_env["PATH"] = py_dir
        if os.name == "nt":
            stripped_env["Path"] = py_dir

        def run_stripped(*cli_args: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [sys.executable, str(SCRIPT_PATH), *cli_args],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=stripped_env,
                check=False,
            )

        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp) / "cfg"
            st_dir = Path(tmp) / "state"
            p_dir = cfg_dir / "plugins" / "agy-cmd"
            self._create_valid_plugin_skeleton(p_dir)

            # 1. Failing --sync-check omits Star hint; --sync-check --json emits valid JSON
            fail_chk = run_stripped("--sync-check", "--config-dir", str(cfg_dir))
            self.assertEqual(fail_chk.returncode, 2)
            self.assertNotIn(router.GITHUB_REPO_URL, fail_chk.stdout)

            fail_json = run_stripped("--sync-check", "--json", "--config-dir", str(cfg_dir))
            self.assertEqual(fail_json.returncode, 2)
            parsed_fail = json.loads(fail_json.stdout)
            self.assertFalse(parsed_fail["ok"])
            self.assertNotIn(router.GITHUB_REPO_URL, fail_json.stdout)

            # 2. --install prints GitHub URL exactly once and omits gh command when gh is absent
            inst = run_stripped("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(inst.returncode, 0, inst.stderr)
            self.assertEqual(inst.stdout.count(router.GITHUB_REPO_URL), 1)
            self.assertNotIn(router.GH_STAR_COMMAND, inst.stdout)

            # 3. Passing --sync-check & healthy --status print Star hint; --json stays strictly pure JSON
            ok_chk = run_stripped("--sync-check", "--config-dir", str(cfg_dir))
            self.assertEqual(ok_chk.returncode, 0, ok_chk.stderr)
            self.assertEqual(ok_chk.stdout.count(router.GITHUB_REPO_URL), 1)
            self.assertNotIn(router.GH_STAR_COMMAND, ok_chk.stdout)
            self.assertEqual(list(p_dir.rglob("__pycache__")), [])
            self.assertTrue((p_dir / "test" / "star-prompt.test.mjs").is_file())

            # Drift in sidecar runtime file or missing sidecar update modules fails --sync-check
            for mod_name in ("api-handler.mjs", "version-check.mjs", "update-archive.mjs", "version-update.mjs"):
                mod_fp = p_dir / "sidecars" / "panel" / mod_name
                orig_mod = mod_fp.read_text(encoding="utf-8")
                mod_fp.unlink()
                missing_chk = run_stripped("--sync-check", "--config-dir", str(cfg_dir))
                self.assertEqual(missing_chk.returncode, 2, f"Expected missing {mod_name} to fail --sync-check")
                mod_fp.write_text(orig_mod + "\n// drifted\n", encoding="utf-8")
                drifted_chk = run_stripped("--sync-check", "--config-dir", str(cfg_dir))
                self.assertEqual(drifted_chk.returncode, 2, f"Expected drifted {mod_name} to fail --sync-check")
                mod_fp.write_text(orig_mod, encoding="utf-8")

            ok_chk_json = run_stripped("--sync-check", "--json", "--config-dir", str(cfg_dir))
            self.assertEqual(ok_chk_json.returncode, 0)
            self.assertTrue(json.loads(ok_chk_json.stdout)["ok"])
            self.assertNotIn(router.GITHUB_REPO_URL, ok_chk_json.stdout)

            ok_st = run_stripped("--status", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(ok_st.returncode, 0)
            self.assertEqual(ok_st.stdout.count(router.GITHUB_REPO_URL), 1)

            ok_st_json = run_stripped("--status", "--json", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(ok_st_json.returncode, 0)
            self.assertTrue(json.loads(ok_st_json.stdout)["ok"])
            self.assertNotIn(router.GITHUB_REPO_URL, ok_st_json.stdout)

            # 4. Settings mutation & --remove never spam Star hint, and preserve terminal starPrompt
            st_dir.mkdir(parents=True, exist_ok=True)
            (st_dir / "settings.json").write_text(
                json.dumps(
                    {
                        "version": 2,
                        "planTier": "free",
                        "starPrompt": {
                            "state": "dismissed",
                            "triggeredAt": "2026-11-22T00:00:00Z",
                            "resolvedAt": "2026-11-22T00:01:00Z",
                            "milestoneAutoRetries": 3,
                        },
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            mut = run_stripped("--auto-retry", "4", "--state-dir", str(st_dir))
            self.assertEqual(mut.returncode, 0)
            self.assertNotIn(router.GITHUB_REPO_URL, mut.stdout)
            saved_after = json.loads((st_dir / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(saved_after["starPrompt"]["state"], "dismissed")

            mut_json = run_stripped("--auto-retry", "5", "--json", "--state-dir", str(st_dir))
            self.assertEqual(mut_json.returncode, 0)
            self.assertTrue(json.loads(mut_json.stdout)["ok"])
            self.assertNotIn(router.GITHUB_REPO_URL, mut_json.stdout)

            rem = run_stripped("--remove", "--config-dir", str(cfg_dir))
            self.assertEqual(rem.returncode, 0)
            self.assertNotIn(router.GITHUB_REPO_URL, rem.stdout)

            inst_json = run_stripped("--install", "--json", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(inst_json.returncode, 0)
            self.assertTrue(json.loads(inst_json.stdout)["ok"])
            self.assertNotIn(router.GITHUB_REPO_URL, inst_json.stdout)

            rem_json = run_stripped("--remove", "--json", "--config-dir", str(cfg_dir))
            self.assertEqual(rem_json.returncode, 0)
            self.assertTrue(json.loads(rem_json.stdout)["ok"])
            self.assertNotIn(router.GITHUB_REPO_URL, rem_json.stdout)

            # 5. Disabled plugin --status omits Star hint
            disabled_st = run_stripped("--status", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(disabled_st.returncode, 0)
            self.assertNotIn(router.GITHUB_REPO_URL, disabled_st.stdout)

        # Static non-interactive guarantee
        script_src = SCRIPT_PATH.read_text(encoding="utf-8")
        self.assertNotRegex(script_src, r"\binput\s*\(")

    def test_validate_hooks_json_detects_missing_script_inside_polyglot_bootstrap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p_dir = Path(tmp) / "agy-cmd"
            self._create_valid_plugin_skeleton(p_dir)
            real_hooks = HOOKS_JSON_PATH.read_text(encoding="utf-8")
            (p_dir / "hooks.json").write_text(real_hooks, encoding="utf-8")
            self.assertEqual(router.validate_hooks_json(p_dir, p_dir / "hooks.json"), [])
            (p_dir / "hooks" / "stop.mjs").unlink()
            issues = router.validate_hooks_json(p_dir, p_dir / "hooks.json")
            self.assertTrue(any("stop.mjs" in item for item in issues), f"Expected missing stop.mjs issue, got {issues}")

    def test_v270_pretooluse_assets_sync_verifier_invariants_and_gemini_home(self) -> None:
        import os

        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp) / "cfg"
            st_dir = Path(tmp) / "state"
            p_dir = cfg_dir / "plugins" / "agy-cmd"
            self.assertEqual(run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json").returncode, 0)

            # 1. validate_hooks_json detects missing pre-tool-use.mjs
            pre_tool_script = p_dir / "hooks" / "pre-tool-use.mjs"
            pre_tool_script.unlink()
            hook_issues = router.validate_hooks_json(p_dir, p_dir / "hooks.json")
            self.assertTrue(any("pre-tool-use.mjs" in item for item in hook_issues), f"Expected pre-tool-use.mjs issue, got {hook_issues}")
            self.assertEqual(run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json").returncode, 0)

            # 2. validate_bundle_sync detects drift in assets/logo.svg
            logo_path = p_dir / "assets" / "logo.svg"
            logo_path.write_text("<svg>drifted</svg>\n", encoding="utf-8")
            sync_issues = router.validate_bundle_sync(p_dir)
            self.assertTrue(any("logo.svg" in item for item in sync_issues), f"Expected logo.svg drift issue, got {sync_issues}")

            # 3. validate_verifier allows safe read-only extensions and blocks unsafe policies
            verifier_path = p_dir / "agents" / "cmd-verifier.md"
            verifier_path.parent.mkdir(parents=True, exist_ok=True)
            original = (
                "---\n"
                "name: cmd-verifier\n"
                "description: DEPRECATED - legacy test sample.\n"
                'tools: ["read_file"]\n'
                "model: inherit\n"
                "inheritCustomizations: true\n"
                "inheritMcp: false\n"
                "mainAgent: false\n"
                "subagent: true\n"
                "---\n"
            )
            safe_ext = (
                original.replace('tools: ["read_file"]', 'tools: ["read_file", "view_file", "grep_search"]')
                .replace("model: inherit", "model: inherit\ncommandExecutionPolicy: off")
            )
            verifier_path.write_text(safe_ext, encoding="utf-8")
            self.assertEqual(router.validate_verifier(p_dir), [])
            unsafe_policy = original.replace("model: inherit", "model: inherit\ncommandExecutionPolicy: auto")
            verifier_path.write_text(unsafe_policy, encoding="utf-8")
            self.assertTrue(router.validate_verifier(p_dir))

            # 4. resolve_state_dir honors GEMINI_HOME (both parent and .gemini forms)
            old_env = {
                k: os.environ.get(k)
                for k in ("AGY_CMD_STATE_DIR", "PLUGIN_DATA", "ANTIGRAVITY_GEMINI_DIR", "GEMINI_HOME")
            }
            try:
                os.environ.pop("AGY_CMD_STATE_DIR", None)
                os.environ.pop("PLUGIN_DATA", None)
                os.environ.pop("ANTIGRAVITY_GEMINI_DIR", None)
                custom_home = Path(tmp) / "custom-home"
                os.environ["GEMINI_HOME"] = str(custom_home)
                self.assertEqual(
                    router.resolve_state_dir(),
                    custom_home.resolve() / ".gemini" / "antigravity" / "plugin_data" / "agy-cmd",
                )
                os.environ["GEMINI_HOME"] = str(custom_home / ".gemini")
                self.assertEqual(
                    router.resolve_state_dir(),
                    custom_home.resolve() / ".gemini" / "antigravity" / "plugin_data" / "agy-cmd",
                )
            finally:
                for k, v in old_env.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v

    def test_p1_batch_a_delivery_test_cmd_strict_validation_and_invalid_summary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            st_dir = Path(tmp) / "state"
            valid_8 = " && ".join(f"npm run check{i}" for i in range(1, 9))
            valid_8_cd = " && ".join(f"cd p{i} && pytest" for i in range(1, 9))
            invalid_9 = " && ".join(f"npm run check{i}" for i in range(1, 10))

            # 8 segments (plain and with cd prefixes) succeed
            ok8 = run_cli("--delivery-test-gate", "on", "--delivery-test-cmd", valid_8, "--state-dir", str(st_dir), "--json")
            self.assertEqual(ok8.returncode, 0, ok8.stderr)
            self.assertEqual(json.loads(ok8.stdout)["settings"]["deliveryTestCommand"], valid_8)

            ok8_cd = run_cli("--delivery-test-cmd", valid_8_cd, "--state-dir", str(st_dir), "--json")
            self.assertEqual(ok8_cd.returncode, 0, ok8_cd.stderr)
            self.assertEqual(json.loads(ok8_cd.stdout)["settings"]["deliveryTestCommand"], valid_8_cd)

            # 9 segments and unsupported shell syntax are rejected and preserve prior saved value
            for bad in (
                invalid_9,
                "npm test | cat",
                "npm test || true",
                "npm test; echo ok",
                "npm test & echo bg",
                "npm test && $(echo ok)",
                "npm test &&",
                "cd backend",
                "cd - && npm test",
                'npm test "unclosed',
            ):
                res = run_cli("--delivery-test-cmd", bad, "--state-dir", str(st_dir))
                self.assertNotEqual(res.returncode, 0, f"Expected failure for: {bad}")
                saved = json.loads((st_dir / "settings.json").read_text(encoding="utf-8"))
                self.assertEqual(saved["deliveryTestCommand"], valid_8_cd, f"Previous value changed on: {bad}")

            # Pre-existing invalid command on disk displays 需修正 in summary
            raw = json.loads((st_dir / "settings.json").read_text(encoding="utf-8"))
            raw["deliveryTestCommand"] = invalid_9
            (st_dir / "settings.json").write_text(json.dumps(raw, indent=2) + "\n", encoding="utf-8")
            summary = router.format_settings_summary(router.load_settings(st_dir))
            self.assertIn("自定义命令无效，需修正", summary)

    def test_p1_batch_b_cli_parity_tier_semantics_and_lock_timeout(self) -> None:
        import os

        with tempfile.TemporaryDirectory() as tmp:
            st_py = Path(tmp) / "state_py"
            st_js = Path(tmp) / "state_js"

            # 1. New CLI flags: boost-after-plan-approval, free-fallback, plan-fallback, reset-stats
            r_init = run_cli(
                "--plan-tier",
                "paid",
                "--boost",
                "off",
                "--boost-after-plan-approval",
                "on",
                "--free-fallback",
                "off",
                "--plan-fallback",
                "off",
                "--state-dir",
                str(st_py),
                "--json",
            )
            self.assertEqual(r_init.returncode, 0, r_init.stderr)
            s_py = json.loads(r_init.stdout)["settings"]
            self.assertEqual(s_py["planTier"], "paid")
            self.assertFalse(s_py["boostEnabled"])
            self.assertTrue(s_py["boostAfterPlanApproval"])
            self.assertFalse(s_py["freeFallbackEnabled"])
            self.assertFalse(s_py["planFallbackEnabled"])

            # 2. Tier semantic parity: paid + boostEnabled=False then `--plan-tier paid` keeps boostEnabled=False!
            r_same_paid = run_cli("--plan-tier", "paid", "--state-dir", str(st_py), "--json")
            self.assertEqual(r_same_paid.returncode, 0, r_same_paid.stderr)
            self.assertFalse(json.loads(r_same_paid.stdout)["settings"]["boostEnabled"])

            # 3. --reset-stats zeroes stats without changing planTier, boostEnabled, or starPrompt
            raw = json.loads((st_py / "settings.json").read_text(encoding="utf-8"))
            raw["stats"] = {"totalAutoRetries": 7, "lastAutoRetryAt": "2026-01-01T00:00:00Z", "lastAutoRetryConvId": "c9"}
            raw["starPrompt"] = {"state": "dismissed", "triggeredAt": "2026-01-01T00:00:00Z", "resolvedAt": "2026-01-02T00:00:00Z", "milestoneAutoRetries": 7}
            (st_py / "settings.json").write_text(json.dumps(raw, indent=2) + "\n", encoding="utf-8")

            r_reset = run_cli("--reset-stats", "--state-dir", str(st_py), "--json")
            self.assertEqual(r_reset.returncode, 0, r_reset.stderr)
            s_after_reset = json.loads(r_reset.stdout)["settings"]
            self.assertEqual(s_after_reset["stats"]["totalAutoRetries"], 0)
            self.assertEqual(s_after_reset["stats"]["lastAutoRetryAt"], "")
            self.assertEqual(s_after_reset["planTier"], "paid")
            self.assertFalse(s_after_reset["boostEnabled"])
            self.assertEqual(s_after_reset["starPrompt"]["state"], "dismissed")

            # 4. Cross-language parity against JS updateSettings with identical patch sequence
            js_url = (PLUGIN_ROOT / "hooks" / "lib" / "settings.mjs").resolve().as_uri()
            js_code = (
                f"import {{ updateSettings }} from {json.dumps(js_url)};"
                "const d = process.argv[1];"
                "updateSettings(d, { planTier: 'paid', boostEnabled: false, boostAfterPlanApproval: true, freeFallbackEnabled: false, planFallbackEnabled: false });"
                "const out = updateSettings(d, { planTier: 'paid', resetStats: true });"
                "console.log(JSON.stringify(out));"
            )
            js_run = subprocess.run(
                ["node", "--input-type=module", "-e", js_code, str(st_js)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(js_run.returncode, 0, js_run.stderr)
            s_js = json.loads(js_run.stdout)
            for key in (
                "version",
                "planTier",
                "boostEnabled",
                "boostAfterPlanApproval",
                "freeFallbackEnabled",
                "planFallbackEnabled",
                "stats",
            ):
                self.assertEqual(s_after_reset[key], s_js[key], f"JS/Python parity mismatch on {key}")

            # 5. Dirty non-boolean values in settings.json normalize identically to JS
            dirty = {
                "version": 3,
                "planTier": "paid",
                "boostEnabled": "yes",
                "freeFallbackEnabled": "nope",
                "planFallbackEnabled": 0,
                "autoRetryMax": 999,
            }
            (st_py / "settings.json").write_text(json.dumps(dirty), encoding="utf-8")
            norm = router.load_settings(st_py)
            self.assertFalse(norm["boostEnabled"])
            self.assertTrue(norm["freeFallbackEnabled"])
            self.assertTrue(norm["planFallbackEnabled"])
            self.assertEqual(norm["autoRetryMax"], 50)

            # 6. Active .settings.lock timeout aborts cleanly with exit 3, preserves settings.json & foreign lock
            (st_py / "settings.json").write_text(json.dumps(s_after_reset, indent=2) + "\n", encoding="utf-8")
            lock_path = st_py / ".settings.lock"
            lock_path.write_text(json.dumps({"pid": os.getpid(), "token": "keep-holder", "ts": int(router.time.time() * 1000)}) + "\n", encoding="utf-8")
            env_short = dict(os.environ)
            env_short["AGY_CMD_SETTINGS_LOCK_WAIT_MS"] = "50"
            r_locked = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "--auto-retry", "9", "--state-dir", str(st_py), "--json"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=env_short,
                check=False,
            )
            self.assertEqual(r_locked.returncode, 3, r_locked.stderr)
            lock_err = json.loads(r_locked.stdout)
            self.assertEqual(lock_err["ok"], False)
            self.assertEqual(lock_err["code"], "SETTINGS_LOCK_TIMEOUT")
            self.assertEqual(lock_err["retryable"], True)
            self.assertEqual(json.loads(lock_path.read_text(encoding="utf-8"))["token"], "keep-holder")
            self.assertEqual(router.load_settings(st_py)["autoRetryMax"], 3)

    def test_p1_batch_b_shared_install_transaction_recovery_and_python_compat(self) -> None:
        import ast
        import hashlib
        import os
        import shutil
        import zipfile

        # 1. Python 3.8+ AST compatibility check (no write_text(newline=...), no removeprefix/removesuffix)
        source_text = SCRIPT_PATH.read_text(encoding="utf-8")
        tree = ast.parse(source_text)
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                if node.func.attr == "write_text":
                    kw_names = {kw.arg for kw in node.keywords}
                    self.assertNotIn("newline", kw_names, "Path.write_text(newline=...) breaks Python < 3.10")
                self.assertNotIn(node.func.attr, ("removeprefix", "removesuffix"), "str.removeprefix breaks Python 3.8")

        # 2. Pinned-release remote installer static checks & version alignment
        pkg_ver = json.loads((PLUGIN_ROOT / "package.json").read_text(encoding="utf-8"))["version"]
        expected_tag = f"v{pkg_ver}"
        for rel_name in ("install.ps1", "install.sh", "README.md", "README.zh-CN.md"):
            txt = (PLUGIN_ROOT / rel_name).read_text(encoding="utf-8")
            self.assertNotIn("archive/refs/heads/main", txt, f"{rel_name} must not download mutable main archive")
            self.assertNotIn("/main/install.", txt, f"{rel_name} must not point one-line installer at mutable main")
            self.assertIn(expected_tag, txt, f"{rel_name} must reference pinned tag {expected_tag}")
        for script_name in ("install.ps1", "install.sh"):
            txt = (PLUGIN_ROOT / script_name).read_text(encoding="utf-8")
            self.assertNotIn("git clone", txt, f"{script_name} must not git clone mutable default branch")

        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp) / "cfg"
            st_dir = Path(tmp) / "state"
            p_dir = cfg_dir / "plugins" / "agy-cmd"

            # 3. Staged Python install preserves pinned sidecar Node path, .local.md, .gitignore, removes obsolete files, and passes --sync-check
            self.assertEqual(run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json").returncode, 0)
            sc_path = p_dir / "sidecars" / "panel" / "sidecar.json"
            sc_obj = json.loads(sc_path.read_text(encoding="utf-8"))
            pinned_node = r"C:\Program Files\nodejs\node.exe" if os.name == "nt" else "/usr/local/bin/node"
            sc_obj["command"] = pinned_node
            sc_path.write_text(json.dumps(sc_obj, indent=2) + "\n", encoding="utf-8")
            (p_dir / "rules" / "custom.local.md").write_text("# local rule\n", encoding="utf-8")
            (p_dir / ".gitignore").write_text("*.tmp\n", encoding="utf-8")
            (p_dir / "obsolete-artifact.txt").write_text("stale\n", encoding="utf-8")

            r_reinstall = run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(r_reinstall.returncode, 0, r_reinstall.stderr)
            self.assertEqual(json.loads(sc_path.read_text(encoding="utf-8"))["command"], pinned_node)
            self.assertEqual((p_dir / "rules" / "custom.local.md").read_text(encoding="utf-8"), "# local rule\n")
            self.assertTrue((p_dir / ".gitignore").is_file())
            self.assertFalse((p_dir / "obsolete-artifact.txt").exists())
            r_sync = run_cli("--sync-check", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(r_sync.returncode, 0, r_sync.stdout)

            # 4. Injected mid-replace failure rolls back cleanly without leaving marker or corrupting files
            orig_common = (p_dir / "hooks" / "lib" / "common.mjs").read_text(encoding="utf-8")
            with self.assertRaises(RuntimeError):
                router.sync_plugin_bundle_if_needed(p_dir, _fail_after_moves=3)
            self.assertFalse((p_dir / router.UPDATE_MARKER_NAME).exists())
            self.assertEqual((p_dir / "hooks" / "lib" / "common.mjs").read_text(encoding="utf-8"), orig_common)

            # 5. Active live-PID marker from Sidecar blocks concurrent Python --install with busy (exit 3)
            marker_path = p_dir / router.UPDATE_MARKER_NAME
            marker_path.write_text(
                json.dumps({"schemaVersion": 2, "pid": os.getpid(), "phase": "replacing", "startedAt": int(router.time.time() * 1000)}) + "\n",
                encoding="utf-8",
            )
            r_busy = run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(r_busy.returncode, 3, r_busy.stdout)
            self.assertEqual(json.loads(r_busy.stdout)["reason"], "busy")
            marker_path.unlink()

            # 6. Simulated dead-PID interrupted Sidecar update is automatically recovered by Python --install
            work_dir = p_dir.parent / ".agy-cmd-update-pyrec1"
            (work_dir / "next" / "hooks").mkdir(parents=True, exist_ok=True)
            (work_dir / "backup" / "prev" / "hooks").mkdir(parents=True, exist_ok=True)
            shutil.move(str(p_dir / "hooks" / "stop.mjs"), str(work_dir / "backup" / "prev" / "hooks" / "stop.mjs"))
            (work_dir / "journal.json").write_text(
                json.dumps({
                    "schemaVersion": 2,
                    "token": "tok-pyrec",
                    "previousVersion": pkg_ver,
                    "targetVersion": "9.9.9",
                    "freshInstall": False,
                    "orderedInstall": ["hooks/stop.mjs"],
                    "preexistingPaths": ["hooks/stop.mjs"],
                    "obsoleteFiles": [],
                }),
                encoding="utf-8",
            )
            marker_path.write_text(
                json.dumps({
                    "schemaVersion": 2,
                    "pid": 99999999,
                    "token": "tok-pyrec",
                    "phase": "replacing",
                    "startedAt": int(router.time.time() * 1000) - 5000,
                    "previousVersion": pkg_ver,
                    "workDirName": work_dir.name,
                    "journalFile": "journal.json",
                }) + "\n",
                encoding="utf-8",
            )
            r_rec = run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(r_rec.returncode, 0, r_rec.stderr)
            self.assertTrue((p_dir / "hooks" / "stop.mjs").is_file())
            self.assertFalse(marker_path.exists())
            self.assertFalse(work_dir.exists())

            # 7. Real Windows PowerShell offline --archive + --checksums verification test
            if os.name == "nt" and shutil.which("powershell"):
                zip_path = Path(tmp) / f"agy-cmd-{expected_tag}.zip"
                with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                    for root_name in router.BUNDLE_ROOT_FILES:
                        fp = PLUGIN_ROOT / root_name
                        if fp.is_file():
                            zf.write(fp, f"agy-cmd-{expected_tag}/{root_name}")
                    for d_name in router.BUNDLE_DIRS:
                        d_root = PLUGIN_ROOT / d_name
                        if not d_root.is_dir():
                            continue
                        for fp in sorted(d_root.rglob("*")):
                            if fp.is_file() and "__pycache__" not in fp.parts and fp.suffix not in (".pyc", ".pyo"):
                                zf.write(fp, f"agy-cmd-{expected_tag}/{fp.relative_to(PLUGIN_ROOT).as_posix()}")
                actual_sha = hashlib.sha256(zip_path.read_bytes()).hexdigest()
                good_sums = Path(tmp) / "SHA256SUMS.txt"
                good_sums.write_text(f"{actual_sha}  {zip_path.name}\n", encoding="utf-8")
                bad_sums = Path(tmp) / "BAD_SUMS.txt"
                bad_sums.write_text(f"{'0' * 64}  {zip_path.name}\n", encoding="utf-8")

                ps_cfg_bad = Path(tmp) / "ps_cfg_bad"
                ps_bad = subprocess.run(
                    [
                        "powershell",
                        "-NoProfile",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-File",
                        str(PLUGIN_ROOT / "install.ps1"),
                        "--archive",
                        str(zip_path),
                        "--checksums",
                        str(bad_sums),
                        "--config-dir",
                        str(ps_cfg_bad),
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    check=False,
                )
                self.assertNotEqual(ps_bad.returncode, 0)
                self.assertFalse((ps_cfg_bad / "plugins" / "agy-cmd").exists())

                ps_bad_ver = subprocess.run(
                    [
                        "powershell",
                        "-NoProfile",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-File",
                        str(PLUGIN_ROOT / "install.ps1"),
                        "--version",
                        "main",
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    check=False,
                )
                self.assertNotEqual(ps_bad_ver.returncode, 0)

                ps_cfg_ok = Path(tmp) / "ps_cfg_ok"
                ps_st_ok = Path(tmp) / "ps_st_ok"
                ps_ok = subprocess.run(
                    [
                        "powershell",
                        "-NoProfile",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-File",
                        str(PLUGIN_ROOT / "install.ps1"),
                        "--archive",
                        str(zip_path),
                        "--checksums",
                        str(good_sums),
                        "--config-dir",
                        str(ps_cfg_ok),
                        "--state-dir",
                        str(ps_st_ok),
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    check=False,
                )
                self.assertEqual(ps_ok.returncode, 0, ps_ok.stderr + ps_ok.stdout)
                self.assertTrue((ps_cfg_ok / "plugins" / "agy-cmd" / "plugin.json").is_file())

    def test_p2_shared_parity_fixtures_match_python_validators(self) -> None:
        fixtures = json.loads((PLUGIN_ROOT / "test" / "fixtures" / "parity-samples.json").read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            p_dir = Path(tmp)
            (p_dir / "agents").mkdir(parents=True, exist_ok=True)
            role_path = p_dir / "agents" / "cmd-verifier.md"
            for sample in fixtures["verifierRoleSamples"]:
                role_path.write_text(sample["content"], encoding="utf-8")
                issues = router.validate_verifier(p_dir)
                self.assertEqual(
                    len(issues) == 0,
                    sample["valid"],
                    f"Python verifier parity mismatch on {sample['name']}: {issues}",
                )
        for sample in fixtures["customCommandSamples"]:
            ok, normalized, err = router.inspect_delivery_test_command(sample["cmd"])
            self.assertEqual(
                ok,
                sample["valid"],
                f"Python custom command parity mismatch on {sample['cmd']!r}: {err}",
            )
            if "normalized" in sample:
                self.assertEqual(
                    normalized,
                    sample["normalized"],
                    f"Python custom command normalized mismatch on {sample['cmd']!r}",
                )

    def test_lightweight_tier_query_fast_path_and_config_rev(self) -> None:
        import os

        stripped_env = dict(os.environ)
        stripped_env.pop("PATH", None)
        stripped_env.pop("Path", None)
        py_dir = str(Path(sys.executable).resolve().parent)
        stripped_env["PATH"] = py_dir
        if os.name == "nt":
            stripped_env["Path"] = py_dir

        def run_stripped(*cli_args: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [sys.executable, str(SCRIPT_PATH), *cli_args],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=stripped_env,
                check=False,
            )

        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp) / "cfg"
            st_dir = Path(tmp) / "state"

            # 1. Uninstalled / empty state still returns deterministic defaults with configRev
            empty_res = run_stripped("--tier", "--json", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(empty_res.returncode, 0, empty_res.stderr)
            empty_data = json.loads(empty_res.stdout)
            self.assertEqual(empty_data["ok"], True)
            self.assertIsNone(empty_data["mode"])
            self.assertEqual(empty_data["planTier"], "free")
            self.assertEqual(empty_data["boostEnabled"], False)
            self.assertRegex(empty_data["configRev"], r"^[0-9a-f]{16}$")
            self.assertNotIn(router.GITHUB_REPO_URL, empty_res.stdout)

            # 2. Standalone mode exposes planTier/boostEnabled/configRev (unlike --status --json standalone)
            inst_standalone = run_cli("--install", "--standalone", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(inst_standalone.returncode, 0, inst_standalone.stderr)
            standalone_tier = run_stripped("--tier", "--json", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(standalone_tier.returncode, 0, standalone_tier.stderr)
            standalone_data = json.loads(standalone_tier.stdout)
            self.assertEqual(standalone_data["mode"], "standalone")
            self.assertEqual(standalone_data["planTier"], "free")
            self.assertEqual(standalone_data["configRev"], empty_data["configRev"])

            # 3. Plugin mode skips full installation integrity checks (even broken/drifted plugin dir returns ok: true)
            broken_plugin = cfg_dir / "plugins" / "agy-cmd"
            broken_plugin.mkdir(parents=True, exist_ok=True)
            (broken_plugin / "plugin.json").write_text('{"name":"agy-cmd","version":"2.8.0"}\n', encoding="utf-8")
            plugin_tier = run_stripped("--tier", "--json", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(plugin_tier.returncode, 0, plugin_tier.stderr)
            plugin_data = json.loads(plugin_tier.stdout)
            self.assertEqual(plugin_data["ok"], True)
            self.assertEqual(plugin_data["mode"], "plugin")
            self.assertEqual(plugin_data["planTier"], "free")

            # 4. Settings mutation updates planTier/boostEnabled and deterministically advances configRev
            mut = run_cli("--plan-tier", "paid", "--boost", "on", "--state-dir", str(st_dir), "--json")
            self.assertEqual(mut.returncode, 0, mut.stderr)
            paid_tier_1 = json.loads(
                run_stripped("--tier", "--json", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir)).stdout
            )
            paid_tier_2 = json.loads(
                run_stripped("--tier", "--json", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir)).stdout
            )
            self.assertEqual(paid_tier_1["planTier"], "paid")
            self.assertEqual(paid_tier_1["boostEnabled"], True)
            self.assertNotEqual(paid_tier_1["configRev"], plugin_data["configRev"])
            self.assertEqual(paid_tier_1["configRev"], paid_tier_2["configRev"])

            # 5. Plain text output omits Star hint and prints concise tier summary
            plain_tier = run_stripped("--tier", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir))
            self.assertEqual(plain_tier.returncode, 0, plain_tier.stderr)
            self.assertIn("paid", plain_tier.stdout)
            self.assertIn(paid_tier_1["configRev"], plain_tier.stdout)
            self.assertNotIn(router.GITHUB_REPO_URL, plain_tier.stdout)

    def test_phase3_installers_version_guards_timeouts_and_line_endings(self) -> None:
        sh_bytes = (PLUGIN_ROOT / "install.sh").read_bytes()
        ps_bytes = (PLUGIN_ROOT / "install.ps1").read_bytes()
        self.assertNotIn(b"\r", sh_bytes, "install.sh must remain pure LF")
        self.assertIn(b"\r\n", ps_bytes, "install.ps1 must retain CRLF line endings")

        sh_text = sh_bytes.decode("utf-8")
        ps_text = ps_bytes.decode("utf-8")
        self.assertIn("process.versions.node", sh_text)
        self.assertIn("sys.version_info >= (3, 8)", sh_text)
        self.assertIn("--connect-timeout", sh_text)
        self.assertIn("--max-time", sh_text)
        self.assertIn("AbortSignal.timeout", sh_text)

        self.assertIn("process.versions.node", ps_text)
        self.assertIn("sys.version_info >= (3, 8)", ps_text)
        self.assertIn("-TimeoutSec", ps_text)
        self.assertIn('redirect:"manual"', sh_text)
        self.assertIn("trap 'exit 130' INT", sh_text)
        self.assertIn("trap 'exit 143' TERM", sh_text)
        self.assertIn('zf.open(info, "r")', sh_text)
        self.assertNotIn("zf.extractall", sh_text)
        self.assertIn("AllowAutoRedirect = $false", ps_text)
        self.assertIn('$ErrorActionPreference = "Continue"', ps_text)
        self.assertIn('zf.open(info, "r")', ps_text)
        self.assertNotIn("zf.extractall", ps_text)

    def test_light_executor_cli_and_legacy_normalization(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            path = state / "settings.json"
            for legacy in (
                {"version": 1},
                {"version": 3, "lightExecutorMode": "invalid", "lightExecutorModel": "pro"},
                {"version": 3, "lightExecutorMode": True, "lightExecutorModel": 123},
            ):
                path.write_text(json.dumps(legacy), encoding="utf-8")
                loaded = router.load_settings(state)
                self.assertEqual(loaded["lightExecutorMode"], "off")
                self.assertEqual(loaded["lightExecutorModel"], "flash")

            def set_option(*args: str) -> dict:
                result = run_cli(*args, "--state-dir", tmp, "--json")
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(result.stdout)["settings"]

            plan_on = set_option("--light-executor", "plan_approved", "--light-executor-model", "flash_lite")
            self.assertEqual(plan_on["lightExecutorMode"], "plan_approved")
            self.assertEqual(plan_on["lightExecutorModel"], "flash_lite")
            self.assertEqual(plan_on["planTier"], "free")
            self.assertIn("获批后派工·内置 self(flash_lite, 1x)", router.format_settings_summary(plan_on))

            auto_on = set_option("--light-executor", "auto", "--light-executor-model", "flash")
            self.assertEqual(auto_on["lightExecutorMode"], "auto")
            self.assertEqual(auto_on["lightExecutorModel"], "flash")
            self.assertIn("全自动一条龙·内置 self(flash, 1x)", router.format_settings_summary(auto_on))

            off = set_option("--light-executor", "off")
            self.assertEqual(off["lightExecutorMode"], "off")
            self.assertEqual(off["lightExecutorModel"], "flash")
            self.assertIn("轻执行=关闭", router.format_settings_summary(off))

            bad_pro = run_cli("--light-executor-model", "pro", "--state-dir", tmp)
            self.assertNotEqual(bad_pro.returncode, 0)
            bad_mode = run_cli("--light-executor", "always", "--state-dir", tmp)
            self.assertNotEqual(bad_mode.returncode, 0)

    def test_pre_plan_review_cli_and_legacy_normalization(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            path = state / "settings.json"
            for legacy in (
                {"version": 1},
                {"version": 2, "prePlanReviewEnabled": "true"},
                {"version": 3, "prePlanReviewEnabled": 1},
            ):
                path.write_text(json.dumps(legacy), encoding="utf-8")
                self.assertFalse(router.load_settings(state)["prePlanReviewEnabled"])

            def set_option(*args: str) -> dict:
                result = run_cli(*args, "--state-dir", tmp, "--json")
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(result.stdout)["settings"]

            enabled = set_option("--pre-plan-review", "on")
            self.assertTrue(enabled["prePlanReviewEnabled"])
            self.assertEqual(enabled["planTier"], "free")
            self.assertFalse(enabled["boostEnabled"])
            self.assertIn("写前计划冷审=开启（1x research）", router.format_settings_summary(enabled))

            paid_enabled = set_option("--plan-tier", "paid")
            self.assertTrue(paid_enabled["prePlanReviewEnabled"])
            self.assertIn("写前计划冷审=开启（1x research）", router.format_settings_summary(paid_enabled))

            disabled = set_option("--pre-plan-review", "off")
            self.assertFalse(disabled["prePlanReviewEnabled"])
            self.assertEqual(disabled["planTier"], "paid")
            self.assertIn("写前计划冷审=关闭", router.format_settings_summary(disabled))

            bad_val = run_cli("--pre-plan-review", "always", "--state-dir", tmp)
            self.assertNotEqual(bad_val.returncode, 0)

            detector_src = (PLUGIN_ROOT / "hooks/lib/detector.mjs").read_text(encoding="utf-8")
            self.assertIn("Plan Reconciliation:", detector_src)
            self.assertIn("已实现 / 遗漏 / 偏离原方案", detector_src)
            self.assertIn("pre_plan_cold_review", detector_src)
            self.assertNotIn("TypeName='cmd-verifier'", detector_src)
            self.assertNotIn('"dart-reviewer"', detector_src)

    def test_review_r1_r3_r5_git_guard_inplace_recovery_and_preflight_cleanup(self) -> None:
        pkg_ver = json.loads((PLUGIN_ROOT / "package.json").read_text(encoding="utf-8"))["version"]
        with tempfile.TemporaryDirectory() as tmp:
            # Review #1: Overwrite install must refuse to touch a Git checkout (.git dir or file + untracked work)
            git_cfg = Path(tmp) / "git-cfg"
            git_state = Path(tmp) / "git-state"
            git_plugin = git_cfg / "plugins" / "agy-cmd"
            (git_plugin / ".git").mkdir(parents=True)
            (git_plugin / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
            (git_plugin / "my-local-notes.md").write_text("do not delete\n", encoding="utf-8")

            r_git = run_cli("--install", "--config-dir", str(git_cfg), "--state-dir", str(git_state), "--json")
            self.assertEqual(r_git.returncode, 2, r_git.stdout + r_git.stderr)
            self.assertEqual(json.loads(r_git.stdout)["reason"], "gitCheckout")
            self.assertTrue((git_plugin / ".git" / "HEAD").is_file())
            self.assertEqual((git_plugin / "my-local-notes.md").read_text(encoding="utf-8"), "do not delete\n")
            self.assertFalse((git_plugin / router.UPDATE_MARKER_NAME).exists())

            # Review #5: Pre-flight pathConflict (README.md occupied by directory) cleans staging marker & temp workDir
            conflict_cfg = Path(tmp) / "conflict-cfg"
            conflict_state = Path(tmp) / "conflict-state"
            conflict_plugin = conflict_cfg / "plugins" / "agy-cmd"
            (conflict_plugin / "README.md").mkdir(parents=True)

            r_conf = run_cli(
                "--install", "--config-dir", str(conflict_cfg), "--state-dir", str(conflict_state), "--json"
            )
            self.assertEqual(r_conf.returncode, 2, r_conf.stdout + r_conf.stderr)
            self.assertEqual(json.loads(r_conf.stdout)["reason"], "pathConflict")
            self.assertFalse(
                (conflict_plugin / router.UPDATE_MARKER_NAME).exists(),
                "pre-flight failure must not leave orphaned staging marker",
            )
            leftover_work = list(conflict_plugin.parent.glob(f"{router.UPDATE_WORK_PREFIX}*"))
            self.assertEqual(leftover_work, [])

            # Review #3: Installed CLI run in-place (src == dst) recovers unfinished transaction even if plugin.json was moved
            rec_cfg = Path(tmp) / "rec-cfg"
            rec_state = Path(tmp) / "rec-state"
            rec_plugin = rec_cfg / "plugins" / "agy-cmd"
            r_inst = run_cli("--install", "--config-dir", str(rec_cfg), "--state-dir", str(rec_state), "--json")
            self.assertEqual(r_inst.returncode, 0, r_inst.stderr)

            work_dir = rec_plugin.parent / ".agy-cmd-update-inplace1"
            (work_dir / "next" / "hooks").mkdir(parents=True, exist_ok=True)
            (work_dir / "backup" / "prev" / "hooks").mkdir(parents=True, exist_ok=True)
            shutil.move(str(rec_plugin / "hooks" / "stop.mjs"), str(work_dir / "backup" / "prev" / "hooks" / "stop.mjs"))
            shutil.move(str(rec_plugin / "plugin.json"), str(work_dir / "backup" / "prev" / "plugin.json"))
            (work_dir / "journal.json").write_text(
                json.dumps({
                    "schemaVersion": 2,
                    "token": "tok-inplace-r3",
                    "previousVersion": pkg_ver,
                    "targetVersion": "9.9.9",
                    "freshInstall": False,
                    "orderedInstall": ["hooks/stop.mjs", "plugin.json"],
                    "preexistingPaths": ["hooks/stop.mjs", "plugin.json"],
                    "obsoleteFiles": [],
                }),
                encoding="utf-8",
            )
            marker_path = rec_plugin / router.UPDATE_MARKER_NAME
            marker_path.write_text(
                json.dumps({
                    "schemaVersion": 2,
                    "pid": 99999999,
                    "token": "tok-inplace-r3",
                    "phase": "replacing",
                    "startedAt": int(router.time.time() * 1000) - 5000,
                    "previousVersion": pkg_ver,
                    "workDirName": work_dir.name,
                    "journalFile": "journal.json",
                }) + "\n",
                encoding="utf-8",
            )

            installed_cli = rec_plugin / "skills" / "agy-cmd" / "scripts" / "setup_auto_router.py"
            r_inplace = subprocess.run(
                [sys.executable, str(installed_cli), "--install", "--config-dir", str(rec_cfg), "--state-dir", str(rec_state), "--json"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(r_inplace.returncode, 0, r_inplace.stdout + r_inplace.stderr)
            self.assertTrue((rec_plugin / "hooks" / "stop.mjs").is_file())
            self.assertTrue((rec_plugin / "plugin.json").is_file())
            self.assertFalse(marker_path.exists())
            self.assertFalse(work_dir.exists())

    def test_review_r14_r15_live_lock_bom_and_corrupt_settings(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            st_dir = Path(tmp) / "state"
            st_dir.mkdir(parents=True)

            # Review #14: Live PID holding lock > 2s must NOT be stolen
            lock_path = st_dir / ".settings.lock"
            old_ts = router.time.time() - 5.0
            lock_path.write_text(
                json.dumps({"pid": 888881, "token": "py-live-owner", "ts": int(old_ts * 1000)}) + "\n",
                encoding="utf-8",
            )
            os.utime(lock_path, (old_ts, old_ts))
            with self.assertRaises(router.SettingsLockTimeoutError):
                with router._with_settings_lock(st_dir, max_wait_sec=0.06, stale_sec=2.0, pid_alive_fn=lambda _: True):
                    pass
            self.assertEqual(json.loads(lock_path.read_text(encoding="utf-8"))["token"], "py-live-owner")
            # Dead PID is reclaimed cleanly
            with router._with_settings_lock(st_dir, max_wait_sec=0.2, stale_sec=2.0, pid_alive_fn=lambda _: False):
                pass
            self.assertFalse(lock_path.exists())

            # Review #15: UTF-8 BOM settings.json preserves paid/boost/stats on CLI save
            settings_path = st_dir / "settings.json"
            orig = {
                "version": 3,
                "planTier": "paid",
                "boostEnabled": True,
                "autoRetryMax": 3,
                "stats": {"totalAutoRetries": 17, "lastAutoRetryAt": "2026-12-01T00:00:00Z", "lastAutoRetryConvId": "c1"},
            }
            settings_path.write_bytes(("\ufeff" + json.dumps(orig, indent=2) + "\n").encode("utf-8"))
            r_bom = run_cli("--auto-retry", "4", "--state-dir", str(st_dir), "--json")
            self.assertEqual(r_bom.returncode, 0, r_bom.stdout + r_bom.stderr)
            saved = json.loads(r_bom.stdout)["settings"]
            self.assertEqual(saved["planTier"], "paid")
            self.assertTrue(saved["boostEnabled"])
            self.assertEqual(saved["autoRetryMax"], 4)
            self.assertEqual(saved["stats"]["totalAutoRetries"], 17)

            # Corrupt settings.json is preserved and CLI returns structured error
            corrupt_raw = "{not valid json"
            settings_path.write_text(corrupt_raw, encoding="utf-8")
            r_bad = run_cli("--auto-retry", "5", "--state-dir", str(st_dir), "--json")
            self.assertEqual(r_bad.returncode, 2, r_bad.stdout + r_bad.stderr)
            self.assertEqual(json.loads(r_bad.stdout)["code"], "SETTINGS_CORRUPT")
            self.assertEqual(settings_path.read_text(encoding="utf-8"), corrupt_raw)

    def test_retry_interrupted_rollback_preserves_all_bootstrap_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "plugins" / "agy-cmd"
            work = root.parent / ".agy-cmd-update-retry"
            prev = work / "backup" / "prev"
            files = ["hooks/stop.mjs", *router.REPLACE_TAIL_FILES]
            for rel in files:
                for directory, content in ((root, "new"), (prev, "old")):
                    dest = directory / rel
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_text(content if rel != "plugin.json" else json.dumps({"version": content}))
            (work / "next").mkdir()
            journal = {
                "orderedInstall": files, "preexistingPaths": files, "obsoleteFiles": [],
                "previousVersion": "old", "freshInstall": False, "token": "retry",
            }
            (work / "journal.json").write_text(json.dumps(journal))
            marker = root / router.UPDATE_MARKER_NAME
            marker.write_text(json.dumps({
                "phase": "recovery", "token": "retry", "workDirName": work.name
            }))
            move = router._move_path

            def blocked_stop(src: Path, dest: Path) -> None:
                if src == root / "hooks/stop.mjs":
                    raise PermissionError("temporarily locked")
                move(src, dest)

            with patch.object(router, "_move_path", blocked_stop):
                with self.assertRaises(router.UpdateTransactionError):
                    router.recover_interrupted_update(root)
            self.assertEqual(router._read_plugin_version(root), "old")
            self.assertTrue(marker.exists())
            # Consume two backups as older clients did; one retry also moved the restored file into next/.
            self.assertIn("hooks/bootstrap.mjs", router.REPLACE_TAIL_FILES)
            self.assertEqual(router.REPLACE_TAIL_FILES[-1], "plugin.json")
            cli = "skills/agy-cmd/scripts/setup_auto_router.py"
            server = "sidecars/panel/server.mjs"
            self.assertIn(cli, router.REPLACE_TAIL_FILES)
            self.assertIn(server, router.REPLACE_TAIL_FILES)
            (prev / cli).unlink()
            (prev / server).unlink()
            move(root / server, work / "next" / server)
            self.assertEqual(router.recover_interrupted_update(root)["status"], "recovered")
            self.assertFalse(marker.exists())
            self.assertFalse(work.exists())
            for rel in files[:-1]:
                self.assertEqual((root / rel).read_text(), "old")
            self.assertEqual(router._read_plugin_version(root), "old")

    def test_standalone_reinstall_only_removes_unmodified_managed_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "source" / "skills" / "agy-cmd"
            shutil.copytree(PLUGIN_ROOT / "skills" / "agy-cmd", source, ignore=shutil.ignore_patterns("__pycache__"))
            cfg = Path(tmp) / "cfg"
            dest = cfg / "skills" / "agy-cmd"
            dest.mkdir(parents=True)
            (dest / "SKILL.md").write_text("old release", encoding="utf-8")
            (dest / "local-notes.md").write_text("user notes", encoding="utf-8")
            for name in ("retired.md", "edited.md"):
                (source / name).write_text("from package", encoding="utf-8")
            cli = source / "scripts" / "setup_auto_router.py"

            def reinstall() -> None:
                result = subprocess.run(
                    [sys.executable, str(cli), "--install", "--standalone", "--config-dir", str(cfg),
                     "--state-dir", str(Path(tmp) / "state"), "--json"],
                    text=True, encoding="utf-8", capture_output=True, check=False,
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

            reinstall()
            self.assertEqual((dest / "SKILL.md").read_bytes(), (source / "SKILL.md").read_bytes().replace(b"\r\n", b"\n"))
            self.assertEqual((dest / "local-notes.md").read_text(), "user notes")
            (dest / "edited.md").write_text("user edits", encoding="utf-8")
            for name in ("retired.md", "edited.md"):
                (source / name).unlink()
            reinstall()
            self.assertFalse((dest / "retired.md").exists())
            self.assertEqual((dest / "edited.md").read_text(), "user edits")
            self.assertEqual((dest / "local-notes.md").read_text(), "user notes")

    def test_review_r16_r17_r18_inplace_sync_check_standalone_skill_and_env_config_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            # Review #16: Installed CLI --sync-check --json catches missing hooks/lib/state.mjs even in-place
            p_cfg = Path(tmp) / "p-cfg"
            p_state = Path(tmp) / "p-state"
            r_inst = run_cli("--install", "--config-dir", str(p_cfg), "--state-dir", str(p_state), "--json")
            self.assertEqual(r_inst.returncode, 0, r_inst.stderr)
            installed_root = p_cfg / "plugins" / "agy-cmd"
            installed_cli = installed_root / "skills" / "agy-cmd" / "scripts" / "setup_auto_router.py"
            (installed_root / "hooks" / "lib" / "state.mjs").unlink()

            r_chk_missing = subprocess.run(
                [sys.executable, str(installed_cli), "--sync-check", "--config-dir", str(p_cfg), "--json"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(r_chk_missing.returncode, 2, r_chk_missing.stdout)
            parsed_missing = json.loads(r_chk_missing.stdout)
            self.assertFalse(parsed_missing["ok"])
            self.assertTrue(any("state.mjs" in item for item in parsed_missing["issues"]))

            # Review #17: Standalone reinstall updates stale SKILL.md and --sync-check detects skill drift
            sa_cfg = Path(tmp) / "sa-cfg"
            r_sa1 = run_cli("--install", "--standalone", "--config-dir", str(sa_cfg), "--json")
            self.assertEqual(r_sa1.returncode, 0, r_sa1.stderr)
            skill_md = sa_cfg / "skills" / "agy-cmd" / "SKILL.md"
            skill_md.write_text("# agy-cmd v2.13.2 stale\n", encoding="utf-8")

            r_sa_drift = run_cli("--sync-check", "--standalone", "--config-dir", str(sa_cfg), "--json")
            self.assertEqual(r_sa_drift.returncode, 2, r_sa_drift.stdout)
            self.assertFalse(json.loads(r_sa_drift.stdout)["ok"])

            r_sa2 = run_cli("--install", "--standalone", "--config-dir", str(sa_cfg), "--json")
            self.assertEqual(r_sa2.returncode, 0, r_sa2.stderr)
            self.assertNotIn("v2.13.2 stale", skill_md.read_text(encoding="utf-8"))
            r_sa_ok = run_cli("--sync-check", "--standalone", "--config-dir", str(sa_cfg), "--json")
            self.assertEqual(r_sa_ok.returncode, 0, r_sa_ok.stdout)
            self.assertTrue(json.loads(r_sa_ok.stdout)["ok"])

            # Review #18: CLI honors ANTIGRAVITY_CONFIG_DIR / GEMINI_CONFIG_DIR / GEMINI_HOME without --config-dir
            env_custom = os.environ.copy()
            env_custom["ANTIGRAVITY_CONFIG_DIR"] = str(sa_cfg)
            env_custom.pop("GEMINI_CONFIG_DIR", None)
            r_env_status = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "--status", "--json"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=env_custom,
                check=False,
            )
            self.assertEqual(r_env_status.returncode, 0, r_env_status.stdout + r_env_status.stderr)
            status_obj = json.loads(r_env_status.stdout)
            self.assertTrue(status_obj["installed"])
            self.assertEqual(status_obj["mode"], "standalone")
            self.assertTrue(status_obj["ok"])

            # Relative ANTIGRAVITY_CONFIG_DIR is ignored and falls back to GEMINI_CONFIG_DIR
            env_rel = os.environ.copy()
            env_rel["ANTIGRAVITY_CONFIG_DIR"] = "relative/path"
            env_rel["GEMINI_CONFIG_DIR"] = str(sa_cfg)
            r_rel_status = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "--status", "--json"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=env_rel,
                check=False,
            )
            self.assertEqual(r_rel_status.returncode, 0, r_rel_status.stdout)
            self.assertTrue(json.loads(r_rel_status.stdout)["installed"])

    def test_antigravity_gemini_dir_config_and_state_parity(self) -> None:
        env_keys = (
            "ANTIGRAVITY_CONFIG_DIR",
            "GEMINI_CONFIG_DIR",
            "ANTIGRAVITY_GEMINI_DIR",
            "GEMINI_HOME",
            "AGY_CMD_STATE_DIR",
            "PLUGIN_DATA",
            "USERPROFILE",
            "HOME",
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            agy_cfg = root / "agy-cfg"
            gem_cfg = root / "gem-cfg"
            agy_gemini = root / "custom-gemini"
            gem_home = root / "gem-home"
            user_home = root / "user-home"
            custom_state = root / "custom-state"
            plugin_data_sibling = root / "plugin_data" / "agy-dart"

            base_clean = {k: v for k, v in os.environ.items() if k not in env_keys}
            base_clean["USERPROFILE"] = str(user_home)
            base_clean["HOME"] = str(user_home)

            # 1. resolve_config_dir precedence & strict-absolute validation
            with patch.dict(
                os.environ,
                {
                    **base_clean,
                    "ANTIGRAVITY_CONFIG_DIR": str(agy_cfg),
                    "GEMINI_CONFIG_DIR": str(gem_cfg),
                    "ANTIGRAVITY_GEMINI_DIR": str(agy_gemini),
                    "GEMINI_HOME": str(gem_home),
                },
                clear=True,
            ):
                self.assertEqual(router.resolve_config_dir(None), agy_cfg.resolve())

            with patch.dict(
                os.environ,
                {
                    **base_clean,
                    "GEMINI_CONFIG_DIR": str(gem_cfg),
                    "ANTIGRAVITY_GEMINI_DIR": str(agy_gemini),
                    "GEMINI_HOME": str(gem_home),
                },
                clear=True,
            ):
                self.assertEqual(router.resolve_config_dir(None), gem_cfg.resolve())

            with patch.dict(
                os.environ,
                {
                    **base_clean,
                    "ANTIGRAVITY_GEMINI_DIR": str(agy_gemini),
                    "GEMINI_HOME": str(gem_home),
                },
                clear=True,
            ):
                self.assertEqual(router.resolve_config_dir(None), agy_gemini.resolve() / "config")

            # Relative ANTIGRAVITY_GEMINI_DIR falls through to GEMINI_HOME, then USERPROFILE/HOME
            with patch.dict(
                os.environ,
                {
                    **base_clean,
                    "ANTIGRAVITY_GEMINI_DIR": "relative/gemini",
                    "GEMINI_HOME": str(gem_home),
                },
                clear=True,
            ):
                self.assertEqual(router.resolve_config_dir(None), gem_home.resolve() / ".gemini" / "config")

            with patch.dict(
                os.environ,
                {
                    **base_clean,
                    "ANTIGRAVITY_GEMINI_DIR": "./relative-only",
                },
                clear=True,
            ):
                self.assertEqual(router.resolve_config_dir(None), user_home.resolve() / ".gemini" / "config")

            if os.name == "nt":
                with patch.dict(
                    os.environ,
                    {
                        **base_clean,
                        "ANTIGRAVITY_GEMINI_DIR": r"\drive-relative\gemini",
                        "GEMINI_HOME": str(gem_home),
                    },
                    clear=True,
                ):
                    self.assertEqual(router.resolve_config_dir(None), gem_home.resolve() / ".gemini" / "config")

            # 2. resolve_state_dir precedence & strict-absolute validation
            with patch.dict(
                os.environ,
                {
                    **base_clean,
                    "AGY_CMD_STATE_DIR": str(custom_state),
                    "PLUGIN_DATA": str(plugin_data_sibling),
                    "ANTIGRAVITY_GEMINI_DIR": str(agy_gemini),
                    "GEMINI_HOME": str(gem_home),
                },
                clear=True,
            ):
                self.assertEqual(router.resolve_state_dir(), custom_state.resolve())

            with patch.dict(
                os.environ,
                {
                    **base_clean,
                    "PLUGIN_DATA": str(plugin_data_sibling),
                    "ANTIGRAVITY_GEMINI_DIR": str(agy_gemini),
                    "GEMINI_HOME": str(gem_home),
                },
                clear=True,
            ):
                self.assertEqual(router.resolve_state_dir(), root.resolve() / "plugin_data" / "agy-cmd")

            with patch.dict(
                os.environ,
                {
                    **base_clean,
                    "ANTIGRAVITY_GEMINI_DIR": str(agy_gemini),
                    "GEMINI_HOME": str(gem_home),
                },
                clear=True,
            ):
                self.assertEqual(
                    router.resolve_state_dir(),
                    agy_gemini.resolve() / "antigravity" / "plugin_data" / "agy-cmd",
                )

            with patch.dict(
                os.environ,
                {
                    **base_clean,
                    "ANTIGRAVITY_GEMINI_DIR": "relative/gemini",
                    "GEMINI_HOME": str(gem_home),
                },
                clear=True,
            ):
                self.assertEqual(
                    router.resolve_state_dir(),
                    gem_home.resolve() / ".gemini" / "antigravity" / "plugin_data" / "agy-cmd",
                )

            if os.name == "nt":
                with patch.dict(
                    os.environ,
                    {
                        **base_clean,
                        "ANTIGRAVITY_GEMINI_DIR": r"\drive-relative\gemini",
                        "GEMINI_HOME": str(gem_home),
                    },
                    clear=True,
                ):
                    self.assertEqual(
                        router.resolve_state_dir(),
                        gem_home.resolve() / ".gemini" / "antigravity" / "plugin_data" / "agy-cmd",
                    )

            # 3. Direct JS/Python parity check via hooks/lib/common.mjs
            js_url = (PLUGIN_ROOT / "hooks" / "lib" / "common.mjs").resolve().as_uri()
            js_code = (
                f"import {{ resolveConfigDir, resolveStateDir }} from {json.dumps(js_url)};"
                "const agyGem = process.argv[1];"
                "const gemHome = process.argv[2];"
                "console.log(JSON.stringify({"
                "  cfgAbs: resolveConfigDir({ ANTIGRAVITY_GEMINI_DIR: agyGem, GEMINI_HOME: gemHome }),"
                "  cfgRel: resolveConfigDir({ ANTIGRAVITY_GEMINI_DIR: 'relative/gemini', GEMINI_HOME: gemHome }),"
                "  stateAbs: resolveStateDir({ ANTIGRAVITY_GEMINI_DIR: agyGem, GEMINI_HOME: gemHome }),"
                "  stateRel: resolveStateDir({ ANTIGRAVITY_GEMINI_DIR: 'relative/gemini', GEMINI_HOME: gemHome })"
                "}));"
            )
            js_run = subprocess.run(
                ["node", "--input-type=module", "-e", js_code, str(agy_gemini), str(gem_home)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(js_run.returncode, 0, js_run.stderr)
            js_res = json.loads(js_run.stdout)
            self.assertEqual(Path(js_res["cfgAbs"]).resolve(), agy_gemini.resolve() / "config")
            self.assertEqual(Path(js_res["cfgRel"]).resolve(), gem_home.resolve() / ".gemini" / "config")
            self.assertEqual(
                Path(js_res["stateAbs"]).resolve(),
                agy_gemini.resolve() / "antigravity" / "plugin_data" / "agy-cmd",
            )
            self.assertEqual(
                Path(js_res["stateRel"]).resolve(),
                gem_home.resolve() / ".gemini" / "antigravity" / "plugin_data" / "agy-cmd",
            )

    def test_update_source_cli_and_full_keyset_parity(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            st_py = Path(tmp) / "py"
            st_js = Path(tmp) / "js"
            st_py.mkdir()
            st_js.mkdir()

            # 1. CLI --update-source supports official, cn, auto and reflects in summary
            for src, label in (("official", "官方 GitHub"), ("cn", "国内镜像优先"), ("auto", "自动（按语言）")):
                r = run_cli("--update-source", src, "--state-dir", str(st_py), "--json")
                self.assertEqual(r.returncode, 0, r.stderr)
                settings = json.loads(r.stdout)["settings"]
                self.assertEqual(settings["updateSource"], src)
                self.assertIn(label, router.format_settings_summary(settings))

            # 2. Full keyset & dirty-input normalization parity with Node hooks/lib/settings.mjs
            dirty = {
                "version": 3,
                "planTier": "paid",
                "boostEnabled": "yes",
                "updateSource": "bogus",
                "strayKey": 123,
                "autoRetryMax": 999,
            }
            (st_py / "settings.json").write_text(json.dumps(dirty), encoding="utf-8")
            (st_js / "settings.json").write_text(json.dumps(dirty), encoding="utf-8")
            py_norm = router.load_settings(st_py)

            js_url = (PLUGIN_ROOT / "hooks" / "lib" / "settings.mjs").resolve().as_uri()
            js_code = (
                f"import {{ createDefaultSettings, readSettings }} from {json.dumps(js_url)};"
                "console.log(JSON.stringify({ defaults: createDefaultSettings(), norm: readSettings(process.argv[1]) }));"
            )
            js_run = subprocess.run(
                ["node", "--input-type=module", "-e", js_code, str(st_js)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(js_run.returncode, 0, js_run.stderr)
            js_out = json.loads(js_run.stdout)
            self.assertEqual(set(router.default_settings().keys()), set(js_out["defaults"].keys()))
            self.assertEqual(py_norm, js_out["norm"])
            self.assertNotIn("strayKey", py_norm)
            self.assertEqual(py_norm["updateSource"], "auto")

    def test_batch3_committed_stale_live_pid_standalone_flags_and_atomic_lock_reclaim(self) -> None:
        import os
        import time

        now_ms = time.time() * 1000.0
        raw_committed = json.dumps(
            {
                "schemaVersion": 2,
                "pid": os.getpid(),
                "startedAt": now_ms,
                "phase": "committed",
            }
        )
        self.assertEqual(
            router._evaluate_update_marker_state(
                raw_committed, now_ms, now_ms=now_ms, pid_alive_fn=lambda _pid: True
            ),
            "committed_stale",
        )

        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp) / "cfg"
            st_dir = Path(tmp) / "state"
            self.assertEqual(
                run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json").returncode,
                0,
            )
            standalone_rule = cfg_dir / "rules" / router.RULE_FILENAME
            standalone_rule.parent.mkdir(parents=True, exist_ok=True)
            standalone_rule.write_text(router.RULE_CONTENT, encoding="utf-8")

            tier_std = run_cli("--tier", "--standalone", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(tier_std.returncode, 0, tier_std.stderr)
            self.assertEqual(json.loads(tier_std.stdout)["mode"], "standalone")

            status_std = run_cli("--status", "--standalone", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(status_std.returncode, 0, status_std.stderr)
            self.assertEqual(json.loads(status_std.stdout)["mode"], "standalone")

            # Dead-PID stale settings lock is reclaimed atomically without leaving .reclaim.*.tmp files
            st_dir.mkdir(parents=True, exist_ok=True)
            lock_path = st_dir / ".settings.lock"
            lock_path.write_text(json.dumps({"pid": 99999999, "token": "deadbeef", "ts": 1}) + "\n", encoding="utf-8")
            old_t = time.time() - 5.0
            os.utime(lock_path, (old_t, old_t))
            with router._with_settings_lock(st_dir, pid_alive_fn=lambda _pid: False):
                self.assertTrue(lock_path.is_file())
            self.assertFalse(lock_path.exists())
            self.assertEqual(list(st_dir.glob("*.reclaim.*.tmp")), [])

    def test_issue2_install_pins_mode_a_hooks_with_zero_sync_drift_and_strict_validation(self) -> None:
        raw_static = HOOKS_JSON_PATH.read_bytes()

        # 1. Cross-platform Mode A rendering parity (Win double-quoted, Win unsafe fallback, POSIX single-quote escaping & // rejection)
        safe_win_root = r"C:\Users\Admin\.gemini\config\plugins\agy-cmd"
        safe_win_rendered = router._render_pinned_hooks_manifest(raw_static, safe_win_root, platform_name="win32")
        self.assertEqual(
            json.loads(safe_win_rendered.decode("utf-8"))["agy-cmd-router"]["Stop"][0]["command"],
            f'node "{safe_win_root}\\hooks\\bootstrap.mjs" Stop stop.mjs',
        )
        win_root = r"C:\Users\A&B (测试)'s\.gemini\config\plugins\agy-cmd"
        win_rendered = router._render_pinned_hooks_manifest(raw_static, win_root, platform_name="win32")
        self.assertLess(len(win_rendered), 2048)
        win_spec = json.loads(win_rendered.decode("utf-8"))["agy-cmd-router"]
        self.assertEqual(
            win_spec["Stop"][0]["command"],
            f'node "{win_root}\\hooks\\bootstrap.mjs" Stop stop.mjs',
        )
        for unsafe_win in (
            r"C:\Users\100%dev\.gemini\config\plugins\agy-cmd",
            r"C:\Users\bang!dir\.gemini\config\plugins\agy-cmd",
            r"\\server\share\plugins\agy-cmd",
        ):
            self.assertEqual(
                router._render_pinned_hooks_manifest(raw_static, unsafe_win, platform_name="win32"),
                raw_static,
            )
        posix_root = "/Users/Alice O'Neil/$HOME/plugins/agy-cmd"
        posix_rendered = router._render_pinned_hooks_manifest(raw_static, posix_root, platform_name="posix")
        posix_spec = json.loads(posix_rendered.decode("utf-8"))["agy-cmd-router"]
        self.assertEqual(
            posix_spec["Stop"][0]["command"],
            "node '/Users/Alice O'\\''Neil/$HOME/plugins/agy-cmd/hooks/bootstrap.mjs' Stop stop.mjs",
        )
        for unsafe_posix in ("//server/share/plugins/agy-cmd", "///triple/slash/plugins/agy-cmd", "relative/plugins/agy-cmd"):
            self.assertEqual(
                router._render_pinned_hooks_manifest(raw_static, unsafe_posix, platform_name="posix"),
                raw_static,
            )

        # 2. --install renders Mode A hooks.json, passes validate_hooks_json + --sync-check with zero drift
        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp) / "A&B (测试) cfg"
            st_dir = Path(tmp) / "state"
            p_dir = cfg_dir / "plugins" / "agy-cmd"
            r_inst = run_cli("--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(r_inst.returncode, 0, r_inst.stdout + r_inst.stderr)
            installed_hooks = (p_dir / "hooks.json").read_text(encoding="utf-8")
            self.assertNotIn("node -e", installed_hooks)
            self.assertLess(len(installed_hooks.encode("utf-8")), 2048)
            self.assertEqual(router.validate_hooks_json(p_dir, p_dir / "hooks.json"), [])
            self.assertEqual(router.validate_bundle_sync(p_dir), [])
            r_sync = run_cli("--sync-check", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json")
            self.assertEqual(r_sync.returncode, 0, r_sync.stdout + r_sync.stderr)
            self.assertTrue(json.loads(r_sync.stdout)["ok"])

            # 3. Real drift in installed Mode A hooks.json (timeout/matcher/path) is caught by validate_bundle_sync
            tampered = json.loads(installed_hooks)
            tampered["agy-cmd-router"]["Stop"][0]["timeout"] = 99
            (p_dir / "hooks.json").write_text(json.dumps(tampered, indent=2) + "\n", encoding="utf-8")
            drift_issues = router.validate_bundle_sync(p_dir)
            self.assertTrue(any("hooks.json" in item for item in drift_issues), drift_issues)

            # 4. Missing hooks/bootstrap.mjs is caught by validate_hooks_json in both Mode A and Mode B
            (p_dir / "hooks.json").write_text(installed_hooks, encoding="utf-8")
            boot_fp = p_dir / "hooks" / "bootstrap.mjs"
            boot_backup = boot_fp.read_bytes()
            boot_fp.unlink()
            mode_a_issues = router.validate_hooks_json(p_dir, p_dir / "hooks.json")
            self.assertTrue(any("bootstrap.mjs" in item for item in mode_a_issues), mode_a_issues)
            (p_dir / "hooks.json").write_bytes(raw_static)
            mode_b_issues = router.validate_hooks_json(p_dir, p_dir / "hooks.json")
            self.assertTrue(any("bootstrap.mjs" in item for item in mode_b_issues), mode_b_issues)
            boot_fp.write_bytes(boot_backup)
            self.assertEqual(router.validate_hooks_json(p_dir, p_dir / "hooks.json"), [])

            # 5. In-place --install (same_dir=True, e.g. after <= v2.14.8 self-update left Mode B) migrates hooks.json to Mode A
            (p_dir / "hooks.json").write_bytes(raw_static)
            installed_cli = p_dir / "skills" / "agy-cmd" / "scripts" / "setup_auto_router.py"
            r_inplace = subprocess.run(
                [sys.executable, "-B", str(installed_cli), "--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(r_inplace.returncode, 0, r_inplace.stdout + r_inplace.stderr)
            migrated_hooks = (p_dir / "hooks.json").read_text(encoding="utf-8")
            self.assertNotIn("node -e", migrated_hooks)
            self.assertLess(len(migrated_hooks.encode("utf-8")), 2048)
            self.assertEqual(router.validate_hooks_json(p_dir, p_dir / "hooks.json"), [])
            self.assertEqual(router.validate_bundle_sync(p_dir), [])

            # 6. In-place --install inside a Git checkout never mutates hooks.json
            (p_dir / "hooks.json").write_bytes(raw_static)
            (p_dir / ".git").mkdir()
            r_git_inplace = subprocess.run(
                [sys.executable, "-B", str(installed_cli), "--install", "--config-dir", str(cfg_dir), "--state-dir", str(st_dir), "--json"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(r_git_inplace.returncode, 0, r_git_inplace.stdout + r_git_inplace.stderr)
            self.assertEqual((p_dir / "hooks.json").read_bytes(), raw_static)

    def test_plugin_migration_preserves_added_modified_and_unverified_legacy_skill_files(self) -> None:
        # 1. Standalone install with receipt + added personal note + modified managed file + pycache noise
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "cfg-with-receipt"
            st = Path(tmp) / "state-with-receipt"
            r_sa = run_cli("--install", "--standalone", "--config-dir", str(cfg), "--state-dir", str(st), "--json")
            self.assertEqual(r_sa.returncode, 0, r_sa.stdout + r_sa.stderr)
            legacy_dir = cfg / "skills" / "agy-cmd"
            self.assertTrue((legacy_dir / "SKILL.md").is_file())
            self.assertTrue((cfg / router.STANDALONE_RECEIPT_NAME).is_file())

            note_bytes = "个人笔记：不要删\r\n第二行\n".encode("utf-8")
            edited_bytes = "# 用户自定义修改后的命令矩阵\nkeep-me\n".encode("utf-8")
            (legacy_dir / "local-notes.md").write_bytes(note_bytes)
            (legacy_dir / "references" / "desktop-commands-matrix.md").write_bytes(edited_bytes)
            pycache = legacy_dir / "scripts" / "__pycache__"
            pycache.mkdir(parents=True, exist_ok=True)
            (pycache / "setup_auto_router.cpython-312.pyc").write_bytes(b"\x00\x01cache")

            # Migrate to plugin mode (human text output should disclose backup directory)
            r_mig = run_cli("--install", "--config-dir", str(cfg), "--state-dir", str(st))
            self.assertEqual(r_mig.returncode, 0, r_mig.stdout + r_mig.stderr)
            self.assertFalse(legacy_dir.exists(), "legacy skill dir must be vacated from skills/ scan root")
            self.assertTrue((cfg / "plugins" / "agy-cmd" / "skills" / "agy-cmd" / "SKILL.md").is_file())
            self.assertFalse((cfg / router.STANDALONE_RECEIPT_NAME).exists())

            discovered_skills = list((cfg / "skills").rglob("SKILL.md")) + list((cfg / "plugins").rglob("SKILL.md"))
            self.assertEqual(len(discovered_skills), 1, f"expected exactly 1 skill discovered, got {discovered_skills}")

            backups_root = cfg / "backups"
            backup_dirs = sorted(p for p in backups_root.glob("agy-cmd-legacy-skill-*") if p.is_dir()) if backups_root.is_dir() else []
            self.assertEqual(len(backup_dirs), 1, f"expected 1 backup dir, got {backup_dirs}")
            backup_dir = backup_dirs[0]
            self.assertIn(str(backup_dir), r_mig.stdout)
            self.assertEqual((backup_dir / "local-notes.md").read_bytes(), note_bytes)
            self.assertEqual((backup_dir / "references" / "desktop-commands-matrix.md").read_bytes(), edited_bytes)
            self.assertFalse((backup_dir / "SKILL.md").exists(), "unmodified managed SKILL.md should be cleaned, not backed up")
            self.assertFalse((backup_dir / "references" / "multi-agent-playbooks.md").exists())
            self.assertFalse((backup_dir / "scripts" / "__pycache__").exists())

            r_sync = run_cli("--sync-check", "--config-dir", str(cfg), "--state-dir", str(st), "--json")
            self.assertEqual(r_sync.returncode, 0, r_sync.stdout + r_sync.stderr)
            self.assertTrue(json.loads(r_sync.stdout)["ok"])

            # Second plugin install must keep backup intact and still expose only one skill
            r_reinstall = run_cli("--install", "--config-dir", str(cfg), "--state-dir", str(st), "--json")
            self.assertEqual(r_reinstall.returncode, 0, r_reinstall.stdout + r_reinstall.stderr)
            self.assertEqual((backup_dir / "local-notes.md").read_bytes(), note_bytes)
            self.assertEqual((backup_dir / "references" / "desktop-commands-matrix.md").read_bytes(), edited_bytes)
            discovered_after = list((cfg / "skills").rglob("SKILL.md")) + list((cfg / "plugins").rglob("SKILL.md"))
            self.assertEqual(len(discovered_after), 1)

        # 2. Legacy standalone install WITHOUT receipt: all unverified files preserved outside skills/
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "cfg-no-receipt"
            st = Path(tmp) / "state-no-receipt"
            legacy_dir = cfg / "skills" / "agy-cmd"
            legacy_dir.mkdir(parents=True)
            old_skill_bytes = b"# legacy unverified SKILL\n"
            extra_bytes = b"legacy notes without receipt\n"
            (legacy_dir / "SKILL.md").write_bytes(old_skill_bytes)
            (legacy_dir / "local-notes.md").write_bytes(extra_bytes)

            r_mig = run_cli("--install", "--config-dir", str(cfg), "--state-dir", str(st), "--json")
            self.assertEqual(r_mig.returncode, 0, r_mig.stdout + r_mig.stderr)
            payload = json.loads(r_mig.stdout)
            self.assertTrue(payload["ok"])
            self.assertFalse(legacy_dir.exists())
            backup_path_str = payload.get("legacySkillBackupDir")
            self.assertTrue(backup_path_str, f"expected legacySkillBackupDir in JSON payload: {payload}")
            backup_dir = Path(backup_path_str)
            self.assertNotIn(cfg / "skills", backup_dir.parents)
            self.assertNotIn(cfg / "plugins", backup_dir.parents)
            self.assertEqual(sorted(payload.get("preservedLegacySkillFiles") or []), ["SKILL.md", "local-notes.md"])
            self.assertEqual((backup_dir / "SKILL.md").read_bytes(), old_skill_bytes)
            self.assertEqual((backup_dir / "local-notes.md").read_bytes(), extra_bytes)
            r_sync = run_cli("--sync-check", "--config-dir", str(cfg), "--state-dir", str(st), "--json")
            self.assertEqual(r_sync.returncode, 0, r_sync.stdout + r_sync.stderr)

        # 3. Clean unmodified standalone install migrates cleanly without creating empty backups/
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "cfg-clean"
            st = Path(tmp) / "state-clean"
            r_sa = run_cli("--install", "--standalone", "--config-dir", str(cfg), "--state-dir", str(st), "--json")
            self.assertEqual(r_sa.returncode, 0, r_sa.stdout + r_sa.stderr)
            r_mig = run_cli("--install", "--config-dir", str(cfg), "--state-dir", str(st), "--json")
            self.assertEqual(r_mig.returncode, 0, r_mig.stdout + r_mig.stderr)
            payload = json.loads(r_mig.stdout)
            self.assertFalse((cfg / "skills" / "agy-cmd").exists())
            self.assertFalse((cfg / "backups").exists())
            self.assertNotIn("legacySkillBackupDir", payload)

        # 4. Busy legacy skill lock returns structured JSON error + exit code 3 (no uncaught traceback)
        with tempfile.TemporaryDirectory() as tmp:
            import io
            from contextlib import redirect_stdout

            cfg = Path(tmp) / "cfg-busy-mig"
            st = Path(tmp) / "state-busy-mig"
            legacy_dir = cfg / "skills" / "agy-cmd"
            legacy_dir.mkdir(parents=True)
            (legacy_dir / "SKILL.md").write_text("# busy legacy skill\n", encoding="utf-8")
            lock_path = router._get_update_lock_path(legacy_dir)
            lock_path.write_text(
                json.dumps({"pid": os.getpid(), "token": "held-by-standalone", "ts": int(router.time.time() * 1000), "op": "standalone"}) + "\n",
                encoding="utf-8",
            )
            buf = io.StringIO()
            with patch.object(router, "UPDATE_LOCK_DEFAULT_WAIT_SEC", 0.05):
                with redirect_stdout(buf):
                    rc = router.main(["--install", "--config-dir", str(cfg), "--state-dir", str(st), "--json"])
            self.assertEqual(rc, 3, buf.getvalue())
            err_payload = json.loads(buf.getvalue())
            self.assertEqual(err_payload.get("ok"), False)
            self.assertEqual(err_payload.get("reason"), "busy")
            self.assertTrue((legacy_dir / "SKILL.md").is_file(), "busy lock must leave legacy skill untouched")

    def test_committed_sync_cannot_delete_concurrent_transaction_marker(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            plugins_dir = Path(tmp) / "cfg" / "plugins"
            target_dir = plugins_dir / "agy-cmd"
            marker_path = target_dir / router.UPDATE_MARKER_NAME
            work_b = plugins_dir / ".agy-cmd-update-txb"
            token_b = "1122334455667788"
            injected = {"done": False}

            def after_commit_hook() -> None:
                # Transaction B reclaims A's committed marker and enters replacing (then crashes)
                rec = router.recover_interrupted_update(target_dir, reclaim_stale=True, pid_alive_fn=lambda _p: True)
                self.assertEqual(rec["status"], "cleaned_committed")
                rel_file = "hooks/lib/state.mjs"
                orig_bytes = (target_dir / rel_file).read_bytes()
                (work_b / "next").mkdir(parents=True, exist_ok=True)
                prev_fp = work_b / "backup" / "prev" / rel_file
                prev_fp.parent.mkdir(parents=True, exist_ok=True)
                prev_fp.write_bytes(orig_bytes)
                (target_dir / rel_file).write_text("// interrupted tx B\n", encoding="utf-8")
                cur_ver = router._read_plugin_version(target_dir)
                journal = {
                    "schemaVersion": 2,
                    "token": token_b,
                    "source": "python-cli",
                    "previousVersion": cur_ver,
                    "targetVersion": "9.9.9",
                    "freshInstall": False,
                    "orderedInstall": [rel_file],
                    "preexistingPaths": [rel_file],
                    "obsoleteFiles": [],
                }
                (work_b / router.UPDATE_JOURNAL_NAME).write_text(json.dumps(journal), encoding="utf-8")
                marker_path.write_text(
                    json.dumps(
                        {
                            "schemaVersion": 2,
                            "pid": 99999999,
                            "token": token_b,
                            "source": "python-cli",
                            "startedAt": int(router.time.time() * 1000) - 1000,
                            "previousVersion": cur_ver,
                            "targetVersion": "9.9.9",
                            "workDirName": work_b.name,
                            "journalFile": router.UPDATE_JOURNAL_NAME,
                            "phase": "replacing",
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )
                injected["done"] = True

            ok = router.sync_plugin_bundle_if_needed(target_dir, _after_commit_hook=after_commit_hook)
            self.assertTrue(ok)
            self.assertTrue(injected["done"])
            self.assertTrue(marker_path.is_file(), "Transaction A must NOT delete Transaction B's marker")
            surviving = json.loads(marker_path.read_text(encoding="utf-8"))
            self.assertEqual(surviving.get("token"), token_b)

            rec_b = router.recover_interrupted_update(target_dir, reclaim_stale=True, pid_alive_fn=lambda _p: False)
            self.assertEqual(rec_b["status"], "recovered")
            self.assertNotIn("interrupted tx B", (target_dir / "hooks" / "lib" / "state.mjs").read_text(encoding="utf-8"))
            self.assertFalse(marker_path.exists())


if __name__ == "__main__":
    unittest.main()
