---
name: wait-and-recheck
title: Wait and Recheck
category: operational
confidence: 0.85
status: stable
risk: readonly
executable: true
when: No safe local mutation is available or an action is on cooldown.
---

# Wait and Recheck

## Description
Do nothing this tick and let the systemd timer re-run the probe. This breaks
mutation loops when a problem is outside local control, such as a failed
outer link, a disabled recovery policy or a cooldown window.

## Workflow
1. Record the failed components and why no action was taken.
2. Exit with the degraded/re-arm code so the timer keeps observing.
3. Escalate to the operator/out-of-band supervisor when appropriate.

## Critical Rules
- Never busy-loop or run a command as a side effect of waiting.
- Do not suppress the degraded state; the next probe must still happen.
