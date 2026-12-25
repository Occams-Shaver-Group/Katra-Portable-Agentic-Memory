/**
 * Connector registry — every external connector Katra knows about, plus a
 * health probe for each.
 *
 * Importing this module registers the AgentMail vault driver (the driver
 * module registers itself on import), so the registry is the boot-time
 * registration point for secret-service drivers.
 */
import '../../kernel/vault/drivers/agentmail.js';
import { getDriver, listRegisteredDrivers } from '../../kernel/vault/drivers/index.js';
import { affectLaneStats, agmtAffectConfig } from './agmt-affect-client.js';
import type { AgmtAffectConfig } from './agmt-affect-client.js';

export type ConnectorKind = 'external-mcp' | 'secret-driver';
export type ConnectorStatus = 'healthy' | 'disabled' | 'unhealthy';

export interface ConnectorInfo {
  id: string;
  kind: ConnectorKind;
  description: string;
  enabled: boolean;
  target: string | null;
}

export interface ConnectorHealth extends ConnectorInfo {
  status: ConnectorStatus;
  detail: string | null;
  latency_ms: number | null;
  checked_at: string;
}

export interface ConnectorsSummary {
  total: number;
  healthy: number;
  disabled: number;
  unhealthy: number;
  items: ConnectorHealth[];
}

export interface ConnectorHealthCounts {
  total: number;
  healthy: number;
  disabled: number;
  unhealthy: number;
}

const AGMT_AFFECT_ID = 'agmt-affect';

function agmtAffectInfo(config: AgmtAffectConfig): ConnectorInfo {
  return {
    id: AGMT_AFFECT_ID,
    kind: 'external-mcp',
    description: 'AGMT affect lane — external MCP service',
    enabled: config.enabled,
    target: config.enabled ? config.url : null,
  };
}

function driverInfo(service: string): ConnectorInfo {
  return {
    id: `vault:${service}`,
    kind: 'secret-driver',
    description: `Vault capability driver — ${service}`,
    enabled: true,
    target: null,
  };
}

/** Every configured connector, sorted by id. */
export function listConnectors(): ConnectorInfo[] {
  const config = agmtAffectConfig();
  return [
    agmtAffectInfo(config),
    ...listRegisteredDrivers().map(driverInfo),
  ].sort((a, b) => a.id.localeCompare(b.id));
}

async function checkAgmtAffect(
  info: ConnectorInfo,
  config: AgmtAffectConfig,
  checkedAt: string,
): Promise<ConnectorHealth> {
  if (!config.enabled) {
    return {
      ...info,
      status: 'disabled',
      detail: 'KATRA_AFFECT_ENABLED is off',
      latency_ms: null,
      checked_at: checkedAt,
    };
  }
  const t0 = Date.now();
  try {
    const stats = await affectLaneStats(config);
    const latency = Date.now() - t0;
    if (stats.ok) {
      return {
        ...info,
        status: 'healthy',
        detail: null,
        latency_ms: latency,
        checked_at: checkedAt,
      };
    }
    return {
      ...info,
      status: 'unhealthy',
      detail: String(stats.code ?? 'unreachable'),
      latency_ms: latency,
      checked_at: checkedAt,
    };
  } catch (error: any) {
    return {
      ...info,
      status: 'unhealthy',
      detail: String(error?.message || error),
      latency_ms: Date.now() - t0,
      checked_at: checkedAt,
    };
  }
}

function checkSecretDriver(
  info: ConnectorInfo,
  service: string,
  checkedAt: string,
): ConnectorHealth {
  const registered = getDriver(service) !== undefined;
  return {
    ...info,
    status: registered ? 'healthy' : 'unhealthy',
    detail: registered ? 'driver registered' : 'driver not registered',
    latency_ms: 0,
    checked_at: checkedAt,
  };
}

/** Probe every connector. Never throws — failures surface as `unhealthy`. */
export async function checkConnectorHealth(opts?: { now?: number }): Promise<ConnectorsSummary> {
  const checkedAt = new Date(opts?.now ?? Date.now()).toISOString();
  const config = agmtAffectConfig();
  const items: ConnectorHealth[] = [];

  const agmtInfo = agmtAffectInfo(config);
  try {
    items.push(await checkAgmtAffect(agmtInfo, config, checkedAt));
  } catch (error: any) {
    items.push({
      ...agmtInfo,
      status: 'unhealthy',
      detail: String(error?.message || error),
      latency_ms: null,
      checked_at: checkedAt,
    });
  }

  for (const service of listRegisteredDrivers()) {
    const info = driverInfo(service);
    try {
      items.push(checkSecretDriver(info, service, checkedAt));
    } catch (error: any) {
      items.push({
        ...info,
        status: 'unhealthy',
        detail: String(error?.message || error),
        latency_ms: null,
        checked_at: checkedAt,
      });
    }
  }

  items.sort((a, b) => a.id.localeCompare(b.id));
  const counts = { total: 0, healthy: 0, disabled: 0, unhealthy: 0 };
  for (const item of items) {
    counts.total += 1;
    if (item.status === 'healthy') counts.healthy += 1;
    else if (item.status === 'disabled') counts.disabled += 1;
    else counts.unhealthy += 1;
  }

  return { ...counts, items };
}

/** Counts only — the shape embedded in `GET /health`. */
export async function getConnectorHealthSummary(): Promise<ConnectorHealthCounts> {
  const summary = await checkConnectorHealth();
  const { total, healthy, disabled, unhealthy } = summary;
  return { total, healthy, disabled, unhealthy };
}
