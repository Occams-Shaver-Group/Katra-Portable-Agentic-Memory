---
name: storage-nvme-guard
title: Storage and NVMe Guard
category: troubleshooting
confidence: 0.85
status: stable
risk: readonly
executable: true
when: Root disk headroom is low or the configured SMART device needs a health check.
---

# Storage and NVMe Guard

## Description
Report root filesystem headroom and, when a SMART device is configured, run a
read-only SMART health check. This skill never repairs or writes to storage.

## Workflow
1. Read root disk free percentage from the snapshot.
2. If `smart_device` is configured, run `smartctl -H <device>`.
3. Report low disk headroom, SMART pass/fail and any command errors.
4. If media errors or a failing SMART verdict appear, escalate for hardware
   replacement; do not attempt low-level repair in this skill.

## Stop conditions
- Missing or unreadable SMART device: report and escalate.
- Never run `fdisk`, `mkfs`, `mount`, `fsck`, `fstrim` or drive resets here.

## Critical Rules
- Read-only storage diagnostics only.
- Do not delete files, prune Docker data or compress archives automatically.
- Hardware replacement is an operator decision outside this skill.
