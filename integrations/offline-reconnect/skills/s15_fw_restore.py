"""s15: roll back the WiFi firmware to the newest s14 snapshot.

Writes the chosen snapshot path to <state_dir>/restore-target, then invokes
the fixed root wrapper /usr/local/sbin/net-agent-fw-restore.sh (no args),
which restores /lib/firmware, updates initramfs and reloads the driver.
The LLM only selects the skill; all file work happens in the wrapper.
"""
from __future__ import annotations

import errno
import os
import stat

from skills.base import Ctx, skill


def _state_dir(ctx: Ctx) -> str:
    return ctx.config.get("state_dir", "/var/lib/net-agent")


def _snap_root(ctx: Ctx) -> str:
    return os.path.join(_state_dir(ctx), "fw-backup")


def _validate_state_dir(ctx: Ctx) -> str | None:
    """Return state_dir only if it is a safe, non-symlink directory.

    The restore-target pointer is consumed by a root wrapper, so it must not
    live in a directory another local user can write to or replace.
    """
    state_dir = _state_dir(ctx)
    if not isinstance(state_dir, str) or not state_dir or "\x00" in state_dir:
        return None
    try:
        st = os.lstat(state_dir)
    except OSError:
        return None
    if not stat.S_ISDIR(st.st_mode):
        return None
    if st.st_uid not in (os.geteuid(), 0):
        return None
    if stat.S_IMODE(st.st_mode) & 0o022:
        return None
    return state_dir


def _validate_snapshot(ctx: Ctx, snapshot: str | None) -> str | None:
    """Return the real snapshot dir if it is safely inside fw-backup."""
    if not snapshot or "\x00" in snapshot:
        return None
    if any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in snapshot):
        return None
    if ".." in snapshot.split(os.sep):
        return None
    state_dir = _validate_state_dir(ctx)
    if not state_dir:
        return None
    root = os.path.join(state_dir, "fw-backup")
    snap_norm = os.path.normpath(snapshot)
    try:
        if os.path.islink(root):
            return None
        root_real = os.path.realpath(root)
        if not os.path.isdir(root_real):
            return None
        if os.path.islink(snap_norm):
            return None
        st = os.lstat(snap_norm)
        if not stat.S_ISDIR(st.st_mode):
            return None
        real = os.path.realpath(snap_norm)
        if os.path.realpath(os.path.dirname(snap_norm)) != root_real:
            return None
        try:
            if os.path.commonpath([root_real, real]) != root_real:
                return None
        except ValueError:
            return None
        if real == root_real or os.path.dirname(real) != root_real:
            return None
        if not os.path.basename(real).startswith("snap-"):
            return None
        for name in os.listdir(real):
            est = os.lstat(os.path.join(real, name))
            if not stat.S_ISREG(est.st_mode):
                return None
        return real
    except OSError:
        return None


def _newest_snapshot(ctx: Ctx) -> str | None:
    root = _snap_root(ctx)
    try:
        snaps = sorted(d for d in os.listdir(root) if d.startswith("snap-"))
    except OSError:
        return None
    for name in reversed(snaps):
        valid = _validate_snapshot(ctx, os.path.join(root, name))
        if valid:
            return valid
    return None


def _safe_write_target(state_dir: str, content: str) -> str | None:
    """Write restore-target without following symlinks or racing the check.

    Opens the parent directory and the final component with O_NOFOLLOW in a
    single open() call, then validates the opened inode (regular file, single
    link, owned by the current user/root) before truncating and writing.
    """
    if len(content) > 4096:
        return "snapshot path is too long"
    dir_fd = None
    fd = None
    try:
        dir_flags = (
            os.O_RDONLY
            | getattr(os, "O_DIRECTORY", 0)
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_CLOEXEC", 0)
        )
        dir_fd = os.open(state_dir, dir_flags)
        dst = os.fstat(dir_fd)
        if not stat.S_ISDIR(dst.st_mode):
            return "state dir is not a directory"
        if dst.st_uid not in (os.geteuid(), 0) or stat.S_IMODE(dst.st_mode) & 0o022:
            return "state dir has unsafe ownership or permissions"

        file_flags = (
            os.O_WRONLY
            | os.O_CREAT
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_NONBLOCK", 0)
            | getattr(os, "O_CLOEXEC", 0)
        )
        try:
            fd = os.open("restore-target", file_flags, 0o600, dir_fd=dir_fd)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                return "restore-target is a symlink; refusing to write it"
            return "cannot open restore-target: %s" % (exc.strerror or exc)

        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return "restore-target is not a regular file; refusing to write it"
        if st.st_nlink != 1:
            return "restore-target has multiple hard links; refusing to write it"
        if st.st_uid not in (os.geteuid(), 0):
            return "restore-target is owned by another user; refusing to write it"
        os.fchmod(fd, 0o600)
        os.ftruncate(fd, 0)
        data = content.encode("utf-8")
        while data:
            written = os.write(fd, data)
            if written <= 0:
                return "short write to restore-target"
            data = data[written:]
        os.fsync(fd)
        os.close(fd)
        fd = None
        return None
    except OSError as exc:
        return "cannot write restore-target: %s" % (exc.strerror or exc)
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        if dir_fd is not None:
            try:
                os.close(dir_fd)
            except OSError:
                pass


@skill("s15_fw_restore",
       when="a firmware update broke wifi (no SSIDs visible, module fails to load, radio dead) — roll back to the pre-update snapshot",
       effect="restore the newest fw snapshot via /usr/local/sbin/net-agent-fw-restore.sh and reload the driver",
       risk="mutating", needs_root=True)
def run(ctx: Ctx) -> dict:
    snap = _newest_snapshot(ctx)
    if not snap:
        return ctx.result("failed",
                          evidence="no snapshots under %s — run s14 before updating"
                                   % _snap_root(ctx))
    snap = _validate_snapshot(ctx, snap)
    if not snap:
        return ctx.result("failed",
                          evidence="snapshot path rejected by safety validation")
    state_dir = _validate_state_dir(ctx)
    if not state_dir:
        return ctx.result("failed",
                          evidence="state dir rejected: must be a non-symlink directory "
                                   "owned by the user and not group/other writable")
    target_file = os.path.join(state_dir, "restore-target")
    if getattr(ctx, "dry_run", False):
        return ctx.result("skipped",
                          evidence="dry-run: would write %s and invoke restore wrapper"
                                   % target_file)
    if ctx.mutation_budget is not None and ctx.mutations >= ctx.mutation_budget:
        return ctx.result("failed", evidence="mutation_budget_exhausted")
    err = _safe_write_target(state_dir, snap)
    if err:
        return ctx.result("failed", evidence=err)
    ctx.commands.append({"argv": ["write", target_file], "mutating": True, "ts": ctx.now()})
    ctx.mutations += 1
    r = ctx.run(["/usr/local/sbin/net-agent-fw-restore.sh"],
                timeout=600, mutating=True, elevated=True)
    if r["rc"] != 0:
        return ctx.result("failed",
                          evidence="restore wrapper rc=%s: %s"
                                   % (r["rc"], (r["err"] or r["out"])[:160]),
                          changed=True)
    return ctx.result("ok",
                      evidence="firmware restored from %s and driver reloaded"
                               % snap, changed=True)
