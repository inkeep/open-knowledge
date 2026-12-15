import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DestinationStream } from 'pino';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CustodyStore } from './custody-store.ts';
import { createDaemonLogger } from './logger.ts';
import { NoticeRecorder } from './notices.ts';

function capture(): { chunks: string[]; stream: DestinationStream } {
  const chunks: string[] = [];
  return {
    chunks,
    stream: {
      write: (s: string): void => {
        chunks.push(s);
      },
    },
  };
}

describe('NoticeRecorder', () => {
  let dir: string;
  let custody: CustodyStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-daemon-notices-'));
    custody = CustodyStore.open(join(dir, 'custody.db'));
  });

  afterEach(() => {
    custody.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('records to durable custody AND emits a structured log carrying actor, doc and reason', () => {
    const sink = capture();
    const recorder = new NoticeRecorder(
      custody,
      createDaemonLogger('notice-test', { level: 'info', destination: sink.stream }),
    );

    recorder.record({
      workspaceId: 'ws-1',
      actor: 'file-system',
      doc: 'notes',
      reason: 'create-collision-suffixed',
      detail: 'notes.md renamed to notes (local).md',
    });

    const stored = custody.readNotices('ws-1');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      actor: 'file-system',
      doc: 'notes',
      reason: 'create-collision-suffixed',
      detail: 'notes.md renamed to notes (local).md',
    });

    expect(sink.chunks).toHaveLength(1);
    const logged = JSON.parse(sink.chunks[0]) as Record<string, unknown>;
    expect(logged).toMatchObject({
      actor: 'file-system',
      doc: 'notes',
      reason: 'create-collision-suffixed',
      msg: 'notice',
    });
  });

  test('is informational only: recording returns nothing and notices accumulate without gating', () => {
    const recorder = new NoticeRecorder(
      custody,
      createDaemonLogger('notice-test', { level: 'silent' }),
    );

    const result = recorder.record({ workspaceId: 'ws-1', actor: 'ok-daemon', reason: 'first' });
    recorder.record({ workspaceId: 'ws-1', actor: 'ok-daemon', reason: 'second' });

    expect(result).toBeUndefined();
    expect(custody.readNotices('ws-1').map((n) => n.reason)).toEqual(['first', 'second']);
  });
});
