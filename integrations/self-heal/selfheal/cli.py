"""Command-line interface for self-heal."""
from __future__ import annotations

import argparse
import json
import sys

from .actions import run_skill
from .catalog import executable_catalog, load_catalog
from .config import load_config, skills_dir_for
from .engine import run_once, state_dir
from .probes import collect_snapshot, snapshot_summary
from .runtime import ActionContext, CommandRunner


def _print_triage(summary: dict) -> None:
    print("host: %s  overall_ok: %s" % (summary.get("host"),
                                        summary.get("overall_ok")))
    print("failed: %s" % (", ".join(summary.get("failed_components") or [])
                          or "none"))
    print("warnings: %s" % (", ".join(summary.get("warnings") or []) or "none"))
    ts = summary.get("tailscale") or {}
    print("tailscale: ok=%s backend=%s tailscaled_active=%s" % (
        ts.get("ok"), ts.get("backend"), ts.get("tailscaled_active")))
    gw = summary.get("gateway") or {}
    print("gateway: configured=%s ok=%s" % (gw.get("configured"), gw.get("ok")))
    disk = summary.get("disk") or {}
    print("disk: free_pct=%s used_pct=%s" % (disk.get("free_pct"),
                                             disk.get("used_pct")))
    for name, info in (summary.get("services") or {}).items():
        print("service %s: ok=%s container=%s health=%s" % (
            name, info.get("service_ok"), info.get("container_status"),
            info.get("health_ok")))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="self-heal host watchdog")
    parser.add_argument("--config", default=None,
                        help="explicit config path (authoritative)")
    parser.add_argument("--json", action="store_true", help="JSON output")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--no-llm", action="store_true")
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common(sp):
        # SUPPRESS lets flags work either before or after the subcommand.
        sp.add_argument("--config", default=argparse.SUPPRESS)
        sp.add_argument("--json", action="store_true",
                        default=argparse.SUPPRESS)
        sp.add_argument("--dry-run", action="store_true",
                        default=argparse.SUPPRESS)
        sp.add_argument("--no-llm", action="store_true",
                        default=argparse.SUPPRESS)

    for name, help_text in (
        ("probe", "collect a read-only health snapshot"),
        ("triage", "print a human-readable snapshot"),
        ("run", "run one watchdog tick"),
        ("list-skills", "list SKILL.md catalog entries"),
        ("capture-forensics", "collect a forensic bundle"),
    ):
        add_common(sub.add_parser(name, help=help_text))
    args = parser.parse_args(argv)

    try:
        config = load_config(args.config)
    except Exception as exc:
        print("config error: %s" % exc, file=sys.stderr)
        return 3

    if args.command == "list-skills":
        skills = load_catalog(skills_dir_for(config))
        if args.json:
            print(json.dumps([{k: s[k] for k in
                               ("name", "title", "risk", "executable", "when")}
                              for s in skills], indent=1))
        else:
            for skill in skills:
                print("%-24s %-8s %s  %s" % (
                    skill["name"], "exec" if skill["executable"] else "doc",
                    "MUT" if skill["risk"] == "mutating" else "RO",
                    skill["when"]))
        return 0

    if args.command in ("probe", "triage", "capture-forensics"):
        runner = CommandRunner(dry_run=args.dry_run)
        snapshot = collect_snapshot(config, runner)
        summary = snapshot_summary(snapshot)
        if args.command == "probe":
            print(json.dumps(summary, indent=1))
            return 0 if summary.get("overall_ok") else 2
        if args.command == "triage":
            _print_triage(summary)
            return 0 if summary.get("overall_ok") else 2
        skills = load_catalog(skills_dir_for(config))
        executable = executable_catalog(skills)
        ctx = ActionContext(config, snapshot, runner,
                            state_dir(config), dry_run=args.dry_run)
        result = run_skill("boot-forensics-capture", ctx, executable)
        print(json.dumps(result, indent=1))
        return 0 if result.get("status") in ("ok", "skipped") else 2

    rc = run_once(config, dry_run=args.dry_run, no_llm=args.no_llm)
    if args.json:
        print(json.dumps({"command": "run", "exit_code": rc}, indent=1))
    else:
        print("self-heal: run exit=%d" % rc)
    return rc


if __name__ == "__main__":
    sys.exit(main())
