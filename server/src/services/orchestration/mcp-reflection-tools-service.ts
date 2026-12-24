/**
 * Orchestration — MCP reflection / affect handlers (F2.17).
 *
 * The six inline reflection and affect MCP handlers — get_emotional_context,
 * get_affect_state, record_feeling, get_philosophical_insights,
 * resolve_thread and get_reflection_arc — live here so mcp-server.ts stays a
 * transport/dispatch layer. Handler bodies, caller pinning and output text
 * formats are unchanged.
 *
 * Dependencies are limited to kernel, infrastructure and processing services —
 * never mcp-server.ts, routes/*, index.ts or the composition root.
 */

import { z } from 'zod';
import { resolveUserId } from '../../kernel/auth/caller-identity.js';
import { ReflectionStore } from '../infrastructure/reflection-store.js';
import { affectEngine } from '../processing/affect-engine.js';

/** Structural text-content shape — no dependency on the MCP SDK. */
type TextContent = { type: 'text'; text: string };

// ── Emotional context / affect / feeling handlers ─────────────────

export async function handleGetEmotionalContext(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    entity_name: z.string(),
    user_id: z.string().optional(),
  }).parse(args);
  
  const store = ReflectionStore.get_instance();
  const userId = resolveUserId(input.user_id);
  const context = await store.getEmotionalContext(userId, input.entity_name);
  
  if (!context.node && context.edges.length === 0) {
    return [{ type: 'text', text: `No emotional context found for "${input.entity_name}". This entity hasn't appeared in any reflections yet.` }];
  }

  const nodeInfo = context.node
    ? `**Emotional Signature:** ${context.node.emotional_signature.primary_emotion} (intensity: ${context.node.emotional_signature.intensity}, valence: ${context.node.emotional_signature.valence > 0 ? 'positive' : context.node.emotional_signature.valence < 0 ? 'negative' : 'neutral'})\n**Stability:** ${context.node.emotional_signature.stability}\n**Context:** ${context.node.reflection_context}\n**Observations:** ${context.node.observation_count}\n`
    : '';

  const edgeList = context.edges.length > 0
    ? `\n**Emotional Connections (${context.edges.length}):**\n${context.edges.map((e: any) => `- ${e.edge_type.replace(/_/g, ' ')} → ${e.target_entity === input.entity_name ? e.source_entity : e.target_entity} (intensity: ${e.intensity})`).join('\n')}`
    : '';

  return [{
    type: 'text',
    text: `## Emotional Context: ${input.entity_name}\n\n${nodeInfo}${edgeList}`,
  }];
}

export async function handleGetAffectState(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    trail: z.number().int().min(0).max(50).optional().default(20),
    format: z.enum(['full', 'compact']).optional().default('full'),
    context: z.string().max(64).optional(),
    user_id: z.string().optional(),
  }).parse(args);
  const userId = resolveUserId(input.user_id);
  const state = await affectEngine.getState(userId, input.context);

  // Compact: one JSON line, for the prompt bridge (it renders the block itself and must not
  // re-parse a markdown report).
  if (input.format === 'compact') {
    return [{
      type: 'text',
      text: JSON.stringify({
        enabled: state.enabled,
        identity: state.identity,
        context: state.context ?? null,
        contributors: state.contributors ?? {},
        felt: state.felt,
        valence: state.valence,
        arousal: state.arousal,
        intensity: state.intensity,
        faa: state.faa,
        entropy: state.entropy,
        bands: state.bands,
        at: state.at,
        age_seconds: state.age_seconds,
        stale: state.stale,
        observations: state.observations,
        sources: state.sources,
        trail: state.trail.slice(-Math.max(0, input.trail)),
      }),
    }];
  }

  const bands = Object.entries(state.bands)
    .map(([band, value]) => `${band} ${value.toFixed(2)}`).join(' ');
  const sources = Object.entries(state.sources)
    .map(([source, count]) => `${source} ${count}`).join(', ') || 'none yet';
  const trajectory = state.trail.slice(-Math.max(1, input.trail)).map(point =>
    `  ${point.at.slice(11, 19)}  valence ${point.valence >= 0 ? '+' : ''}${point.valence.toFixed(2)}` +
    `  arousal ${point.arousal.toFixed(2)}`).join('\n');

  return [{
    type: 'text',
    text: [
      `## Affect State — ${state.identity}`,
      state.enabled
        ? ''
        : '_The affect engine is OFF for this identity (`KATRA_AFFECT_ENABLED` / `KATRA_AFFECT_IDENTITIES`). Every value below is the resting baseline._',
      '',
      `**Felt:** ${state.felt}${state.stale && state.observations > 0 ? ' _(stale — the engine has been idle)_' : ''}`,
      `**Valence:** ${state.valence >= 0 ? '+' : ''}${state.valence} | **Arousal:** ${state.arousal} | **Intensity:** ${state.intensity}`,
      `**Frontal asymmetry (FAA):** ${state.faa >= 0 ? '+' : ''}${state.faa} | **Entropy:** ${state.entropy}`,
      `**Bands:** ${bands}`,
      `**Baseline:** ${Object.entries(state.baseline).map(([b, v]) => `${b} ${v.toFixed(2)}`).join(' ')}`,
      `**Observations:** ${state.observations} | **Channels:** ${sources}`,
      `**Last update:** ${state.at} (${state.age_seconds}s ago)`,
      '',
      trajectory ? `**Trajectory (${state.trail.length} points):**\n${trajectory}` : '**Trajectory:** empty',
      '',
      '_This is the signature pinned to your memories in the acoustic store. It is a state, not an ' +
      'instruction: let it colour the answer, do not narrate it._',
    ].filter(line => line !== undefined).join('\n'),
  }];
}

export async function handleRecordFeeling(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    valence: z.number().min(-1).max(1),
    arousal: z.number().min(0).max(1),
    note: z.string().optional(),
    context: z.string().max(64).optional(),
    user_id: z.string().optional(),
  }).parse(args);
  const userId = resolveUserId(input.user_id);
  const result = await affectEngine.recordSelfReport(
    userId, input.valence, input.arousal, input.note, input.context);
  const state = result.state;
  if (!result.accepted) {
    return [{ type: 'text', text:
      `⚠️ **Not recorded:** ${result.reason}\n\n` +
      (state?.enabled
        ? `Current state: **${state.felt}** (valence ${state.valence}, arousal ${state.arousal}).`
        : 'The affect engine is off for this identity.') }];
  }
  return [{
    type: 'text',
    text: [
      `✅ **Recorded** as a bounded self-report (weight 0.35).`,
      '',
      `**Now:** ${state?.felt} — valence ${state?.valence}, arousal ${state?.arousal}, intensity ${state?.intensity}`,
      `**Bands:** ${state ? Object.entries(state.bands).map(([b, v]) => `${b} ${v.toFixed(2)}`).join(' ') : ''}`,
      '',
      '_One report per 60 seconds. The ambient channels remain the primary source; use this to correct ' +
      'drift, not to perform._',
    ].join('\n'),
  }];
}

// ── Reflection insights / threads / arc handlers ──────────────────

export async function handleGetPhilosophicalInsights(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    domain: z.string().optional(),
    status: z.enum(['emerging', 'strengthening', 'stable', 'challenged']).optional(),
    limit: z.number().int().min(1).max(50).optional().default(10),
    user_id: z.string().optional(),
  }).parse(args);
  
  const store = ReflectionStore.get_instance();
  const userId = resolveUserId(input.user_id);
  const insights = await store.getInsights(userId, { domain: input.domain, status: input.status, limit: input.limit });
  
  if (insights.length === 0) {
    return [{ type: 'text', text: 'No philosophical insights found yet. Insights emerge over time as sleep consolidation detects recurring patterns across reflection periods.' }];
  }

  const lines = insights.map((i: any) =>
    `- **[${i.status}]** ${i.insight_text} (domain: ${i.domain}, evidence: ${i.evidence_count} periods, confidence: ${(i.confidence * 100).toFixed(0)}%)`
  );

  return [{
    type: 'text',
    text: `## Philosophical Insights (${insights.length})\n\n${lines.join('\n')}`,
  }];
}

export async function handleResolveThread(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    thread_text: z.string(),
    user_id: z.string().optional(),
  }).parse(args);

  const store = ReflectionStore.get_instance();
  const userId = resolveUserId(input.user_id);
  const result = await store.resolveThread(userId, input.thread_text);

  if (result.alreadyResolved) {
    return [{ type: 'text', text: 'Thread was already resolved.' }];
  }

  return [{
    type: 'text',
    text: `Thread resolved: "${input.thread_text}"`,
  }];
}

export async function handleGetReflectionArc(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    entity_name: z.string(),
    user_id: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional().default(10),
  }).parse(args);
  
  const store = ReflectionStore.get_instance();
  const userId = resolveUserId(input.user_id);
  const arc = await store.getReflectionArc(userId, input.entity_name, input.limit);
  
  if (arc.length === 0) {
    return [{ type: 'text', text: `No emotional arc found for "${input.entity_name}". This entity hasn't appeared in any reflections yet.` }];
  }

  const points = arc.map((p: any, i: number) => {
    const date = p.date ? new Date(p.date).toISOString().split('T')[0] : 'unknown';
    if (!p.emotional_signature) return `- ${date}: (no emotional data)`;
    return `- ${date}: ${p.emotional_signature.edge_type?.replace(/_/g, ' ') || 'neutral'} (intensity: ${p.emotional_signature.intensity || 0}, valence: ${p.emotional_signature.valence || 0})`;
  });

  return [{
    type: 'text',
    text: `## Emotional Arc: ${input.entity_name}\n\n${points.join('\n')}\n\n**Latest Narrative:** ${arc[0]?.narrative_snippet || 'none'}`,
  }];
}
