#!/usr/bin/env python3
"""Security regressions for watcher SDK logging, bridge_guard and API key CLI."""

import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

WATCHER_DIR = Path(__file__).resolve().parent
REPO_ROOT = WATCHER_DIR.parent
sys.path.insert(0, str(WATCHER_DIR))
sys.path.insert(0, str(REPO_ROOT / "sdks" / "python"))

import bridge_guard  # noqa: E402
import claude_history_extractor  # noqa: E402
import katra_watcher  # noqa: E402
from katra.mcp_client import KatraMCPClient  # noqa: E402


class McpClientLoggingSecurityTests(unittest.TestCase):
    def test_unparseable_body_is_not_logged(self):
        client = KatraMCPClient("http://localhost:3112")
        body = "<html>memory content PII-SECRET-123</html>"
        with self.assertLogs("katra.mcp_client", level="WARNING") as cm:
            result = client._parse_response(body, 7, 200)
        logged = "\n".join(cm.output)
        self.assertNotIn("PII-SECRET-123", logged)
        self.assertNotIn("memory content", logged)
        self.assertIn("status=200", logged)
        self.assertIn("length=", logged)
        self.assertEqual(result["result"]["content"][0]["text"], body)


class BridgeGuardTransportSecurityTests(unittest.TestCase):
    def test_safe_admin_url_policy(self):
        allowed = ["http://localhost:9012", "http://127.0.0.1:9012",
                   "http://[::1]:9012", "https://katra.example.com:9012"]
        blocked = ["http://example.com:9012", "http://192.0.2.10:9012",
                   "http://localhost.evil.example:9012", "ftp://localhost:9012"]
        for url in allowed:
            self.assertTrue(bridge_guard._is_safe_admin_url(url), url)
        for url in blocked:
            self.assertFalse(bridge_guard._is_safe_admin_url(url), url)

    def test_refuses_remote_plaintext_without_reading_key(self):
        with mock.patch.dict(os.environ, {"KOLEGA_DRY_RUN": ""}, clear=False), \
                mock.patch.object(bridge_guard, "MCP_ADMIN",
                                  "http://example.com:9012"), \
                mock.patch.object(bridge_guard, "read_admin_key") as read_key, \
                mock.patch.object(bridge_guard.urllib.request,
                                  "urlopen") as urlopen, \
                mock.patch.object(bridge_guard, "log") as log:
            bridge_guard.record_event("test")
        read_key.assert_not_called()
        urlopen.assert_not_called()
        self.assertTrue(log.called)

    def test_allows_https_remote(self):
        with mock.patch.dict(os.environ, {"KOLEGA_DRY_RUN": ""}, clear=False), \
                mock.patch.object(bridge_guard, "MCP_ADMIN",
                                  "https://katra.example.com:9012"), \
                mock.patch.object(bridge_guard, "read_admin_key",
                                  return_value="key"), \
                mock.patch.object(bridge_guard.urllib.request,
                                  "urlopen") as urlopen, \
                mock.patch.object(bridge_guard, "log"):
            bridge_guard.record_event("test")
        self.assertEqual(urlopen.call_count, 1)

    def test_redacts_admin_key_in_errors(self):
        key = "super-secret-admin-key"
        with mock.patch.dict(os.environ, {"KOLEGA_DRY_RUN": ""}, clear=False), \
                mock.patch.object(bridge_guard, "MCP_ADMIN",
                                  "http://127.0.0.1:9012"), \
                mock.patch.object(bridge_guard, "read_admin_key",
                                  return_value=key), \
                mock.patch.object(bridge_guard.urllib.request, "urlopen",
                                  side_effect=RuntimeError("boom " + key)), \
                mock.patch.object(bridge_guard, "log") as log:
            bridge_guard.record_event("test")
        logged = "\n".join(str(call) for call in log.call_args_list)
        self.assertNotIn(key, logged)
        self.assertIn("[REDACTED]", logged)


class WatcherApiKeyArgvSecurityTests(unittest.TestCase):
    def test_watchers_reject_api_key_cli_flag(self):
        for module in (katra_watcher, claude_history_extractor):
            stderr = io.StringIO()
            with mock.patch.object(sys, "argv",
                                   [module.__name__, "--api-key", "secret"]), \
                    redirect_stderr(stderr):
                with self.assertRaises(SystemExit) as ctx:
                    module.main()
            self.assertNotEqual(ctx.exception.code, 0)
            self.assertIn("--api-key", stderr.getvalue())

    def test_api_key_resolution_env_stdin_file(self):
        with mock.patch.dict(os.environ, {"KATRA_API_KEY": "env-key"},
                             clear=False):
            self.assertEqual(katra_watcher.resolve_api_key(), "env-key")
            self.assertEqual(claude_history_extractor.resolve_api_key(), "env-key")
        with mock.patch.object(sys, "stdin", io.StringIO("stdin-key\n")):
            self.assertEqual(
                katra_watcher.resolve_api_key(api_key_stdin=True), "stdin-key")
        with mock.patch.object(sys, "stdin", io.StringIO("stdin-key\n")):
            self.assertEqual(
                claude_history_extractor.resolve_api_key(api_key_stdin=True),
                "stdin-key")
        with tempfile.NamedTemporaryFile("w", delete=False) as fh:
            fh.write("file-key\n")
            path = fh.name
        try:
            self.assertEqual(
                katra_watcher.resolve_api_key(api_key_file=path), "file-key")
            self.assertEqual(
                claude_history_extractor.resolve_api_key(api_key_file=path),
                "file-key")
        finally:
            os.unlink(path)


if __name__ == "__main__":
    unittest.main()
