/**
 * Unit tests: Memory access imports the kernel implementations (F3.1)
 *
 * Verifies the memory-access services resolve the vault denylist and the
 * ValenceTagger from the dependency-free kernel modules (single module
 * instance), and that the legacy valence-tagger path is a thin shim over the
 * kernel implementation.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

import * as legacyValenceTagger from '../../src/services/processing/valence-tagger.js';
import * as kernelValenceTagger from '../../src/kernel/affect/valence-tagger.js';
import { assertVaultCollectionAllowed } from '../../src/kernel/vault/denylist.js';

function readSource(relativePath: string): string {
  return readFileSync(new URL(`../../src/${relativePath}`, import.meta.url), 'utf8');
}

describe('memory access kernel imports — source boundaries', () => {
  const denylistConsumers = [
    'services/memory/episodic-event-manager.ts',
    'services/memory/memory-synthesis-service.ts',
    'services/memory/prospective-memory-service.ts',
  ];

  for (const file of denylistConsumers) {
    it(`${file} imports the kernel denylist, not the legacy path`, () => {
      const src = readSource(file);
      expect(src).toContain("from '../../kernel/vault/denylist.js'");
      expect(src).not.toContain("from '../vault/denylist.js'");
    });
  }

  it('episodic-event-manager imports ValenceTagger from the kernel', () => {
    const src = readSource('services/memory/episodic-event-manager.ts');
    expect(src).toContain("from '../../kernel/affect/valence-tagger.js'");
    expect(src).not.toContain("from '../processing/valence-tagger.js'");
  });

  it('kernel valence-tagger is dependency-free (no imports)', () => {
    const src = readSource('kernel/affect/valence-tagger.ts');
    expect(src).not.toMatch(/^\s*import\b/m);
  });

  it('legacy valence-tagger is a compatibility shim over the kernel', () => {
    const src = readSource('services/processing/valence-tagger.ts');
    expect(src).toContain("export * from '../../kernel/affect/valence-tagger.js'");
  });
});

describe('memory access kernel imports — identity and behaviour', () => {
  it('legacy ValenceTagger is the kernel class with a shared singleton', () => {
    expect(legacyValenceTagger.ValenceTagger).toBe(kernelValenceTagger.ValenceTagger);
    expect(legacyValenceTagger.ValenceTagger.get_instance()).toBe(
      kernelValenceTagger.ValenceTagger.get_instance(),
    );
  });

  it('tagging critical urgent crash yields negative valence, high arousal and decay resistance', () => {
    const tag = kernelValenceTagger.ValenceTagger.get_instance().tag('critical urgent crash');
    expect(tag.valence).toBe(-0.75);
    expect(tag.arousal).toBe(1);
    expect(tag.dominantEmotion).toBe('negative');
    expect(tag.caution).toBe(true);
    expect(tag.priority).toBe('high');
    expect(tag.decayResistant).toBe(true);

    expect(legacyValenceTagger.ValenceTagger.get_instance().tag('critical urgent crash')).toEqual(tag);
  });

  it('kernel denylist allows episodic events and blocks vault collections', () => {
    expect(() => assertVaultCollectionAllowed('episodic_events', 't')).not.toThrow();
    expect(() => assertVaultCollectionAllowed('secrets', 't')).toThrow(
      /denylisted collection 'secrets'/,
    );
  });
});
