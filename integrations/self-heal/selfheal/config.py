"""Configuration loading and validation for self-heal."""
from __future__ import annotations

import copy
import ipaddress
import json
import os
import re
from pathlib import Path
from urllib.parse import urlparse

DEFAULTS: dict = {
    "state_dir": "/var/lib/self-heal",
    "host_label": "host-a",
    "stop_files": ["/etc/self-heal/STOP", "/run/self-heal/STOP"],
    "skills_dir": None,
    "services": [],
    "network": {
        "iface": "eth0",
        "gateway": None,
        "tailscaled_unit": "tailscaled",
        "tailscale_required": True,
        "allow_tailscale_restart": True,
        "allow_iface_bounce": False,
    },
    "probes": {
        "failure_threshold": 3,
        "cooldown_s": 600,
        "min_action_gap_s": 60,
        "max_mutations_per_hour": 6,
        "max_mutations_per_run": 3,
        "max_reboots_per_day": 1,
        "probe_timeout_s": 5,
        "disk_warn_pct": 10,
    },
    "actions": {
        "allow_container_restart": True,
        "allow_compose_up": False,
        "compose_project_dir": None,
        "compose_file": "docker-compose.yml",
        "allow_reboot": False,
        "reboot_min_uptime_s": 600,
        "reboot_requires_recovery_attempt": True,
        "forensics_dir": None,
    },
    "llm": {
        "enabled": True,
        "url": "http://127.0.0.1:11434",
        "model": "qwen2.5-coder:7b",
        "fallback_model": "llama3.1:8b",
        "timeout_s": 45,
    },
    "logging": {"max_bytes": 1048576},
    "backup_logs": [],
    "smart_device": "",
}

_SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
_SAFE_PATH = re.compile(r"^[A-Za-z0-9_./@+-]{1,512}$")


def _merge(base: dict, override: dict) -> dict:
    out = copy.deepcopy(base)
    for key, value in (override or {}).items():
        if key == "_comment":
            continue
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _merge(out[key], value)
        else:
            out[key] = copy.deepcopy(value)
    return out


def _is_loopback_url(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    if parsed.username or parsed.password:
        return False
    host = parsed.hostname.lower().rstrip(".")
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _validate(config: dict) -> None:
    if not isinstance(config.get("services"), list):
        raise ValueError("config.services must be a list")
    seen: set[str] = set()
    for svc in config["services"]:
        if not isinstance(svc, dict):
            raise ValueError("config.services entries must be objects")
        name = str(svc.get("name") or "")
        container = str(svc.get("container") or "")
        if not _SAFE_NAME.match(name):
            raise ValueError("invalid service name: %r" % name)
        if not _SAFE_NAME.match(container):
            raise ValueError("invalid container name for service %s" % name)
        if name in seen:
            raise ValueError("duplicate service name: %s" % name)
        seen.add(name)
        compose_service = svc.get("compose_service")
        if compose_service is not None and not _SAFE_NAME.match(str(compose_service)):
            raise ValueError("invalid compose_service for %s" % name)
        if "restart" in svc and not isinstance(svc["restart"], bool):
            raise ValueError("service %s restart must be boolean" % name)
        if "health_url" in svc and svc["health_url"] is not None:
            if not _is_loopback_url(str(svc["health_url"])):
                raise ValueError("health_url for %s must be a loopback HTTP(S) URL" % name)
    probes = config["probes"]
    for key in ("failure_threshold", "cooldown_s", "min_action_gap_s",
                "max_mutations_per_hour", "max_mutations_per_run",
                "max_reboots_per_day", "probe_timeout_s", "disk_warn_pct"):
        if not isinstance(probes.get(key), int) or probes[key] < 0:
            raise ValueError("probes.%s must be a non-negative integer" % key)
    if probes["failure_threshold"] < 1:
        raise ValueError("probes.failure_threshold must be >= 1")
    net = config["network"]
    if not _SAFE_NAME.match(str(net.get("iface", ""))):
        raise ValueError("network.iface is invalid")
    if net.get("gateway") is not None and not re.match(
            r"^[A-Za-z0-9:.%_-]{1,128}$", str(net["gateway"])):
        raise ValueError("network.gateway is invalid")
    if not _SAFE_NAME.match(str(net.get("tailscaled_unit", ""))):
        raise ValueError("network.tailscaled_unit is invalid")
    if not _is_loopback_url(str(config["llm"].get("url", ""))):
        raise ValueError("llm.url must be a loopback HTTP(S) URL")
    if config["actions"].get("compose_project_dir") is not None:
        if not _SAFE_PATH.match(str(config["actions"]["compose_project_dir"])):
            raise ValueError("actions.compose_project_dir is invalid")
    if config["actions"].get("forensics_dir") is not None:
        if not _SAFE_PATH.match(str(config["actions"]["forensics_dir"])):
            raise ValueError("actions.forensics_dir is invalid")
    if config.get("smart_device"):
        if not _SAFE_PATH.match(str(config["smart_device"])):
            raise ValueError("smart_device path is invalid")
    logs = config.get("backup_logs") or []
    if not isinstance(logs, list) or any(
            not isinstance(p, str) or not _SAFE_PATH.match(p) for p in logs):
        raise ValueError("backup_logs must be a list of paths")
    if not _SAFE_PATH.match(str(config.get("state_dir", ""))):
        raise ValueError("state_dir is invalid")


def load_config(path: str | None = None) -> dict:
    """Load an explicit config (authoritative) or the standard search path."""
    candidates: list[Path] = []
    if path:
        if not Path(path).exists():
            raise ValueError("config file not found: %s" % path)
        candidates = [Path(path)]
    else:
        env_path = os.environ.get("SELF_HEAL_CONFIG")
        if env_path:
            candidates.append(Path(env_path))
        candidates.extend([
            Path("/etc/self-heal/config.json"),
            Path(__file__).resolve().parent.parent / "config.json",
        ])
    cfg = copy.deepcopy(DEFAULTS)
    for cand in candidates:
        if cand.exists():
            try:
                loaded = json.loads(cand.read_text())
            except Exception as exc:
                raise ValueError("failed to load config %s: %s" % (cand, exc)) from exc
            if not isinstance(loaded, dict):
                raise ValueError("config must be a JSON object: %s" % cand)
            cfg = _merge(cfg, loaded)
            break
    _validate(cfg)
    return cfg


def skills_dir_for(config: dict) -> Path:
    raw = config.get("skills_dir")
    if raw:
        return Path(raw)
    return Path(__file__).resolve().parent.parent / "skills-md"
