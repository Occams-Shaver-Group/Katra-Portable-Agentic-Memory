/**
 * Orchestration — MCP state / motivation / self-model report handlers (F2.13).
 *
 * The eight inline "state report" MCP handlers — get_memory_decay_stats,
 * get_quarantined_memories, get_salience_state, get_attention_report,
 * get_drive_state, get_source_trust, get_action_policy and
 * get_identity_kernel — live here so mcp-server.ts stays a transport/dispatch
 * layer. Handler bodies, caller pinning and output text formats are unchanged.
 *
 * Dependencies are limited to kernel, processing and orchestration services —
 * never mcp-server.ts, routes/*, index.ts or the composition root.
 */

import { z } from 'zod';
import { resolveUserId } from '../../kernel/auth/caller-identity.js';
import { driveStateService, identityKernelService } from './orchestration-services.js';
import { MemoryDecayService } from '../processing/memory-decay-service.js';
import { AnomalyDetectionService } from '../processing/anomaly-detection-service.js';
import { SalienceService } from '../processing/salience-service.js';
import { MotivationalEngine } from '../processing/motivational-engine.js';
import { DecisionActionService } from '../processing/decision-action-service.js';

/** Structural text-content shape — no dependency on the MCP SDK. */
type TextContent = { type: 'text'; text: string };

// ── Memory Decay handlers ────────────────────────────────────────

export async function handleGetMemoryDecayStats(args: unknown): Promise<TextContent[]> {
  const input = z.object({ user_id: z.string().optional() }).parse(args);
  const userId = resolveUserId(input.user_id);
  const service = MemoryDecayService.get_instance();
  const stats = await service.getDecayStats(userId);
  if (stats.length === 0) return [{ type: 'text', text: 'No memory decay data available yet.' }];
  const lines = stats.map(s => `**${(s.memoryType || 'unknown').toUpperCase()}** — ${s.totalMemories} total, ${s.decayedCount} decayed, ${s.reinforcedCount} reinforced (avg strength: ${s.averageStrength}, min: ${s.minStrength}, max: ${s.maxStrength})`);
  return [{ type: 'text', text: `## Memory Decay Statistics\n\n${lines.join('\n\n')}` }];
}

// ── Anomaly Detection handlers ────────────────────────────────────

export async function handleGetQuarantinedMemories(args: unknown): Promise<TextContent[]> {
  const input = z.object({ user_id: z.string().optional() }).parse(args);
  const userId = resolveUserId(input.user_id);
  const service = AnomalyDetectionService.get_instance();
  const quarantined = await service.getQuarantinedMemories(userId);
  if (quarantined.length === 0) return [{ type: 'text', text: 'No quarantined memories.' }];
  const lines = quarantined.map((q, i) => `${i + 1}. \`${q.memory_id}\` — z=${q.z_score.toFixed(2)}, type=${q.memory_type}, quarantine: ${new Date(q.quarantined_at).toISOString().split('T')[0]}`);
  return [{ type: 'text', text: `## Quarantined Memories (${quarantined.length})\n\n${lines.join('\n')}\n\n*Auto-rehab at 3 independent corroborations.*` }];
}

// ── Salience handlers ─────────────────────────────────────────────

export async function handleGetSalienceState(): Promise<TextContent[]> {
  const service = SalienceService.get_instance();
  const report = service.getAttentionReport();
  const scores = report.recent_scores || [];
  const avgScore = scores.length > 0
    ? parseFloat((scores.reduce((a: number, b: number) => a + b, 0) / scores.length).toFixed(4))
    : 0;
  const highCount = scores.filter((s: number) => s > 0.7).length;
  const medCount = scores.filter((s: number) => s >= 0.35 && s <= 0.7).length;
  const lowCount = scores.filter((s: number) => s < 0.35).length;
  const lines = [`**Meta-State:** \`${report.meta_state}\``, `**Attention Threshold:** ${report.threshold}`, `**Avg Score:** ${avgScore}`, `**Active Goals:** ${report.goal_count || 0}`, '', '### Distribution', `- High (>0.7): ${highCount}`, `- Medium (0.35-0.7): ${medCount}`, `- Low (<0.35): ${lowCount}`];
  return [{ type: 'text', text: `## Salience / Attention State\n\n${lines.join('\n')}` }];
}

export async function handleGetAttentionReport(): Promise<TextContent[]> {
  const service = SalienceService.get_instance();
  const report = service.getAttentionReport();
  const scores = report.recent_scores || [];
  const avgScore = scores.length > 0
    ? parseFloat((scores.reduce((a: number, b: number) => a + b, 0) / scores.length).toFixed(4))
    : 0;
  const highCount = scores.filter((s: number) => s > 0.7).length;
  const medCount = scores.filter((s: number) => s >= 0.35 && s <= 0.7).length;
  const lowCount = scores.filter((s: number) => s < 0.35).length;
  const lines = [`## Attention Report`, '', `**Meta-State:** \`${report.meta_state}\``, `**Threshold:** ${report.threshold}`, `**Avg Score:** ${avgScore}`, '', '### Processing Distribution (last 50)', `- High (>0.7): ${highCount}`, `- Medium (0.35-0.7): ${medCount}`, `- Low (<0.35): ${lowCount}`, '', '*High → full processing. Medium → embedding only. Low → minimal storage, faster decay.*'];
  return [{ type: 'text', text: lines.join('\n') }];
}

// ── Motivation handlers ───────────────────────────────────────────

export async function handleGetDriveState(): Promise<TextContent[]> {
  const snapshot = await driveStateService.getDriveState();
  const lines = [`**Dominant Drive:** \`${snapshot.dominant}\``, '', '| Drive | Level | Strength | Trend |', '|-------|-------|----------|-------|'];
  for (const [name, drive] of Object.entries(snapshot.drives)) {
    lines.push(`| ${name} | ${(drive.current * 100).toFixed(0)}% | ${(drive.strength * 100).toFixed(0)}% | ${drive.trend} |`);
  }
  return [{ type: 'text', text: `## Homeostatic Drive State\n\n${lines.join('\n')}` }];
}

export async function handleGetSourceTrust(args: unknown): Promise<TextContent[]> {
  const input = z.object({ source_id: z.string() }).parse(args);
  const engine = MotivationalEngine.get_instance();
  const trust = await engine.getSourceTrust(input.source_id);
  const lines = [`**Source:** \`${trust.sourceId}\``, `**Trust Score:** ${trust.trustScore.toFixed(3)}`, `**Corroborations:** ${trust.corroborationCount}`, `**Contradictions:** ${trust.contradictionCount}`, `**Last Updated:** ${trust.lastUpdated.toISOString()}`];
  return [{ type: 'text', text: `## Source Trust\n\n${lines.join('\n')}` }];
}

// ── Decision/Action handlers ──────────────────────────────────────

export async function handleGetActionPolicy(args: unknown): Promise<TextContent[]> {
  const input = z.object({ state_key: z.string() }).parse(args);
  const service = DecisionActionService.get_instance();
  const policy = service.getPolicy(input.state_key);
  if (policy.length === 0) return [{ type: 'text', text: `No policy learned yet for \`${input.state_key}\`.` }];
  const lines = policy.map((p, i) => `${i + 1}. \`${p.actionId}\` — Q=${p.qValue}, P(select)=${(p.probability * 100).toFixed(1)}%`);
  return [{ type: 'text', text: `## Action Policy \`${input.state_key}\`\n\n${lines.join('\n')}` }];
}

// ── Self Model handlers ──────────────────────────────────────────

export async function handleGetIdentityKernel(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    user_id: z.string().optional(),
  }).parse(args);
  const userId = resolveUserId(input.user_id);

  const kernel = await identityKernelService.getIdentityKernel(userId);

  const lines: string[] = [
    '## Identity Kernel',
    '',
    `**Narrative:** ${kernel.narrative}`,
    '',
  ];

  if (kernel.insights.length > 0) {
    lines.push('### Top Insights', '');
    for (let i = 0; i < kernel.insights.length; i++) {
      const ins = kernel.insights[i];
      lines.push(`${i + 1}. **${ins.domain}** (${(ins.confidence * 100).toFixed(0)}% confidence, ${ins.status})`);
      lines.push(`   ${ins.insight_text}`);
      lines.push('');
    }
  } else {
    lines.push('*No stable or strengthening insights found.*');
  }

  return [{ type: 'text', text: lines.join('\n') }];
}
