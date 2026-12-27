# self-heal — host service watchdog with SKILL.md diagnostics

A host-level recovery sidecar for the case where the operating system is
alive but a service, container, network daemon, tailnet link or health check
is degraded. It is **not** a root LLM shell and it cannot recover a hard-hung
host by itself.

## Two layers

1. **On-host deterministic watchdog** — a systemd timer runs
   `selfheal.cli run` once a minute. It probes, counts consecutive failures
   and, after the threshold, executes one allowlisted recovery skill from
   trusted configuration.
2. **Off-host supervisor** (`offhost/supervisor.py`) — runs on a different
   machine, survives the monitored host going offline, records outages and
   optionally triggers an operator-supplied out-of-band power-cycle command
   after a sustained unreachable window.

The local model (Ollama) is optional and strictly a **router**: it receives a
sanitized snapshot and picks one skill name from the closed executable
catalog. Commands are hardcoded Python; model text never becomes a command.
If the model is unavailable, deterministic hints select the skill.

## What it can and cannot fix

| Condition | In-host watchdog | Off-host supervisor |
|---|---|---|
| `tailscaled` stopped while OS is up | restart unit | sees degradation via probe |
| one service/container unhealthy | restart allowlisted container | records outage |
| gateway unreachable, interface bounce allowed | bounce configured interface | records outage |
| missing cable / port fault | cannot fix physically | can alert / power-cycle if configured |
| hard host hang (journal stops) | cannot run at all | detects unreachable; optional out-of-band cycle |
| NVMe / kernel failure | collects forensics before failure if possible | detects and escalates |

A 02:00 cron reboot or an in-host container cannot run while the host is
wedged. Keep the hardware watchdog/NVMe work separate; this sidecar improves
service recovery and diagnostics.

## Layout

```
selfheal/            Python package (stdlib only)
  config.py          config load/validation
  probes.py          read-only all-source snapshot
  policy.py          deterministic hints, cooldown, budgets, reboot gate
  actions.py         hardcoded allowlisted recovery handlers
  llm.py             local Ollama skill router
  engine.py          threshold → skill → action → re-probe → audit
  runtime.py         command runner, dry-run, mutation budget, report writer
  cli.py             probe | triage | run | list-skills | capture-forensics
skills-md/           SKILL.md runbooks (executable and advisory)
install/             systemd units and sudoers template
offhost/             off-host supervisor + config example
tests/               hermetic stdlib unittest suite
```

## Quick start (no root)

```bash
cd integrations/self-heal
python3 -m unittest discover -s tests -q
python3 -m selfheal.cli --config config.example.json list-skills
python3 -m selfheal.cli --config config.example.json probe --json
python3 -m selfheal.cli --config config.example.json --dry-run run
```

`--dry-run` still probes and selects a skill but blocks every mutating
command and writes no state or audit events. `--no-llm` uses the
deterministic hint only.

## Configuration

Copy `config.example.json` to a deployment config and set:

- `services` — name, container, optional loopback `health_url`, `restart`
- `network.iface`, `network.gateway`, `network.tailscaled_unit`
- `probes.failure_threshold`, `cooldown_s`, `max_mutations_per_hour`
- `actions.allow_container_restart`, `allow_compose_up`, `allow_reboot`
- `llm.url`, `llm.model` (default local Ollama; keep it loopback)
- `backup_logs` and `smart_device` if those read-only checks are wanted

Recovery defaults are conservative: container restart is enabled, interface
bounce and host reboot are disabled, and the first two failures only observe.

## Install

```bash
./install.sh --user                    # ~/.local/share/self-heal; user timer
sudo ./install.sh --grant-user $USER   # optional: tailscale restart + true
sudo ./install.sh --root               # /opt/self-heal; root service + timer
```

A fresh install copies `config.example.json` and leaves the timer **disabled**
until you edit that file; then enable it:

```bash
sudo systemctl enable --now self-heal.timer       # root install
systemctl --user enable --now self-heal.timer     # user install
```

Kill switch:

```bash
sudo touch /etc/self-heal/STOP       # root install
touch ~/.local/state/self-heal/STOP  # user install
```

Logs/state:

- `<state_dir>/events.jsonl` — append-only audit events (rotated)
- `<state_dir>/state.json` — failure counters and recent history
- `<state_dir>/reports/forensics-*.json` — forensic bundles

## Skill router and safety contract

- Only skills with `executable: true` in SKILL.md are in the model's catalog.
- The model returns JSON `{"skill": "...", "why": "..."}`; the name must be in
  the catalog and allowed by policy. No model-supplied arguments, paths, URLs
  or shell text are used.
- Read-only skills run freely; mutating skills obey a per-skill cooldown,
  minimum gap, hourly budget, mutation budget per run and explicit policy
  flags. `safe-reboot` is disabled by default and requires a prior recovery
  attempt and minimum uptime.
- Snapshots are sanitized before going to the model; journal/container content
  is treated as untrusted data (`untrusted-data-guard`).
- `boot-forensics-capture` writes only inside `<state_dir>/reports/` and
  refuses path escapes.

## Tests

```bash
python3 -m unittest discover -s tests -q
```

Tests are hermetic: fake runners and fake HTTP probes, no Docker, network,
Ollama or host mutations.
