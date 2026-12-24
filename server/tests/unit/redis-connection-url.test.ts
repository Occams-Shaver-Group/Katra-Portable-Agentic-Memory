/**
 * Unit tests: Redis URL normalization (F0.1 / K29)
 *
 * A credential-less REDIS_URL (e.g. redis://redis:6379) must normalize to a
 * working credentialed URL when REDIS_PASSWORD is set, matching the password
 * that docker-compose requires for the Redis service.
 */
import { describe, it, expect } from 'vitest';
import { normalize_redis_url } from '../../src/database/redis-connection.js';

describe('normalize_redis_url', () => {
  it('returns undefined when rawUrl is unset', () => {
    expect(normalize_redis_url(undefined, 'secret')).toBeUndefined();
    expect(normalize_redis_url('', 'secret')).toBeUndefined();
    expect(normalize_redis_url()).toBeUndefined();
  });

  it('injects the password into a credential-less redis:// URL', () => {
    const result = normalize_redis_url('redis://redis:6379', 'secret');
    expect(result).toBe('redis://:secret@redis:6379');

    const parsed = new URL(result!);
    expect(parsed.protocol).toBe('redis:');
    expect(parsed.hostname).toBe('redis');
    expect(parsed.port).toBe('6379');
    expect(parsed.password).toBe('secret');
  });

  it('preserves the rediss:// scheme when injecting the password', () => {
    const result = normalize_redis_url('rediss://redis.example.com:6380', 'secret');
    expect(result).toBe('rediss://:secret@redis.example.com:6380');

    const parsed = new URL(result!);
    expect(parsed.protocol).toBe('rediss:');
    expect(parsed.hostname).toBe('redis.example.com');
    expect(parsed.port).toBe('6380');
    expect(parsed.password).toBe('secret');
  });

  it('URL-encodes special characters and round-trips through new URL()', () => {
    const password = 'p@ss:word/x';
    const result = normalize_redis_url('redis://redis:6379', password)!;
    expect(result).toBe('redis://:p%40ss%3Aword%2Fx@redis:6379');
    expect(result).not.toContain(password);

    const parsed = new URL(result);
    expect(decodeURIComponent(parsed.password)).toBe(password);
    expect(parsed.hostname).toBe('redis');
    expect(parsed.port).toBe('6379');
  });

  it('leaves an existing credentialed URL unchanged', () => {
    const url = 'redis://user:existing@host:6379';
    expect(normalize_redis_url(url, 'other-secret')).toBe(url);
    expect(normalize_redis_url('redis://:existing@host:6379', 'other-secret')).toBe(
      'redis://:existing@host:6379'
    );
    expect(normalize_redis_url('rediss://user:existing@host:6379', 'other-secret')).toBe(
      'rediss://user:existing@host:6379'
    );
  });

  it('leaves a credential-less URL unchanged when no password is available', () => {
    expect(normalize_redis_url('redis://redis:6379')).toBe('redis://redis:6379');
    expect(normalize_redis_url('redis://redis:6379', '')).toBe('redis://redis:6379');
    expect(normalize_redis_url('rediss://redis:6379')).toBe('rediss://redis:6379');
  });

  it('preserves path and query when injecting the password', () => {
    const result = normalize_redis_url('redis://redis:6379/2?foo=bar', 'secret');
    expect(result).toBe('redis://:secret@redis:6379/2?foo=bar');

    const parsed = new URL(result!);
    expect(parsed.pathname).toBe('/2');
    expect(parsed.search).toBe('?foo=bar');
    expect(parsed.password).toBe('secret');
  });

  it('preserves an existing username that has no password', () => {
    const result = normalize_redis_url('redis://myuser@redis:6379', 'p@ss');
    expect(result).toBe('redis://myuser:p%40ss@redis:6379');

    const parsed = new URL(result!);
    expect(parsed.username).toBe('myuser');
    expect(decodeURIComponent(parsed.password)).toBe('p@ss');
  });

  it('keeps the host:port branch behaviour', () => {
    expect(normalize_redis_url('redis:6379', 'secret')).toBe(
      'redis://default:secret@redis:6379'
    );
    expect(normalize_redis_url('redis:6379', 'p@ss:word/x')).toBe(
      'redis://default:p%40ss%3Aword%2Fx@redis:6379'
    );
    expect(normalize_redis_url('redis:6379')).toBe('redis://redis:6379');
  });
});
