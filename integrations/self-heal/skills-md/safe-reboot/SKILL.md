---
name: safe-reboot
title: Policy-Gated Safe Reboot
category: operational
confidence: 0.8
status: stable
risk: mutating
executable: true
when: Policy allows a last-resort clean reboot after a prior recovery attempt failed.
---

# Policy-Gated Safe Reboot

## Description
Request a clean host reboot only when all of these are true:

- `actions.allow_reboot` is explicitly true
- host uptime is at least `reboot_min_uptime_s`
- fewer than `max_reboots_per_day` reboots occurred in the last 24 hours
- a prior recovery mutation was attempted within the last hour
- cooldown and hourly mutation budgets allow it

## Workflow
1. Confirm every gate in the deterministic policy; a model cannot override it.
2. Prefer capturing boot forensics before requesting the reboot.
3. Run `systemctl reboot` through the allowlisted executor and audit the event.
4. Do not assume the reboot happened; the next boot is a new process.

## Critical Rules
- This skill cannot recover a hard-hung host; it only runs if the OS is alive.
- Never use raw power loss, `echo b > /proc/sysrq-trigger`, or forced reset.
- Default configuration disables this skill.
