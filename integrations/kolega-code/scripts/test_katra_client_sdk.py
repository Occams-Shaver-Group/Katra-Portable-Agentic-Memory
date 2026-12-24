#!/usr/bin/env python3
"""Regression test — the kolega-code bridge client consumes the canonical Python SDK.

F2.16: ``kolega_katra_bridge/katra_client.py`` no longer hand-rolls its own
JSON-RPC transport over httpx; it delegates to ``sdks/python/katra.KatraMCPClient``
(sync ``requests``, driven from asyncio via ``asyncio.to_thread``). The module's
class name, async context-manager API, ``_call_tool``, retrieval/store methods,
``MemoryItem`` and ``KatraClientError`` keep their behaviour.

Run:  python3 integrations/kolega-code/scripts/test_katra_client_sdk.py
"""

from __future__ import annotations

import json
import socket
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
BRIDGE_PARENT = HERE.parent  # .../integrations/kolega-code
sys.path.insert(0, str(BRIDGE_PARENT))  # this checkout's bridge wins

from kolega_katra_bridge.config import BridgeConfig  # noqa: E402
from kolega_katra_bridge.katra_client import (  # noqa: E402
    KatraClientError,
    KatraMCPClient,
    MemoryItem,
    _base_url,
)

CLIENT_SOURCE = (
    BRIDGE_PARENT / "kolega_katra_bridge" / "katra_client.py"
).read_text(encoding="utf-8")

JSONRPC_KEY = "json" + "rpc"

CANNED = {
    "get_drive_state": "| curiosity | 65% | 65% |",
    "search_memories": "- entry one\n- entry two",
    "store_memory": "stored",
}


class McpStubServer:
    """Minimal MCP-over-HTTP stub speaking initialize + tools/call over SSE."""

    def __init__(self, canned=None, error_tools=None, fail_initialize_times=0):
        self.canned = dict(CANNED)
        if canned:
            self.canned.update(canned)
        self.error_tools = set(error_tools or ())
        self.fail_initialize_times = fail_initialize_times
        self.initialize_attempts = 0
        self.requests = []
        self.session_id = "stub-session-42"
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
                    with stub._lock:
                        stub.initialize_attempts += 1
                        failed = stub.initialize_attempts <= stub.fail_initialize_times
                    if failed:
                        self._send_plain(500, b"transient failure")
                        return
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
                    self._send_plain(202, b"")
                elif method == "tools/call":
                    params = body.get("params", {})
                    name = params.get("name", "")
                    if name in stub.error_tools:
                        payload = {
                            JSONRPC_KEY: "2.0",
                            "id": body.get("id"),
                            "result": {
                                "isError": True,
                                "content": [{"type": "text", "text": "tool exploded"}],
                            },
                        }
                    else:
                        payload = {
                            JSONRPC_KEY: "2.0",
                            "id": body.get("id"),
                            "result": {
                                "content": [
                                    {"type": "text", "text": stub.canned.get(name, "")}
                                ]
                            },
                        }
                    self._send_sse(payload)
                else:
                    payload = {
                        JSONRPC_KEY: "2.0",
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

            def _send_plain(self, status, data):
                self.send_response(status)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Connection", "close")
                self.end_headers()
                if data:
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

    def tool_calls(self, name=None):
        calls = self.calls("tools/call")
        if name is None:
            return calls
        return [c for c in calls if c["body"]["params"].get("name") == name]


def closed_local_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def make_config(mcp_url: str) -> BridgeConfig:
    return BridgeConfig(
        mcp_url=mcp_url,
        api_key="k",
        user_id="u",
        shared_id="s",
        timeout_seconds=5.0,
    )


class SourceAssertionTests(unittest.TestCase):
    def test_client_no_longer_hand_rolls_jsonrpc_or_httpx(self):
        self.assertNotIn(JSONRPC_KEY, CLIENT_SOURCE)
        self.assertNotIn("httpx", CLIENT_SOURCE)
        self.assertNotIn("_parse_sse_response", CLIENT_SOURCE)

    def test_client_delegates_to_canonical_sdk(self):
        self.assertIn("_SDKKatraMCPClient", CLIENT_SOURCE)
        self.assertIn("from katra import KatraMCPClient", CLIENT_SOURCE)
        self.assertIn("asyncio.to_thread", CLIENT_SOURCE)
        self.assertIn("async def _call_tool", CLIENT_SOURCE)
        self.assertIn("async def __aenter__", CLIENT_SOURCE)
        self.assertIn("def _base_url", CLIENT_SOURCE)

    def test_base_url_helper_strips_mcp_suffix(self):
        self.assertEqual(_base_url("http://localhost:3112/mcp"), "http://localhost:3112")
        self.assertEqual(_base_url("http://localhost:3112/mcp/"), "http://localhost:3112")
        self.assertEqual(_base_url("http://localhost:3112/"), "http://localhost:3112")
        self.assertEqual(_base_url("http://localhost:3112"), "http://localhost:3112")


class KatraClientSdkTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.stub = McpStubServer().start()
        self.addCleanup(self.stub.stop)

    async def test_call_tool_returns_sdk_result_dict(self):
        async with KatraMCPClient(make_config(self.stub.mcp_url)) as client:
            result = await client._call_tool("get_drive_state", {})
        self.assertIsInstance(result, dict)
        self.assertIn("content", result)
        self.assertEqual(result["content"][0]["text"], CANNED["get_drive_state"])

        requests = self.stub.snapshot()
        methods = [r["body"].get("method") for r in requests]
        self.assertEqual(methods, ["initialize", "notifications/initialized", "tools/call"])
        for req in requests:
            self.assertEqual(req["path"], "/mcp")
            self.assertEqual(req["headers"].get("authorization"), "Bearer k")
        self.assertEqual(requests[2]["headers"].get("mcp-session-id"), self.stub.session_id)
        self.assertEqual(requests[2]["body"]["params"]["name"], "get_drive_state")

    async def test_search_memories_returns_memory_items(self):
        async with KatraMCPClient(make_config(self.stub.mcp_url)) as client:
            items = await client.search_memories("x", limit=3)
        self.assertTrue(items)
        self.assertTrue(all(isinstance(item, MemoryItem) for item in items))
        self.assertEqual(items[0].content, CANNED["search_memories"])

        calls = self.stub.tool_calls("search_memories")
        self.assertEqual(len(calls), 1)
        args = calls[0]["body"]["params"]["arguments"]
        self.assertEqual(args["query"], "x")
        self.assertEqual(args["limit"], 3)
        self.assertEqual(args["user_id"], "u")
        self.assertEqual(args["shared_id"], "s")

    async def test_store_memory_returns_true_on_success(self):
        async with KatraMCPClient(make_config(self.stub.mcp_url)) as client:
            stored = await client.store_memory("hello", tags=["t"])
        self.assertTrue(stored)

        calls = self.stub.tool_calls("store_memory")
        self.assertEqual(len(calls), 1)
        args = calls[0]["body"]["params"]["arguments"]
        self.assertEqual(args["content"], "hello")
        self.assertEqual(args["tags"], ["t"])
        self.assertEqual(args["user_id"], "u")
        self.assertEqual(args["shared_id"], "s")

    async def test_call_tool_wraps_sdk_tool_error(self):
        stub = McpStubServer(error_tools={"store_memory"}).start()
        self.addCleanup(stub.stop)
        async with KatraMCPClient(make_config(stub.mcp_url)) as client:
            with self.assertRaises(KatraClientError) as ctx:
                await client._call_tool("store_memory", {"content": "x"})
            self.assertIn("tool store_memory request failed", str(ctx.exception))
            # store_memory swallows transport errors and reports failure.
            self.assertFalse(await client.store_memory("x"))

    async def test_call_tool_before_open_raises(self):
        client = KatraMCPClient(make_config(self.stub.mcp_url))
        with self.assertRaises(KatraClientError):
            await client._call_tool("get_drive_state", {})

    async def test_closed_port_raises_client_error_after_retry(self):
        cfg = make_config(f"http://127.0.0.1:{closed_local_port()}/mcp")
        with self.assertRaises(KatraClientError) as ctx:
            async with KatraMCPClient(cfg):
                pass
        self.assertIn("MCP initialize request failed", str(ctx.exception))

    async def test_initialize_retried_once_on_transient_failure(self):
        stub = McpStubServer(fail_initialize_times=1).start()
        self.addCleanup(stub.stop)
        async with KatraMCPClient(make_config(stub.mcp_url)) as client:
            result = await client._call_tool("get_drive_state", {})
        self.assertIn("content", result)
        self.assertEqual(stub.initialize_attempts, 2)
        self.assertEqual(len(stub.calls("initialize")), 2)

    async def test_initialize_gives_up_after_two_failures(self):
        stub = McpStubServer(fail_initialize_times=2).start()
        self.addCleanup(stub.stop)
        with self.assertRaises(KatraClientError):
            async with KatraMCPClient(make_config(stub.mcp_url)):
                pass
        self.assertEqual(stub.initialize_attempts, 2)


if __name__ == "__main__":
    unittest.main()
