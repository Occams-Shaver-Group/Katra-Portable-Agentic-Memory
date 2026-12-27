"""Shared hermetic test helpers for self-heal."""
from __future__ import annotations

import copy
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from selfheal.config import DEFAULTS, _merge  # noqa: E402


class FakeRunner:
    """Canned command runner; never touches the real host."""

    def __init__(self, responses=None, *, dry_run=False, mutation_budget=None,
                 handler=None):
        self.responses = responses or {}
        self.handler = handler
        self.dry_run = dry_run
        self.mutation_budget = mutation_budget
        self.mutations = 0
        self.calls: list[dict] = []

    def run(self, argv, *, timeout=10, mutating=False, elevated=False):
        full = list(argv)
        if elevated and os.geteuid() != 0:
            full = ["sudo", "-n"] + full
        self.calls.append({"argv": list(argv), "full": full,
                           "mutating": mutating, "elevated": elevated})
        if mutating and self.dry_run:
            return {"rc": -3, "out": "", "err": "dry_run_skipped",
                    "argv": full, "dry_run_skipped": True}
        if mutating and self.mutation_budget is not None and \
                self.mutations >= self.mutation_budget:
            return {"rc": -4, "out": "", "err": "mutation_budget_exhausted",
                    "argv": full}
        if mutating:
            self.mutations += 1
        if self.handler is not None:
            out = self.handler(list(argv))
            if out is not None:
                return dict({"rc": 0, "out": "", "err": "", "argv": full}, **out)
        key = " ".join(str(a) for a in argv)
        if key in self.responses:
            value = self.responses[key]
            if callable(value):
                value = value(argv)
            if isinstance(value, dict):
                return dict({"rc": 0, "out": "", "err": "", "argv": full}, **value)
        best = None
        for k, value in self.responses.items():
            if key.startswith(k) and (best is None or len(k) > len(best[0])):
                best = (k, value)
        if best:
            value = best[1]
            if callable(value):
                value = value(argv)
            if isinstance(value, dict):
                return dict({"rc": 0, "out": "", "err": "", "argv": full}, **value)
        return {"rc": 0, "out": "", "err": "", "argv": full}


def config_for(tmp: str | Path, **overrides) -> dict:
    base = _merge(DEFAULTS, {
        "state_dir": str(tmp),
        "network": {
            "iface": "eth0",
            "gateway": "192.0.2.1",
            "tailscaled_unit": "tailscaled",
            "tailscale_required": True,
            "allow_tailscale_restart": True,
            "allow_iface_bounce": False,
        },
        "services": [
            {"name": "katra", "container": "katra-server",
             "health_url": "http://127.0.0.1:9012/api/v1/health",
             "restart": True},
            {"name": "mongo", "container": "katra-mongo", "restart": False},
        ],
        "llm": {"enabled": False},
        "probes": {"failure_threshold": 3, "cooldown_s": 600,
                   "min_action_gap_s": 60, "max_mutations_per_hour": 6,
                   "max_mutations_per_run": 3, "max_reboots_per_day": 1,
                   "probe_timeout_s": 5, "disk_warn_pct": 10},
    })
    base = _merge(base, overrides)
    return base


def healthy_snapshot(now=1000.0) -> dict:
    return {
        "ts": now,
        "host": "host-a",
        "uptime_s": 86400.0,
        "load1": 0.1,
        "mem_available_mb": 4096.0,
        "disk": {"used_pct": 40, "free_pct": 60.0, "available_kb": 600000},
        "iface": {"name": "eth0", "state": "up"},
        "gateway": {"configured": True, "address": "192.0.2.1", "ok": True},
        "tailscale": {"backend": "Running", "ok": True, "online": True,
                      "tailscaled_active": True},
        "services": {
            "katra": {"name": "katra", "container": "katra-server",
                      "restart": True, "container_ok": True,
                      "container_status": "running", "health_ok": True,
                      "service_ok": True},
            "mongo": {"name": "mongo", "container": "katra-mongo",
                      "restart": False, "container_ok": True,
                      "container_status": "running", "health_ok": None,
                      "service_ok": True},
        },
        "warnings": [],
        "failed_components": [],
        "overall_ok": True,
    }


def degraded_snapshot(kind="tailscale", now=1000.0) -> dict:
    snap = healthy_snapshot(now)
    if kind == "tailscale":
        snap["tailscale"].update({"backend": "Stopped", "ok": False,
                                  "online": False,
                                  "tailscaled_active": False})
        snap["failed_components"] = ["tailscale"]
    elif kind == "katra":
        snap["services"]["katra"].update({"container_ok": False,
                                          "container_status": "exited",
                                          "health_ok": False,
                                          "service_ok": False})
        snap["failed_components"] = ["service:katra"]
    elif kind == "mongo":
        snap["services"]["mongo"].update({"container_ok": False,
                                          "container_status": "exited",
                                          "service_ok": False})
        snap["failed_components"] = ["service:mongo"]
    elif kind == "gateway":
        snap["gateway"].update({"ok": False})
        snap["failed_components"] = ["gateway"]
    elif kind == "disk":
        snap["disk"].update({"used_pct": 96, "free_pct": 4.0})
        snap["warnings"] = ["disk_low"]
        snap["failed_components"] = []
        snap["overall_ok"] = True
    else:
        raise ValueError(kind)
    if kind != "disk":
        snap["overall_ok"] = False
    return snap


def write_temp_skill(root: Path, folder: str, name: str | None = None,
                     *,
                     risk="readonly", executable="true",
                     when="test when") -> Path:
    d = root / folder
    d.mkdir(parents=True, exist_ok=True)
    f = d / "SKILL.md"
    f.write_text(
        "---\n"
        "name: %s\n"
        "title: Test Skill\n"
        "category: troubleshooting\n"
        "risk: %s\n"
        "executable: %s\n"
        "when: %s\n"
        "---\n\n# Test\n" % (name or folder, risk, executable, when)
    )
    return f
