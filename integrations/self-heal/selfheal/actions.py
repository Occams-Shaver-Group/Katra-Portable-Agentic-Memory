"""Allowlisted recovery skills. Model output never becomes a command."""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Callable

from .probes import snapshot_summary
from .runtime import ActionContext

HANDLERS: dict[str, Callable[[ActionContext], dict]] = {}


def skill_handler(name: str):
    def deco(fn):
        HANDLERS[name] = fn
        return fn
    return deco


def _skip_dry(ctx: ActionContext, what: str) -> dict | None:
    if ctx.dry_run:
        return ctx.result("skipped", evidence="dry-run: would %s" % what)
    return None


@skill_handler("host-health-triage")
def host_health_triage(ctx: ActionContext) -> dict:
    summary = snapshot_summary(ctx.snapshot)
    failed = summary.get("failed_components") or []
    evidence = "failed=%s warnings=%s" % (
        ",".join(failed) if failed else "none",
        ",".join(summary.get("warnings") or []) or "none",
    )
    return ctx.result("ok" if not failed else "failed", evidence=evidence,
                      data=summary)


@skill_handler("tailnet-network-doctor")
def tailnet_network_doctor(ctx: ActionContext) -> dict:
    net = ctx.config["network"]
    gateway = ctx.snapshot.get("gateway") or {}
    ts = ctx.snapshot.get("tailscale") or {}

    if gateway.get("configured") and not gateway.get("ok"):
        if not net.get("allow_iface_bounce", False):
            return ctx.result(
                "noop",
                evidence="gateway unreachable; interface bounce is disabled by policy",
            )
        skip = _skip_dry(ctx, "bounce interface %s" % net["iface"])
        if skip:
            return skip
        iface = net["iface"]
        down = ctx.run(["ip", "link", "set", iface, "down"], mutating=True,
                       elevated=True)
        if down.get("rc") != 0:
            return ctx.result("failed", evidence="ip link down failed: %s"
                              % (down.get("err") or down.get("rc")))
        up = ctx.run(["ip", "link", "set", iface, "up"], mutating=True,
                     elevated=True)
        if up.get("rc") != 0:
            return ctx.result("failed", evidence="ip link up failed: %s"
                              % (up.get("err") or up.get("rc")))
        return ctx.result("ok", evidence="bounced interface %s" % iface,
                          changed=True)

    if not ts.get("ok"):
        if not net.get("allow_tailscale_restart", True):
            return ctx.result(
                "noop",
                evidence="tailscale unhealthy; restart disabled by policy",
            )
        skip = _skip_dry(ctx, "restart %s" % net["tailscaled_unit"])
        if skip:
            return skip
        r = ctx.run(["systemctl", "restart", net["tailscaled_unit"]],
                    mutating=True, elevated=True)
        if r.get("rc") != 0:
            return ctx.result("failed", evidence="tailscale restart failed: %s"
                              % (r.get("err") or r.get("rc")))
        return ctx.result("ok", evidence="restarted %s" % net["tailscaled_unit"],
                          changed=True)

    return ctx.result("noop", evidence="tailscale and gateway are healthy")


def _restart_container(ctx: ActionContext, service_name: str) -> dict:
    cfg = ctx.config["actions"]
    services = {s["name"]: s for s in ctx.config.get("services", [])}
    svc = services.get(service_name)
    if not svc:
        return ctx.result("failed", evidence="unknown service: %s" % service_name)
    if not svc.get("restart", False):
        return ctx.result("noop", evidence="restart disabled for service %s"
                          % service_name)
    if not cfg.get("allow_container_restart", True):
        return ctx.result("noop", evidence="container restart disabled by policy")
    skip = _skip_dry(ctx, "restart container %s" % svc["container"])
    if skip:
        return skip

    info = (ctx.snapshot.get("services") or {}).get(service_name, {})
    if info.get("container_status") == "missing" and \
            cfg.get("allow_compose_up", False) and \
            cfg.get("compose_project_dir") and svc.get("compose_service"):
        compose = Path(cfg["compose_project_dir"]) / cfg.get("compose_file",
                                                              "docker-compose.yml")
        r = ctx.run(["docker", "compose", "-f", str(compose), "up", "-d",
                     svc["compose_service"]], mutating=True, timeout=30)
        action = "compose up %s" % svc["compose_service"]
    else:
        r = ctx.run(["docker", "restart", svc["container"]],
                    mutating=True, timeout=30)
        action = "docker restart %s" % svc["container"]
    if r.get("rc") != 0:
        return ctx.result("failed", evidence="%s failed: %s"
                          % (action, (r.get("err") or r.get("rc"))))
    return ctx.result("ok", evidence=action, changed=True)


@skill_handler("docker-service-recovery")
def docker_service_recovery(ctx: ActionContext) -> dict:
    if not ctx.config["actions"].get("allow_container_restart", True):
        return ctx.result("noop", evidence="container restart disabled by policy")
    failed = [
        name for name, info in (ctx.snapshot.get("services") or {}).items()
        if not info.get("service_ok") and info.get("restart")
    ]
    if not failed:
        return ctx.result("noop", evidence="no restartable unhealthy service")
    restarted: list[str] = []
    errors: list[str] = []
    for name in failed[:2]:
        res = _restart_container(ctx, name)
        if res.get("changed"):
            restarted.append(name)
        elif res.get("status") == "failed":
            errors.append("%s: %s" % (name, res.get("evidence", "")))
    if restarted:
        return ctx.result("ok", evidence="restarted %s" % ",".join(restarted),
                          changed=True)
    if errors:
        return ctx.result("failed", evidence="; ".join(errors))
    return ctx.result("skipped", evidence="restart actions skipped")


@skill_handler("katra-health-recovery")
def katra_health_recovery(ctx: ActionContext) -> dict:
    services = ctx.snapshot.get("services") or {}
    target = "katra" if "katra" in services else None
    if target is None:
        candidates = [name for name in services if "katra" in name]
        target = candidates[0] if candidates else None
    if target is None:
        return ctx.result("noop", evidence="no katra service configured")
    if services[target].get("service_ok"):
        return ctx.result("noop", evidence="%s is healthy" % target)
    return _restart_container(ctx, target)


@skill_handler("storage-nvme-guard")
def storage_nvme_guard(ctx: ActionContext) -> dict:
    disk = ctx.snapshot.get("disk") or {}
    free_pct = disk.get("free_pct")
    warn_pct = ctx.config["probes"].get("disk_warn_pct", 10)
    device = ctx.config.get("smart_device") or ""
    smart_text = ""
    smart_ok = None
    if device:
        r = ctx.run(["smartctl", "-H", device], timeout=10)
        smart_text = ((r.get("out") or "") + " " + (r.get("err") or "")).strip()
        smart_ok = r.get("rc") == 0 and (
            "PASSED" in smart_text.upper() or "OK" in smart_text.upper())
    problems = []
    if free_pct is not None and free_pct < warn_pct:
        problems.append("disk free %.1f%% < %s%%" % (free_pct, warn_pct))
    if smart_ok is False:
        problems.append("SMART check failed for %s" % device)
    evidence = "disk_free_pct=%s" % free_pct
    if device:
        evidence += " smart=%s" % ("ok" if smart_ok else "failed/unknown")
        if smart_text:
            evidence += " (%s)" % smart_text.replace("\n", " ")[:180]
    return ctx.result("failed" if problems else "ok",
                      evidence="; ".join(problems) or evidence,
                      data={"disk_free_pct": free_pct, "smart_ok": smart_ok,
                            "smart_device": device})


@skill_handler("backup-archive-check")
def backup_archive_check(ctx: ActionContext) -> dict:
    logs = ctx.config.get("backup_logs") or []
    if not logs:
        return ctx.result("noop", evidence="no backup_logs configured")
    lines = []
    failed = False
    for path in logs:
        r = ctx.run(["tail", "-n", "5", path], timeout=6)
        if r.get("rc") != 0:
            failed = True
            lines.append("%s: unreadable" % path)
            continue
        text = (r.get("out") or "").strip()
        last = text.splitlines()[-1] if text else ""
        low = last.lower()
        if "error" in low or "fail" in low or "missing" in low:
            failed = True
        lines.append("%s: %s" % (path, last[:120] or "empty"))
    return ctx.result("failed" if failed else "ok",
                      evidence="; ".join(lines))


@skill_handler("boot-forensics-capture")
def capture_boot_forensics(ctx: ActionContext) -> dict:
    commands = [
        ["journalctl", "-b", "-1", "-n", "200", "--no-pager"],
        ["journalctl", "-b", "-n", "100", "--no-pager"],
        ["dmesg", "--ctime"],
        ["cat", "/var/lib/boot-forensics/forensics.log"],
        ["uptime"],
    ]
    if ctx.config.get("smart_device"):
        commands.append(["smartctl", "-a", ctx.config["smart_device"]])
    captured = []
    for argv in commands:
        r = ctx.run(argv, timeout=10)
        captured.append({
            "argv": argv,
            "rc": r.get("rc"),
            "out": (r.get("out") or "")[:4000],
            "err": (r.get("err") or "")[:800],
        })
    report = {"ts": ctx.now(), "host": ctx.config.get("host_label", "host-a"),
              "snapshot": snapshot_summary(ctx.snapshot),
              "commands": captured}
    relpath = "forensics-%d.json" % int(ctx.now())
    w = ctx.write_report(relpath, json.dumps(report, indent=1))
    if w.get("rc") == 0:
        return ctx.result("ok", evidence="forensics written to reports/%s" % relpath,
                          data={"report": "reports/%s" % relpath})
    if w.get("dry_run_skipped"):
        return ctx.result("skipped", evidence="dry-run: forensics report not written")
    return ctx.result("failed", evidence="forensics write failed: %s"
                      % (w.get("err") or w.get("rc")))


@skill_handler("safe-reboot")
def safe_reboot(ctx: ActionContext) -> dict:
    acts = ctx.config["actions"]
    if not acts.get("allow_reboot", False):
        return ctx.result("noop", evidence="reboot disabled by policy")
    uptime = ctx.snapshot.get("uptime_s")
    if uptime is not None and uptime < acts.get("reboot_min_uptime_s", 600):
        return ctx.result("noop", evidence="uptime below reboot_min_uptime_s")
    skip = _skip_dry(ctx, "reboot host")
    if skip:
        return skip
    r = ctx.run(["systemctl", "reboot"], mutating=True, elevated=True,
                timeout=15)
    if r.get("rc") != 0:
        return ctx.result("failed", evidence="reboot command failed: %s"
                          % (r.get("err") or r.get("rc")))
    return ctx.result("ok", evidence="reboot requested", changed=True)


@skill_handler("wait-and-recheck")
def wait_and_recheck(ctx: ActionContext) -> dict:
    return ctx.result("noop", evidence="waiting for the next timer tick; "
                      "no safe local action selected")


def run_skill(name: str, ctx: ActionContext,
              executable: dict[str, dict] | None = None) -> dict:
    if executable is not None and name not in executable:
        return {"status": "error", "evidence": "not an executable skill: %s" % name,
                "changed": False}
    fn = HANDLERS.get(name)
    if fn is None:
        return {"status": "error", "evidence": "unknown skill: %s" % name,
                "changed": False}
    try:
        return fn(ctx)
    except Exception as exc:
        return {"status": "error", "evidence": "%s: %s" % (name, exc),
                "changed": False, "commands": len(ctx.commands)}
