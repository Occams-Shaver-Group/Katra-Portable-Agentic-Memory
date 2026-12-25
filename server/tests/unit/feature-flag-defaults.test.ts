/**
 * F0.4 — feature-flag defaults baseline.
 *
 * Freezes the CURRENT default state of the cognitive feature flags so later
 * refactor phases cannot silently flip them. These defaults are the baseline;
 * Phase 4 deliberately flipped the cognitive-control plane default to `write`
 * (the owner's Phase-4 decision: the plane is always on) and updated this
 * snapshot with it.
 *
 * Every test is hermetic: the relevant process.env keys are saved before and
 * restored after each test, and the scheduler's runtime override is reset.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cognitiveControlMode } from '../../src/services/mission-cognition/index.js';
import {
  schedulerMode,
  resetRuntimeSchedulerMode,
} from '../../src/services/mission-cognition/scheduler-mode.js';
import { focusedImaginationEnabled } from '../../src/services/processing/focused-consolidation-service.js';
import { creativeBatonPromotionEnabled } from '../../src/services/processing/creative-baton-compiler.js';
import { cognitiveTeamAllocationEnabled } from '../../src/services/processing/cognitive-mode-service.js';

const FLAG_KEYS = [
  'COGNITIVE_CONTROL_ENABLED',
  'COGNITIVE_SCHEDULER_MODE',
  'COGNITIVE_ACTIVATION_KILL_SWITCH',
  'FOCUSED_IMAGINATION',
  'CREATIVE_BATON_PROMOTION',
  'COGNITIVE_TEAM_ALLOCATION',
] as const;

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const key of FLAG_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetRuntimeSchedulerMode();
});

afterEach(() => {
  for (const key of FLAG_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetRuntimeSchedulerMode();
});

describe('feature-flag defaults baseline (F0.4)', () => {
  it('snapshots every flag default with all flags unset', () => {
    expect({
      cognitiveControlMode: cognitiveControlMode(),
      schedulerMode: schedulerMode(),
      focusedImaginationEnabled: focusedImaginationEnabled(),
      creativeBatonPromotionEnabled: creativeBatonPromotionEnabled(),
      cognitiveTeamAllocationEnabled: cognitiveTeamAllocationEnabled(),
    }).toEqual({
      cognitiveControlMode: 'write',
      schedulerMode: 'off',
      focusedImaginationEnabled: false,
      creativeBatonPromotionEnabled: false,
      cognitiveTeamAllocationEnabled: false,
    });
  });

  describe('cognitiveControlMode', () => {
    it('defaults to write when COGNITIVE_CONTROL_ENABLED is unset', () => {
      expect(cognitiveControlMode()).toBe('write');
    });

    it('fails closed to off on unknown values', () => {
      for (const value of ['', 'on', 'enabled', 'true', 'shadow', 'OFF']) {
        process.env.COGNITIVE_CONTROL_ENABLED = value;
        expect(cognitiveControlMode()).toBe('off');
      }
    });

    it('still parses the two supported non-off modes', () => {
      process.env.COGNITIVE_CONTROL_ENABLED = 'read';
      expect(cognitiveControlMode()).toBe('read');
      process.env.COGNITIVE_CONTROL_ENABLED = 'write';
      expect(cognitiveControlMode()).toBe('write');
    });
  });

  describe('schedulerMode', () => {
    it('defaults to off when COGNITIVE_SCHEDULER_MODE is unset', () => {
      expect(schedulerMode()).toBe('off');
    });

    it('fails closed to off on unknown and unimplemented values', () => {
      for (const value of ['', 'on', 'enabled', 'allocate_gated']) {
        process.env.COGNITIVE_SCHEDULER_MODE = value;
        expect(schedulerMode()).toBe('off');
      }
    });
  });

  describe('focusedImaginationEnabled', () => {
    it('defaults to false when FOCUSED_IMAGINATION is unset', () => {
      expect(focusedImaginationEnabled()).toBe(false);
    });

    it('stays false for empty or non-truthy values', () => {
      for (const value of ['', '0', 'off', 'no', 'anything']) {
        process.env.FOCUSED_IMAGINATION = value;
        expect(focusedImaginationEnabled()).toBe(false);
      }
    });
  });

  describe('creativeBatonPromotionEnabled', () => {
    it('defaults to false when CREATIVE_BATON_PROMOTION is unset', () => {
      expect(creativeBatonPromotionEnabled()).toBe(false);
    });

    it('stays false for empty or non-truthy values', () => {
      for (const value of ['', '0', 'off', 'no', 'anything']) {
        process.env.CREATIVE_BATON_PROMOTION = value;
        expect(creativeBatonPromotionEnabled()).toBe(false);
      }
    });
  });

  describe('cognitiveTeamAllocationEnabled', () => {
    it('defaults to false when COGNITIVE_TEAM_ALLOCATION is unset', () => {
      expect(cognitiveTeamAllocationEnabled()).toBe(false);
    });

    it('stays false for empty or non-truthy values', () => {
      for (const value of ['', '0', 'off', 'no', 'anything']) {
        process.env.COGNITIVE_TEAM_ALLOCATION = value;
        expect(cognitiveTeamAllocationEnabled()).toBe(false);
      }
    });
  });
});
