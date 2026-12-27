# self-heal off-host supervisor

The supervisor runs on a **different machine** from the monitored host. It
survives the monitored host going offline and provides the failure-domain
separation that an in-host watchdog cannot.

## What it does

- SSHes to `host_alias` and runs the remote `probe --json`.
- Records healthy, degraded and unreachable states in a local JSONL event log.
- After `failure_threshold` consecutive unreachable probes, and only when
  `power_cycle.enabled` is true, invokes the operator-supplied out-of-band
  command (for example a network PDU/UPS outlet cycle).
- Has a minimum outage window and a power-cycle cooldown; never loops.
- Does not contain or need an LLM.

A hard-hung host cannot run an in-host skill. Out-of-band recovery is the only
automatic path for that condition; use a controlled PDU/UPS or hardware reset
device, and test it against a non-critical host first. Hard power cycles on a
host with a suspect NVMe carry filesystem risk.

## Quick start

```bash
python3 integrations/self-heal/offhost/supervisor.py --config ~/.config/self-heal-offhost/config.json --once
python3 integrations/self-heal/offhost/supervisor.py --config ~/.config/self-heal-offhost/config.json --loop
```

`power_cycle.command` is an argv list (or a shell-free string split with
`shlex`), never a shell snippet. Leave it empty and `enabled: false` until an
out-of-band switch is installed.
