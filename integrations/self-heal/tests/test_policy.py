import tempfile
import unittest

from helpers import config_for, degraded_snapshot, healthy_snapshot

from selfheal.catalog import executable_catalog, load_catalog
from selfheal.config import load_config
from selfheal.policy import action_allowed, deterministic_choice

from helpers import ROOT

SKILLS = executable_catalog(load_catalog(ROOT / "skills-md"))


def state(**kw):
    out = {"history": [], "mutation_timestamps": [], "reboot_timestamps": []}
    out.update(kw)
    return out


class TestDeterministicChoice(unittest.TestCase):
    def test_tailscale_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            skill, _ = deterministic_choice(degraded_snapshot("tailscale"), cfg)
            self.assertEqual(skill, "tailnet-network-doctor")

    def test_katra_service_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            skill, _ = deterministic_choice(degraded_snapshot("katra"), cfg)
            self.assertEqual(skill, "katra-health-recovery")

    def test_other_service_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            snap = degraded_snapshot("mongo")
            snap["services"]["mongo"]["restart"] = True
            skill, _ = deterministic_choice(snap, cfg)
            self.assertEqual(skill, "docker-service-recovery")

    def test_gateway_failure_with_bounce_disabled_is_triage(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            skill, _ = deterministic_choice(degraded_snapshot("gateway"), cfg)
            self.assertEqual(skill, "host-health-triage")

    def test_disk_warning(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            skill, _ = deterministic_choice(degraded_snapshot("disk"), cfg)
            self.assertEqual(skill, "storage-nvme-guard")


class TestPolicy(unittest.TestCase):
    def test_readonly_always_allowed(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ok, _ = action_allowed("host-health-triage",
                                   SKILLS["host-health-triage"],
                                   healthy_snapshot(), state(), cfg, 1000.0)
            self.assertTrue(ok)

    def test_container_restart_policy_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp, actions={"allow_container_restart": False})
            ok, reason = action_allowed(
                "katra-health-recovery", SKILLS["katra-health-recovery"],
                degraded_snapshot("katra"), state(), cfg, 1000.0)
            self.assertFalse(ok)
            self.assertIn("disabled", reason)

    def test_skill_cooldown_blocks_repeat_mutation(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            st = state(history=[{
                "ts": 990.0, "skill": "katra-health-recovery",
                "mutating": True, "status": "ok", "changed": True,
            }], mutation_timestamps=[990.0])
            ok, reason = action_allowed(
                "katra-health-recovery", SKILLS["katra-health-recovery"],
                degraded_snapshot("katra"), st, cfg, 1000.0)
            self.assertFalse(ok)
            self.assertIn("cooldown", reason)

    def test_minimum_action_gap_blocks_different_skill(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            st = state(history=[{
                "ts": 990.0, "skill": "tailnet-network-doctor",
                "mutating": True, "status": "ok", "changed": True,
            }], mutation_timestamps=[990.0])
            ok, reason = action_allowed(
                "katra-health-recovery", SKILLS["katra-health-recovery"],
                degraded_snapshot("katra"), st, cfg, 1000.0)
            self.assertFalse(ok)
            self.assertIn("gap", reason)

    def test_hourly_mutation_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp, probes={"max_mutations_per_hour": 2,
                                          "min_action_gap_s": 0})
            st = state(mutation_timestamps=[900.0, 950.0])
            ok, reason = action_allowed(
                "katra-health-recovery", SKILLS["katra-health-recovery"],
                degraded_snapshot("katra"), st, cfg, 1000.0)
            self.assertFalse(ok)
            self.assertIn("max_mutations_per_hour", reason)

    def test_reboot_disabled_by_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            ok, reason = action_allowed(
                "safe-reboot", SKILLS["safe-reboot"], degraded_snapshot(),
                state(), cfg, 1000.0)
            self.assertFalse(ok)
            self.assertIn("disabled", reason)

    def test_reboot_gated_by_uptime_prior_attempt_and_daily_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp, actions={"allow_reboot": True},
                             probes={"cooldown_s": 0, "min_action_gap_s": 0,
                                     "max_reboots_per_day": 1})
            old_attempt = state(history=[{
                "ts": 900.0, "skill": "tailnet-network-doctor",
                "mutating": True, "status": "ok", "changed": True,
            }], mutation_timestamps=[900.0])
            ok, _ = action_allowed("safe-reboot", SKILLS["safe-reboot"],
                                   degraded_snapshot(), old_attempt, cfg, 1000.0)
            self.assertTrue(ok)
            reboots = state(history=old_attempt["history"],
                            mutation_timestamps=[900.0],
                            reboot_timestamps=[100.0])
            ok2, reason = action_allowed("safe-reboot", SKILLS["safe-reboot"],
                                         degraded_snapshot(), reboots, cfg, 1000.0)
            self.assertFalse(ok2)
            self.assertIn("max_reboots_per_day", reason)
            young = degraded_snapshot()
            young["uptime_s"] = 100.0
            ok3, reason3 = action_allowed("safe-reboot", SKILLS["safe-reboot"],
                                          young, old_attempt, cfg, 1000.0)
            self.assertFalse(ok3)
            self.assertIn("uptime", reason3)


class TestConfigValidation(unittest.TestCase):
    def test_invalid_container_name_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            import json
            from pathlib import Path
            p = Path(tmp) / "c.json"
            p.write_text(json.dumps({"services": [{"name": "x",
                                                   "container": "bad name; rm"}]}))
            with self.assertRaises(ValueError):
                load_config(str(p))

    def test_non_loopback_health_url_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            import json
            from pathlib import Path
            for url in ("http://example.com/health",
                        "http://127.0.0.1.example.com/health"):
                p = Path(tmp) / "c.json"
                p.write_text(json.dumps({"services": [{
                    "name": "x", "container": "x",
                    "health_url": url}]}))
                with self.assertRaises(ValueError):
                    load_config(str(p))

    def test_missing_explicit_config_rejected(self):
        with self.assertRaises(ValueError):
            load_config("/definitely/not/a/self-heal-config.json")

    def test_non_loopback_llm_url_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            import json
            from pathlib import Path
            for url in ("http://example.com", "http://127.0.0.1.example.com"):
                p = Path(tmp) / "c.json"
                p.write_text(json.dumps({"llm": {"url": url}}))
                with self.assertRaises(ValueError):
                    load_config(str(p))


if __name__ == "__main__":
    unittest.main()
