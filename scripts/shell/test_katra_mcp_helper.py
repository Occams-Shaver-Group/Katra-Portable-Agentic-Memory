#!/usr/bin/env python3
"""Tests for scripts/shell/katra_mcp.py and the shell scripts that use it.

Run: python3 scripts/shell/test_katra_mcp_helper.py
"""

import json
import os
import socket
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SHELL_DIR = Path(__file__).resolve().parent
HELPER = SHELL_DIR / "katra_mcp.py"

JSONRPC_KEY = "json" + "rpc"
STUB_TEXT = "HELLO-FROM-STUB"
SHELL_SCRIPTS = [
    SHELL_DIR / "recall-broad.sh",
    SHELL_DIR / "recall-topics.sh",
    SHELL_DIR / "test-memory-layers.sh",
]


class McpStubServer:
    """Minimal MCP-over-HTTP stub that records every request received."""

    def __init__(self):
        self.requests = []
        self.session_id = "stub-session-123"
        self._lock = threading.Lock()
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), self._make_handler())
        self._thread = threading.Thread(
            target=self._server.serve_forever, daemon=True
        )

    def _make_handler(self):
        stub = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                length = int(self.headers.get("Content-Length", 0))
                raw = self.rfile.read(length) if length else b""
                try:
                    body = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    body = {}
                with stub._lock:
                    stub.requests.append({
                        "path": self.path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                        "body": body,
                    })

                method = body.get("method") if isinstance(body, dict) else None
                if method == "initialize":
                    payload = {
                        JSONRPC_KEY: "2.0",
                        "id": body.get("id"),
                        "result": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "serverInfo": {"name": "stub", "version": "0"},
                        },
                    }
                    self._send_sse(payload, {"mcp-session-id": stub.session_id})
                elif method == "notifications/initialized":
                    self.send_response(202)
                    self.send_header("Content-Length", "0")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.close_connection = True
                elif method == "tools/list":
                    payload = {
                        JSONRPC_KEY: "2.0",
                        "id": body.get("id"),
                        "result": {
                            "tools": [
                                {"name": "search_memories", "description": "search"},
                                {"name": "store_memory", "description": "store"},
                            ]
                        },
                    }
                    self._send_sse(payload)
                elif method == "tools/call":
                    payload = {
                        JSONRPC_KEY: "2.0",
                        "id": body.get("id"),
                        "result": {
                            "content": [{"type": "text", "text": STUB_TEXT}]
                        },
                    }
                    self._send_sse(payload)
                else:
                    payload = {
                        JSONRPC_KEY: "2.0",
                        "id": body.get("id") if isinstance(body, dict) else None,
                        "error": {
                            "code": -32601,
                            "message": f"unknown method: {method}",
                        },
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

        return Handler

    def start(self):
        self._thread.start()
        return self

    @property
    def mcp_url(self):
        port = self._server.server_address[1]
        return f"http://127.0.0.1:{port}/mcp"

    def stop(self):
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


def closed_local_port():
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def run_helper(args, env_overrides=None, timeout=20):
    env = dict(os.environ)
    for key in ("KATRA_MCP_URL", "KATRA_MCP_KEY", "KATRA_API_KEY"):
        env.pop(key, None)
    if env_overrides:
        env.update(env_overrides)
    return subprocess.run(
        [sys.executable, str(HELPER), *args],
        capture_output=True,
        text=True,
        env=env,
        timeout=timeout,
    )


class SourceAssertionTests(unittest.TestCase):
    def test_shell_scripts_contain_no_jsonrpc(self):
        for path in SHELL_SCRIPTS:
            src = path.read_text(encoding="utf-8").lower()
            with self.subTest(script=path.name):
                self.assertNotIn(JSONRPC_KEY, src)

    def test_shell_scripts_do_not_curl_mcp_endpoint(self):
        for path in SHELL_SCRIPTS:
            src = path.read_text(encoding="utf-8")
            for line in src.splitlines():
                if "curl" not in line:
                    continue
                with self.subTest(script=path.name, line=line):
                    self.assertNotIn('"$MCP"', line)
                    self.assertNotIn("$MCP_URL", line)
                    self.assertNotIn("3112/mcp", line)
                    self.assertNotIn("mcp-session-id", line)

    def test_shell_scripts_use_the_helper(self):
        for path in SHELL_SCRIPTS:
            src = path.read_text(encoding="utf-8")
            with self.subTest(script=path.name):
                self.assertIn("katra_mcp.py", src)

    def test_rest_curls_remain_in_test_memory_layers(self):
        src = (SHELL_DIR / "test-memory-layers.sh").read_text(encoding="utf-8")
        self.assertIn('curl -s -H "Authorization: Bearer $API_KEY"', src)
        self.assertIn('"$API_URL/api/v1/', src)
        self.assertIn("localhost:9012", src)


class HelperBehaviourTests(unittest.TestCase):
    def setUp(self):
        self.stub = McpStubServer().start()
        self.addCleanup(self.stub.stop)
        self.env = {"KATRA_MCP_URL": self.stub.mcp_url, "KATRA_MCP_KEY": "k"}

    def test_tools_list_returns_json_tools(self):
        proc = run_helper(["tools-list"], self.env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        tools = data["result"]["tools"]
        self.assertIsInstance(tools, list)
        self.assertEqual(
            [tool["name"] for tool in tools],
            ["search_memories", "store_memory"],
        )
        methods = [req["body"].get("method") for req in self.stub.requests]
        self.assertEqual(
            methods,
            ["initialize", "notifications/initialized", "tools/list"],
        )
        for req in self.stub.requests:
            self.assertEqual(req["path"], "/mcp")
            self.assertEqual(req["headers"].get("authorization"), "Bearer k")

    def test_call_returns_result_dict_with_expected_text(self):
        proc = run_helper(
            ["call", "search_memories", '{"query":"x"}'], self.env
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data["result"]["content"][0]["text"], STUB_TEXT)
        calls = [
            req for req in self.stub.requests
            if req["body"].get("method") == "tools/call"
        ]
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["body"]["params"]["name"], "search_memories")
        self.assertEqual(
            calls[0]["body"]["params"]["arguments"], {"query": "x"}
        )
        self.assertEqual(
            calls[0]["headers"].get("mcp-session-id"), self.stub.session_id
        )

    def test_text_prints_only_first_content_text(self):
        proc = run_helper(
            ["text", "search_memories", '{"query":"x"}'], self.env
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), STUB_TEXT)

    def test_call_defaults_arguments_to_empty_object(self):
        proc = run_helper(["call", "get_health"], self.env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data["result"]["content"][0]["text"], STUB_TEXT)
        calls = [
            req for req in self.stub.requests
            if req["body"].get("method") == "tools/call"
        ]
        self.assertEqual(calls[0]["body"]["params"]["arguments"], {})

    def test_api_key_fallback_used_for_authorization(self):
        env = {"KATRA_MCP_URL": self.stub.mcp_url, "KATRA_API_KEY": "fallback"}
        proc = run_helper(["tools-list"], env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(
            self.stub.requests[0]["headers"].get("authorization"),
            "Bearer fallback",
        )

    def test_unreachable_server_call_is_soft_failure(self):
        env = {
            "KATRA_MCP_URL": f"http://127.0.0.1:{closed_local_port()}/mcp",
            "KATRA_MCP_KEY": "k",
        }
        proc = run_helper(
            ["call", "search_memories", '{"query":"x"}'], env
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertIn("error", data)
        self.assertTrue(data["error"])

    def test_unreachable_server_text_is_soft_failure(self):
        env = {
            "KATRA_MCP_URL": f"http://127.0.0.1:{closed_local_port()}/mcp",
            "KATRA_MCP_KEY": "k",
        }
        proc = run_helper(
            ["text", "search_memories", '{"query":"x"}'], env
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("MCP error", proc.stdout)

    def test_invalid_json_args_is_soft_failure_without_network(self):
        proc = run_helper(["call", "search_memories", "{not-json"], self.env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertIn("error", data)
        self.assertIn("invalid JSON arguments", data["error"])
        self.assertEqual(self.stub.requests, [])


if __name__ == "__main__":
    unittest.main()
