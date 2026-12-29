---
name: safe-recovery-ladder
title: Safe Recovery Ladder
category: operational
confidence: 0.9
status: stable
risk: readonly
executable: false
when: Advisory runbook for choosing the least destructive recovery step.
---

# Safe Recovery Ladder

## Ordered ladder
1. **Observe** — run `host-health-triage`; capture snapshot and warnings.
2. **Capture** — if a recent boot failed, run `boot-forensics-capture`.
3. **Repair the smallest failing layer** — `tailnet-network-doctor` for
   network/tailnet; `docker-service-recovery` or `katra-health-recovery` for
   an unhealthy service.
4. **Re-probe** — a repair is not success until the independent probe passes.
5. **Escalate** — if repeated attempts fail, stop mutating, report, and wait
   for the operator or the out-of-band supervisor.
6. **Host reboot** — only through the policy-gated `safe-reboot` skill with
   `allow_reboot` explicitly enabled, minimum uptime met and a prior recovery
   attempt recorded. A hard hang cannot execute this ladder.

## Critical Rules
- Never skip from observation to reboot.
- Respect cooldown, hourly mutation budget and the STOP file.
- Never run destructive storage, database or container-prune commands.
