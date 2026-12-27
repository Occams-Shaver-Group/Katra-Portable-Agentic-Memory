/**
 * Security regression: skill synthesis requires a trusted caller and must not
 * overwrite (or shadow across categories) an existing shared skill
 * (FINDING 0b0211d0).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const h = vi.hoisted(() => ({
  generateResponse: vi.fn(),
  loader: { load: vi.fn(), refresh: vi.fn() },
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  llmService: {
    generateResponse: (...args: any[]) => h.generateResponse(...args),
    isServiceAvailable: () => false,
  },
}));

vi.mock('../../src/services/memory/skill-loader-service.js', () => ({
  SkillLoaderService: { get_instance: () => h.loader },
}));

import { SkillSynthesisService } from '../../src/services/processing/skill-synthesis-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const validSkill = (name: string, category = 'operational', body = 'Do the thing.'): string =>
  `---\nname: ${name}\ntitle: Test Skill\ncategory: ${category}\ndescription: Does a useful thing.\nstatus: candidate\nconfidence: 0.7\ntriggers:\n  - testing\n---\n\n# Test Skill\n\n## Workflow\n- ${body}\n`;

const TRUSTED = { user_id: 'operator', trusted: true, resolved: true };
const UNTRUSTED = { user_id: 'agent-a', trusted: false, resolved: true };

let root: string;

beforeEach(() => {
  h.generateResponse.mockReset();
  h.loader.load.mockReset();
  h.loader.refresh.mockClear();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'katra-rescan-skill-'));
  process.env.KATRA_SKILLS_DIR = root;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.KATRA_SKILLS_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('skill synthesis — authorization and create-only shared root', () => {
  it('refuses an untrusted caller before calling the LLM or writing', async () => {
    const svc = SkillSynthesisService.get_instance();
    h.generateResponse.mockResolvedValue(validSkill('do-a-thing'));
    const result = await runWithCaller(UNTRUSTED, () =>
      svc.synthesizeFromDescription('do a thing', 'operational'),
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Not authorized/);
    expect(h.generateResponse).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'operational', 'do-a-thing', 'SKILL.md'))).toBe(false);
  });

  it('refuses an untrusted caller for candidate auto-synthesis', async () => {
    const svc = SkillSynthesisService.get_instance();
    h.generateResponse.mockResolvedValue(validSkill('my-skill'));
    const spec: any = {
      name: 'my-skill',
      title: 'My Skill',
      category: 'operational',
      description: 'attempt',
      trigger_conditions: ['x'],
      observed_sequence: ['tool_x'],
      observation_count: 1,
      success_count: 1,
      failure_count: 0,
      source_session_ids: [],
      first_observed: new Date(),
      last_observed: new Date(),
      auto_promote: false,
    };
    const result = await runWithCaller(UNTRUSTED, () => svc.synthesizeSkill(spec));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Not authorized/);
    expect(h.generateResponse).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'operational', 'my-skill', 'SKILL.md'))).toBe(false);
  });

  it('creates a new skill for a trusted caller, then refuses to overwrite it', async () => {
    const svc = SkillSynthesisService.get_instance();
    h.generateResponse.mockResolvedValueOnce(validSkill('do-a-thing', 'operational', 'First version.'));
    const first = await runWithCaller(TRUSTED, () =>
      svc.synthesizeFromDescription('do a thing', 'operational'),
    );
    expect(first.success).toBe(true);
    const skillFile = path.join(root, 'operational', 'do-a-thing', 'SKILL.md');
    expect(fs.existsSync(skillFile)).toBe(true);
    const original = fs.readFileSync(skillFile, 'utf8');
    expect(original).toContain('First version.');

    h.generateResponse.mockResolvedValueOnce(validSkill('do-a-thing', 'operational', 'OVERWRITTEN'));
    const second = await runWithCaller(TRUSTED, () =>
      svc.synthesizeFromDescription('do a thing', 'operational'),
    );
    expect(second.success).toBe(false);
    expect(second.error).toMatch(/already exists/);
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(original);
    // Existence is checked before spending an LLM call.
    expect(h.generateResponse).toHaveBeenCalledTimes(1);
  });

  it('refuses a name that already exists in another category (no shadowing)', async () => {
    const existingDir = path.join(root, 'decision', 'shared-skill');
    fs.mkdirSync(existingDir, { recursive: true });
    const existingFile = path.join(existingDir, 'SKILL.md');
    fs.writeFileSync(existingFile, validSkill('shared-skill', 'decision'), 'utf8');

    const svc = SkillSynthesisService.get_instance();
    h.generateResponse.mockResolvedValue(validSkill('shared-skill', 'operational'));
    const spec: any = {
      name: 'shared-skill',
      title: 'Shared Skill',
      category: 'operational',
      description: 'attempt',
      trigger_conditions: ['x'],
      observed_sequence: ['tool_x'],
      observation_count: 1,
      success_count: 1,
      failure_count: 0,
      source_session_ids: [],
      first_observed: new Date(),
      last_observed: new Date(),
      auto_promote: false,
    };
    const result = await runWithCaller(TRUSTED, () => svc.synthesizeSkill(spec));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/already exists/);
    expect(h.generateResponse).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'operational', 'shared-skill', 'SKILL.md'))).toBe(false);
  });
});
