"""Self-heal state machine: probe, threshold, skill selection, action, audit."""
from __future__ import annotations

import json
import os
import tempfile
import time
from pathlib import Path
from typing import Callable

from .actions import run_skill
from .catalog import catalog_text, executable_catalog, load_catalog
from .config import skills_dir_for
from .llm import ask_with_fallback
from .policy import action_allowed, deterministic_choice
from .probes import collect_snapshot, snapshot_summary
from .runtime import ActionContext, CommandRunner

STATE_DEFAULTS: dict = {
    "consecutive_failures": 0,
    "incident_id": None,
    "incident_started_ts": None,
    "last_success_ts": None,
    "history": [],
    "mutation_timestamps": [],
    "reboot_timestamps": [],
}


def state_dir(config: dict) -> Path:
    configured = Path(str(config.get("state_dir") or "/var/lib/self-heal")).expanduser()
    candidates = [configured,
                  Path(tempfile.gettempdir()) / ("self-heal-%d" % os.getuid())]
    for cand in candidates:
        try:
            cand.mkdir(parents=True, exist_ok=True, mode=0o700)
            os.chmod(cand, 0o700)
            probe = cand / ".write-test"
            probe.write_text("")
            probe.unlink()
            return cand
        except OSError:
            continue
    raise RuntimeError("no writable state directory")


def state_path(config: dict) -> Path:
    return state_dir(config) / "state.json"


def load_state(config: dict) -> dict:
    state = json.loads(json.dumps(STATE_DEFAULTS))
    try:
        loaded = json.loads(state_path(config).read_text())
        if isinstance(loaded, dict):
            state.update(loaded)
    except Exception:
        pass
    if not isinstance(state.get("history"), list):
        state["history"] = []
    if not isinstance(state.get("mutation_timestamps"), list):
        state["mutation_timestamps"] = []
    if not isinstance(state.get("reboot_timestamps"), list):
        state["reboot_timestamps"] = []
    return state


def save_state(config: dict, state: dict) -> None:
    path = state_path(config)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1, sort_keys=True))
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def append_audit(config: dict, event: dict) -> None:
    d = state_dir(config)
    path = d / "events.jsonl"
    max_bytes = int(config.get("logging", {}).get("max_bytes", 1048576))
    try:
        if path.exists() and path.stat().st_size > max_bytes:
            os.replace(path, d / "events.jsonl.1")
        line = json.dumps(event, sort_keys=True)
        with open(path, "a") as fh:
            fh.write(line + "\n")
        os.chmod(path, 0o600)
    except OSError:
        pass


def stopped(config: dict) -> bool:
    candidates = list(config.get("stop_files") or [])
    try:
        candidates.append(str(state_dir(config) / "STOP"))
    except Exception:
        pass
    return any(Path(p).expanduser().exists() for p in candidates)


def _trim_times(values: list, now: float, window_s: int) -> list[float]:
    return [float(t) for t in values if now - float(t) <= window_s]


def run_once(config: dict, *, dry_run: bool = False, no_llm: bool = False,
             ask_fn=None, collect_fn=None, runner: CommandRunner | None = None,
             now_fn: Callable = time.time,
             skills: list[dict] | None = None) -> int:
    """Run one watchdog tick.

    Exit codes: 0 healthy/recovered, 2 degraded/re-arm timer, 3 stopped/error.
    """
    if stopped(config):
        if not dry_run:
            append_audit(config, {"ts": now_fn(), "event": "stopped",
                                  "reason": "STOP file present"})
        return 3

    runner = runner or CommandRunner(
        dry_run=dry_run,
        mutation_budget=config["probes"].get("max_mutations_per_run", 3),
    )
    collect_fn = collect_fn or collect_snapshot
    try:
        snapshot = collect_fn(config, runner)
    except Exception as exc:
        if not dry_run:
            append_audit(config, {"ts": now_fn(), "event": "probe_error",
                                  "error": str(exc)[:300]})
        return 2

    summary = snapshot_summary(snapshot)
    state = load_state(config)
    now = float(now_fn())
    state["mutation_timestamps"] = _trim_times(
        state.get("mutation_timestamps") or [], now, 86400)
    state["reboot_timestamps"] = _trim_times(
        state.get("reboot_timestamps") or [], now, 86400)

    if snapshot.get("overall_ok"):
        state["consecutive_failures"] = 0
        state["last_success_ts"] = now
        state["incident_id"] = None
        state["incident_started_ts"] = None
        if not dry_run:
            save_state(config, state)
            append_audit(config, {"ts": now, "event": "healthy",
                                  "snapshot": summary})
        return 0

    failures = int(state.get("consecutive_failures") or 0) + 1
    state["consecutive_failures"] = failures
    if failures == 1:
        state["incident_id"] = "incident-%d" % int(now)
        state["incident_started_ts"] = now
    if not dry_run:
        save_state(config, state)
        append_audit(config, {"ts": now, "event": "degraded",
                              "failures": failures, "incident_id":
                              state.get("incident_id"), "snapshot": summary})

    threshold = config["probes"].get("failure_threshold", 3)
    if failures < threshold:
        return 2

    all_skills = skills if skills is not None else load_catalog(
        skills_dir_for(config))
    executable = executable_catalog(all_skills)
    hint_skill, hint_why = deterministic_choice(snapshot, config)
    skill, why, chosen_by = hint_skill, hint_why, "deterministic"

    if not no_llm and config.get("llm", {}).get("enabled", True):
        hist = [
            {"ts": h.get("ts"), "skill": h.get("skill"),
             "status": h.get("status"), "evidence": (h.get("evidence") or "")[:200]}
            for h in (state.get("history") or [])[-6:]
        ]
        name, lwhy, _raw, model = ask_with_fallback(
            config, summary, catalog_text(all_skills), set(executable),
            hist, "%s: %s" % (hint_skill, hint_why), ask_fn=ask_fn)
        if name:
            skill, why, chosen_by = name, lwhy or "model choice", "llm:%s" % model
        else:
            why = "%s (fallback: %s)" % (hint_why, lwhy)

    if skill not in executable:
        skill, why, chosen_by = (hint_skill, hint_why + " (invalid skill fallback)",
                                 "deterministic")

    allowed, policy_reason = action_allowed(
        skill, executable[skill], snapshot, state, config, now)
    if not allowed:
        result = {"status": "skipped", "evidence": "policy: %s" % policy_reason,
                  "changed": False}
        if not dry_run:
            entry = {"ts": now, "skill": skill, "why": why,
                     "chosen_by": chosen_by, "status": result["status"],
                     "evidence": result["evidence"], "changed": False,
                     "mutating": False}
            state["history"] = (state.get("history") or [])[-49:] + [entry]
            save_state(config, state)
            append_audit(config, {"ts": now, "event": "action_skipped",
                                  "incident_id": state.get("incident_id"),
                                  "skill": skill, "reason": policy_reason})
        return 2

    ctx = ActionContext(config, snapshot, runner, state_dir(config),
                        dry_run=dry_run, now_fn=now_fn)
    before_mutations = runner.mutations
    result = run_skill(skill, ctx, executable)
    actual_mutation = runner.mutations > before_mutations

    if not dry_run:
        entry = {
            "ts": now,
            "skill": skill,
            "why": why,
            "chosen_by": chosen_by,
            "status": result.get("status", "error"),
            "evidence": (result.get("evidence") or "")[:400],
            "changed": bool(result.get("changed")),
            "mutating": bool(actual_mutation),
        }
        state["history"] = (state.get("history") or [])[-49:] + [entry]
        if actual_mutation:
            state["mutation_timestamps"].append(now)
            if skill == "safe-reboot":
                state["reboot_timestamps"].append(now)
        save_state(config, state)
        append_audit(config, {"ts": now, "event": "action",
                              "incident_id": state.get("incident_id"),
                              "skill": skill, "chosen_by": chosen_by,
                              "why": why, "status": entry["status"],
                              "evidence": entry["evidence"],
                              "changed": entry["changed"],
                              "mutating": entry["mutating"]})

    try:
        post = collect_fn(config, runner)
    except Exception as exc:
        if not dry_run:
            append_audit(config, {"ts": now, "event": "post_probe_error",
                                  "error": str(exc)[:300]})
        return 2
    if post.get("overall_ok"):
        state["consecutive_failures"] = 0
        state["last_success_ts"] = now
        state["incident_id"] = None
        state["incident_started_ts"] = None
        if not dry_run:
            save_state(config, state)
            append_audit(config, {"ts": now, "event": "recovered",
                                  "snapshot": snapshot_summary(post)})
        return 0

    if not dry_run:
        append_audit(config, {"ts": now, "event": "still_degraded",
                              "snapshot": snapshot_summary(post)})
    return 2
