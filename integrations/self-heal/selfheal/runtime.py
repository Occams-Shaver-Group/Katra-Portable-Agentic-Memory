"""Command execution, action context, and privilege helpers."""
from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path
from typing import Any

MAX_OUTPUT = 131072


class CommandRunner:
    """The only path through which a skill may execute a command.

    Skills are hardcoded Python; the model never supplies command text. The
    runner still enforces dry-run, mutation budget, timeouts and no-shell argv.
    """

    def __init__(self, dry_run: bool = False, mutation_budget: int | None = None):
        self.dry_run = dry_run
        self.mutation_budget = mutation_budget
        self.mutations = 0
        self.commands: list[dict] = []

    def run(self, argv: list[str], *, timeout: float = 10, mutating: bool = False,
            elevated: bool = False) -> dict:
        if not argv or any(not isinstance(a, str) or "\x00" in a for a in argv):
            return {"rc": -5, "out": "", "err": "invalid argv", "argv": list(argv)}
        full = list(argv)
        if elevated and os.geteuid() != 0:
            full = ["sudo", "-n"] + full
        if mutating and self.dry_run:
            return {"rc": -3, "out": "", "err": "dry_run_skipped",
                    "argv": full, "dry_run_skipped": True}
        if mutating and self.mutation_budget is not None and \
                self.mutations >= self.mutation_budget:
            return {"rc": -4, "out": "", "err": "mutation_budget_exhausted",
                    "argv": full}
        self.commands.append({"argv": full, "mutating": mutating,
                              "ts": time.time()})
        if mutating:
            self.mutations += 1
        try:
            proc = subprocess.run(full, capture_output=True, text=True,
                                  timeout=timeout, errors="replace")
            return {"rc": proc.returncode, "out": (proc.stdout or "")[:MAX_OUTPUT],
                    "err": (proc.stderr or "")[:MAX_OUTPUT], "argv": full}
        except subprocess.TimeoutExpired:
            return {"rc": -1, "out": "", "err": "TIMEOUT after %ss" % timeout,
                    "argv": full}
        except FileNotFoundError:
            return {"rc": -2, "out": "", "err": "command not found: %s" % full[0],
                    "argv": full}


_ELEVATE: bool | None = None


def can_elevate() -> bool:
    global _ELEVATE
    if os.geteuid() == 0:
        return True
    if _ELEVATE is None:
        try:
            p = subprocess.run(["sudo", "-n", "true"], capture_output=True,
                               timeout=10)
            _ELEVATE = p.returncode == 0
        except Exception:
            _ELEVATE = False
    return _ELEVATE


def reset_elevate_cache() -> None:
    global _ELEVATE
    _ELEVATE = None


class ActionContext:
    """Execution context handed to a skill handler."""

    def __init__(self, config: dict, snapshot: dict, runner: CommandRunner,
                 state_dir: str | Path, *, dry_run: bool = False,
                 now_fn=time.time):
        self.config = config
        self.snapshot = snapshot
        self.runner = runner
        self.state_dir = Path(state_dir)
        self.dry_run = dry_run
        self.now = now_fn
        self.commands: list[dict] = []

    def run(self, argv: list[str], *, timeout: float = 10,
            mutating: bool = False, elevated: bool = False) -> dict:
        result = self.runner.run(argv, timeout=timeout, mutating=mutating,
                                 elevated=elevated)
        self.commands.append(result)
        return result

    def write_report(self, relpath: str, content: str) -> dict:
        """Write a report inside the state directory (never outside it)."""
        base = (self.state_dir / "reports").resolve()
        target = (base / relpath).resolve()
        if base != target and base not in target.parents:
            return {"rc": -5, "out": "", "err": "report path escapes state dir",
                    "argv": ["write", relpath]}
        if self.dry_run:
            return {"rc": -3, "out": "", "err": "dry_run_skipped",
                    "argv": ["write", relpath], "dry_run_skipped": True}
        try:
            base.mkdir(parents=True, exist_ok=True, mode=0o700)
            os.chmod(base, 0o700)
            target.write_text(content)
            os.chmod(target, 0o600)
            return {"rc": 0, "out": "", "err": "", "argv": ["write", relpath]}
        except OSError as exc:
            return {"rc": -4, "out": "", "err": str(exc),
                    "argv": ["write", relpath]}

    def result(self, status: str, *, evidence: str = "", data: dict | None = None,
               changed: bool = False) -> dict:
        out: dict[str, Any] = {
            "status": status,
            "evidence": evidence,
            "changed": changed,
            "commands": len(self.commands),
            "mutations": self.runner.mutations,
            "dry_run": self.dry_run,
        }
        if data:
            out["data"] = data
        return out
