/**
 * Security rescan regression tests — vault master key validation:
 *  - deriveScopeKek fails closed on malformed hex / wrong length / non-string
 *  - sealSecret/openSecret refuse to operate with an invalid master key
 */
import { describe, expect, it } from 'vitest';
import {
  deriveScopeKek,
  generateMasterKey,
  openSecret,
  sealSecret,
  validateMasterKey,
} from '../../src/kernel/vault/crypto.js';

const VALID_KEY = generateMasterKey();

function expectVaultError(fn: () => unknown): void {
  expect(fn).toThrow(expect.objectContaining({ message: expect.stringContaining('vault') }));
}

describe('vault crypto — master key format validation', () => {
  it.each([
    ['empty string', ''],
    ['odd-length short hex', 'a'.repeat(63)],
    ['short valid hex (32 hex chars = 16 bytes)', 'ab'.repeat(16)],
    ['too-long hex', 'a'.repeat(65)],
    ['non-hex characters', 'z'.repeat(64)],
    ['hex prefix + non-hex', '0x' + 'a'.repeat(62)],
    ['whitespace padded valid key', ` ${VALID_KEY} `],
  ])('deriveScopeKek rejects %s', (_label, key) => {
    expectVaultError(() => deriveScopeKek(key, 'user:alice'));
  });

  it('deriveScopeKek rejects non-string input', () => {
    expectVaultError(() => deriveScopeKek(undefined as unknown as string, 'user:alice'));
    expectVaultError(() => deriveScopeKek(null as unknown as string, 'user:alice'));
    expectVaultError(() => deriveScopeKek(123 as unknown as string, 'user:alice'));
  });

  it('sealSecret and openSecret refuse an invalid master key', () => {
    expect(validateMasterKey('not-a-key')).toBe(false);
    expectVaultError(() => sealSecret('secret', 'user:alice', 'not-a-key'));
    expectVaultError(() => sealSecret('secret', 'user:alice', 'ab'.repeat(16)));

    const env = sealSecret('secret', 'user:alice', VALID_KEY);
    expectVaultError(() => openSecret(env, 'user:alice', ''));
    expectVaultError(() => openSecret(env, 'user:alice', 'z'.repeat(64)));
  });

  it('accepts a valid 64-hex master key (case-insensitive) and derives 32 bytes', () => {
    expect(validateMasterKey(VALID_KEY)).toBe(true);
    const lower = deriveScopeKek(VALID_KEY.toLowerCase(), 'user:alice');
    const upper = deriveScopeKek(VALID_KEY.toUpperCase(), 'user:alice');
    expect(lower).toHaveLength(32);
    expect(upper).toEqual(lower);
    const env = sealSecret('secret', 'user:alice', VALID_KEY);
    expect(openSecret(env, 'user:alice', VALID_KEY)).toBe('secret');
  });
});
