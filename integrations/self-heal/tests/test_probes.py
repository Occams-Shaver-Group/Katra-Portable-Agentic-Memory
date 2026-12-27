import json
import tempfile
import unittest

from helpers import FakeRunner, config_for

from selfheal.probes import collect_snapshot, snapshot_summary

RESPONSES = {
    "cat /proc/uptime": {"rc": 0, "out": "86400.5 0.0\n"},
    "cat /proc/loadavg": {"rc": 0, "out": "0.10 0.20 0.30 1/100 123\n"},
    "cat /proc/meminfo": {"rc": 0, "out": "MemTotal: 8000000 kB\nMemAvailable: 4096000 kB\n"},
    "df -Pk /": {"rc": 0, "out": "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/root 1000000 400000 600000 40% /\n"},
    "cat /sys/class/net/eth0/operstate": {"rc": 0, "out": "up\n"},
    "ping -c 1 -W 2 192.0.2.1": {"rc": 0, "out": ""},
    "tailscale status --json": {"rc": 0, "out": json.dumps(
        {"BackendState": "Running", "Self": {"Online": True}})},
    "systemctl is-active tailscaled": {"rc": 0, "out": "active\n"},
    "docker inspect --format {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} katra-server": {"rc": 0, "out": "running healthy\n"},
    "docker inspect --format {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} katra-mongo": {"rc": 0, "out": "running none\n"},
}


def http_ok(url, timeout):
    return {"ok": True, "status": 200, "body": '{"status":"ok"}'}


class TestProbes(unittest.TestCase):
    def test_healthy_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            runner = FakeRunner(RESPONSES)
            snap = collect_snapshot(cfg, runner, now_fn=lambda: 1000.0,
                                    http_get=http_ok)
            self.assertTrue(snap["overall_ok"])
            self.assertEqual(snap["failed_components"], [])
            self.assertEqual(snap["disk"]["free_pct"], 60.0)
            self.assertEqual(snap["services"]["katra"]["service_ok"], True)
            self.assertEqual(snap["tailscale"]["backend"], "Running")
            self.assertTrue(snap["tailscale"]["tailscaled_active"])

    def test_tailscale_failure_is_a_failed_component(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            responses = dict(RESPONSES)
            responses["tailscale status --json"] = {
                "rc": 0, "out": json.dumps({"BackendState": "Stopped"})}
            responses["systemctl is-active tailscaled"] = {"rc": 3, "out": "inactive\n"}
            snap = collect_snapshot(cfg, FakeRunner(responses),
                                    http_get=http_ok)
            self.assertFalse(snap["overall_ok"])
            self.assertIn("tailscale", snap["failed_components"])

    def test_unhealthy_service_and_missing_container(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            responses = dict(RESPONSES)
            responses[
                "docker inspect --format {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} katra-server"
            ] = {"rc": 1, "err": "No such object"}
            snap = collect_snapshot(cfg, FakeRunner(responses),
                                    http_get=http_ok)
            self.assertFalse(snap["overall_ok"])
            self.assertIn("service:katra", snap["failed_components"])
            self.assertEqual(snap["services"]["katra"]["container_status"], "missing")

    def test_health_endpoint_degraded_is_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            snap = collect_snapshot(
                cfg, FakeRunner(RESPONSES),
                http_get=lambda u, t: {"ok": True, "status": 200,
                                       "body": '{"status":"degraded"}'})
            self.assertFalse(snap["services"]["katra"]["service_ok"])
            self.assertIn("service:katra", snap["failed_components"])

    def test_memory_integrity_unhealthy_is_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            snap = collect_snapshot(
                cfg, FakeRunner(RESPONSES),
                http_get=lambda u, t: {"ok": True, "status": 200,
                                       "body": '{"status":"ok","memory_integrity":{"healthy":false}}'})
            self.assertFalse(snap["services"]["katra"]["service_ok"])
            self.assertIn("service:katra", snap["failed_components"])

    def test_gateway_failure_and_disk_warning(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            responses = dict(RESPONSES)
            responses["ping -c 1 -W 2 192.0.2.1"] = {"rc": 1, "err": "unreachable"}
            responses["df -Pk /"] = {"rc": 0, "out": "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/root 1000000 960000 40000 96% /\n"}
            snap = collect_snapshot(cfg, FakeRunner(responses),
                                    http_get=http_ok)
            self.assertIn("gateway", snap["failed_components"])
            self.assertIn("disk_low", snap["warnings"])

    def test_summary_contains_no_raw_command_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            snap = collect_snapshot(cfg, FakeRunner(RESPONSES),
                                    http_get=http_ok)
            summary = snapshot_summary(snap)
            blob = json.dumps(summary)
            self.assertNotIn("Filesystem", blob)
            self.assertNotIn("/dev/root", blob)
            self.assertIn("failed_components", summary)
            self.assertIn("services", summary)


if __name__ == "__main__":
    unittest.main()
