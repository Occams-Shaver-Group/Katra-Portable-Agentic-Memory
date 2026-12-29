import json
import tempfile
import unittest
from pathlib import Path

from helpers import (ROOT, FakeRunner, config_for, degraded_snapshot,
                     healthy_snapshot)

from selfheal.actions import run_skill
from selfheal.catalog import executable_catalog, load_catalog
from selfheal.runtime import ActionContext, CommandRunner

SKILLS = executable_catalog(load_catalog(ROOT / "skills-md"))


def ctx_for(tmp, cfg, snap, runner=None, dry_run=False):
    runner = runner or FakeRunner(dry_run=dry_run)
    return ActionContext(cfg, snap, runner, tmp, dry_run=dry_run,
                         now_fn=lambda: 1000.0), runner


class TestActions(unittest.TestCase):
    def test_tailnet_restarts_tailscaled(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx, runner = ctx_for(tmp, cfg, degraded_snapshot("tailscale"))
            res = run_skill("tailnet-network-doctor", ctx, SKILLS)
            self.assertEqual(res["status"], "ok")
            self.assertTrue(res["changed"])
            self.assertIn(["systemctl", "restart", "tailscaled"],
                          [c["argv"] for c in runner.calls])

    def test_tailnet_dry_run_skips_mutation(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx, runner = ctx_for(tmp, cfg, degraded_snapshot("tailscale"),
                                  dry_run=True)
            res = run_skill("tailnet-network-doctor", ctx, SKILLS)
            self.assertEqual(res["status"], "skipped")
            self.assertEqual(runner.calls, [])

    def test_gateway_bounce_when_allowed(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp, network={"allow_iface_bounce": True})
            ctx, runner = ctx_for(tmp, cfg, degraded_snapshot("gateway"))
            res = run_skill("tailnet-network-doctor", ctx, SKILLS)
            self.assertEqual(res["status"], "ok")
            self.assertEqual([c["argv"] for c in runner.calls], [
                ["ip", "link", "set", "eth0", "down"],
                ["ip", "link", "set", "eth0", "up"],
            ])

    def test_gateway_bounce_disabled_is_noop(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx, runner = ctx_for(tmp, cfg, degraded_snapshot("gateway"))
            res = run_skill("tailnet-network-doctor", ctx, SKILLS)
            self.assertEqual(res["status"], "noop")
            self.assertEqual(runner.calls, [])

    def test_docker_recovery_restarts_only_restartable_failed_service(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            snap = degraded_snapshot("katra")
            snap["services"]["mongo"].update({
                "container_ok": False, "container_status": "exited",
                "service_ok": False})
            snap["failed_components"] = ["service:katra", "service:mongo"]
            ctx, runner = ctx_for(tmp, cfg, snap)
            res = run_skill("docker-service-recovery", ctx, SKILLS)
            self.assertEqual(res["status"], "ok")
            self.assertEqual([c["argv"] for c in runner.calls],
                             [["docker", "restart", "katra-server"]])

    def test_docker_recovery_no_restartable_is_noop(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx, runner = ctx_for(tmp, cfg, degraded_snapshot("mongo"))
            res = run_skill("docker-service-recovery", ctx, SKILLS)
            self.assertEqual(res["status"], "noop")
            self.assertEqual(runner.calls, [])

    def test_katra_recovery_healthy_is_noop(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx, runner = ctx_for(tmp, cfg, healthy_snapshot())
            res = run_skill("katra-health-recovery", ctx, SKILLS)
            self.assertEqual(res["status"], "noop")
            self.assertEqual(runner.calls, [])

    def test_safe_reboot_disabled_by_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx, runner = ctx_for(tmp, cfg, degraded_snapshot("katra"))
            res = run_skill("safe-reboot", ctx, SKILLS)
            self.assertEqual(res["status"], "noop")
            self.assertEqual(runner.calls, [])

    def test_safe_reboot_calls_systemctl_when_enabled(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp, actions={"allow_reboot": True})
            ctx, runner = ctx_for(tmp, cfg, degraded_snapshot("katra"))
            res = run_skill("safe-reboot", ctx, SKILLS)
            self.assertEqual(res["status"], "ok")
            self.assertEqual([c["argv"] for c in runner.calls],
                             [["systemctl", "reboot"]])

    def test_storage_guard_reports_low_disk(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx, _ = ctx_for(tmp, cfg, degraded_snapshot("disk"))
            res = run_skill("storage-nvme-guard", ctx, SKILLS)
            self.assertEqual(res["status"], "failed")
            self.assertIn("disk free", res["evidence"])

    def test_capture_forensics_writes_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx, _ = ctx_for(tmp, cfg, degraded_snapshot("tailscale"))
            res = run_skill("boot-forensics-capture", ctx, SKILLS)
            self.assertEqual(res["status"], "ok")
            report = Path(tmp) / res["data"]["report"]
            self.assertTrue(report.exists())
            data = json.loads(report.read_text())
            self.assertIn("commands", data)
            self.assertIn("snapshot", data)

    def test_forensics_path_escape_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx, _ = ctx_for(tmp, cfg, healthy_snapshot())
            res = ctx.write_report("../escape.json", "{}")
            self.assertNotEqual(res["rc"], 0)

    def test_non_executable_and_unknown_skills_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ctx, _ = ctx_for(tmp, cfg, healthy_snapshot())
            for name in ("incident-reporting", "untrusted-data-guard",
                         "no-such-skill"):
                res = run_skill(name, ctx, SKILLS)
                self.assertEqual(res["status"], "error")


class TestRunnerSafety(unittest.TestCase):
    def test_invalid_argv_rejected(self):
        r = CommandRunner()
        self.assertEqual(r.run(["bad\x00arg"])["rc"], -5)

    def test_dry_run_blocks_mutation_and_budget_counts(self):
        r = CommandRunner(dry_run=True)
        out = r.run(["systemctl", "restart", "tailscaled"], mutating=True)
        self.assertEqual(out["rc"], -3)
        self.assertEqual(r.mutations, 0)

    def test_mutation_budget_is_hard_stop(self):
        r = CommandRunner(mutation_budget=1)
        first = r.run(["/nonexistent-selfheal-test"], mutating=True)
        self.assertEqual(first["rc"], -2)
        second = r.run(["/nonexistent-selfheal-test"], mutating=True)
        self.assertEqual(second["rc"], -4)
        self.assertEqual(r.mutations, 1)


if __name__ == "__main__":
    unittest.main()
