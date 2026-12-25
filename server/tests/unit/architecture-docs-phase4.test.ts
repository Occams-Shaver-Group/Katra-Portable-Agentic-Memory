/**
 * F4.12 — Phase 4 architecture documentation matches the code.
 *
 * `docs/ARCHITECTURE.md` used to describe the pre-refactor layout (no
 * `kernel/`, no `composition/`, no `services/mission-cognition/`) and said
 * nothing about the Phase 4 cohesion loops. This suite pins the documentation
 * to the code: the named blocks, symbols and collections must be present, the
 * stale flag wording must stay gone, and every tool-count mention must keep
 * the exact shapes the MCP surface docs test sweeps.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const ARCHITECTURE = readFileSync(new URL('../../../docs/ARCHITECTURE.md', import.meta.url), 'utf8');
const PIPELINES = readFileSync(new URL('../../../docs/Data-Processing-Pipelines.md', import.meta.url), 'utf8');

describe('ARCHITECTURE.md — Phase 4 blocks and loops', () => {
  it('names the current blocks and Phase 4 symbols', () => {
    const required = [
      'services/mission-cognition',
      'kernel/',
      'composition/',
      'COGNITIVE_CONTROL_ENABLED',
      'mission_events',
      'trigger.fired',
      'salience_inputs',
      'runCognitionSchedulerPass',
      'consolidation-output-bus',
      'kernel/authority',
      'adoptLegacyMissionForCaller',
    ];
    for (const token of required) {
      expect(ARCHITECTURE, `ARCHITECTURE.md must mention ${token}`).toContain(token);
    }
  });

  it('documents the always-on cognitive plane and the opt-in flags', () => {
    expect(ARCHITECTURE).toContain('### Cognition — cohesion and the always-on cognitive plane (Phase 4)');
    expect(ARCHITECTURE).toContain('COGNITIVE_SCHEDULER_MODE');
    expect(ARCHITECTURE).toContain('COGNITIVE_ACTIVATION_KILL_SWITCH');
    expect(ARCHITECTURE).toContain('FOCUSED_IMAGINATION');
    expect(ARCHITECTURE).toContain('CREATIVE_BATON_PROMOTION');
    expect(ARCHITECTURE).toContain('COGNITIVE_TEAM_ALLOCATION');
    expect(ARCHITECTURE).toContain('runImaginationCycle');
    expect(ARCHITECTURE).toContain('runImaginationEngine');
  });

  it('describes the scheduler pass and the mission event consumer', () => {
    expect(ARCHITECTURE).toContain('scheduler-runner');
    expect(ARCHITECTURE).toContain('mission-event-consumer');
    expect(ARCHITECTURE).toContain('drainMissionEvents');
    expect(ARCHITECTURE).toContain('AutonomousExecutive.requestTick()');
    expect(ARCHITECTURE).toContain('sweepMissionTriggers');
    expect(ARCHITECTURE).toContain('schedulerMode()');
  });

  it('lists the cognitive control plane and feature-owned collections', () => {
    const collections = [
      'mission_states',
      'mission_state_versions',
      'state_deltas',
      'epistemic_entries',
      'cognitive_batons',
      'mission_events',
      'trigger_sweeps',
      'cognitive_work_items',
      'scheduler_decisions',
      'salience_traces',
      'salience_inputs',
      'idea_seeds',
      'idea_archive_cells',
      'imagination_cycle_states',
      'imagination_cycles',
      'creative_batons',
    ];
    for (const collection of collections) {
      expect(ARCHITECTURE, `ARCHITECTURE.md must list ${collection}`).toContain(`\`${collection}\``);
    }
  });

  it('no longer carries the stale production default wording', () => {
    expect(ARCHITECTURE).not.toContain('production default off');
  });
});

describe('tool-count mentions — the swept shapes stay exact', () => {
  it('ARCHITECTURE.md has exactly the four expected shapes, all stating 110', () => {
    const shapes: Array<{ label: string; pattern: RegExp; expected: number }> = [
      { label: '**N registered tools**', pattern: /\*\*(\d+) registered tools\*\*/g, expected: 2 },
      { label: '### MCP Tools (N,', pattern: /MCP Tools \((\d+),/g, expected: 1 },
      { label: '(N tools,', pattern: /\((\d+) tools,/g, expected: 1 },
      { label: '(N tools)', pattern: /\((\d+) tools\)/g, expected: 1 },
    ];
    for (const shape of shapes) {
      const stated = [...ARCHITECTURE.matchAll(shape.pattern)].map((match) => Number(match[1]));
      expect(stated, `${shape.label} mentions`).toHaveLength(shape.expected);
      for (const value of stated) expect(value, shape.label).toBe(110);
    }
    expect(ARCHITECTURE.match(/### MCP Tools \(110,/g) ?? []).toHaveLength(1);
  });

  it('Data-Processing-Pipelines.md states the measured MCP tool count exactly once', () => {
    const stated = [...PIPELINES.matchAll(/(\d+) MCP tools/g)].map((match) => Number(match[1]));
    expect(stated).toHaveLength(1);
    expect(stated[0]).toBe(110);
  });
});

describe('Data-Processing-Pipelines.md — Phase 4 attention gate', () => {
  it('documents salience scoring, persistence and the processing directive', () => {
    expect(PIPELINES).toContain('salience_inputs');
    expect(PIPELINES).toContain('attention gate');
    expect(PIPELINES).toContain('ProcessingDirective');
    expect(PIPELINES).toContain('shouldUseFullExtraction');
    expect(PIPELINES).toContain('caution');
    expect(PIPELINES).toContain('SalienceService');
  });
});
