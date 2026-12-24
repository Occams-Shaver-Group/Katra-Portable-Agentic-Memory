#!/usr/bin/env python3
"""Tests for the watcher SDK bootstrap and SDK-backed watcher transports.

Run: python3 watcher/test_watcher_sdk_client.py
"""

import json
import socket
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WATCHER_DIR = Path(__file__).resolve().parent
REPO_ROOT = WATCHER_DIR.parent
sys.path.insert(0, str(WATCHER_DIR))
sys.path.insert(0, str(REPO_ROOT / "sdks" / "python"))

import sdk_client  # noqa: E402
from katra import KatraMCPClient  # noqa: E402
import katra_watcher  # noqa: E402
import kolega_code_extractor  # noqa: E402
import katra_opencode_extractor  # noqa: E402
import claude_history_extractor  # noqa: E402


class McpStubServer:
    """Minimal MCP-over-HTTP stub that records every request received."""

    def __init__(self):
        self.requests = []
        self.session_id = "stub-session-123"
        self._lock = threading.Lock()
        stub = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                raw = self.rfile.read(length) if length else b""
                try:
                    body = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    body = None
                with stub._lock:
                    stub.requests.append({
                        "path": self.path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                        "body": body,
                    })

                method = body.get("method") if isinstance(body, dict) else None
                if method == "initialize":
                    payload = {
                        "jsonrpc": "2.0",
                        "id": body.get("id"),
                        "result": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "serverInfo": {"name": "stub", "version": "0.1"},
                        },
                    }
                    self._send_sse(payload, {"mcp-session-id": stub.session_id})
                elif method == "notifications/initialized":
                    self.send_response(202)
                    self.send_header("Content-Length", "0")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.close_connection = True
                elif method == "tools/call":
                    payload = {
                        "jsonrpc": "2.0",
                        "id": body.get("id"),
                        "result": {"content": [{"type": "text", "text": "stored"}]},
                    }
                    self._send_sse(payload)
                else:
                    payload = {
                        "jsonrpc": "2.0",
                        "id": body.get("id") if isinstance(body, dict) else None,
                        "error": {"code": -32601, "message": f"unknown method: {method}"},
                    }
                    self._send_sse(payload)

            def _send_sse(self, payload, extra_headers=None):
                data = f"data: {json.dumps(payload)}\n\n".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Connection", "close")
                for key, value in (extra_headers or {}).items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(data)
                self.close_connection = True

            def log_message(self, format, *args):
                pass

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self._httpd.server_address[1]
        self.mcp_url = f"http://127.0.0.1:{self.port}/mcp"
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    def start(self):
        self._thread.start()
        return self

    def stop(self):
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=5)

    def snapshot(self):
        with self._lock:
            return list(self.requests)

    def calls(self, method):
        return [
            r for r in self.snapshot()
            if isinstance(r["body"], dict) and r["body"].get("method") == method
        ]


def closed_local_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


class BaseUrlTests(unittest.TestCase):
    def test_strips_mcp_suffix(self):
        self.assertEqual(
            sdk_client.base_url_from_mcp_url("http://localhost:3112/mcp"),
            "http://localhost:3112",
        )

    def test_strips_trailing_slash_then_mcp_suffix(self):
        self.assertEqual(
            sdk_client.base_url_from_mcp_url("http://localhost:3112/mcp/"),
            "http://localhost:3112",
        )

    def test_base_url_without_mcp_is_unchanged(self):
        self.assertEqual(
            sdk_client.base_url_from_mcp_url("http://localhost:3112"),
            "http://localhost:3112",
        )

    def test_base_url_trailing_slash_is_stripped(self):
        self.assertEqual(
            sdk_client.base_url_from_mcp_url("http://localhost:3112/"),
            "http://localhost:3112",
        )


class MakeClientTests(unittest.TestCase):
    def setUp(self):
        self.stub = McpStubServer().start()

    def tearDown(self):
        self.stub.stop()

    def test_make_client_builds_sdk_client_with_stripped_base_url_and_auth(self):
        client = sdk_client.make_client(self.stub.mcp_url, "secret-key")
        self.assertIsInstance(client, KatraMCPClient)
        self.assertEqual(client._base_url, f"http://127.0.0.1:{self.stub.port}")

        client.initialize()
        requests = self.stub.snapshot()
        self.assertTrue(requests)
        for req in requests:
            self.assertEqual(req["path"], "/mcp")
            self.assertEqual(req["headers"].get("authorization"), "Bearer secret-key")


class SdkTransportTests(unittest.TestCase):
    def setUp(self):
        self.stub = McpStubServer().start()

    def tearDown(self):
        self.stub.stop()

    def test_initialize_then_call_tool_succeeds_and_sends_initialized_notification(self):
        client = sdk_client.make_client(self.stub.mcp_url, "key")
        info = client.initialize()
        self.assertEqual(info.get("serverInfo", {}).get("name"), "stub")

        result = client.call_tool("store_memory", {"content": "hi", "category": "event"})
        self.assertIn("content", result)

        requests = self.stub.snapshot()
        methods = [r["body"].get("method") for r in requests]
        self.assertEqual(methods, ["initialize", "notifications/initialized", "tools/call"])

        notification = requests[1]
        self.assertNotIn("id", notification["body"])
        self.assertEqual(notification["headers"].get("mcp-session-id"), self.stub.session_id)
        self.assertEqual(notification["headers"].get("authorization"), "Bearer key")

        call = requests[2]
        self.assertEqual(call["headers"].get("mcp-session-id"), self.stub.session_id)
        self.assertEqual(call["body"]["params"]["name"], "store_memory")
        self.assertEqual(call["body"]["params"]["arguments"]["category"], "event")


class WatcherSdkIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.stub = McpStubServer().start()

    def tearDown(self):
        self.stub.stop()

    def test_katra_watcher_store_session_to_memory(self):
        stored = katra_watcher.store_session_to_memory(
            "sess-1", ["[USER] hi"], "p", "m", self.stub.mcp_url, "key", "u1"
        )
        self.assertEqual(stored, 1)
        calls = self.stub.calls("tools/call")
        self.assertEqual(len(calls), 1)
        params = calls[0]["body"]["params"]
        self.assertEqual(params["name"], "store_memory")
        args = params["arguments"]
        self.assertEqual(args["category"], "event")
        self.assertEqual(args["user_id"], "u1")
        self.assertEqual(args["confidence"], 0.9)
        self.assertIn("Session: sess-1 | Provider: p/m", args["content"])
        self.assertIn("[USER] hi", args["content"])

    def test_katra_watcher_closed_port_returns_zero(self):
        port = closed_local_port()
        result = katra_watcher.store_session_to_memory(
            "sess-1", ["[USER] hi"], "p", "m",
            f"http://127.0.0.1:{port}/mcp", "key", "u1",
        )
        self.assertEqual(result, 0)

    def test_kolega_code_extractor_store_session(self):
        ok = kolega_code_extractor.store_session(
            {"session_id": "s1", "transcript": "hello"},
            self.stub.mcp_url, "key", "u1",
        )
        self.assertTrue(ok)
        calls = self.stub.calls("tools/call")
        self.assertEqual(len(calls), 1)
        params = calls[0]["body"]["params"]
        self.assertEqual(params["name"], "store_memory")
        args = params["arguments"]
        self.assertEqual(args["content"], "hello")
        self.assertEqual(args["category"], "event")
        self.assertEqual(args["user_id"], "u1")
        self.assertEqual(args["session_id"], "s1")
        self.assertEqual(args["source"], "kolega-code")
        self.assertEqual(
            args["tags"],
            ["kolega-code", "conversation", "full-transcript", "auto-collected"],
        )
        self.assertNotIn("shared_id", args)

    def test_opencode_extractor_mcp_client_call_tool(self):
        client = katra_opencode_extractor.McpClient(self.stub.mcp_url, "key")
        ok = client.call_tool(
            "store_memory",
            {"content": "hi", "category": "event", "user_id": "u1"},
        )
        self.assertTrue(ok)
        calls = self.stub.calls("tools/call")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["body"]["params"]["name"], "store_memory")
        self.assertEqual(calls[0]["body"]["params"]["arguments"]["category"], "event")

    def test_claude_history_extractor_process_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            history = Path(tmp) / "history.jsonl"
            entries = [
                {"display": "hello there", "timestamp": 1700000000000,
                 "sessionId": "abc123", "project": "/proj"},
                {"display": "second prompt", "timestamp": 1700000005000,
                 "sessionId": "abc123", "project": "/proj"},
            ]
            history.write_text(
                "\n".join(json.dumps(e) for e in entries) + "\n", encoding="utf-8"
            )
            state = {"processed_sessions": {}, "last_offset": 0}
            stored = claude_history_extractor.process_history(
                str(history), state, self.stub.mcp_url, "key", "u1"
            )
            self.assertEqual(stored, 1)
            self.assertIn("abc123", state["processed_sessions"])
            calls = self.stub.calls("tools/call")
            self.assertEqual(len(calls), 1)
            args = calls[0]["body"]["params"]["arguments"]
            self.assertTrue(args["content"].startswith("Session: abc123"))
            self.assertIn("hello there", args["content"])
            self.assertIn("second prompt", args["content"])
            self.assertEqual(
                args["tags"], ["claude-code", "conversation", "auto-collected"]
            )


if __name__ == "__main__":
    unittest.main()
