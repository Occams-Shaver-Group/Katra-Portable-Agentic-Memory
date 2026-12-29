---
name: tailnet-network-doctor
title: Tailnet and Network Doctor
category: troubleshooting
confidence: 0.85
status: stable
risk: mutating
executable: true
when: Tailscale is not Running or the gateway is unreachable while the host is alive.
---

# Tailnet and Network Doctor

## Description
Recover the local network path while the operating system is still able to
run. The deterministic executor chooses one of two allowlisted actions based
on the snapshot:

1. If the gateway probe fails and `allow_iface_bounce` is enabled, bounce the
   configured interface (`ip link set IFACE down` then `up`).
2. Otherwise, if Tailscale is not `Running`, restart the configured
   `tailscaled` systemd unit.
3. If both are healthy, do nothing.

## Preconditions
- Host is alive enough to execute a probe.
- Interface name and tailscaled unit come from trusted config, never from a
  model response or a log line.

## Stop conditions
- Gateway is unreachable and interface bouncing is disabled: report and wait
  for a human or out-of-band recovery; do not reboot blindly.
- Tailscale is already healthy: do not restart it.

## Verify
Re-collect the snapshot after the action. Success requires Tailscale
`BackendState=Running` and, when configured, gateway reachability.

## Critical Rules
- Never edit network configuration files or supply credentials from a log.
- Physical cable/port faults cannot be fixed from inside the host; report them.
- Follow the policy cooldown and mutation budget.
