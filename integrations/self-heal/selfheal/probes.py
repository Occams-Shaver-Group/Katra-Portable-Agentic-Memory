"""Deterministic, read-only probes that produce the self-heal snapshot."""
from __future__ import annotations

import json
import time
import urllib.request
from typing import Callable

from .runtime import CommandRunner


def _default_http_get(url: str, timeout: float) -> dict:
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "self-heal/0.1"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read(65536).decode("utf-8", "replace")
            return {"ok": 200 <= resp.status < 300, "status": int(resp.status),
                    "body": body}
    except Exception as exc:  # connection refused, timeout, DNS, TLS
        return {"ok": False, "status": 0, "body": "",
                "error": ("%s: %s" % (type(exc).__name__, exc))[:240]}


def _safe_run(runner: CommandRunner, argv: list[str], timeout: float = 5) -> dict:
    try:
        return runner.run(argv, timeout=timeout)
    except Exception as exc:
        return {"rc": -6, "out": "", "err": str(exc)[:240], "argv": argv}


def _run_out(runner: CommandRunner, argv: list[str], timeout: float = 5) -> str:
    result = _safe_run(runner, argv, timeout)
    return (result.get("out") or "").strip() if result.get("rc") == 0 else ""


def _run_ok(runner: CommandRunner, argv: list[str], timeout: float = 5) -> bool:
    return _safe_run(runner, argv, timeout).get("rc") == 0


def _read_first_float(text: str) -> float | None:
    parts = text.split()
    if not parts:
        return None
    try:
        return float(parts[0])
    except ValueError:
        return None


def _parse_meminfo_mb(text: str) -> float | None:
    for line in text.splitlines():
        if line.startswith("MemAvailable:"):
            parts = line.split()
            if len(parts) >= 2:
                try:
                    return round(int(parts[1]) / 1024.0, 1)
                except ValueError:
                    return None
    return None


def _parse_df(text: str) -> dict:
    lines = [l for l in text.splitlines() if l.strip()]
    if len(lines) < 2:
        return {"used_pct": None, "free_pct": None, "available_kb": None}
    parts = lines[-1].split()
    if len(parts) < 5:
        return {"used_pct": None, "free_pct": None, "available_kb": None}
    try:
        total = int(parts[1])
        avail = int(parts[3])
        used_pct = round((total - avail) * 100.0 / total) if total > 0 else None
        free_pct = round(avail * 100.0 / total, 1) if total > 0 else None
        return {"used_pct": used_pct, "free_pct": free_pct,
                "available_kb": avail, "capacity": parts[4]}
    except (ValueError, ZeroDivisionError):
        return {"used_pct": None, "free_pct": None, "available_kb": None}


def _parse_tailscale(text: str) -> dict:
    try:
        data = json.loads(text)
    except Exception:
        return {"backend": "unknown", "ok": False, "online": False}
    backend = str(data.get("BackendState") or "unknown")
    self_info = data.get("Self") or {}
    online = self_info.get("Online")
    if online is None:
        online = backend == "Running"
    return {"backend": backend, "ok": backend.lower() == "running",
            "online": bool(online)}


def _health_from_response(resp: dict) -> dict:
    if not resp.get("ok"):
        return {"ok": False, "status": resp.get("status", 0),
                "error": resp.get("error", "HTTP probe failed")}
    body = resp.get("body") or ""
    try:
        data = json.loads(body)
    except Exception:
        return {"ok": True, "status": resp.get("status", 200)}
    if isinstance(data, dict):
        top = data.get("healthy")
        if top is False:
            return {"ok": False, "status": resp.get("status", 200),
                    "detail": "healthy=false"}
        integrity = data.get("memory_integrity")
        if isinstance(integrity, dict) and integrity.get("healthy") is False:
            return {"ok": False, "status": resp.get("status", 200),
                    "detail": "memory_integrity unhealthy"}
        status = data.get("status")
        if isinstance(status, str):
            if status.lower() in ("ok", "healthy", "up", "running"):
                return {"ok": True, "status": resp.get("status", 200)}
            if status.lower() in ("degraded", "error", "fail", "failed", "down"):
                return {"ok": False, "status": resp.get("status", 200),
                        "detail": "status=%s" % status}
    return {"ok": True, "status": resp.get("status", 200)}


def collect_snapshot(config: dict, runner: CommandRunner, *,
                     now_fn: Callable = time.time,
                     http_get: Callable[[str, float], dict] | None = None) -> dict:
    timeout = float(config["probes"].get("probe_timeout_s", 5) or 5)
    http_get = http_get or _default_http_get
    net_cfg = config["network"]
    iface = net_cfg["iface"]

    snap: dict = {"ts": now_fn(), "host": config.get("host_label", "host-a")}

    uptime_text = _run_out(runner, ["cat", "/proc/uptime"], timeout)
    snap["uptime_s"] = _read_first_float(uptime_text)

    load_text = _run_out(runner, ["cat", "/proc/loadavg"], timeout)
    load_parts = load_text.split()
    try:
        snap["load1"] = float(load_parts[0]) if load_parts else None
    except ValueError:
        snap["load1"] = None
    snap["mem_available_mb"] = _parse_meminfo_mb(
        _run_out(runner, ["cat", "/proc/meminfo"], timeout))

    disk = _parse_df(_run_out(runner, ["df", "-Pk", "/"], timeout))
    snap["disk"] = disk

    snap["iface"] = {
        "name": iface,
        "state": _run_out(
            runner, ["cat", "/sys/class/net/%s/operstate" % iface], timeout
        ) or "unknown",
    }

    gateway = net_cfg.get("gateway")
    if not gateway:
        route = _run_out(runner, ["ip", "route"], timeout)
        for line in route.splitlines():
            if line.startswith("default "):
                parts = line.split()
                if len(parts) >= 3:
                    gateway = parts[2]
                    break
    gateway_ok = None
    if gateway:
        gateway_ok = _run_ok(runner, ["ping", "-c", "1", "-W", "2", str(gateway)],
                             timeout)
    snap["gateway"] = {"configured": gateway is not None, "address": gateway,
                       "ok": gateway_ok}

    ts_text = _run_out(runner, ["tailscale", "status", "--json"], timeout)
    ts = _parse_tailscale(ts_text)
    ts["tailscaled_active"] = (
        _run_out(runner, ["systemctl", "is-active", net_cfg["tailscaled_unit"]],
                 timeout) == "active"
    )
    snap["tailscale"] = ts

    services: dict[str, dict] = {}
    for svc in config.get("services", []):
        name = svc["name"]
        container = svc["container"]
        info: dict = {"name": name, "container": container,
                      "restart": bool(svc.get("restart", False)),
                      "container_ok": False, "container_status": "unknown",
                      "health_ok": None, "service_ok": False}
        r = _safe_run(runner, [
            "docker", "inspect", "--format",
            "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}"
            "{{else}}none{{end}}", container,
        ], timeout)
        if r.get("rc") == 0:
            parts = (r.get("out") or "").strip().split()
            status = parts[0] if parts else "unknown"
            health = parts[1] if len(parts) > 1 else "none"
            info["container_status"] = status
            info["container_health"] = health
            info["container_ok"] = status == "running" and health in (
                "healthy", "none", "")
        else:
            info["container_status"] = "missing"
            info["container_health"] = "n/a"
        url = svc.get("health_url")
        if url:
            health = _health_from_response(http_get(str(url), timeout))
            info["health_ok"] = bool(health["ok"])
            if health.get("error"):
                info["health_error"] = health["error"]
            elif health.get("detail"):
                info["health_detail"] = health["detail"]
        info["service_ok"] = info["container_ok"] and (
            info["health_ok"] is not False)
        services[name] = info
    snap["services"] = services

    warnings: list[str] = []
    if disk.get("free_pct") is not None and \
            disk["free_pct"] < config["probes"].get("disk_warn_pct", 10):
        warnings.append("disk_low")
    if snap["uptime_s"] is not None and snap["uptime_s"] < 600:
        warnings.append("recent_boot")

    failed: list[str] = []
    if net_cfg.get("tailscale_required", True) and not ts["ok"]:
        failed.append("tailscale")
    if gateway and not gateway_ok:
        failed.append("gateway")
    for name, info in services.items():
        if not info["service_ok"]:
            failed.append("service:%s" % name)

    snap["warnings"] = warnings
    snap["failed_components"] = sorted(failed)
    snap["overall_ok"] = len(failed) == 0
    return snap


def snapshot_summary(snapshot: dict) -> dict:
    """Sanitized, compact snapshot for the local model and logs."""
    return {
        "ts": snapshot.get("ts"),
        "host": snapshot.get("host"),
        "uptime_s": snapshot.get("uptime_s"),
        "load1": snapshot.get("load1"),
        "mem_available_mb": snapshot.get("mem_available_mb"),
        "disk": {
            "free_pct": (snapshot.get("disk") or {}).get("free_pct"),
            "used_pct": (snapshot.get("disk") or {}).get("used_pct"),
        },
        "iface": snapshot.get("iface"),
        "gateway": {
            "configured": (snapshot.get("gateway") or {}).get("configured"),
            "ok": (snapshot.get("gateway") or {}).get("ok"),
        },
        "tailscale": {
            "ok": (snapshot.get("tailscale") or {}).get("ok"),
            "backend": (snapshot.get("tailscale") or {}).get("backend"),
            "tailscaled_active": (snapshot.get("tailscale") or {}).get(
                "tailscaled_active"),
        },
        "services": {
            name: {
                "service_ok": info.get("service_ok"),
                "container_ok": info.get("container_ok"),
                "container_status": info.get("container_status"),
                "health_ok": info.get("health_ok"),
            }
            for name, info in (snapshot.get("services") or {}).items()
        },
        "warnings": snapshot.get("warnings", []),
        "failed_components": snapshot.get("failed_components", []),
        "overall_ok": bool(snapshot.get("overall_ok")),
    }
