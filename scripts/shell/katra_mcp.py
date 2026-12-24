#!/usr/bin/env python3
"""Katra MCP CLI helper for the shell scripts.

Speaks MCP through the canonical Python SDK (``sdks/python/katra.KatraMCPClient``)
so the shell scripts never hand-roll JSON-RPC over curl.

Usage:
  katra_mcp.py tools-list
  katra_mcp.py call <tool> [json-args]
  katra_mcp.py text <tool> [json-args]
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

try:
    from katra import KatraMCPClient
    from katra.exceptions import KatraError
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sdks" / "python"))
    from katra import KatraMCPClient
    from katra.exceptions import KatraError

DEFAULT_MCP_URL = "http://localhost:3112/mcp"


def base_url(mcp_url: str) -> str:
    """Turn an MCP endpoint URL (``.../mcp``) into the SDK base URL."""
    url = mcp_url.rstrip("/")
    if url.endswith("/mcp"):
        url = url[: -len("/mcp")]
    return url


def api_key() -> str:
    return os.environ.get("KATRA_MCP_KEY") or os.environ.get("KATRA_API_KEY") or ""


def build_client() -> KatraMCPClient:
    url = os.environ.get("KATRA_MCP_URL") or DEFAULT_MCP_URL
    return KatraMCPClient(base_url(url), api_key=api_key(), timeout=30)


def _first_text(result):
    if isinstance(result, dict):
        content = result.get("content")
        if isinstance(content, list) and content:
            first = content[0]
            if isinstance(first, dict) and "text" in first:
                return first["text"]
    return None


def _print_json(payload) -> None:
    print(json.dumps(payload, indent=2, default=str))


def _parse_args(raw):
    if raw is None:
        return {}
    try:
        return json.loads(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"invalid JSON arguments: {exc}") from exc


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv:
        _print_json({"error": "usage: katra_mcp.py <tools-list|call|text> ..."})
        return 0

    command = argv[0]

    if command == "tools-list":
        try:
            client = build_client()
            client.initialize()
            tools = client.list_tools()
            _print_json({"result": {"tools": tools}})
        except Exception as exc:
            _print_json({"error": str(exc)})
        return 0

    if command in ("call", "text"):
        if len(argv) < 2:
            _print_json({"error": f"usage: katra_mcp.py {command} <tool> [json-args]"})
            return 0
        tool = argv[1]
        try:
            arguments = _parse_args(argv[2] if len(argv) > 2 else None)
        except ValueError as exc:
            _print_json({"error": str(exc)})
            return 0
        try:
            client = build_client()
            client.initialize()
            result = client.call_tool(tool, arguments)
        except Exception as exc:
            if command == "text":
                print(f"⚠️ MCP error: {exc}")
            else:
                _print_json({"error": str(exc)})
            return 0
        if command == "text":
            text = _first_text(result)
            if text is not None:
                print(text)
            else:
                _print_json(result)
        else:
            _print_json({"result": result})
        return 0

    _print_json({"error": f"unknown command: {command}"})
    return 0


if __name__ == "__main__":
    sys.exit(main())
