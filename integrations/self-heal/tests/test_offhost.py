import json
import sys
import tempfile
import unittest
from pathlib import Path

from helpers import ROOT

if str(ROOT / "offhost") not in sys.path:
    sys.path.insert(0, str(ROOT / "offhost"))

import supervisor as S  # noqa: E402

HEALTHY = json.dumps({"overall_ok": True, "failed_components": []})
DEGRADED = json.dumps({"overall_ok": False,
                       "failed_components": ["tailscale"]})


def offcfg(tmp, **overrides):
    cfg = {
        "host_alias": "host-a",
        "remote_probe_command": "probe --json",
        "ssh_options": ["BatchMode=yes", "ConnectTimeout=2"],
        "ssh_timeout_s": 5,
        "interval_s": 60,
        "failure_threshold": 2,
        "state_dir": str(tmp),
        "power_cycle": {
            "enabled": True,
            "command": ["/bin/true"],
            "min_outage_s": 10,
            "cooldown_s": 100,
        },
    }
    cfg.update(overrides)
    return cfg


class TestSupervisor(unittest.TestCase):
    def test_healthy_probe_resets_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = offcfg(tmp)
            calls = []

            def run(argv, timeout):
                calls.append(argv)
                return {"rc": 0, "out": HEALTHY, "err": ""}

            ev = S.check_once(cfg, run_fn=run, now_fn=lambda: 1000.0)
            self.assertEqual(ev["event"], "probe")
            self.assertEqual(ev["status"], "healthy")
            self.assertTrue(argv_has_ssh(calls[0]))
            state = S._load_state(cfg)
            self.assertEqual(state["consecutive_unreachable"], 0)

    def test_degraded_probe_is_reachable_not_unreachable(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = offcfg(tmp)

            def run(argv, timeout):
                return {"rc": 2, "out": DEGRADED, "err": ""}

            ev = S.check_once(cfg, run_fn=run, now_fn=lambda: 1000.0)
            self.assertEqual(ev["event"], "probe")
            self.assertEqual(ev["status"], "degraded")
            self.assertEqual(ev["failed_components"], ["tailscale"])
            state = S._load_state(cfg)
            self.assertEqual(state["consecutive_unreachable"], 0)

    def test_power_cycle_after_threshold_and_min_outage(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = offcfg(tmp)
            calls = []

            def run(argv, timeout):
                calls.append(argv)
                if argv[0] == "ssh":
                    return {"rc": 255, "out": "", "err": "Connection refused"}
                return {"rc": 0, "out": "", "err": ""}

            ev1 = S.check_once(cfg, run_fn=run, now_fn=lambda: 1000.0)
            self.assertEqual(ev1["event"], "unreachable")
            self.assertFalse(any(c[0] != "ssh" for c in calls))
            ev2 = S.check_once(cfg, run_fn=run, now_fn=lambda: 1015.0)
            self.assertEqual(ev2["event"], "power_cycle_attempt")
            self.assertEqual(ev2["command"], ["/bin/true"])
            self.assertIn(["/bin/true"], calls)
            state = S._load_state(cfg)
            self.assertEqual(state["last_power_cycle_ts"], 1015.0)

    def test_cooldown_blocks_repeat_power_cycle(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = offcfg(tmp, power_cycle={
                "enabled": True, "command": ["/bin/true"],
                "min_outage_s": 10, "cooldown_s": 100})
            calls = []

            def run(argv, timeout):
                calls.append(argv)
                if argv[0] == "ssh":
                    return {"rc": 255, "out": "", "err": "down"}
                return {"rc": 0, "out": "", "err": ""}

            S.check_once(cfg, run_fn=run, now_fn=lambda: 1000.0)
            S.check_once(cfg, run_fn=run, now_fn=lambda: 1015.0)
            ev = S.check_once(cfg, run_fn=run, now_fn=lambda: 1020.0)
            self.assertEqual(ev["event"], "unreachable")
            self.assertEqual(sum(1 for c in calls if c == ["/bin/true"]), 1)

    def test_power_cycle_disabled_by_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = offcfg(tmp, power_cycle={
                "enabled": False, "command": ["/bin/true"],
                "min_outage_s": 0, "cooldown_s": 0})
            calls = []

            def run(argv, timeout):
                calls.append(argv)
                return {"rc": 255, "out": "", "err": "down"}

            S.check_once(cfg, run_fn=run, now_fn=lambda: 1000.0)
            S.check_once(cfg, run_fn=run, now_fn=lambda: 1020.0)
            self.assertFalse(any(c != ["ssh", "-o", "BatchMode=yes", "-o",
                                       "ConnectTimeout=2", "host-a",
                                       "probe --json"] for c in calls))

    def test_remote_probe_garbage_is_unreachable(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = offcfg(tmp)

            def run(argv, timeout):
                return {"rc": 0, "out": "not json", "err": ""}

            ev = S.check_once(cfg, run_fn=run, now_fn=lambda: 1000.0)
            self.assertEqual(ev["event"], "unreachable")

    def test_command_normalisation(self):
        self.assertEqual(S._normalise_command("echo hi"), ["echo", "hi"])
        self.assertEqual(S._normalise_command(["a", "b"]), ["a", "b"])
        self.assertIsNone(S._normalise_command(""))
        self.assertIsNone(S._normalise_command([]))


def argv_has_ssh(argv):
    return argv and argv[0] == "ssh" and "host-a" in argv


if __name__ == "__main__":
    unittest.main()
