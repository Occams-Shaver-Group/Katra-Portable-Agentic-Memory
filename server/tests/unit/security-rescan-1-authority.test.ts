import { describe, it, expect } from 'vitest';
import {
  UNKNOWN_SCOPE,
  SCOPE_MATRIX,
  gateAction,
  inferAuthority,
  matchScope,
} from '../../src/kernel/authority/index.js';

describe('security rescan — authority scope matching is not substring allow-listing', () => {
  it('does not classify a hyphenated slug mentioning katra as autonomous', () => {
    const scope = matchScope('katra-website-redesign');
    expect(scope).toBe(UNKNOWN_SCOPE);
    expect(scope.autonomy).toBe('gated');
    const decision = gateAction('katra-website-redesign');
    expect(decision.canExecute).toBe(false);
    expect(decision.requiresApproval).toBe(true);
    expect(decision.source).toBe('default');
  });

  it('does not classify a subject merely mentioning a generic token as autonomous', () => {
    for (const subject of [
      'reflection on my thesis',
      'embedding a video in my landing page',
      'salience of the new pricing page',
      'my katra website redesign',
      'katra-website-redesign',
      'katrate feature request',
    ]) {
      const decision = inferAuthority(subject);
      expect(decision.scope, subject).toBe('Unknown');
      expect(decision.canExecute, subject).toBe(false);
    }
  });

  it('does not let a thread mentioning a generic token escalate an unrelated subject', () => {
    const decision = inferAuthority('my thesis outline', 'reflection and katra notes');
    expect(decision.scope).toBe('Unknown');
    expect(decision.canExecute).toBe(false);
  });

  it('still classifies genuinely Katra-specific subjects as Self-Evolution', () => {
    for (const subject of [
      'katra memory consolidation',
      'fix memory-manager proposition merge',
      'refactor background-processor lease',
      'bridge code empty-result filter',
      'neural-link heartbeat',
    ]) {
      const decision = gateAction(subject);
      expect(decision.scope, subject).toBe('Self-Evolution');
      expect(decision.autonomy, subject).toBe('autonomous');
    }
  });

  it('preserves the other scopes and the deny-by-default table order', () => {
    expect(gateAction('github.com/Occams-Shaver-Group/blasted').scope).toBe('User Projects');
    expect(gateAction('nginx reverse proxy config').scope).toBe('System Config');
    expect(gateAction('some unknown project').scope).toBe('Unknown');
    expect(SCOPE_MATRIX.find(r => r.autonomy === 'autonomous')?.name).toBe('Self-Evolution');
  });
});
