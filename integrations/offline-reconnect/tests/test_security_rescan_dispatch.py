"""Security rescans for the offline-reconnect dispatcher.

Covers:
  * katra_log refuses to send the cached API key to an unsafe URL
    (non-loopback HTTP / non-HTTP schemes / credentialed URLs)
  * configured state_dir must be a private, user-owned real directory;
    symlinks and unsafe configured directories fall back to the secure dir
"""
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "dispatcher"))

import dispatch as D  # noqa: E402


class TestKatraLogUrlPolicy(unittest.TestCase):
    def test_safe_url_policy(self):
        allowed = [
            "http://localhost:9012",
            "http://127.0.0.1:9012",
            "http://[::1]:9012",
            "https://katra.example.com:9012",
        ]
        blocked = [
            "",
            "http://example.com:9012",
            "http://192.0.2.10:9012",
            "http://localhost.evil.example:9012",
            "ftp://localhost:9012",
            "http://user:pass@localhost:9012",
            "not a url",
        ]
        for url in allowed:
            self.assertTrue(D._is_safe_katra_url(url), url)
        for url in blocked:
            self.assertFalse(D._is_safe_katra_url(url), url)

    def test_unsafe_url_is_rejected_before_key_read_or_request(self):
        with tempfile.TemporaryDirectory() as td:
            key_path = Path(td, "key")
            key_path.write_text("super-secret-api-key")
            cfg = {
                "katra_url": "http://example.com:9012",
                "katra_api_key_path": str(key_path),
            }
            with mock.patch("urllib.request.urlopen") as urlopen, \
                    mock.patch("builtins.open", mock.mock_open(
                        read_data="super-secret-api-key")) as mopen:
                D.katra_log(cfg, {"event_type": "net_recovery_success"})
            urlopen.assert_not_called()
            mopen.assert_not_called()

    def test_https_url_sends_request_with_key(self):
        with tempfile.TemporaryDirectory() as td:
            key_path = Path(td, "key")
            key_path.write_text("secret-key")
            cfg = {
                "katra_url": "https://katra.example.com:9012",
                "katra_api_key_path": str(key_path),
            }
            with mock.patch("urllib.request.urlopen") as urlopen:
                D.katra_log(cfg, {"event_type": "net_recovery_success"})
            self.assertEqual(urlopen.call_count, 1)
            req = urlopen.call_args[0][0]
            self.assertTrue(req.full_url.startswith(
                "https://katra.example.com:9012/api/v1/memory/episodic/events"))

    def test_loopback_http_url_is_allowed(self):
        cfg = {"katra_url": "http://127.0.0.1:9012"}
        with mock.patch("urllib.request.urlopen") as urlopen:
            D.katra_log(cfg, {"event_type": "net_recovery_success"})
        self.assertEqual(urlopen.call_count, 1)


class TestConfiguredStateDirSecurity(unittest.TestCase):
    def setUp(self):
        self._prev = D._FALLBACK_STATE_DIR
        D._FALLBACK_STATE_DIR = None

    def tearDown(self):
        D._FALLBACK_STATE_DIR = self._prev

    def test_symlink_state_dir_is_rejected_in_favour_of_fallback(self):
        with tempfile.TemporaryDirectory() as td:
            victim = Path(td, "victim")
            victim.mkdir(mode=0o700)
            link = Path(td, "state-link")
            os.symlink(victim, link)
            xdg = Path(td, "run")
            xdg.mkdir(mode=0o700)
            os.chmod(xdg, 0o700)
            with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": str(xdg)},
                                 clear=False):
                p = D.state_path({"state_dir": str(link)}, "STOP")
            self.assertNotEqual(p.parent, victim)
            self.assertEqual(p, xdg / "net-agent" / "STOP")
            self.assertFalse(Path(victim, "STOP").exists())

    def test_configured_world_writable_dir_is_hardened_to_0700(self):
        with tempfile.TemporaryDirectory() as td:
            state = Path(td, "state")
            state.mkdir(mode=0o777)
            os.chmod(state, 0o777)
            p = D.state_path({"state_dir": str(state)}, "net-agent-state.json")
            self.assertEqual(p, state / "net-agent-state.json")
            st = os.lstat(state)
            self.assertTrue(stat.S_ISDIR(st.st_mode))
            self.assertEqual(st.st_uid, os.getuid())
            self.assertEqual(stat.S_IMODE(st.st_mode) & 0o077, 0)

    def test_file_as_state_dir_falls_back(self):
        with tempfile.TemporaryDirectory() as td:
            not_a_dir = Path(td, "file")
            not_a_dir.write_text("x")
            xdg = Path(td, "run")
            xdg.mkdir(mode=0o700)
            os.chmod(xdg, 0o700)
            with mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": str(xdg)},
                                 clear=False):
                p = D.state_path({"state_dir": str(not_a_dir)}, "STOP")
            self.assertEqual(p, xdg / "net-agent" / "STOP")


if __name__ == "__main__":
    unittest.main()
