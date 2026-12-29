---
name: boot-forensics-capture
title: Boot and Outage Forensics Capture
category: troubleshooting
confidence: 0.9
status: stable
risk: readonly
executable: true
when: A degraded host or a recent abrupt stop needs an evidence bundle before any reboot.
---

# Boot and Outage Forensics Capture

## Description
Collect read-only evidence into a timestamped JSON report under
`<state_dir>/reports/forensics-<ts>.json`:

- previous-boot and current-boot journal tails
- kernel messages (`dmesg --ctime`)
- boot-forensics counter if present
- uptime and the compact health snapshot
- SMART details when a device is configured

## Workflow
1. Run the fixed read-only command list; no command comes from the model.
2. Cap each output and keep only the report file and a short evidence line.
3. Return the report path and tell the operator what it contains.

## Stop conditions
- Do not reboot, restart services or mutate storage while collecting.
- If a command is missing, record its error in the report and continue.

## Critical Rules
- Never include secrets, API keys or message content in a report.
- Do not edit boot-forensics files; only read them.
