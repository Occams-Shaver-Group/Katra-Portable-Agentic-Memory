/**
 * F4.1 — the cognitive control plane is always on.
 *
 * Phase 4's locked decision: `cognitiveControlMode()` defaults to `write`
 * when COGNITIVE_CONTROL_ENABLED is unset. Explicit values keep their meaning
 * (off / read / write) and unknown values still fail closed to `off`. The
 * default MCP surface therefore equals the old `COGNITIVE_CONTROL_ENABLED=write`
 * surface and is a strict superset of the plane-off surface.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cognitiveControlMode } from '../../src/services/mission-cognition/index.js';

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => null,
  is_database_connected: () => false,
  connect_to_mongodb: async () => {},
  close_connection: async () => {},
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
}));

/** Every environment flag that shapes the registered surface. */
const SURFACE_FLAGS = [
  'PER_IDENTITY_PERSONALITY',
  'COGNITIVE_CONTROL_ENABLED',
  'COGNITIVE_SCHEDULER_MODE',
  'COGNITIVE_ACTIVATION_KILL_SWITCH',
  'FOCUSED_IMAGINATION',
  'CREATIVE_BATON_PROMOTION',
  'COGNITIVE_TEAM_ALLOCATION',
];

async function registeredSurface(env: Record<string, string> = {}): Promise<string[]> {
  vi.resetModules();
  for (const key of SURFACE_FLAGS) delete process.env[key];
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const mod = await import('../../src/mcp-server.js');
  return mod.registeredToolNames();
}

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const key of SURFACE_FLAGS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of SURFACE_FLAGS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('cognitiveControlMode default (F4.1)', () => {
  it('defaults to write when COGNITIVE_CONTROL_ENABLED is unset', () => {
    delete process.env.COGNITIVE_CONTROL_ENABLED;
    expect(cognitiveControlMode()).toBe('write');
  });

  it('honours explicit off, read and write', () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'off';
    expect(cognitiveControlMode()).toBe('off');
    process.env.COGNITIVE_CONTROL_ENABLED = 'read';
    expect(cognitiveControlMode()).toBe('read');
    process.env.COGNITIVE_CONTROL_ENABLED = 'write';
    expect(cognitiveControlMode()).toBe('write');
  });

  it('still fails closed to off on unknown and empty values', () => {
    for (const value of ['', 'on', 'enabled', 'true', 'shadow', 'OFF']) {
      process.env.COGNITIVE_CONTROL_ENABLED = value;
      expect(cognitiveControlMode()).toBe('off');
    }
  });
});

describe('registered MCP surface with the default plane (F4.1)', () => {
  it('default surface equals the explicit write surface and is a strict superset of the off surface', async () => {
    const defaultSurface = await registeredSurface();
    const writeSurface = await registeredSurface({ COGNITIVE_CONTROL_ENABLED: 'write' });
    const offSurface = await registeredSurface({ COGNITIVE_CONTROL_ENABLED: 'off' });

    expect([...defaultSurface].sort()).toEqual([...writeSurface].sort());
    expect(defaultSurface.length).toBeGreaterThan(offSurface.length);

    const offSet = new Set(offSurface);
    const added = defaultSurface.filter((name) => !offSet.has(name));
    expect(added).toHaveLength(defaultSurface.length - offSurface.length);
    for (const name of added) expect(defaultSurface).toContain(name);
    // Nothing reachable with the plane off disappears when the plane is on.
    for (const name of offSurface) expect(defaultSurface).toContain(name);
  });
});
