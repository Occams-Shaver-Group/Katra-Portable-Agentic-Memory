---
name: katra-health-recovery
title: Katra Service Health Recovery
category: troubleshooting
confidence: 0.9
status: stable
risk: mutating
executable: true
when: The configured Katra service health endpoint or container is unhealthy.
---

# Katra Service Health Recovery

## Description
Restart the configured Katra container when its health endpoint is failing or
its container is unhealthy. This is a service recovery, not a data repair.

## Workflow
1. Verify the Katra service entry is present in the snapshot and marked
   unhealthy.
2. Check that `actions.allow_container_restart` is enabled.
3. Run `docker restart <configured-container>`.
4. Re-probe the health endpoint and report status.

## Stop conditions
- Katra is already healthy: noop.
- The container is missing and compose-up is disabled: report and stop.
- Repeated failures across multiple ticks: leave the container alone and
  escalate with evidence; do not enter a restart loop.

## Critical Rules
- Do not run migrations, delete collections or modify memory data.
- Do not log API keys, connection strings or message content.
- A successful process restart is not proof of recovery until the health
  contract passes again.
