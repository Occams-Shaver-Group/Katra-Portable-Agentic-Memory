#!/usr/bin/env python3
"""Security rescan: MCP client must not embed response bodies in exceptions."""
import sys
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "sdks" / "python"))

from katra.exceptions import KatraAuthError, KatraError  # noqa: E402
from katra.mcp_client import KatraMCPClient  # noqa: E402


class FakeResponse:
    def __init__(self, status_code, text):
        self.status_code = status_code
        self.text = text
        self.headers = {}


class McpClientErrorBodyTests(unittest.TestCase):
    def _client(self):
        client = KatraMCPClient("http://localhost:3112")
        return client

    def test_auth_error_message_omits_response_body(self):
        client = self._client()
        body = "PII-SECRET-123 memory content from server"
        with mock.patch.object(client._session, "post",
                               return_value=FakeResponse(401, body)):
            with self.assertRaises(KatraAuthError) as ctx:
                client._rpc_request("tools/list")
        msg = str(ctx.exception)
        self.assertNotIn("PII-SECRET-123", msg)
        self.assertNotIn("memory content", msg)
        self.assertIn("HTTP 401", msg)
        self.assertIn("omitted", msg)
        self.assertIn("bytes", msg)

    def test_server_error_message_omits_response_body(self):
        client = self._client()
        body = "PII-SECRET-456 internal traceback"
        with mock.patch.object(client._session, "post",
                               return_value=FakeResponse(500, body)):
            with self.assertRaises(KatraError) as ctx:
                client._rpc_request("tools/list")
        msg = str(ctx.exception)
        self.assertNotIn("PII-SECRET-456", msg)
        self.assertNotIn("traceback", msg)
        self.assertIn("HTTP 500", msg)
        self.assertIn("omitted", msg)


if __name__ == "__main__":
    unittest.main()
