import type { ControlConnection } from '@inkeep/openknowledge-core/server';
import { expect, test } from 'vitest';
import { controlledClock } from '../testing/controlled-clock.test-helper.ts';
import { type CallWay, createHolds } from './holds.ts';
import type { OwnEndReason } from './host-lifecycle-state.ts';

const WAYS: readonly CallWay[] = ['gateway', 'token', 'command', 'window'];

test('a process whose install is replaced while another stop prepares takes no new call, and ends once that stop is refused', () => {
  const { clock } = controlledClock();
  let otherStopPreparing = false;
  const ends: OwnEndReason[] = [];
  const holds = createHolds({
    idleEnd: {
      clock,
      waitMs: 60_000,
      endable: () => !otherStopPreparing,
      end: (reason) => ends.push(reason),
      record: () => {},
    },
  });
  holds.serving(60_000);
  for (const way of WAYS) expect(holds.admitCall(way)).toBeTypeOf('function');

  otherStopPreparing = true;
  holds.replaced();

  expect(ends).toEqual([]);
  for (const way of WAYS) expect(holds.admitCall(way)).toBe('ending');

  otherStopPreparing = false;
  holds.checkEnd();

  expect(ends).toEqual(['bundle-replaced']);
});

test('folder sync is wanted while the app, the icon or a sync hold is held, and turns off when the last one lets go', () => {
  const edges: boolean[] = [];
  const holds = createHolds({ onFolderSync: (wanted) => edges.push(wanted) });
  const sync = holds.take('sync');
  const app = holds.take('app');
  expect(edges).toEqual([true]);
  sync();
  expect(edges).toEqual([true]);
  app();
  expect(edges).toEqual([true, false]);
  holds.take('call');
  expect(edges).toEqual([true, false]);
});

test('a sync hold does not keep a process whose install was replaced running', async () => {
  const { clock } = controlledClock();
  const ends: OwnEndReason[] = [];
  const holds = createHolds({
    idleEnd: {
      clock,
      waitMs: 60_000,
      endable: () => true,
      end: (r) => ends.push(r),
      record: () => {},
    },
  });
  holds.serving(60_000);
  holds.take('sync');
  expect(holds.keepingRunning()).toEqual([{ kind: 'sync', count: 1 }]);
  holds.replaced();
  expect(holds.keepingRunning()).toEqual([]);
  await holds.workFinished();
  expect(ends).toEqual(['bundle-replaced']);
});

test('a command connection holds folder sync on once, and its hold ends with the connection', () => {
  const edges: boolean[] = [];
  const holds = createHolds({ onFolderSync: (wanted) => edges.push(wanted) });
  const command = { id: 3, client: 'cli' } as ControlConnection;
  let ended = 0;
  holds.holdSyncFor(command, () => {
    ended += 1;
  });
  holds.holdSyncFor(command);
  expect(holds.report()).toEqual([{ kind: 'sync', count: 1 }]);
  expect(edges).toEqual([true]);
  expect(ended).toBe(0);
  holds.connectionClosed(command);
  expect(holds.report()).toEqual([]);
  expect(edges).toEqual([true, false]);
  expect(ended).toBe(1);
});

test('calls, uploads and folder edits count as work, and an open app, menu bar or folder sync does not', () => {
  const holds = createHolds();
  for (const kind of ['app', 'icon', 'sync', 'call', 'upload', 'folder-edit'] as const)
    holds.take(kind);
  expect(holds.working()).toEqual([
    { kind: 'call', count: 1 },
    { kind: 'upload', count: 1 },
    { kind: 'folder-edit', count: 1 },
  ]);
});
