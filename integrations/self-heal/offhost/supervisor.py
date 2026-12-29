"""Off-host supervisor for a self-heal host.

Runs on a different machine than the monitored host. It probes over SSH,
records outage state and, only when explicitly configured, can invoke an
out-of-band power-cycle command after a sustained unreachable window. It is
deliberately disabled by default; a hard-hung host cannot be recovered from
inside itself.
"""
from __future__ import annotations

import argparse
import json
import os
import shlex
import subprocess
import sys
import time
from pathlib import Path

DEFAULTS: dict = {
    "host_alias": "host-a",
    "remote_probe_command": (
        "PYTHONPATH=/opt/self-heal python3 -m selfheal.cli "
        "--config /etc/self-heal/config.json probe --json"
    ),
    "ssh_options": ["BatchMode=yes", "ConnectTimeout=8"],
    "ssh_timeout_s": 15,
    "interval_s": 60,
    "failure_threshold": 3,
    "state_dir": "~/.local/state/self-heal-offhost",
    "power_cycle": {
        "enabled": False,
        "command": [],
        "min_outage_s": 900,
        "cooldown_s": 3600,
    },
}


def _merge(base: dict, override: dict) -> dict:
    out = dict(base)
    for key, value in (override or {}).items():
        if key == "_comment":
            continue
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _merge(out[key], value)
        else:
            out[key] = value
    return out


def load_config(path: str | None = None) -> dict:
    cfg = _merge(DEFAULTS, {})
    if path:
        p = Path(path)
    else:
        p = Path(os.environ.get("SELF_HEAL_OFFHOST_CONFIG",
                                "~/.config/self-heal-offhost/config.json")).expanduser()
    if p.exists():
        cfg = _merge(cfg, json.loads(p.read_text()))
    return cfg


def state_dir(config: dict) -> Path:
    d = Path(str(config.get("state_dir") or
                 "~/.local/state/self-heal-offhost")).expanduser()
    d.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(d, 0o700)
    except OSError:
        pass
    return d


def _load_state(config: dict) -> dict:
    p = state_dir(config) / "state.json"
    try:
        state = json.loads(p.read_text())
        if isinstance(state, dict):
            return state
    except Exception:
        pass
    return {"consecutive_unreachable": 0, "outage_started_ts": None,
            "last_power_cycle_ts": None, "last_status": None}


def _save_state(config: dict, state: dict) -> None:
    p = state_dir(config) / "state.json"
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1, sort_keys=True))
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)


def _event(config: dict, event: dict) -> None:
    p = state_dir(config) / "events.jsonl"
    with open(p, "a") as fh:
        fh.write(json.dumps(event, sort_keys=True) + "\n")
    os.chmod(p, 0o600)


def _default_runner(argv: list[str], timeout: float) -> dict:
    try:
        p = subprocess.run(argv, capture_output=True, text=True, timeout=timeout,
                           errors="replace")
        return {"rc": p.returncode, "out": p.stdout or "", "err": p.stderr or ""}
    except subprocess.TimeoutExpired:
        return {"rc": -1, "out": "", "err": "timeout"}
    except FileNotFoundError:
        return {"rc": -2, "out": "", "err": "command not found"}


def _normalise_command(value) -> list[str] | None:
    if value is None or value == "" or value == []:
        return None
    if isinstance(value, list):
        if not all(isinstance(x, str) and x for x in value):
            return None
        return list(value)
    if isinstance(value, str):
        parts = shlex.split(value)
        return parts or None
    return None


def _probe_argv(config: dict) -> list[str]:
    opts = list(config.get("ssh_options") or [])
    argv = ["ssh"]
    for opt in opts:
        argv.extend(["-o", str(opt)])
    argv.extend([str(config["host_alias"]), str(config["remote_probe_command"])])
    return argv


def check_once(config: dict, run_fn=None, now_fn=time.time) -> dict:
    run_fn = run_fn or _default_runner
    state = _load_state(config)
    now = float(now_fn())
    timeout = float(config.get("ssh_timeout_s", 15))
    res = run_fn(_probe_argv(config), timeout)
    parsed = None
    try:
        parsed = json.loads(res.get("out") or "")
    except Exception:
        parsed = None
    reachable = isinstance(parsed, dict) and "overall_ok" in parsed

    if reachable:
        previous_outage = bool(state.get("outage_started_ts"))
        state["consecutive_unreachable"] = 0
        state["outage_started_ts"] = None
        state["last_status"] = "healthy" if parsed.get("overall_ok") else "degraded"
        state["last_probe_ts"] = now
        _save_state(config, state)
        event = {"ts": now, "event": "probe", "status": state["last_status"],
                 "failed_components": parsed.get("failed_components", []),
                 "recovered": previous_outage}
        _event(config, event)
        return event

    failures = int(state.get("consecutive_unreachable") or 0) + 1
    state["consecutive_unreachable"] = failures
    if not state.get("outage_started_ts"):
        state["outage_started_ts"] = now
    state["last_status"] = "unreachable"
    state["last_probe_ts"] = now
    event = {"ts": now, "event": "unreachable", "failures": failures,
             "outage_started_ts": state["outage_started_ts"],
             "detail": (res.get("err") or "")[:200]}

    pc = config.get("power_cycle") or {}
    command = _normalise_command(pc.get("command")) if pc.get("enabled") else None
    threshold = int(config.get("failure_threshold", 3))
    elapsed = now - float(state["outage_started_ts"])
    cooldown = float(pc.get("cooldown_s", 3600))
    last_pc = state.get("last_power_cycle_ts")
    cooldown_ok = last_pc is None or (now - float(last_pc)) >= cooldown
    if command and failures >= threshold and \
            elapsed >= float(pc.get("min_outage_s", 900)) and cooldown_ok:
        event["event"] = "power_cycle_attempt"
        event["command"] = command
        r = run_fn(command, 30)
        event["power_cycle_result"] = {"rc": r.get("rc"),
                                       "err": (r.get("err") or "")[:200]}
        state["last_power_cycle_ts"] = now
    _save_state(config, state)
    _event(config, event)
    return event


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="self-heal off-host supervisor")
    ap.add_argument("--config", default=None)
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--loop", action="store_true")
    args = ap.parse_args(argv)
    config = load_config(args.config)
    if args.loop:
        while True:
            event = check_once(config)
            print(json.dumps(event))
            time.sleep(max(1, int(config.get("interval_s", 60))))
    event = check_once(config)
    print(json.dumps(event))
    return 0 if event.get("event") != "unreachable" else 2


if __name__ == "__main__":
    sys.exit(main())
