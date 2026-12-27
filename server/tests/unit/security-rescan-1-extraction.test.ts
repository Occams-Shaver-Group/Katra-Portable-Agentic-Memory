import { describe, it, expect } from 'vitest';
import { extraction_service } from '../../src/services/processing/extraction-service.js';

describe('security rescan — extraction never persists credential material', () => {
  it('does not emit partial or masked credentials as semantic facts', () => {
    const secretA = 'sk-abcdefghijklmnop1234';
    const secretB = 'ghp_abcdefghijklmnopqrst';
    const secretC = 'super_secret_value_9876';
    const text = [
      `Deploy notes: api_key=${secretA} and token=${secretB}`,
      `Also client_secret=${secretC}`,
      'See https://example.com/docs for setup details.',
    ].join('\n');

    const result = (extraction_service as any).extractSimpleFacts(text, {
      session_id: 'sess-1',
      user_id: 'user-a',
      timestamp: new Date(),
    });

    const serialized = JSON.stringify(result.semantic_facts);
    expect(result.semantic_facts.some((f: any) => f.fact_type === 'credential')).toBe(false);
    for (const forbidden of [secretA, secretB, secretC, 'sk-a', '1234', 'ghp_', '****']) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(result.semantic_facts.length).toBeGreaterThan(0);
  });

  it('fully redacts credential values in the fallback extraction path too', () => {
    const secret = 'sk-abcdefghijklmnop1234';
    const text = `Deploy notes that are long enough for fallback extraction: api_key=${secret}`;
    const result = (extraction_service as any).createFallbackExtraction(text, {
      session_id: 'sess-1',
      user_id: 'user-a',
      timestamp: new Date(),
    }, Date.now());

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(secret.slice(0, 4));
    expect(serialized).toContain('[REDACTED]');
  });
});
