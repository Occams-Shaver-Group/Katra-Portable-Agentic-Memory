/**
 * Security rescan regression test: the kolega-code Katra bridge must not log
 * memory content, store responses, or prompt-derived entity names.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '../../..');

const PY_SCRIPT = String.raw`
import asyncio
import logging
import sys
from pathlib import Path

repo = Path(sys.argv[1])
sys.path.insert(0, str(repo / 'integrations' / 'kolega-code'))

from kolega_katra_bridge.config import BridgeConfig
from kolega_katra_bridge import katra_client

records = []

class Capture(logging.Handler):
    def emit(self, record):
        records.append(self.format(record))

logger = logging.getLogger('kolega_katra_bridge.katra_client')
logger.setLevel(logging.DEBUG)
handler = Capture()
handler.setLevel(logging.DEBUG)
logger.addHandler(handler)

cfg = BridgeConfig(mcp_url='http://example.invalid/mcp', api_key='k', user_id='u')
client = katra_client.KatraMCPClient(cfg)

async def fake_call(name, args):
    if name == 'store_memory':
        return {'content': 'TOP-SECRET-MEMORY-CONTENT', 'id': 'mem-1'}
    if name == 'get_emotional_context':
        raise katra_client.KatraClientError('boom')
    return {}

client._call_tool = fake_call

async def main():
    ok = await client.store_memory('TOP-SECRET-MEMORY-CONTENT', private=True)
    assert ok is True, 'store_memory should succeed'
    out = await client.get_emotional_context('TOP-SECRET-ENTITY-NAME')
    assert out == [], 'get_emotional_context should fail open to []'

asyncio.run(main())
joined = '\n'.join(records)
assert 'TOP-SECRET-MEMORY-CONTENT' not in joined, joined
assert 'TOP-SECRET-ENTITY-NAME' not in joined, joined
assert 'store_memory succeeded' in joined, joined
assert 'get_emotional_context failed' in joined, joined
`;

describe('Katra bridge logging — no memory content or entity names in logs', () => {
  it('store_memory and get_emotional_context logs omit response content and entity names', () => {
    const res = spawnSync('python3', ['-c', PY_SCRIPT, REPO_ROOT], { encoding: 'utf8' });
    expect(res.status, `python logging regression failed:\n${res.stderr}\n${res.stdout}`).toBe(0);
  });
});
