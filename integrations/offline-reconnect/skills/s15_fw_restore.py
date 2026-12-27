"""s15: roll back the WiFi firmware to the newest s14 snapshot.

Writes the chosen snapshot path to <state_dir>/restore-target, then invokes
the fixed root wrapper /usr/local/sbin/net-agent-fw-restore.sh (no args),
which restores /lib/firmware, updates initramfs and reloads the driver.
The LLM only selects the skill; all file work happens in the wrapper.
"""
import os
import stat

from skills.base import Ctx, skill


def _snap_root(ctx: Ctx) -> str:
    return os.path.join(ctx.config.get("state_dir", "/var/lib/net-agent"),
                        "fw-backup")


def _validate_snapshot(ctx: Ctx, snapshot: str | None) -> str | None:
    """Return the real snapshot dir if it is safely inside fw-backup."""
    if not snapshot or "\x00" in snapshot:
        return None
    if ".." in snapshot.split(os.sep):
        return None
    root = _snap_root(ctx)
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
    target_file = os.path.join(ctx.config.get("state_dir", "/var/lib/net-agent"),
                               "restore-target")
    if os.path.islink(target_file):
        return ctx.result("failed",
                          evidence="restore-target is a symlink; refusing to write it")
    ctx.file_write(target_file, snap)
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
