#!/bin/bash
# Broad memory recall across all test user IDs
HELPER="$(cd "$(dirname "$0")" && pwd)/katra_mcp.py"

mcp_call() {
  local name="$1" args="${2:-{}}"
  python3 "$HELPER" text "$name" "$args"
}

query_user() {
  local uid="$1"
  echo ""
  echo "═══════════════════════════════════════════════════"
  echo " USER: $uid"
  echo "═══════════════════════════════════════════════════"

  echo "--- search 'memory test bug fix' ---"
  mcp_call "search_memories" "{\"query\":\"memory test bug fix\",\"user_id\":\"$uid\",\"limit\":10}"

  echo "--- search 'Mercedes Jersey dark mode' ---"
  mcp_call "search_memories" "{\"query\":\"Mercedes Jersey dark mode\",\"user_id\":\"$uid\",\"limit\":10}"

  echo "--- temporal recall last 24h ---"
  NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  PAST=$(date -u -v-1d +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '1 day ago' +%Y-%m-%dT%H:%M:%SZ)
  mcp_call "temporal_recall" "{\"user_id\":\"$uid\",\"start_time\":\"$PAST\",\"end_time\":\"$NOW\",\"limit\":10}"
}

for uid in "kolega-agent" "test-suite" "rest-test-suite"; do
  query_user "$uid"
done

echo ""
echo "═══════════════════════════════════════════════════"
echo " GLOBAL SEARCH (no user_id)"
echo "═══════════════════════════════════════════════════"
mcp_call "search_memories" '{"query":"memory test installation bug fix","limit":20}'

echo ""
echo "═══════════════════════════════════════════════════"
echo " SEMANTIC FACTS FOR test-suite"
echo "═══════════════════════════════════════════════════"
mcp_call "search_memories" '{"query":"Mercedes C63 AMG Jersey","user_id":"test-suite","limit":10}'

echo ""
echo "═══════════════════════════════════════════════════"
echo " JOURNAL ENTRIES FOR test-suite"
echo "═══════════════════════════════════════════════════"
mcp_call "get_journal" '{"user_id":"test-suite","limit":10}'
