import type { DestinationStream } from 'pino';
import { describe, expect, test } from 'vitest';
import { createDaemonLogger, getDaemonLogger } from './logger.ts';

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

describe('daemon logger', () => {
  test('emits one structured JSON record carrying the passed fields', () => {
    const sink = capture();
    const log = createDaemonLogger('test-notices', { level: 'info', destination: sink.stream });

    log.info({ actor: 'file-system', doc: 'notes', reason: 'create-collision-suffixed' }, 'notice');

    expect(sink.chunks).toHaveLength(1);
    const record = JSON.parse(sink.chunks[0]) as Record<string, unknown>;
    expect(record).toMatchObject({
      name: 'test-notices',
      actor: 'file-system',
      doc: 'notes',
      reason: 'create-collision-suffixed',
      msg: 'notice',
    });
  });

  test('a silent level suppresses all output', () => {
    const sink = capture();
    const log = createDaemonLogger('quiet', { level: 'silent', destination: sink.stream });

    log.info({ actor: 'x', reason: 'y' }, 'notice');
    log.error({ actor: 'x', reason: 'y' }, 'boom');

    expect(sink.chunks).toHaveLength(0);
  });

  test('getDaemonLogger returns a cached instance per name', () => {
    expect(getDaemonLogger('shared-logger')).toBe(getDaemonLogger('shared-logger'));
  });
});
