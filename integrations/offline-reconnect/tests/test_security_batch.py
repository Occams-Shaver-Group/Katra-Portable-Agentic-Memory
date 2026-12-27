"""Security regressions for offline-reconnect skills and dispatcher."""
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import helpers
from helpers import FakeCtx, as_root, config_with_routers, fail, ok
from skills.base import run_skill
from skills import s09_router_wan_check as s09
from skills import s15_fw_restore as s15
import dispatch as D


class RecordingCtx(FakeCtx):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.invocations = []
        self.pwfile_path = None
        self.pwfile_mode = None
        self.pwfile_content = None

    def run(self, argv, timeout=20, mutating=False, stdin=None, elevated=False):
        argv = list(argv)
        self.invocations.append((argv, stdin))
        if "passwd-file" in argv:
            path = argv[argv.index("passwd-file") + 1]
            self.pwfile_path = path
            self.pwfile_mode = stat.S_IMODE(os.stat(path).st_mode)
            with open(path, encoding="utf-8") as fh:
                self.pwfile_content = fh.read()
        return super().run(argv, timeout=timeout, mutating=mutating,
                           stdin=stdin, elevated=elevated)


class TestFwRestoreSecurity(unittest.TestCase):
    def setUp(self):
        self._root = as_root()
        self._root.__enter__()

    def tearDown(self):
        self._root.__exit__(None, None, None)

    def _valid_snap(self, td):
        snap = os.path.join(td, "fw-backup", "snap-1")
        os.makedirs(snap)
        with open(os.path.join(snap, "iwlwifi-ty-a0-gf-a0-86.ucode.zst"), "w") as f:
            f.write("fw")
        return snap

    def test_rejects_traversal_snapshot_path(self):
        with tempfile.TemporaryDirectory() as td:
            self._valid_snap(td)
            traversal = os.path.join(td, "fw-backup", "..", "fw-backup", "snap-1")
            with mock.patch.object(s15, "_newest_snapshot", return_value=traversal):
                ctx = FakeCtx(config={"state_dir": td})
                r = run_skill("s15_fw_restore", ctx)
            self.assertEqual(r["status"], "failed")
            self.assertNotIn(["sudo", "-n", "/usr/local/sbin/net-agent-fw-restore.sh"],
                             ctx.calls)

    def test_rejects_symlink_snapshot_dir(self):
        with tempfile.TemporaryDirectory() as td, tempfile.TemporaryDirectory() as out:
            os.makedirs(os.path.join(td, "fw-backup"))
            victim = os.path.join(out, "snap-evil")
            os.makedirs(victim)
            with open(os.path.join(victim, "iwlwifi-ty-a0-gf-a0-86.ucode.zst"), "w") as f:
                f.write("fw")
            link = os.path.join(td, "fw-backup", "snap-evil")
            os.symlink(victim, link)
            ctx = FakeCtx(config={"state_dir": td})
            r = run_skill("s15_fw_restore", ctx)
            self.assertEqual(r["status"], "failed")
            self.assertIn("no snapshots", r["evidence"])

    def test_rejects_symlink_inside_snapshot(self):
        with tempfile.TemporaryDirectory() as td, tempfile.TemporaryDirectory() as out:
            snap = os.path.join(td, "fw-backup", "snap-1")
            os.makedirs(snap)
            victim = os.path.join(out, "firmware")
            with open(victim, "w") as f:
                f.write("x")
            os.symlink(victim, os.path.join(snap, "iwlwifi-ty-a0-gf-a0-86.ucode.zst"))
            ctx = FakeCtx(config={"state_dir": td})
            r = run_skill("s15_fw_restore", ctx)
            self.assertEqual(r["status"], "failed")
            self.assertIn("no snapshots", r["evidence"])

    def test_rejects_restore_target_symlink(self):
        with tempfile.TemporaryDirectory() as td, tempfile.TemporaryDirectory() as out:
            self._valid_snap(td)
            victim = os.path.join(out, "victim")
            with open(victim, "w") as f:
                f.write("original")
            target = os.path.join(td, "restore-target")
            os.symlink(victim, target)
            ctx = FakeCtx(config={"state_dir": td})
            r = run_skill("s15_fw_restore", ctx)
            self.assertEqual(r["status"], "failed")
            self.assertIn("symlink", r["evidence"])
            self.assertFalse(any("net-agent-fw-restore.sh" in " ".join(c)
                                 for c in ctx.calls))
            # The symlink target must not be followed/modified.
            with open(victim, encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "original")

    def test_rejects_hardlinked_restore_target(self):
        with tempfile.TemporaryDirectory() as td, tempfile.TemporaryDirectory() as out:
            self._valid_snap(td)
            victim = os.path.join(out, "victim")
            with open(victim, "w") as f:
                f.write("original")
            os.link(victim, os.path.join(td, "restore-target"))
            ctx = FakeCtx(config={"state_dir": td})
            r = run_skill("s15_fw_restore", ctx)
            self.assertEqual(r["status"], "failed")
            self.assertIn("hard links", r["evidence"])
            self.assertFalse(any("net-agent-fw-restore.sh" in " ".join(c)
                                 for c in ctx.calls))
            with open(victim, encoding="utf-8") as fh:
                self.assertEqual(fh.read(), "original")

    def test_rejects_group_or_world_writable_state_dir(self):
        with tempfile.TemporaryDirectory() as td:
            self._valid_snap(td)
            os.chmod(td, 0o777)
            try:
                ctx = FakeCtx(config={"state_dir": td})
                r = run_skill("s15_fw_restore", ctx)
            finally:
                os.chmod(td, 0o700)
            self.assertEqual(r["status"], "failed")
            self.assertFalse(any("net-agent-fw-restore.sh" in " ".join(c)
                                 for c in ctx.calls))
            self.assertFalse(os.path.exists(os.path.join(td, "restore-target")))


class TestProfileRebuildSecretHandling(unittest.TestCase):
    def test_psk_not_on_argv_and_temp_file_is_private(self):
        ctx = RecordingCtx(config_with_routers())
        r = run_skill("s07_profile_rebuild", ctx)
        self.assertEqual(r["status"], "ok")
        self.assertTrue(all("sekret" not in " ".join(argv)
                            for argv, _ in ctx.invocations))
        add_calls = [argv for argv, _ in ctx.invocations
                     if argv[:3] == ["nmcli", "connection", "add"]]
        self.assertTrue(add_calls)
        self.assertIn("wifi-sec.psk-flags", add_calls[0])
        self.assertNotIn("wifi-security.psk", add_calls[0])
        self.assertEqual(ctx.pwfile_mode, 0o600)
        self.assertEqual(ctx.pwfile_content,
                         "802-11-wireless-security.psk:sekret\n")
        self.assertFalse(os.path.exists(ctx.pwfile_path))


class TestRouterWanCredentialHandling(unittest.TestCase):
    def test_credentials_sent_via_curl_config_stdin_not_argv(self):
        ctx = RecordingCtx(config_with_routers(), responses={
            "curl -sk --max-time 10 --config - http://192.0.2.1/":
                ok("<html>WAN Status: down</html>")})
        r = run_skill("s09_router_wan_check", ctx)
        self.assertEqual(r["status"], "ok")
        self.assertEqual(r["data"]["wan"], "down")
        self.assertEqual(len(ctx.invocations), 1)
        argv, stdin = ctx.invocations[0]
        self.assertNotIn("-u", argv)
        self.assertNotIn("admin:pw", " ".join(argv))
        self.assertIn("--config", argv)
        self.assertIn("-", argv)
        self.assertEqual(stdin, 'user = "admin:pw"\n')
        self.assertNotIn("pw", r["evidence"])

    def test_curl_config_quotes_special_characters(self):
        self.assertEqual(s09._curl_config_quote('a"b\\c'), 'a\\"b\\\\c')

    def test_rejects_credentials_with_newlines(self):
        cfg = config_with_routers()
        cfg["routers"][0]["admin_pass"] = "pw\nproxy = http://evil"
        ctx = RecordingCtx(cfg)
        r = run_skill("s09_router_wan_check", ctx)
        self.assertEqual(r["status"], "failed")
        self.assertEqual(ctx.invocations, [])


class TestDispatcherStateDirSecurity(unittest.TestCase):
    def setUp(self):
        self._prev = D._FALLBACK_STATE_DIR
        D._FALLBACK_STATE_DIR = None

    def tearDown(self):
        D._FALLBACK_STATE_DIR = self._prev

    def _unwritable_state_cfg(self, td):
        not_a_dir = os.path.join(td, "file-as-state-dir")
        with open(not_a_dir, "w") as f:
            f.write("x")
        return {"state_dir": not_a_dir}

    def test_fallback_uses_private_xdg_runtime_dir(self):
        with tempfile.TemporaryDirectory() as td:
            xdg = os.path.join(td, "run")
            os.mkdir(xdg, 0o700)
            os.chmod(xdg, 0o700)
            with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": xdg},
                                 clear=False):
                p = D.state_path(self._unwritable_state_cfg(td), "STOP")
            self.assertEqual(p, Path(xdg) / "net-agent" / "STOP")
            st = os.lstat(p.parent)
            self.assertTrue(stat.S_ISDIR(st.st_mode))
            self.assertEqual(st.st_uid, os.getuid())
            self.assertEqual(stat.S_IMODE(st.st_mode) & 0o077, 0)

    def test_fallback_rejects_hijacked_predictable_dir(self):
        with tempfile.TemporaryDirectory() as td:
            hijack = os.path.join(td, "net-agent-%d" % os.getuid())
            os.symlink(td, hijack)
            with mock.patch.object(D.tempfile, "gettempdir", return_value=td), \
                    mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": ""},
                                    clear=False):
                p = D.state_path(self._unwritable_state_cfg(td), "STOP")
            self.assertNotEqual(str(p.parent), hijack)
            st = os.lstat(p.parent)
            self.assertTrue(stat.S_ISDIR(st.st_mode))
            self.assertFalse(stat.S_ISLNK(st.st_mode))
            self.assertEqual(st.st_uid, os.getuid())
            self.assertEqual(stat.S_IMODE(st.st_mode) & 0o077, 0)


if __name__ == "__main__":
    unittest.main()
