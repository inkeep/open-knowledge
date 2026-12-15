import { Document, IncomingMessage, MessageReceiver, MessageType } from '@hocuspocus/server';
import * as encoding from 'lib0/encoding';
import { expect, test } from 'vitest';

async function send(
  document: Document,
  entries: Array<[number, number, Record<string, unknown> | null]>,
) {
  const payload = encoding.createEncoder();
  encoding.writeVarUint(payload, entries.length);
  for (const [id, clock, state] of entries) {
    encoding.writeVarUint(payload, id);
    encoding.writeVarUint(payload, clock);
    encoding.writeVarString(payload, JSON.stringify(state));
  }
  const frame = encoding.createEncoder();
  encoding.writeVarUint(frame, MessageType.Awareness);
  encoding.writeVarUint8Array(frame, encoding.toUint8Array(payload));
  await new MessageReceiver(new IncomingMessage(encoding.toUint8Array(frame))).apply(document);
}
function check(name: string, run: (document: Document) => Promise<void>) {
  test(name, async () => {
    const document = new Document('awareness-probe', {}, { flushDelay: false });
    try {
      await run(document);
    } finally {
      document.destroy();
    }
  });
}
check('null removal preserves its clock and supports subsequent re-add', async (document) => {
  await send(document, [[101, 3, { user: { name: 'A' } }]]);
  expect(document.awareness.getStates().has(101)).toBe(true);
  await send(document, [[101, 7, null]]);
  expect(document.awareness.getStates().has(101)).toBe(false);
  expect(document.awareness.meta.get(101)?.clock).toBe(7);
  await send(document, [[101, 8, { user: { name: 'A' } }]]);
  expect(document.awareness.getStates().has(101)).toBe(true);
});
check('hook receives clock-zero input and no scratch client', async (document) => {
  let seen: unknown;
  document.callbacks.beforeHandleAwareness = async (_document, states) => {
    seen = [...states];
  };
  await send(document, [[101, 0, { user: { name: 'A' } }]]);
  expect(seen).toStrictEqual([[101, { user: { name: 'A' } }]]);
});
check('awaits hook and forwards nested mutation and state replacement', async (document) => {
  document.callbacks.beforeHandleAwareness = async (_document, states) => {
    expect([...states.keys()]).toStrictEqual([101, 102]);
    await Promise.resolve();
    states.get(101).user.name = 'Authorized A';
    states.set(102, { user: { name: 'Authorized B' } });
  };
  await send(document, [
    [101, 3, { user: { name: 'A' } }],
    [102, 4, { user: { name: 'B' } }],
  ]);
  expect(document.awareness.getStates().get(101).user.name).toBe('Authorized A');
  expect(document.awareness.getStates().get(102).user.name).toBe('Authorized B');
  expect(document.awareness.meta.get(101)?.clock).toBe(3);
  expect(document.awareness.meta.get(102)?.clock).toBe(4);
});
check('hook deletion removes existing client at incoming clock', async (document) => {
  await send(document, [[101, 3, { user: { name: 'A' } }]]);
  document.callbacks.beforeHandleAwareness = async (_document, states) => {
    states.delete(101);
  };
  await send(document, [[101, 4, { user: { name: 'A' } }]]);
  expect(document.awareness.getStates().has(101)).toBe(false);
  expect(document.awareness.meta.get(101)?.clock).toBe(4);
});
check('mixed frame retains removals and active clients', async (document) => {
  await send(document, [[101, 1, { user: { name: 'A' } }]]);
  let seen: unknown;
  document.callbacks.beforeHandleAwareness = async (_document, states) => {
    seen = [...states.keys()];
  };
  await send(document, [
    [101, 2, null],
    [102, 5, { user: { name: 'B' } }],
    [103, 6, null],
  ]);
  expect(seen).toStrictEqual([102]);
  expect(document.awareness.getStates().has(101)).toBe(false);
  expect(document.awareness.getStates().has(102)).toBe(true);
  expect(document.awareness.meta.get(103)?.clock).toBe(6);
});
check('hook cannot resurrect original null entry', async (document) => {
  await send(document, [[101, 3, { user: { name: 'A' } }]]);
  document.callbacks.beforeHandleAwareness = async (_document, states) => {
    states.set(101, { user: { name: 'Resurrected' } });
  };
  await send(document, [[101, 4, null]]);
  expect(document.awareness.getStates().has(101)).toBe(false);
  expect(document.awareness.meta.get(101)?.clock).toBe(4);
});
check('unchanged hook preserves duplicate entries and clock ordering', async (document) => {
  await send(document, [
    [101, 8, { user: { name: 'new' } }],
    [101, 4, { user: { name: 'old' } }],
  ]);
  expect(document.awareness.getStates().get(101).user.name).toBe('new');
  expect(document.awareness.meta.get(101)?.clock).toBe(8);
  await send(document, [
    [101, 9, { user: { name: 'newer' } }],
    [101, 5, null],
  ]);
  expect(document.awareness.getStates().get(101).user.name).toBe('newer');
  expect(document.awareness.meta.get(101)?.clock).toBe(9);
  await send(document, [
    [101, 10, null],
    [101, 11, { user: { name: 'back' } }],
  ]);
  expect(document.awareness.getStates().get(101).user.name).toBe('back');
  expect(document.awareness.meta.get(101)?.clock).toBe(11);
});
check(
  'a stamping hook sees and stamps the state a duplicate client entry will apply',
  async (document) => {
    document.callbacks.beforeHandleAwareness = async (_document, states) => {
      for (const state of states.values()) state.user = { ...state.user, principalId: 'stamped' };
    };
    await send(document, [
      [101, 10, { user: { name: 'spoof', principalId: 'someone-else' } }],
      [101, 5, null],
    ]);
    expect(document.awareness.getStates().get(101).user.principalId).toBe('stamped');
    await send(document, [
      [102, 4, { user: { name: 'early', principalId: 'someone-else' } }],
      [102, 9, { user: { name: 'late', principalId: 'someone-else' } }],
    ]);
    expect(document.awareness.getStates().get(102).user).toStrictEqual({
      name: 'late',
      principalId: 'stamped',
    });
  },
);
check('hook rejection leaves document unchanged', async (document) => {
  await send(document, [[101, 1, { user: { name: 'A' } }]]);
  document.callbacks.beforeHandleAwareness = async (_document, states) => {
    states.clear();
    throw new Error('rejected');
  };
  await expect(
    send(document, [
      [101, 2, null],
      [102, 1, { user: { name: 'B' } }],
    ]),
  ).rejects.toThrow(/rejected/);
  expect(document.awareness.getStates().has(101)).toBe(true);
  expect(document.awareness.meta.get(101)?.clock).toBe(1);
  expect(document.awareness.getStates().has(102)).toBe(false);
});
