import json
import tempfile
import unittest
from pathlib import Path

from helpers import (FakeRunner, config_for, degraded_snapshot,
                     healthy_snapshot)

from selfheal.engine import append_audit, load_state, run_once, save_state, state_path


class SequenceCollector:
    def __init__(self, snapshots):
        self.snapshots = list(snapshots)
        self.calls = 0

    def __call__(self, config, runner):
        self.calls += 1
        if len(self.snapshots) > 1:
            return self.snapshots.pop(0)
        return self.snapshots[0]


def seed_state(tmp, **fields):
    cfg = config_for(tmp)
    st = load_state(cfg)
    st.update(fields)
    save_state(cfg, st)


class TestEngine(unittest.TestCase):
    def test_healthy_short_circuits(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            runner = FakeRunner()
            rc = run_once(cfg, collect_fn=lambda c, r: healthy_snapshot(),
                          runner=runner, now_fn=lambda: 1000.0)
            self.assertEqual(rc, 0)
            self.assertEqual(runner.calls, [])
            state = load_state(cfg)
            self.assertEqual(state["consecutive_failures"], 0)

    def test_below_threshold_only_observes(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            runner = FakeRunner()
            rc = run_once(cfg, collect_fn=lambda c, r: degraded_snapshot("tailscale"),
                          runner=runner, now_fn=lambda: 1000.0)
            self.assertEqual(rc, 2)
            self.assertEqual(runner.calls, [])
            state = load_state(cfg)
            self.assertEqual(state["consecutive_failures"], 1)
            self.assertIsNotNone(state["incident_id"])

    def test_threshold_runs_deterministic_repair_and_recovers(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            seed_state(tmp, consecutive_failures=2)
            runner = FakeRunner()
            collector = SequenceCollector([degraded_snapshot("tailscale"),
                                           healthy_snapshot()])
            rc = run_once(cfg, collect_fn=collector, runner=runner,
                          now_fn=lambda: 1000.0)
            self.assertEqual(rc, 0)
            state = load_state(cfg)
            self.assertEqual(state["consecutive_failures"], 0)
            self.assertIsNone(state["incident_id"])
            self.assertEqual(state["history"][-1]["skill"],
                             "tailnet-network-doctor")
            self.assertTrue(state["history"][-1]["mutating"])
            self.assertEqual(state["history"][-1]["status"], "ok")
            self.assertIn(["systemctl", "restart", "tailscaled"],
                          [c["argv"] for c in runner.calls])
            events = [json.loads(line) for line in
                      (Path(tmp) / "events.jsonl").read_text().splitlines()]
            self.assertIn("recovered", [e["event"] for e in events])

    def test_still_degraded_after_action_rearms(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            seed_state(tmp, consecutive_failures=2)
            runner = FakeRunner()
            collector = SequenceCollector([degraded_snapshot("katra"),
                                           degraded_snapshot("katra")])
            rc = run_once(cfg, collect_fn=collector, runner=runner,
                          now_fn=lambda: 1000.0)
            self.assertEqual(rc, 2)
            state = load_state(cfg)
            self.assertEqual(state["consecutive_failures"], 3)
            self.assertEqual(state["history"][-1]["skill"],
                             "katra-health-recovery")

    def test_llm_valid_pick_is_used(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp, llm={"enabled": True, "model": "fake",
                                       "fallback_model": None})
            seed_state(tmp, consecutive_failures=2)
            runner = FakeRunner()
            collector = SequenceCollector([degraded_snapshot("katra"),
                                           healthy_snapshot()])
            seen = []

            def fake_ask(model, summary, catalog, history, hint):
                seen.append((model, hint))
                return "wait-and-recheck", "test pick", "raw"

            rc = run_once(cfg, collect_fn=collector, runner=runner,
                          ask_fn=fake_ask, now_fn=lambda: 1000.0)
            self.assertEqual(rc, 0)
            state = load_state(cfg)
            self.assertEqual(state["history"][-1]["skill"], "wait-and-recheck")
            self.assertTrue(state["history"][-1]["chosen_by"].startswith("llm:"))
            self.assertEqual(runner.mutations, 0)
            self.assertTrue(seen)

    def test_invalid_llm_pick_falls_back_to_deterministic(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp, llm={"enabled": True, "model": "fake",
                                       "fallback_model": "fake2"})
            seed_state(tmp, consecutive_failures=2)
            runner = FakeRunner()
            collector = SequenceCollector([degraded_snapshot("katra"),
                                           healthy_snapshot()])

            def bad_ask(model, summary, catalog, history, hint):
                return "rm -rf / # injected", "bad", "raw"

            rc = run_once(cfg, collect_fn=collector, runner=runner,
                          ask_fn=bad_ask, now_fn=lambda: 1000.0)
            self.assertEqual(rc, 0)
            state = load_state(cfg)
            self.assertEqual(state["history"][-1]["skill"],
                             "katra-health-recovery")
            self.assertEqual(state["history"][-1]["chosen_by"], "deterministic")
            for call in runner.calls:
                self.assertNotIn("rm", call["argv"])

    def test_llm_disabled_does_not_call_model(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp, llm={"enabled": False})
            seed_state(tmp, consecutive_failures=2)
            runner = FakeRunner()
            collector = SequenceCollector([degraded_snapshot("katra"),
                                           healthy_snapshot()])

            def fail_if_called(*args):
                raise AssertionError("model must not be called")

            rc = run_once(cfg, collect_fn=collector, runner=runner,
                          ask_fn=fail_if_called, now_fn=lambda: 1000.0)
            self.assertEqual(rc, 0)

    def test_policy_denial_skips_action(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp, actions={"allow_container_restart": False})
            seed_state(tmp, consecutive_failures=2)
            runner = FakeRunner()
            rc = run_once(cfg, collect_fn=lambda c, r: degraded_snapshot("katra"),
                          runner=runner, now_fn=lambda: 1000.0)
            self.assertEqual(rc, 2)
            self.assertEqual(runner.calls, [])
            state = load_state(cfg)
            self.assertEqual(state["history"][-1]["status"], "skipped")
            self.assertIn("policy", state["history"][-1]["evidence"])

    def test_dry_run_writes_no_state_or_events_and_no_mutation(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            seed_state(tmp, consecutive_failures=2)
            before = state_path(cfg).read_text()
            runner = FakeRunner(dry_run=True)
            collector = SequenceCollector([degraded_snapshot("tailscale"),
                                           healthy_snapshot()])
            rc = run_once(cfg, collect_fn=collector, runner=runner,
                          dry_run=True, now_fn=lambda: 1000.0)
            self.assertEqual(rc, 0)
            self.assertEqual(runner.mutations, 0)
            self.assertEqual(state_path(cfg).read_text(), before)
            self.assertFalse((Path(tmp) / "events.jsonl").exists())

    def test_stop_file_halts(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            (Path(tmp) / "STOP").write_text("")
            rc = run_once(cfg, collect_fn=lambda c, r: degraded_snapshot("tailscale"),
                          now_fn=lambda: 1000.0)
            self.assertEqual(rc, 3)

    def test_audit_rotation(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp, logging={"max_bytes": 80})
            append_audit(cfg, {"event": "a", "padding": "x" * 60})
            append_audit(cfg, {"event": "b", "padding": "x" * 60})
            self.assertTrue((Path(tmp) / "events.jsonl.1").exists())


if __name__ == "__main__":
    unittest.main()
