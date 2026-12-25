/**
 * F5.4 — vault capability + drivers ports boundary.
 *
 * The vault capability layer and the secret-service drivers are external
 * connector code and live in Integrations (`services/integration/vault/`);
 * the dependency-free vault primitives stay in `kernel/vault/`. The
 * `services/vault/*` shims re-export the Integrations modules so every
 * existing importer shares a single module instance.
 *
 * Pins:
 *  - the Integrations vault capability/drivers files exist and the old kernel
 *    paths are gone;
 *  - `kernel/vault/` holds only the five dependency-free primitives
 *    (store, crypto, denylist, auth, totp);
 *  - the `services/vault` shims are the same module instances as the
 *    Integrations modules (function/object identity);
 *  - no file under `kernel/vault/` imports from `services/`;
 *  - the Integrations capability module imports the kernel primitives.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as legacyCapability from '../../src/services/vault/capability.js';
import * as integrationCapability from '../../src/services/integration/vault/capability.js';
import * as legacyDrivers from '../../src/services/vault/drivers/index.js';
import * as integrationDrivers from '../../src/services/integration/vault/drivers/index.js';
import * as legacyAgentmail from '../../src/services/vault/drivers/agentmail.js';
import * as integrationAgentmail from '../../src/services/integration/vault/drivers/agentmail.js';

const here = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = resolve(here, '../..');
const src = (...parts: string[]): string => join(SERVER_ROOT, 'src', ...parts);

const KERNEL_VAULT_DIR = src('kernel', 'vault');
const INTEGRATION_VAULT_DIR = src('services', 'integration', 'vault');

/** Extract every module specifier the file imports or re-exports. */
function moduleSpecifiers(source: string): string[] {
  const specs = new Set<string>();
  const patterns = [
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[\s\S]*?\})\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) specs.add(match[1]);
  }
  return [...specs].sort();
}

describe('vault capability + drivers ports boundary — file layout (F5.4)', () => {
  it('the Integrations vault capability and drivers exist', () => {
    for (const path of [
      src('services', 'integration', 'vault', 'capability.ts'),
      src('services', 'integration', 'vault', 'drivers', 'index.ts'),
      src('services', 'integration', 'vault', 'drivers', 'agentmail.ts'),
    ]) {
      expect(existsSync(path), path).toBe(true);
    }
  });

  it('the old kernel capability and drivers paths are gone', () => {
    for (const path of [
      src('kernel', 'vault', 'capability.ts'),
      src('kernel', 'vault', 'drivers', 'index.ts'),
      src('kernel', 'vault', 'drivers', 'agentmail.ts'),
      src('kernel', 'vault', 'drivers'),
    ]) {
      expect(existsSync(path), path).toBe(false);
    }
  });

  it('kernel/vault holds only the five dependency-free primitives', () => {
    const entries = readdirSync(KERNEL_VAULT_DIR).sort();
    expect(entries).toEqual([
      'auth.ts',
      'crypto.ts',
      'denylist.ts',
      'store.ts',
      'totp.ts',
    ]);
  });

  it('services/integration/vault holds the capability and the drivers directory', () => {
    const entries = readdirSync(INTEGRATION_VAULT_DIR).sort();
    expect(entries).toEqual(['capability.ts', 'drivers']);
    expect(readdirSync(join(INTEGRATION_VAULT_DIR, 'drivers')).sort()).toEqual([
      'agentmail.ts',
      'index.ts',
    ]);
  });
});

describe('vault capability + drivers ports boundary — single module instances', () => {
  it('the capability shim re-exports the Integrations module instance', () => {
    expect(legacyCapability.createCapability).toBe(integrationCapability.createCapability);
  });

  it('the driver registry shim re-exports the Integrations module instance', () => {
    expect(legacyDrivers.registerDriver).toBe(integrationDrivers.registerDriver);
    expect(legacyDrivers.getDriver).toBe(integrationDrivers.getDriver);
    expect(legacyDrivers.listRegisteredDrivers).toBe(integrationDrivers.listRegisteredDrivers);

    const driver = {
      service: 'vault-ports-boundary-test',
      ops: { ping: async () => 'pong' },
    };
    legacyDrivers.registerDriver(driver);
    expect(integrationDrivers.getDriver('vault-ports-boundary-test')).toBe(driver);
  });

  it('the AgentMail driver shim re-exports the Integrations module instance', () => {
    expect(legacyAgentmail.agentmailDriver).toBe(integrationAgentmail.agentmailDriver);
  });
});

describe('vault capability + drivers ports boundary — dependency direction', () => {
  it('no file under kernel/vault imports anything from services/', () => {
    const files = readdirSync(KERNEL_VAULT_DIR)
      .filter((entry) => entry.endsWith('.ts'))
      .sort();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(join(KERNEL_VAULT_DIR, file), 'utf8');
      const specifiers = moduleSpecifiers(source);
      const serviceImports = specifiers.filter((specifier) => specifier.includes('services/'));
      expect(serviceImports, `${file} imports from services/`).toEqual([]);
    }
  });

  it('the Integrations capability imports the kernel vault and auth primitives', () => {
    const source = readFileSync(join(INTEGRATION_VAULT_DIR, 'capability.ts'), 'utf8');
    expect(source).toContain('kernel/vault/store.js');
    expect(source).toContain('kernel/auth/db-provider.js');
    expect(source).toContain('kernel/auth/caller-identity.js');
  });
});
