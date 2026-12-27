"""Deterministic skill hints and safety policy for recovery actions."""
from __future__ import annotations


def deterministic_choice(snapshot: dict, config: dict) -> tuple[str, str]:
    """Pick a safe first skill from facts alone, without a model."""
    failed = list(snapshot.get("failed_components") or [])
    net = config.get("network", {})
    if "tailscale" in failed or "gateway" in failed:
        if "gateway" in failed and not net.get("allow_iface_bounce", False):
            return ("host-health-triage",
                    "gateway unreachable and interface bounce is disabled")
        if "tailscale" in failed and not net.get("allow_tailscale_restart", True):
            return ("host-health-triage",
                    "tailscale unhealthy and restart is disabled")
        return ("tailnet-network-doctor",
                "tailscale/gateway is unhealthy; run the network doctor")
    failed_services = [
        item.split(":", 1)[1] for item in failed if item.startswith("service:")
    ]
    if "katra" in failed_services:
        return ("katra-health-recovery",
                "the katra service health check failed")
    services = snapshot.get("services") or {}
    restartable = [
        name for name in failed_services
        if (services.get(name) or {}).get("restart")
    ]
    if restartable:
        return ("docker-service-recovery",
                "restartable unhealthy service(s): %s" % ",".join(restartable))
    if "disk_low" in (snapshot.get("warnings") or []):
        return ("storage-nvme-guard", "root disk is below the warning threshold")
    return ("host-health-triage", "inspect the snapshot; no known safe mutation")


def _history_within(state: dict, *, skill: str | None = None,
                    since: float | None = None,
                    mutating_only: bool = False) -> list[dict]:
    out = []
    for entry in state.get("history") or []:
        if skill is not None and entry.get("skill") != skill:
            continue
        if since is not None and float(entry.get("ts", 0)) < since:
            continue
        if mutating_only and not entry.get("mutating"):
            continue
        out.append(entry)
    return out


def _prune_timestamps(values: list, now: float, window_s: int) -> list[float]:
    return [float(t) for t in values if now - float(t) <= window_s]


def action_allowed(skill: str, skill_info: dict, snapshot: dict, state: dict,
                   config: dict, now: float) -> tuple[bool, str]:
    """Decide whether a skill may run now. Read-only skills always pass."""
    risk = skill_info.get("risk", "readonly")
    if risk != "mutating":
        return True, "read-only"

    actions = config["actions"]
    probes = config["probes"]
    net = config["network"]

    if skill in ("docker-service-recovery", "katra-health-recovery"):
        if not actions.get("allow_container_restart", True):
            return False, "container restart disabled by policy"
    if skill == "tailnet-network-doctor":
        if not (net.get("allow_tailscale_restart", True) or
                net.get("allow_iface_bounce", False)):
            return False, "network repair disabled by policy"
    if skill == "safe-reboot":
        if not actions.get("allow_reboot", False):
            return False, "reboot disabled by policy"
        uptime = snapshot.get("uptime_s")
        if uptime is not None and uptime < actions.get("reboot_min_uptime_s", 600):
            return False, "uptime below reboot_min_uptime_s"
        reboot_times = _prune_timestamps(state.get("reboot_timestamps") or [],
                                         now, 86400)
        if len(reboot_times) >= probes.get("max_reboots_per_day", 1):
            return False, "max_reboots_per_day reached"
        if actions.get("reboot_requires_recovery_attempt", True):
            recent_mutation = _history_within(
                state, since=now - 3600, mutating_only=True)
            if not recent_mutation:
                return False, "reboot requires a prior recovery attempt"

    cooldown = probes.get("cooldown_s", 600)
    if cooldown and _history_within(state, skill=skill,
                                    since=now - cooldown,
                                    mutating_only=True):
        return False, "skill cooldown active"

    gap = probes.get("min_action_gap_s", 60)
    if gap and _prune_timestamps(state.get("mutation_timestamps") or [],
                                 now, gap):
        return False, "minimum action gap active"

    hour = _prune_timestamps(state.get("mutation_timestamps") or [], now, 3600)
    if len(hour) >= probes.get("max_mutations_per_hour", 6):
        return False, "max_mutations_per_hour reached"

    return True, "allowed"
