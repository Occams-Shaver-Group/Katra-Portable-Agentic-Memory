"""Shared Katra Python SDK bootstrap for the session watchers."""

import sys
from pathlib import Path

try:
    from katra import KatraMCPClient
    from katra.exceptions import KatraError
    from katra.mcp_client import _validate_base_url
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "sdks" / "python"))
    from katra import KatraMCPClient
    from katra.exceptions import KatraError
    from katra.mcp_client import _validate_base_url


def base_url_from_mcp_url(mcp_url: str) -> str:
    """Turn an MCP endpoint URL (``.../mcp``) into the SDK base URL.

    Applies the SDK transport policy (HTTPS anywhere, plain HTTP only to
    loopback), raising ``ValueError`` for unsafe or malformed URLs.
    """
    url = mcp_url.rstrip("/")
    if url.endswith("/mcp"):
        url = url[: -len("/mcp")]
    _validate_base_url(url)
    return url


def make_client(mcp_url: str, api_key: str, timeout: float = 30.0) -> KatraMCPClient:
    """Build a canonical SDK client for a watcher's MCP URL."""
    return KatraMCPClient(base_url_from_mcp_url(mcp_url), api_key=api_key, timeout=timeout)
