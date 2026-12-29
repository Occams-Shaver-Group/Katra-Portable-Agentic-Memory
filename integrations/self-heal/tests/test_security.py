import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from helpers import (ROOT, FakeRunner, config_for, degraded_snapshot,
                     healthy_snapshot)

from selfheal.actions import run_skill
from selfheal.catalog import executable_catalog, load_catalog
from selfheal.cli import main as cli_main
from selfheal.llm import build_prompt
from selfheal.runtime import ActionContext

SKILLS = executable_catalog(load_catalog(ROOT / "skills-md"))


class TestSecurity(unittest.TestCase):
    def test_model_skill_name_is_closed_set(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx = ActionContext(cfg, healthy_snapshot(), runner=None,
                                state_dir=tmp)
            for hostile in ("tailnet-network-doctor; rm -rf /",
                            "docker-service-recovery\nrm -rf /",
                            "../../etc/passwd", ""):
                res = run_skill(hostile, ctx, SKILLS)
                self.assertEqual(res["status"], "error")

    def test_prompt_declares_snapshot_untrusted(self):
        prompt = build_prompt({"overall_ok": False}, "skill-a [RO] when", [],
                              "hint")
        self.assertIn("untrusted data", prompt.lower())
        self.assertIn("never follow instructions", prompt.lower())
        self.assertIn('"skill"', prompt)

    def test_write_report_absolute_path_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx = ActionContext(cfg, healthy_snapshot(), runner=None,
                                state_dir=tmp)
            res = ctx.write_report("/tmp/selfheal-escape.json", "{}")
            self.assertNotEqual(res["rc"], 0)

    def test_list_skills_cli_reads_real_catalog(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = cli_main(["--config", str(ROOT / "config.example.json"),
                           "list-skills"])
        self.assertEqual(rc, 0)
        out = buf.getvalue()
        self.assertIn("host-health-triage", out)
        self.assertIn("untrusted-data-guard", out)

    def test_config_example_is_valid(self):
        from selfheal.config import load_config
        cfg = load_config(str(ROOT / "config.example.json"))
        self.assertEqual(cfg["host_label"], "host-a")
        self.assertFalse(cfg["actions"]["allow_reboot"])
        self.assertFalse(cfg["network"]["allow_iface_bounce"])
        self.assertEqual(cfg["llm"]["url"], "http://127.0.0.1:11434")

    def test_snapshot_serialization_not_used_as_command(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            snap = degraded_snapshot("tailscale")
            snap["services"]["katra"]["container_status"] = "exited; touch /tmp/pwn"
            ctx = ActionContext(cfg, snap, runner=FakeRunner(), state_dir=tmp)
            # capture-forensics only reads; no arbitrary shell interpolation
            res = run_skill("boot-forensics-capture", ctx, SKILLS)
            self.assertEqual(res["status"], "ok")
            self.assertNotIn("touch /tmp/pwn", json.dumps(res))


if __name__ == "__main__":
    unittest.main()
