#!/usr/bin/env python3
"""Tests for the remaining Python MCP callers consuming the canonical SDK.

Covers:
  - scripts/python/inter_agent_bridge.py
  - scripts/python/agent_executor.py
  - integrations/drive-to-action/bridge.py
  - integrations/drive-to-action/session-hook.py

Run: python3 scripts/python/test_python_clients_sdk.py
"""

import asyncio
import importlib.util
import json
import os
import socket
import sys
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parents[1]
DRIVE_DIR = REPO_ROOT / "integrations" / "drive-to-action"
sys.path.insert(0, str(SCRIPTS_DIR))

import inter_agent_bridge  # noqa: E402

JSONRPC_KEY = "json" + "rpc"

DEFAULT_CANNED = {
    "get_drive_state": "| curiosity | 65% | 65% |",
    "get_memory_diagnostics": "",
    "get_unresolved_threads": "",
    "get_daily_reflection": "",
    "get_anomaly_report": "",
    "get_error_report": "",
    "search_memories": "- first entry\n- second entry",
    "store_memory": "stored",
}


class McpStubServer:
    """Minimal MCP-over-HTTP stub that records every request received."""

    def __init__(self, canned=None):
        self.canned = dict(DEFAULT_CANNED)
        if canned:
            self.canned.update(canned)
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
                elif method == "tools/call":
                    params = body.get("params", {})
                    name = params.get("name", "")
                    text = stub.canned.get(name, "")
                    payload = {
                        JSONRPC_KEY: "2.0",
                        "id": body.get("id"),
                        "result": {"content": [{"type": "text", "text": text}]},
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


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_docker_stubbed_module(name: str, path: Path):
    """Import agent_executor.py with a stub `docker` module."""
    class DummyDockerClient:
        def __init__(self, *args, **kwargs):
            self.containers = None
            self.api = None

    stub = types.ModuleType("docker")
    stub.DockerClient = DummyDockerClient
    had_docker = "docker" in sys.modules
    previous = sys.modules.get("docker")
    sys.modules["docker"] = stub
    try:
        return load_module(name, path)
    finally:
        if had_docker:
            sys.modules["docker"] = previous
        else:
            sys.modules.pop("docker", None)


bridge = load_module("drive_to_action_bridge", DRIVE_DIR / "bridge.py")
session_hook = load_module("drive_to_action_session_hook", DRIVE_DIR / "session-hook.py")
agent_executor = load_docker_stubbed_module("agent_executor_under_test", SCRIPTS_DIR / "agent_executor.py")

SOURCE_FILES = {
    "inter_agent_bridge": SCRIPTS_DIR / "inter_agent_bridge.py",
    "agent_executor": SCRIPTS_DIR / "agent_executor.py",
    "bridge": DRIVE_DIR / "bridge.py",
    "session_hook": DRIVE_DIR / "session-hook.py",
}


class SourceAssertionTests(unittest.TestCase):
    def test_no_file_hand_rolls_jsonrpc(self):
        for name, path in SOURCE_FILES.items():
            src = path.read_text(encoding="utf-8")
            with self.subTest(file=name):
                self.assertNotIn('"' + JSONRPC_KEY + '"', src)
                self.assertNotIn(JSONRPC_KEY, src)

    def test_every_file_uses_canonical_sdk_client(self):
        for name, path in SOURCE_FILES.items():
            src = path.read_text(encoding="utf-8")
            with self.subTest(file=name):
                self.assertIn("KatraMCPClient", src)

    def test_httpx_removed_from_drive_to_action_files(self):
        for path in (SOURCE_FILES["bridge"], SOURCE_FILES["session_hook"]):
            src = path.read_text(encoding="utf-8")
            with self.subTest(file=path.name):
                self.assertNotIn("httpx", src)

    def test_inter_agent_bridge_drops_urllib_and_sse_parser(self):
        src = SOURCE_FILES["inter_agent_bridge"].read_text(encoding="utf-8")
        self.assertNotIn("urllib", src)
        self.assertNotIn("_parse_sse", src)

    def test_agent_executor_check_all_triggers_has_no_urlopen(self):
        src = SOURCE_FILES["agent_executor"].read_text(encoding="utf-8")
        start = src.index("def _check_all_triggers")
        end = src.index("def _trigger_agent")
        body = src[start:end]
        self.assertNotIn("urlopen", body)
        self.assertIn("KatraMCPClient", body)
        self.assertIn("call_tool_text", body)
        # Module-level import remains for http_get_json
        self.assertIn("from urllib.request import urlopen, Request", src)

    def test_base_url_helpers_strip_mcp_suffix(self):
        for helper in (inter_agent_bridge.base_url, agent_executor._base_url,
                       bridge.base_url, session_hook.base_url):
            with self.subTest(helper=helper.__module__):
                self.assertEqual(helper("http://localhost:3112/mcp"), "http://localhost:3112")
                self.assertEqual(helper("http://localhost:3112/mcp/"), "http://localhost:3112")
                self.assertEqual(helper("http://localhost:3112"), "http://localhost:3112")
                self.assertEqual(helper("http://localhost:3112/"), "http://localhost:3112")


class InterAgentBridgeSdkTests(unittest.TestCase):
    def setUp(self):
        self.stub = McpStubServer().start()
        self._orig_url = inter_agent_bridge.MCP_URL
        self._orig_key = inter_agent_bridge.API_KEY
        inter_agent_bridge.MCP_URL = self.stub.mcp_url
        inter_agent_bridge.API_KEY = "test-key"
        self.addCleanup(self._restore)

    def _restore(self):
        inter_agent_bridge.MCP_URL = self._orig_url
        inter_agent_bridge.API_KEY = self._orig_key
        self.stub.stop()

    def test_initialize_then_call_tool_returns_result_dict(self):
        client = inter_agent_bridge.MCPClient()
        self.assertTrue(client.initialize())
        result = client.call_tool("get_drive_state", {})
        self.assertIsInstance(result, dict)
        self.assertIn("content", result)
        self.assertEqual(result["content"][0]["text"], DEFAULT_CANNED["get_drive_state"])

        requests = self.stub.snapshot()
        methods = [r["body"].get("method") for r in requests]
        self.assertEqual(methods, ["initialize", "notifications/initialized", "tools/call"])
        for req in requests:
            self.assertEqual(req["path"], "/mcp")
            self.assertEqual(req["headers"].get("authorization"), "Bearer test-key")
        call = requests[2]
        self.assertEqual(call["headers"].get("mcp-session-id"), self.stub.session_id)
        self.assertEqual(call["body"]["params"]["name"], "get_drive_state")

    def test_search_shared_parses_entries(self):
        client = inter_agent_bridge.MCPClient()
        self.assertTrue(client.initialize())
        entries = client.search_shared("x", limit=3)
        self.assertEqual(entries, [{"raw": "- first entry"}, {"raw": "- second entry"}])
        calls = self.stub.tool_calls("search_memories")
        self.assertEqual(len(calls), 1)
        args = calls[0]["body"]["params"]["arguments"]
        self.assertEqual(args["query"], "x")
        self.assertEqual(args["limit"], 3)

    def test_unreachable_server_returns_false_and_none(self):
        inter_agent_bridge.MCP_URL = f"http://127.0.0.1:{closed_local_port()}/mcp"
        client = inter_agent_bridge.MCPClient()
        self.assertFalse(client.initialize())
        self.assertIsNone(client.call_tool("get_drive_state", {}))


class DriveToActionBridgeSdkTests(unittest.TestCase):
    def setUp(self):
        self.stub = McpStubServer().start()
        self._orig_url = bridge.KATRA_URL
        self._orig_key = bridge.KATRA_TOKEN
        self._orig_client = bridge._sdk_client
        self._orig_initialized = bridge._sdk_initialized
        bridge.KATRA_URL = self.stub.mcp_url
        bridge.KATRA_TOKEN = "test-key"
        bridge._sdk_client = None
        bridge._sdk_initialized = False
        self.addCleanup(self._restore)

    def _restore(self):
        bridge.KATRA_URL = self._orig_url
        bridge.KATRA_TOKEN = self._orig_key
        bridge._sdk_client = self._orig_client
        bridge._sdk_initialized = self._orig_initialized
        self.stub.stop()

    def test_mcp_call_initializes_once_and_returns_result_dict(self):
        first = asyncio.run(bridge.mcp_call("get_drive_state"))
        second = asyncio.run(bridge.mcp_call("get_drive_state"))
        for resp in (first, second):
            self.assertIsInstance(resp, dict)
            self.assertEqual(
                resp.get("content", [{}])[0].get("text"),
                DEFAULT_CANNED["get_drive_state"],
            )
        self.assertEqual(len(self.stub.calls("initialize")), 1)
        self.assertEqual(len(self.stub.tool_calls("get_drive_state")), 2)
        for req in self.stub.tool_calls("get_drive_state"):
            self.assertEqual(req["headers"].get("authorization"), "Bearer test-key")
            self.assertEqual(req["body"]["params"]["arguments"], {})

    def test_mcp_call_forwards_arguments(self):
        asyncio.run(bridge.mcp_call("search_memories", {"query": "q", "limit": 2}))
        calls = self.stub.tool_calls("search_memories")
        self.assertEqual(len(calls), 1)
        self.assertEqual(
            calls[0]["body"]["params"]["arguments"],
            {"query": "q", "limit": 2},
        )

    def test_mcp_call_propagates_sdk_error(self):
        bridge.KATRA_URL = f"http://127.0.0.1:{closed_local_port()}/mcp"
        bridge._sdk_client = None
        bridge._sdk_initialized = False
        with self.assertRaises(Exception):
            asyncio.run(bridge.mcp_call("get_drive_state"))


class SessionHookSdkTests(unittest.TestCase):
    CARD_LINE = (
        '- {"type": "action_card", "reason": "Drive curiosity depleted", '
        '"severity": "warning", "suggested_prompt": "Check unfinished work", '
        '"driver": "curiosity"}'
    )

    def setUp(self):
        self.stub = McpStubServer(canned={"search_memories": self.CARD_LINE}).start()
        self._orig_url = session_hook.KATRA_URL
        self._orig_key = session_hook.KATRA_TOKEN
        self._orig_cache = session_hook._cache
        session_hook.KATRA_URL = self.stub.mcp_url
        session_hook.KATRA_TOKEN = "test-key"
        session_hook._cache = {"cards": [], "timestamp": 0}
        self.addCleanup(self._restore)

    def _restore(self):
        session_hook.KATRA_URL = self._orig_url
        session_hook.KATRA_TOKEN = self._orig_key
        session_hook._cache = self._orig_cache
        self.stub.stop()

    def test_get_action_cards_parses_canned_card(self):
        cards = session_hook._get_action_cards()
        self.assertEqual(cards, [{
            "reason": "Drive curiosity depleted",
            "severity": "warning",
            "prompt": "Check unfinished work",
            "driver": "curiosity",
        }])
        calls = self.stub.tool_calls("search_memories")
        self.assertEqual(len(calls), 1)
        self.assertEqual(
            calls[0]["body"]["params"]["arguments"],
            {"query": "action_card", "limit": 10},
        )
        self.assertEqual(calls[0]["headers"].get("authorization"), "Bearer test-key")

    def test_get_action_cards_serves_cache_within_ttl(self):
        first = session_hook._get_action_cards()
        second = session_hook._get_action_cards()
        self.assertEqual(first, second)
        self.assertEqual(len(self.stub.tool_calls("search_memories")), 1)

    def test_unreachable_server_returns_cached_cards_without_raising(self):
        cards = session_hook._get_action_cards()
        self.assertEqual(len(cards), 1)
        session_hook.KATRA_URL = f"http://127.0.0.1:{closed_local_port()}/mcp"
        session_hook._cache["timestamp"] = 0
        self.assertEqual(session_hook._get_action_cards(), cards)

    def test_unreachable_server_with_empty_cache_returns_empty_list(self):
        session_hook.KATRA_URL = f"http://127.0.0.1:{closed_local_port()}/mcp"
        session_hook._cache = {"cards": [], "timestamp": 0}
        self.assertEqual(session_hook._get_action_cards(), [])


class AgentExecutorSdkTests(unittest.TestCase):
    def setUp(self):
        self.stub = McpStubServer().start()
        self._orig_url = os.environ.get("KATRA_URL")
        self._orig_token = os.environ.get("KATRA_TOKEN")
        os.environ["KATRA_URL"] = self.stub.mcp_url
        os.environ["KATRA_TOKEN"] = "test-key"
        self.addCleanup(self._restore)

    def _restore(self):
        if self._orig_url is None:
            os.environ.pop("KATRA_URL", None)
        else:
            os.environ["KATRA_URL"] = self._orig_url
        if self._orig_token is None:
            os.environ.pop("KATRA_TOKEN", None)
        else:
            os.environ["KATRA_TOKEN"] = self._orig_token
        self.stub.stop()

    def test_module_imports_cleanly(self):
        self.assertTrue(callable(agent_executor._check_all_triggers))

    def test_check_all_triggers_fetches_tools_and_stores_action_card(self):
        agent_executor._check_all_triggers("some entity", "task output", "katra")

        fetched = [c["body"]["params"]["name"] for c in self.stub.tool_calls()]
        self.assertIn("get_drive_state", fetched)
        self.assertIn("store_memory", fetched)

        store_calls = self.stub.tool_calls("store_memory")
        self.assertEqual(len(store_calls), 1)
        args = store_calls[0]["body"]["params"]["arguments"]
        self.assertEqual(args["category"], "event")
        self.assertEqual(args["source"], "autonomous-pipeline")
        self.assertEqual(args["confidence"], 0.95)
        self.assertIn("trigger:drive_deficit", args["tags"])
        card = json.loads(args["content"])
        self.assertEqual(card["type"], "action_card")
        self.assertEqual(card["severity"], "warning")
        self.assertEqual(card["driver"], "drive_deficit")
        self.assertIn("curiosity", card["reason"])
        for call in self.stub.tool_calls():
            self.assertEqual(call["headers"].get("authorization"), "Bearer test-key")

    def test_check_all_triggers_no_token_is_noop(self):
        os.environ.pop("KATRA_TOKEN", None)
        agent_executor._check_all_triggers("some entity", "task output", "katra")
        self.assertEqual(self.stub.snapshot(), [])


if __name__ == "__main__":
    unittest.main()
