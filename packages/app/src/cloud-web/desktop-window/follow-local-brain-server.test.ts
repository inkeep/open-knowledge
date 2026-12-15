import { afterEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { followLocalBrainServer, type ReopenPauses } from './follow-local-brain-server';

const NOTHING_LISTENS = 'http://127.0.0.1:1';
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

test('an address named again that still refuses is asked about again after a pause that doubles up to 30 seconds', async () => {
  const session = new CollaborationSession(
    'ws://127.0.0.1:1/collab',
    new CollaborationLifecycle(),
    { websocket: { WebSocketPolyfill: WebSocket } },
  );
  const pool = new ProviderPool(3, 'ws://127.0.0.1:1/collab', { session });
  cleanups.push(() => {
    pool.dispose();
    session.dispose();
  });
  const pauses: number[] = [];
  let paused: (() => void) | undefined;
  const recordedPauses: ReopenPauses = {
    setTimeout: (run, ms) => {
      pauses.push(ms);
      paused = run;
      const handle = globalThis.setTimeout(() => {}, 0);
      globalThis.clearTimeout(handle);
      return handle;
    },
    clearTimeout: () => {},
  };
  let opens = 0;
  cleanups.push(
    followLocalBrainServer(
      session,
      pool,
      {
        server: NOTHING_LISTENS,
        reopen: async () => {
          opens += 1;
          return { kind: 'ready', origin: NOTHING_LISTENS };
        },
        holdRequests: () => () => {},
        readAgain: () => {},
        moveTo: () => {
          throw new Error('the same address must not move the window');
        },
        fail: () => {
          throw new Error('a ready answer must not fail the window');
        },
      },
      recordedPauses,
    ),
  );

  pool.open('paced');
  pool.setActive('paced');
  const expected = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
  for (const [asked, pause] of expected.entries()) {
    await vi.waitFor(() => expect(pauses).toEqual(expected.slice(0, asked + 1)), {
      timeout: 5_000,
    });
    expect(opens).toBe(asked + 1);
    expect(pause).toBe(pauses[asked]);
    if (asked < expected.length - 1) paused?.();
  }
});
