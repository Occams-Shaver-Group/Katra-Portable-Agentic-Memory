/**
 * F3.4 — `creative-baton-resume` relocated from processing to orchestration.
 *
 * A module is only allowed to import its own area, the shared layers, or the
 * areas its rule permits. `mission-cognition/resume.ts` imported the baton
 * resume reader from `services/processing/` — a forbidden
 * `mission-cognition → processing` edge. The reader moved to
 * `services/orchestration/` (orchestration may import processing and
 * mission-cognition), and `resume.ts` now points at it.
 *
 * Covers:
 *  - source assertions: `resume.ts` imports the orchestration path and no
 *    longer names the processing path; the orchestration module exists; the
 *    processing module is gone; the orchestration module imports the three
 *    processing modules it depends on (collections, compiler, outcome service);
 *  - behaviour: the relocated module's exported builder is a function and its
 *    empty-args guard returns the named empty section without a database.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildBatonResumeSection,
  MAX_BATON_ROWS,
  MAX_RESUME_WORK_ITEMS,
} from '../../src/services/orchestration/creative-baton-resume.js';

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string => readFileSync(join(here, '../..', rel), 'utf8');

const resumeSource = readSource('src/services/mission-cognition/resume.ts');
const movedSource = readSource('src/services/orchestration/creative-baton-resume.ts');

describe('creative-baton-resume relocation (mission-cognition → processing edge resolved)', () => {
  it('resume.ts imports the orchestration path, not the processing path', () => {
    expect(resumeSource).toContain(
      "import { buildBatonResumeSection, type BatonResumeSection } from '../orchestration/creative-baton-resume.js';",
    );
    expect(resumeSource).not.toContain("'../processing/creative-baton-resume.js'");
  });

  it('the module exists in orchestration and no longer exists in processing', () => {
    const orchestrationFile = join(here, '../../src/services/orchestration/creative-baton-resume.ts');
    const processingFile = join(here, '../../src/services/processing/creative-baton-resume.ts');
    expect(existsSync(orchestrationFile)).toBe(true);
    expect(existsSync(processingFile)).toBe(false);
  });

  it('the orchestration module imports its three processing dependencies', () => {
    expect(movedSource).toContain("from '../processing/creative-baton-collections.js'");
    expect(movedSource).toContain("from '../processing/creative-baton-compiler.js'");
    expect(movedSource).toContain("from '../processing/imagination-outcome-service.js'");
    expect(movedSource).not.toContain("from './creative-baton-collections.js'");
    expect(movedSource).not.toContain("from './creative-baton-compiler.js'");
    expect(movedSource).not.toContain("from './imagination-outcome-service.js'");
  });

  it('the relocated builder keeps its exports and limits', () => {
    expect(typeof buildBatonResumeSection).toBe('function');
    expect(MAX_BATON_ROWS).toBe(10);
    expect(MAX_RESUME_WORK_ITEMS).toBe(50);
  });

  it('the empty-args guard returns the named no_baton empty section without touching a DB', async () => {
    // `emptySection('no_baton', ...)` gives the no_baton disposition status
    // 'absent' (the same mapping `resume.ts` relies on for a mission with no
    // baton); the guard returns before any `db.collection(...)` call, so a
    // null db never throws.
    const section = await buildBatonResumeSection(null as any, { missionId: '', userId: '' });

    expect(section.status).toBe('absent');
    expect(section.code).toBe('no_baton');
    expect(section.reason).toContain('required to read a baton');
    expect(section.baton_id).toBeNull();
    expect(section.promoted).toBe(false);
    expect(section.attention_targets).toEqual([]);
    expect(section.candidate_portfolio).toEqual([]);
    expect(section.work_items).toEqual([]);
    expect(section.counts).toEqual({
      rows_scanned: 0,
      superseded_batons: 0,
      attention_targets: 0,
      candidates: 0,
      candidates_with_work_item: 0,
      work_items: 0,
      prose_fields_omitted: 0,
    });
    expect(section.privacy.raw_reflections_included).toBe(false);
    expect(section.privacy.private_text_included).toBe(false);
  });
});
