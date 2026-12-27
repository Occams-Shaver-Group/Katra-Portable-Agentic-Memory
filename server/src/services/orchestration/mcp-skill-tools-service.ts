/**
 * Orchestration — MCP Katra skill library / distillation / skill feedback
 * handlers (F2.19).
 *
 * The eleven inline MCP handlers — search_katra_skills, load_katra_skill,
 * list_katra_skills, request_skill, get_skill_feedback,
 * get_skill_activation_context, run_operational_distillation,
 * list_skill_candidates, record_skill_outcome, list_skill_feedback and
 * refine_skill — live here so mcp-server.ts stays a transport/dispatch layer.
 * Handler bodies, caller pinning and output text formats are unchanged.
 *
 * Dependencies are limited to kernel, memory and processing services — never
 * mcp-server.ts, routes/*, index.ts or the composition root.
 */

import { z } from 'zod';
import { resolveUserId } from '../../kernel/auth/caller-identity.js';
import { getCaller } from '../../kernel/auth/caller-identity.js';
import { SkillLoaderService } from '../memory/skill-loader-service.js';
import { OperationalDistillationService } from '../processing/operational-distillation-service.js';
import { SkillSynthesisService } from '../processing/skill-synthesis-service.js';
import { SkillRefinementService } from '../processing/skill-refinement-service.js';

/** Structural text-content shape — no dependency on the MCP SDK. */
type TextContent = { type: 'text'; text: string };

const skillLoaderService = SkillLoaderService.get_instance();
const operationalDistillationService = OperationalDistillationService.get_instance();
const skillSynthesisService = SkillSynthesisService.get_instance();
const skillRefinementService = SkillRefinementService.get_instance();

/**
 * Skill names are path-safe kebab-case slugs. Validate them at the MCP
 * boundary so a loader/refinement call can never receive traversal sequences,
 * separators, control characters or an unbounded string.
 */
const SkillNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Invalid skill name: expected lowercase letters, digits and hyphens');

/**
 * Mutating skill tools write shared skill files / confidence state across
 * identities. They are restricted to a trusted caller (loopback / admin key);
 * untrusted client keys and the unresolved safe-default caller are refused
 * before any service call.
 */
function requireTrustedSkillCaller(): TextContent[] | null {
  if (!getCaller().trusted) {
    return [{
      type: 'text',
      text: '⛔ Not authorized: this skill operation requires a trusted caller (operator).',
    }];
  }
  return null;
}

// ── Katra Skill Library handlers ────────────────────────────────

export async function handleSearchKatraSkills(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    query: z.string(),
    top_k: z.number().int().min(1).max(20).optional().default(10),
    category: z.enum(['operational', 'decision', 'troubleshooting']).optional(),
  }).parse(args);
  const results = skillLoaderService.search(input.query, input.top_k, input.category);
  if (results.length === 0) return [{ type: 'text', text: `No Katra skills found matching "${input.query}".` }];
  const lines = [`## Katra Skill Search: "${input.query}"`, '', `Found ${results.length} results:`, ''];
  for (const r of results) {
    lines.push(`- **${r.title}** (\`${r.name}\`) — _${r.category}_ — score: ${r.score.toFixed(3)}`);
    lines.push(`  ${r.description}`);
    lines.push(`  Status: ${r.status} | Confidence: ${(r.confidence * 100).toFixed(0)}% | Triggers: ${r.triggers.join(', ')}`);
    lines.push('');
  }
  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleLoadKatraSkill(args: unknown): Promise<TextContent[]> {
  const input = z.object({ name: SkillNameSchema }).parse(args);
  const result = skillLoaderService.load(input.name);
  if (!result) return [{ type: 'text', text: `Skill "${input.name}" not found. Use search_katra_skills to discover available skills.` }];
  const { metadata, content } = result;
  return [{ type: 'text', text: `## ${metadata.title}

**Name:** \`${metadata.name}\`
**Category:** ${metadata.category}
**Status:** ${metadata.status}
**Confidence:** ${(metadata.confidence * 100).toFixed(0)}%
**Triggers:** ${metadata.triggers.join(', ')}

${content}` }];
}

export async function handleListKatraSkills(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    category: z.enum(['operational', 'decision', 'troubleshooting']).optional(),
    status: z.enum(['observed', 'candidate', 'stable', 'challenged']).optional(),
  }).parse(args);
  const skills = skillLoaderService.list(input.category, input.status);
  if (skills.length === 0) return [{ type: 'text', text: 'No Katra skills found.' }];
  const lines = [`## Katra Skills (${skills.length})`, ''];
  let currentCat = '';
  for (const s of skills) {
    if (s.category !== currentCat) {
      currentCat = s.category;
      lines.push(`### ${currentCat}`);
    }
    lines.push(`- **${s.title}** (\`${s.name}\`) — ${s.status} — ${(s.confidence * 100).toFixed(0)}% confidence`);
    lines.push(`  ${s.description}`);
  }
  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleRequestSkill(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    description: z.string(),
    category: z.enum(['operational', 'decision', 'troubleshooting']).optional().default('operational'),
  }).parse(args);
  const denied = requireTrustedSkillCaller();
  if (denied) return denied;
  
  const result = await skillSynthesisService.synthesizeFromDescription(input.description, input.category);
  
  if (result.success) {
    return [{ type: 'text', text: `✅ Skill synthesized successfully!

**Path:** \`${result.skillPath}\`
**Category:** ${input.category}

Use \`load_katra_skill\` to view the full content.` }];
  } else {
    return [{ type: 'text', text: `❌ Skill synthesis failed: ${result.error}` }];
  }
}

export async function handleGetSkillFeedback(args: unknown): Promise<TextContent[]> {
  const input = z.object({ skill_name: SkillNameSchema }).parse(args);
  const skill = skillLoaderService.load(input.skill_name);
  if (!skill) return [{ type: 'text', text: `Skill "${input.skill_name}" not found.` }];
  const { metadata } = skill;
  
  // Get recent feedback from MongoDB
  let recentFeedback = '';
  try {
    const records = await skillRefinementService.getFeedbackHistory(input.skill_name, 5, 0);
    if (records.length > 0) {
      recentFeedback = '\n### Recent Feedback\n\n';
      for (const r of records) {
        const ts = r.timestamp ? new Date(r.timestamp).toISOString().slice(0, 10) : '?';
        recentFeedback += `- **${r.outcome}** (${ts}): ${r.notes || 'no notes'}\n`;
      }
    }
  } catch {
    recentFeedback = '\n*Feedback history unavailable.*\n';
  }
  
  const lines = [
    `## Skill Feedback: ${metadata.title}`,
    '',
    `**Total Uses:** ${metadata.observation_count}`,
    `**Successes:** ${metadata.success_count}`,
    `**Failures:** ${metadata.failure_count}`,
    `**Confidence:** ${(metadata.confidence * 100).toFixed(0)}%`,
    `**Status:** ${metadata.status}`,
    recentFeedback,
  ];
  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleGetSkillActivationContext(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    task_description: z.string(),
    max_skills: z.number().int().min(1).max(20).optional().default(5),
  }).parse(args);
  const ctx = await skillLoaderService.getActivationContext(input.task_description, input.max_skills);
  const lines = [
    `## Skill Activation Context`,
    '',
    `**Task:** "${input.task_description}"`,
    '',
  ];
  if (ctx.skills.length === 0) {
    lines.push('*No relevant Katra skills found for this task.*');
  } else {
    lines.push(`### Unified Ranking (${ctx.skills.length} skills)`, '');
    for (const s of ctx.skills) {
      lines.push(`- **${s.title}** (\`${s.name}\`) — score: ${s.score.toFixed(3)} [${s.category}]`);
    }
    lines.push('');
  }
  // Path A
  lines.push(`### Path A — Context Pre-seed (${ctx.activation_paths.context_pre_seed.length} skills)`, '');
  if (ctx.activation_paths.context_pre_seed.length === 0) {
    lines.push('*No matches*', '');
  } else {
    for (const s of ctx.activation_paths.context_pre_seed) {
      lines.push(`- **${s.title}** (\`${s.name}\`) — score: ${s.score.toFixed(3)}`);
      lines.push(`  ${s.description}`);
    }
    lines.push('');
  }
  // Path B
  lines.push(`### Path B — Trigger Match (${ctx.activation_paths.trigger_match.length} skills)`, '');
  if (ctx.activation_paths.trigger_match.length === 0) {
    lines.push('*No trigger matches*', '');
  } else {
    for (const s of ctx.activation_paths.trigger_match) {
      lines.push(`- **${s.title}** (\`${s.name}\`) — score: ${s.score.toFixed(3)}`);
    }
    lines.push('');
  }
  // Path C
  lines.push(`### Path C — Embedding Match (${ctx.activation_paths.embedding_match.length} skills)`, '');
  if (ctx.activation_paths.embedding_match.length === 0) {
    lines.push('*No embedding matches*', '');
  } else {
    for (const s of ctx.activation_paths.embedding_match) {
      lines.push(`- **${s.title}** (\`${s.name}\`) — score: ${s.score.toFixed(3)}`);
    }
    lines.push('');
  }
  return [{ type: 'text', text: lines.join('\n') }];
}

// ── Operational Distillation handlers ──────────────────────────

export async function handleRunOperationalDistillation(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    min_observations: z.number().int().min(2).max(20).optional().default(3),
    auto_synthesize: z.boolean().optional().default(true),
    user_id: z.string().optional(),
  }).parse(args);

  // ITER-4: the procedural patterns it distils are per identity, so the run is
  // caller-pinned like every other identity-scoped read.
  const result = await operationalDistillationService.runDistillation({
    userId: resolveUserId(input.user_id),
    minObservations: input.min_observations,
    autoSynthesize: input.auto_synthesize,
  });
  
  const lines = [
    '## Operational Distillation Results',
    '',
    `**Candidates Found:** ${result.candidates_found}`,
    `**Skills Synthesized:** ${result.skills_synthesized}`,
    `**Skills Promoted:** ${result.skills_promoted}`,
    '',
  ];
  
  if (result.candidates.length > 0) {
    lines.push('### Candidates', '');
    for (const c of result.candidates) {
      lines.push(`- **${c.title}** (\`${c.name}\`) — ${c.observation_count} observations, ${c.observed_sequence.length}-step sequence`);
      lines.push(`  Sequence: ${c.observed_sequence.join(' → ')}`);
      lines.push(`  Success rate: ${c.observation_count > 0 ? (c.success_count / c.observation_count * 100).toFixed(0) : 0}%`);
      lines.push(`  Auto-promote: ${c.auto_promote ? '✅ yes' : '❌ no'}`);
      lines.push('');
    }
  }
  
  if (result.errors.length > 0) {
    lines.push('### Errors', '');
    for (const e of result.errors) {
      lines.push(`- ${e}`);
    }
  }
  
  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleListSkillCandidates(_args: unknown): Promise<TextContent[]> {
  const candidates = operationalDistillationService.getCandidates();
  
  if (candidates.length === 0) {
    return [{ type: 'text', text: 'No candidate skills found. Run `run_operational_distillation` to scan for patterns.' }];
  }
  
  const lines = [`## Skill Candidates (${candidates.length})`, ''];
  for (const c of candidates) {
    lines.push(`- **${c.title}** (\`${c.name}\`) — ${c.observation_count} obs — ${c.observed_sequence.join(' → ')}`);
    lines.push(`  Category: ${c.category} | Auto-promote: ${c.auto_promote}`);
  }
  
  return [{ type: 'text', text: lines.join('\n') }];
}

// ── Skill Feedback handlers ─────────────────────────────────────

export async function handleRecordSkillOutcome(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    skill_name: SkillNameSchema,
    outcome: z.enum(['success', 'partial', 'failure']),
    notes: z.string().optional(),
    task_description: z.string().optional(),
  }).parse(args);
  const denied = requireTrustedSkillCaller();
  if (denied) return denied;
  
  // Generate a session ID for this call
  const sessionId = `mcp:${Date.now()}`;
  
  skillLoaderService.recordFeedback(
    input.skill_name,
    sessionId,
    input.outcome,
    input.notes,
    input.task_description,
  );
  
  const skill = skillLoaderService.load(input.skill_name);
  const confPct = skill ? (skill.metadata.confidence * 100).toFixed(0) : '?';
  
  return [{ type: 'text', text: `✅ Outcome recorded for \`${input.skill_name}\`: **${input.outcome}**

**New confidence:** ${confPct}%

Feedback is persisted to MongoDB and will inform future skill refinement.` }];
}

export async function handleListSkillFeedback(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    skill_name: SkillNameSchema,
    limit: z.number().int().min(1).max(100).optional().default(20),
    offset: z.number().int().min(0).optional().default(0),
  }).parse(args);
  
  const records = await skillRefinementService.getFeedbackHistory(
    input.skill_name,
    input.limit,
    input.offset,
  );
  
  if (records.length === 0) {
    return [{ type: 'text', text: `No feedback records found for "${input.skill_name}".` }];
  }
  
  const lines = [
    `## Skill Feedback: ${input.skill_name}`,
    '',
    `Showing ${records.length} records (offset: ${input.offset}):`,
    '',
    '| Timestamp | Outcome | Confidence Δ | Notes |',
    '|-----------|---------|-------------|-------|',
  ];
  
  for (const r of records) {
    const ts = r.timestamp ? new Date(r.timestamp).toISOString().slice(0, 19).replace('T', ' ') : '?';
    const delta = r.confidence_after !== undefined && r.confidence_before !== undefined
      ? `${(r.confidence_before * 100).toFixed(0)}% → ${(r.confidence_after * 100).toFixed(0)}%`
      : '?';
    lines.push(`| ${ts} | ${r.outcome} | ${delta} | ${r.notes || '-'} |`);
  }
  
  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleRefineSkill(args: unknown): Promise<TextContent[]> {
  const input = z.object({ skill_name: SkillNameSchema }).parse(args);
  const denied = requireTrustedSkillCaller();
  if (denied) return denied;
  
  const result = await skillRefinementService.refineSkill(input.skill_name);
  
  if (result.success) {
    return [{ type: 'text', text: `✅ Skill \`${input.skill_name}\` refined successfully!

**New path:** \`${result.newPath}\`
**Changes:** ${result.changes || 'See refined SKILL.md for details'}
**Backup:** Original saved as SKILL.md.bak

Use \`load_katra_skill\` to view the refined content.` }];
  } else {
    return [{ type: 'text', text: `❌ Refinement failed: ${result.error}` }];
  }
}
