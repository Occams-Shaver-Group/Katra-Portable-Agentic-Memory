#!/bin/bash
# Query Katra memory for topics covered since installation
HELPER="$(cd "$(dirname "$0")" && pwd)/katra_mcp.py"

mcp_call() {
  local name="$1" args="${2:-{}}"
  python3 "$HELPER" text "$name" "$args"
}

echo "═══════════════════════════════════════════════════"
echo " 1. COMPREHENSIVE SEARCH: 'topics covered installation testing'"
echo "═══════════════════════════════════════════════════"
mcp_call "search_memories" '{"query":"topics covered installation testing","user_id":"kolega-agent","limit":20}'
echo ""

echo "═══════════════════════════════════════════════════"
echo " 2. TEMPORAL RECALL: last 7 days"
echo "═══════════════════════════════════════════════════"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
PAST=$(date -u -v-7d +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '7 days ago' +%Y-%m-%dT%H:%M:%SZ)
mcp_call "temporal_recall" "{\"user_id\":\"kolega-agent\",\"start_time\":\"$PAST\",\"end_time\":\"$NOW\",\"limit\":20}"
echo ""

echo "═══════════════════════════════════════════════════"
echo " 3. PATTERN DETECTION"
echo "═══════════════════════════════════════════════════"
mcp_call "detect_patterns" '{"user_id":"kolega-agent"}'
echo ""

echo "═══════════════════════════════════════════════════"
echo " 4. AUTO-JOURNAL (distilled insights)"
echo "═══════════════════════════════════════════════════"
mcp_call "get_auto_journal" '{"user_id":"kolega-agent","limit":10}'
echo ""

echo "═══════════════════════════════════════════════════"
echo " 5. KNOWLEDGE GRAPH: recent entities"
echo "═══════════════════════════════════════════════════"
mcp_call "explore_graph" '{"query":"test memory bug fix","limit":20}'
echo ""
