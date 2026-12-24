"""Async MCP client for Katra memory retrieval."""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass
from typing import Any

from .config import BridgeConfig

try:
    from katra import KatraMCPClient as _SDKKatraMCPClient
    from katra.exceptions import KatraError as _SDKKatraError
except ImportError:
    import sys as _sys
    from pathlib import Path as _Path

    _sys.path.insert(0, str(_Path(__file__).resolve().parents[3] / "sdks" / "python"))
    from katra import KatraMCPClient as _SDKKatraMCPClient
    from katra.exceptions import KatraError as _SDKKatraError

logger = logging.getLogger(__name__)


def _base_url(mcp_url: str) -> str:
    """Strip trailing slash and the /mcp suffix — the SDK appends /mcp itself."""
    url = mcp_url.rstrip("/")
    if url.endswith("/mcp"):
        url = url[: -len("/mcp")]
    return url


@dataclass(frozen=True)
class MemoryItem:
    """One normalized memory result."""

    source: str
    content: str
    metadata: dict[str, Any]
    score: float = 0.0


class KatraClientError(RuntimeError):
    """Raised when Katra cannot be reached or returns an error."""


class KatraMCPClient:
    """Minimal async MCP client for Katra retrieval tools."""

    def __init__(self, config: BridgeConfig) -> None:
        self.config = config
        self._sdk: _SDKKatraMCPClient | None = None

    async def __aenter__(self) -> "KatraMCPClient":
        self._sdk = _SDKKatraMCPClient(
            _base_url(self.config.mcp_url),
            api_key=self.config.api_key,
            timeout=self.config.timeout_seconds,
        )

        # One retry: a single transient failure (the 2026-09-25 15:27 initialize
        # timeout — empty transport error, next request 90s later succeeded) used
        # to cost the whole turn its context, including the post-/clear
        # bootstrap. Slow-but-alive is common on a shared host, so retry once
        # before giving up; ~0.4s of extra latency against a live server,
        # nothing when the endpoint is genuinely down.
        last_error: Exception | None = None
        for attempt in (1, 2):
            try:
                await asyncio.to_thread(self._sdk.initialize)
                break
            except _SDKKatraError as exc:
                last_error = exc
                if attempt == 1:
                    await asyncio.sleep(0.4)
        else:
            raise KatraClientError(f"MCP initialize request failed: {last_error}") from last_error
        return self

    async def __aexit__(self, *args: Any) -> None:
        self._sdk = None

    async def _call_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        if self._sdk is None:
            raise KatraClientError("HTTP client not opened")
        try:
            return await asyncio.to_thread(self._sdk.call_tool, name, arguments)
        except _SDKKatraError as exc:
            raise KatraClientError(f"tool {name} request failed: {exc}") from exc

    async def get_working_memory(self, session_id: str, limit: int = 20) -> list[MemoryItem]:
        """Fetch the Redis-backed working memory for the current session."""
        try:
            result = await self._call_tool(
                "working_memory",
                {"session_id": session_id, "action": "get", "limit": limit},
            )
        except KatraClientError:
            logger.warning("working_memory fetch failed")
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="working_memory",
                content=_text_from_entry(entry),
                metadata=_metadata_from_entry(entry, {"session_id": session_id}),
            )
            for entry in entries
        ]

    async def vector_search(self, query: str, limit: int = 5) -> list[MemoryItem]:
        """Run semantic vector search across stored memories."""
        args: dict[str, Any] = {
            "query": query,
            "user_id": self.config.user_id,
            "limit": limit,
        }
        if self.config.shared_id:
            args["shared_id"] = self.config.shared_id

        try:
            result = await self._call_tool("vector_search", args)
        except KatraClientError:
            logger.warning("vector_search failed")
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="vector_search",
                content=_text_from_entry(entry),
                metadata=_metadata_from_entry(entry, {"query": query}),
                score=_float_from_entry(entry, "score", 0.0),
            )
            for entry in entries
        ]

    async def search_memories(self, query: str, limit: int = 5) -> list[MemoryItem]:
        """Full-text + vector search across all memory collections (no embeddings needed)."""
        args: dict[str, Any] = {
            "query": query,
            "user_id": self.config.user_id,
            "limit": limit,
        }
        if self.config.shared_id:
            args["shared_id"] = self.config.shared_id

        try:
            result = await self._call_tool("search_memories", args)
        except KatraClientError:
            logger.warning("search_memories failed")
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="agent_message",
                content=_text_from_entry(entry),
                metadata=_metadata_from_entry(entry, {"query": query}),
                score=_float_from_entry(entry, "relevance_score", 0.5),
            )
            for entry in entries
        ]

    async def temporal_recall(
        self,
        from_iso: str,
        to_iso: str,
        limit: int = 10,
        event_type: str | None = None,
    ) -> list[MemoryItem]:
        """Fetch recent episodic events in a time range.

        ``event_type`` narrows the recall to one event class (the MCP tool
        takes a single value). The inter-agent bulletin uses it to read the
        team channel in TIME order — relevance order cannot tell "new" from
        "old", which is how weeks-old messages kept arriving as a bulletin.
        """
        args: dict[str, Any] = {
            "user_id": self.config.user_id,
            "from": from_iso,
            "to": to_iso,
            "limit": limit,
        }
        if event_type:
            args["event_type"] = event_type
        if self.config.shared_id:
            args["shared_id"] = self.config.shared_id

        try:
            result = await self._call_tool("temporal_recall", args)
        except KatraClientError:
            logger.warning("temporal_recall failed")
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="temporal_recall",
                content=_text_from_entry(entry),
                metadata=_metadata_from_entry(entry, {"from": from_iso, "to": to_iso}),
            )
            for entry in entries
        ]

    async def get_temporal_context(self, session_id: str) -> list[MemoryItem]:
        """Fetch Katra's curated temporal context bundle for the session."""
        args: dict[str, Any] = {
            "user_id": self.config.user_id,
            "session_id": session_id,
        }
        if self.config.shared_id:
            args["shared_id"] = self.config.shared_id

        try:
            result = await self._call_tool("get_temporal_context", args)
        except KatraClientError:
            logger.warning("get_temporal_context failed")
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="temporal_context",
                content=_text_from_entry(entry),
                metadata=_metadata_from_entry(entry, {"session_id": session_id}),
            )
            for entry in entries
        ]

    async def get_affect_state(self) -> list[MemoryItem]:
        """Fetch the LIVE affective state as one compact JSON item (AFFECT-1).

        The tool answers ``format="compact"`` with a single JSON line precisely so this bridge does not
        have to re-parse a markdown report. A failure is silent (an empty list): a missing feeling block
        must never cost the agent its memories.
        """
        args: dict[str, Any] = {
            "format": "compact",
            "trail": 3,
            "user_id": self.config.user_id,
        }
        try:
            result = await self._call_tool("get_affect_state", args)
        except KatraClientError:
            logger.warning("get_affect_state failed")
            return []

        items: list[MemoryItem] = []
        for entry in _pluck_content_list(result):
            text = _text_from_entry(entry)
            if not text:
                continue
            try:
                state = json.loads(text)
            except (TypeError, ValueError):
                logger.warning("get_affect_state returned a non-JSON payload; ignored")
                continue
            if not isinstance(state, dict):
                continue
            items.append(
                MemoryItem(
                    source="affect_state",
                    content=text,
                    metadata={"enabled": bool(state.get("enabled"))},
                    score=0.9,
                )
            )
        return items

    async def get_daily_reflection(self, period_type: str = "daily") -> list[MemoryItem]:
        """Fetch the latest reflective journal entry from sleep consolidation."""
        args: dict[str, Any] = {
            "period_type": period_type,
            "user_id": self.config.user_id,
        }
        if self.config.shared_id:
            args["shared_id"] = self.config.shared_id

        try:
            result = await self._call_tool("get_daily_reflection", args)
        except KatraClientError:
            logger.warning("get_daily_reflection failed")
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="daily_reflection",
                content=_text_from_entry(entry),
                metadata=_metadata_from_entry(entry, {"period_type": period_type}),
                score=0.8,
            )
            for entry in entries
        ]

    async def get_philosophical_insights(
        self, domain: str | None = None, status: str | None = None, limit: int = 5
    ) -> list[MemoryItem]:
        """Fetch abstracted principles from sleep consolidation."""
        args: dict[str, Any] = {
            "user_id": self.config.user_id,
            "limit": limit,
        }
        if domain:
            args["domain"] = domain
        if status:
            args["status"] = status
        if self.config.shared_id:
            args["shared_id"] = self.config.shared_id

        try:
            result = await self._call_tool("get_philosophical_insights", args)
        except KatraClientError:
            logger.warning("get_philosophical_insights failed")
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="philosophical_insights",
                content=_text_from_entry(entry),
                metadata=_metadata_from_entry(entry, {"domain": domain or "all"}),
                score=0.7,
            )
            for entry in entries
        ]

    async def get_unresolved_threads(self) -> list[MemoryItem]:
        """Fetch open questions and tensions from sleep consolidation."""
        args: dict[str, Any] = {"user_id": self.config.user_id}
        if self.config.shared_id:
            args["shared_id"] = self.config.shared_id

        try:
            result = await self._call_tool("get_unresolved_threads", args)
        except KatraClientError:
            logger.warning("get_unresolved_threads failed")
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="unresolved_threads",
                content=_text_from_entry(entry),
                metadata={},
                score=0.6,
            )
            for entry in entries
        ]

    async def get_emotional_context(self, entity_name: str) -> list[MemoryItem]:
        """Fetch the emotional signature for an entity (person/project/concept)."""
        args: dict[str, Any] = {
            "entity_name": entity_name,
            "user_id": self.config.user_id,
        }
        if self.config.shared_id:
            args["shared_id"] = self.config.shared_id

        try:
            result = await self._call_tool("get_emotional_context", args)
        except KatraClientError:
            logger.warning("get_emotional_context failed for %r", entity_name)
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="emotional_context",
                content=_text_from_entry(entry),
                metadata=_metadata_from_entry(entry, {"entity_name": entity_name}),
                score=0.6,
            )
            for entry in entries
        ]

    async def list_missions(self, limit: int = 5) -> list[MemoryItem]:
        """Fetch active goals/missions with progress."""
        args: dict[str, Any] = {
            "user_id": self.config.user_id,
            "limit": limit,
        }
        if self.config.shared_id:
            args["shared_id"] = self.config.shared_id

        try:
            result = await self._call_tool("list_missions", args)
        except KatraClientError:
            logger.warning("list_missions failed")
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="missions",
                content=_text_from_entry(entry),
                metadata=_metadata_from_entry(entry, {}),
                score=0.6,
            )
            for entry in entries
        ]

    async def explore_graph(self, query: str, limit: int = 10) -> list[MemoryItem]:
        """Fetch knowledge-graph nodes/edges related to the query."""
        args: dict[str, Any] = {"limit": limit, "include_edges": True}
        if query.strip():
            args["query"] = query.strip()[:200]

        try:
            result = await self._call_tool("explore_graph", args)
        except KatraClientError:
            logger.warning("explore_graph failed")
            return []

        entries = _pluck_content_list(result)
        return [
            MemoryItem(
                source="knowledge_graph",
                content=_text_from_entry(entry),
                metadata=_metadata_from_entry(entry, {}),
                score=0.5,
            )
            for entry in entries
        ]

    async def store_memory(
        self,
        content: str,
        category: str = "event",
        confidence: float = 1.0,
        tags: list[str] | None = None,
        private: bool = False,
    ) -> bool:
        """Store a memory back to Katra — enables agent-to-agent responses.

        Session-derived content (summaries, receipts) MUST pass
        private=True: the default write scope publishes everything to the
        shared channel, which leaked whole session histories across
        agents (an agent's wake surfaced the loop director's sessions, 2026-09-14).
        Only deliberate inter-agent messages go shared."""
        args: dict[str, Any] = {
            "content": content,
            "category": category,
            "user_id": self.config.user_id,
            "confidence": confidence,
            "source": "kolega-code",
            "tags": tags or [],
        }
        if private:
            args["private"] = True
        elif self.config.shared_id:
            args["shared_id"] = self.config.shared_id

        try:
            result = await self._call_tool("store_memory", args)
            logger.info("store_memory succeeded: %s", result)
            return True
        except KatraClientError:
            logger.warning("store_memory failed")
            return False


# ---------------------------------------------------------------------------
# Response parsing helpers
# ---------------------------------------------------------------------------


def _pluck_content_list(result: Any) -> list[Any]:
    """Best-effort extraction of a list of memory entries from a tool result."""
    if result is None:
        return []
    if isinstance(result, list):
        return result
    if isinstance(result, dict):
        for key in ("memories", "results", "entries", "events", "facts", "content", "items"):
            if key in result and isinstance(result[key], list):
                return result[key]
        # The whole dict may be a single memory.
        return [result]
    return []


def _text_from_entry(entry: Any) -> str:
    if isinstance(entry, str):
        return entry
    if isinstance(entry, dict):
        for key in ("content", "text", "summary", "transcript", "value", "memory"):
            value = entry.get(key)
            if value is not None:
                return str(value)
    return str(entry)


def _metadata_from_entry(entry: Any, base: dict[str, Any]) -> dict[str, Any]:
    meta: dict[str, Any] = dict(base)
    if isinstance(entry, dict):
        for key, value in entry.items():
            if key not in ("content", "text", "summary", "transcript", "value", "memory"):
                meta[key] = value
    return meta


def _float_from_entry(entry: Any, key: str, default: float) -> float:
    if not isinstance(entry, dict):
        return default
    try:
        return float(entry[key])  # type: ignore[index]
    except (KeyError, TypeError, ValueError):
        return default
