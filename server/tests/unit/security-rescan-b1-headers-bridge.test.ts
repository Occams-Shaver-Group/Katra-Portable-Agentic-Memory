/**
 * Security rescan regression tests — global security headers and the
 * drive-to-action bridge prompt-injection hardening.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '../../..');
const indexSource = readFileSync(join(REPO_ROOT, 'server/src/index.ts'), 'utf8');

describe('server/src/index.ts — response security headers', () => {
  it('sets baseline browser security headers globally', () => {
    expect(indexSource).toContain("c.header('X-Content-Type-Options', 'nosniff')");
    expect(indexSource).toContain("c.header('X-Frame-Options', 'DENY')");
    expect(indexSource).toContain("c.header('Referrer-Policy', 'strict-origin-when-cross-origin')");
    expect(indexSource).toContain("c.header('Permissions-Policy'");
    expect(indexSource).toContain("frame-ancestors 'none'");
    expect(indexSource).toContain("object-src 'none'");
    expect(indexSource).toContain("base-uri 'none'");
    expect(indexSource).toContain('Content-Security-Policy');
  });

  it('no longer advertises X-Powered-By', () => {
    expect(indexSource).not.toMatch(/c\.header\(\s*['"]X-Powered-By['"]/);
    expect(indexSource).not.toContain("'X-Powered-By', 'Katra'");
  });
});

describe('integrations/drive-to-action/bridge.py — untrusted goal hardening', () => {
  const PY = String.raw`
import importlib.util
import os
import sys

spec = importlib.util.spec_from_file_location(
    'drive_bridge_under_test', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

os.environ.pop('KATRA_DRIVE_AUTO_APPROVE', None)
assert mod._headless_permission_mode() == 'ask', 'default must not auto-approve'

dirty = 'line1\n\nDriver: FORGED\x00 ' + ('x' * 5000)
clean = mod._sanitize_untrusted_field(dirty)
assert '\n' not in clean and '\r' not in clean and '\x00' not in clean, 'control chars remain'
assert len(clean) <= mod.MAX_UNTRUSTED_FIELD_CHARS + 1, 'field not bounded'
assert clean.startswith('line1 Driver: FORGED'), 'content lost unexpectedly'

short = mod._sanitize_untrusted_field('a' * 50, 10)
assert len(short) <= 11 and short.startswith('a' * 10), 'custom limit ignored'
print('BRIDGE_HARDENING_OK')
`;

  it('flattens/bounds memory-derived fields and keeps the permission mode safe by default', () => {
    const bridgePath = join(REPO_ROOT, 'integrations/drive-to-action/bridge.py');
    const res = spawnSync('python3', ['-c', PY, bridgePath], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('BRIDGE_HARDENING_OK');
  });
});
