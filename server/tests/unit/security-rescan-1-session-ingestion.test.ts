import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_SESSION_FILE_BYTES,
  MAX_SESSION_MESSAGES,
  MAX_TRACKED_SESSIONS,
  capIngestedSessions,
  getSessionIngestionService,
} from '../../src/services/processing/session-ingestion-service.js';

let dir: string;

afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function writeTemp(name: string, content: string | Buffer): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'katra-session-ingest-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

describe('security rescan — session ingestion is bounded', () => {
  it('caps the number of messages parsed from one session file', async () => {
    const lines = [
      JSON.stringify({ type: 'session', id: 'sess-1' }),
      ...Array.from({ length: MAX_SESSION_MESSAGES + 50 }, (_, i) =>
        JSON.stringify({
          type: 'message',
          timestamp: '2026-01-01T00:00:00Z',
          message: { role: 'user', content: `message ${i}` },
        }),
      ),
    ];
    const file = writeTemp('big-messages.jsonl', lines.join('\n'));
    const svc = getSessionIngestionService();
    const messages = await (svc as any).parseSessionFile(file);
    expect(messages).toHaveLength(MAX_SESSION_MESSAGES);
    expect(messages[0].message).toBe('message 0');
  });

  it('refuses to parse a session file above the byte limit', async () => {
    const file = writeTemp(
      'oversized.jsonl',
      Buffer.alloc(MAX_SESSION_FILE_BYTES + 1024, 0x61),
    );
    const svc = getSessionIngestionService();
    const messages = await (svc as any).parseSessionFile(file);
    expect(messages).toEqual([]);
  });

  it('caps the persisted ingestedSessions list to the most recent entries', () => {
    const input = Array.from({ length: MAX_TRACKED_SESSIONS + 7 }, (_, i) => `s-${i}`);
    const capped = capIngestedSessions(input);
    expect(capped).toHaveLength(MAX_TRACKED_SESSIONS);
    expect(capped[0]).toBe('s-7');
    expect(capped[capped.length - 1]).toBe(`s-${MAX_TRACKED_SESSIONS + 6}`);
  });
});
