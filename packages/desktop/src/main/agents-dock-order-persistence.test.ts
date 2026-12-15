import { describe, expect, test } from 'vitest';
import { localBrain } from './landing/references.test-helper';
import {
  type AppState,
  dockOwnerKey,
  emptyState,
  getTerminalDockState,
  parseAppState,
  saveAppStateToDir,
} from './state-store';
import { createDockMemories } from './terminal-dock-memory';
import {
  commitTerminalDockState,
  rememberAgentsOrder,
  resolveRestoredAgentsOrder,
} from './terminal-dock-persistence';

const BRAIN_A = dockOwnerKey({ kind: 'brain', brain: localBrain(1) });
const BRAIN_B = dockOwnerKey({ kind: 'brain', brain: localBrain(2) });

function relaunch(state: AppState): AppState {
  let written: string | null = null;
  const saved = saveAppStateToDir('/user-data', state, {
    existsSync: () => true,
    mkdirSync: () => undefined,
    writeFileSync: (_path, data) => {
      written = String(data);
    },
    renameSync: () => {},
    unlinkSync: () => {},
  });
  if (!saved || written === null) throw new Error('the state file was not written');
  const reloaded = parseAppState(JSON.parse(written));
  if (reloaded === null) throw new Error('the written state file did not parse');
  return reloaded;
}

function commitAgentsOrder(
  current: AppState,
  stateKey: string,
  agentsOrder: {
    order: string[];
    activeKey: string | null;
    split?: { first: string; second: string };
  },
): AppState {
  const outcome = commitTerminalDockState({
    current,
    stateKey,
    update: { agentsOrder },
    save: () => true,
  });
  expect(outcome.result).toEqual({ ok: true });
  return outcome.state;
}

describe('desktop persisted dock state: agents panel chat order', () => {
  test("a brain's open chats and active chat survive a relaunch of main", () => {
    const committed = commitAgentsOrder(emptyState(), BRAIN_A, {
      order: ['thread-b', 'thread-a', 'thread-c'],
      activeKey: 'thread-a',
    });

    const reloaded = relaunch(committed);

    expect(
      resolveRestoredAgentsOrder({
        inMemory: undefined,
        persisted: getTerminalDockState(reloaded, BRAIN_A),
      }),
    ).toEqual({ order: ['thread-b', 'thread-a', 'thread-c'], activeKey: 'thread-a' });
  });

  test('each brain keeps its own chat order', () => {
    let state = commitAgentsOrder(emptyState(), BRAIN_A, {
      order: ['thread-a'],
      activeKey: 'thread-a',
    });
    state = commitAgentsOrder(state, BRAIN_B, { order: ['thread-b'], activeKey: null });

    const reloaded = relaunch(state);

    expect(getTerminalDockState(reloaded, BRAIN_A).agentsOrder).toEqual({
      order: ['thread-a'],
      activeKey: 'thread-a',
    });
    expect(getTerminalDockState(reloaded, BRAIN_B).agentsOrder).toEqual({
      order: ['thread-b'],
      activeKey: null,
    });
  });

  test('closing every chat is saved as an empty order rather than keeping the old one', () => {
    let state = commitAgentsOrder(emptyState(), BRAIN_A, {
      order: ['thread-a'],
      activeKey: 'thread-a',
    });
    state = commitAgentsOrder(state, BRAIN_A, { order: [], activeKey: null });

    expect(getTerminalDockState(relaunch(state), BRAIN_A).agentsOrder).toEqual({
      order: [],
      activeKey: null,
    });
  });

  test('saving the chat order keeps the rest of the dock record', () => {
    const withLevels = commitTerminalDockState({
      current: emptyState(),
      stateKey: BRAIN_A,
      update: { agentPanelVisible: true, terminalVisible: true },
      save: () => true,
    }).state;

    const reloaded = relaunch(
      commitAgentsOrder(withLevels, BRAIN_A, { order: ['thread-a'], activeKey: 'thread-a' }),
    );

    const dock = getTerminalDockState(reloaded, BRAIN_A);
    expect(dock.agentPanelVisible).toBe(true);
    expect(dock.terminalVisible).toBe(true);
  });

  test('a saved record with malformed keys keeps only the string keys', () => {
    const reloaded = parseAppState({
      recentBrains: [],
      terminalDockStates: {
        [BRAIN_A]: { agentsOrder: { order: ['thread-a', 7, null], activeKey: 3 } },
      },
    });

    expect(getTerminalDockState(reloaded ?? emptyState(), BRAIN_A).agentsOrder).toEqual({
      order: ['thread-a'],
      activeKey: null,
    });
  });

  test('the two chats shown together survive a relaunch of main', () => {
    const committed = commitAgentsOrder(emptyState(), BRAIN_A, {
      order: ['thread-a', 'thread-b', 'thread-c'],
      activeKey: 'thread-c',
      split: { first: 'thread-a', second: 'thread-c' },
    });

    expect(getTerminalDockState(relaunch(committed), BRAIN_A).agentsOrder).toEqual({
      order: ['thread-a', 'thread-b', 'thread-c'],
      activeKey: 'thread-c',
      split: { first: 'thread-a', second: 'thread-c' },
    });
  });

  test('saving an order without two chats shown clears the saved pair', () => {
    let state = commitAgentsOrder(emptyState(), BRAIN_A, {
      order: ['thread-a', 'thread-b'],
      activeKey: 'thread-b',
      split: { first: 'thread-a', second: 'thread-b' },
    });
    state = commitAgentsOrder(state, BRAIN_A, {
      order: ['thread-a', 'thread-b'],
      activeKey: 'thread-b',
    });

    expect(getTerminalDockState(relaunch(state), BRAIN_A).agentsOrder).toEqual({
      order: ['thread-a', 'thread-b'],
      activeKey: 'thread-b',
    });
  });

  test.each([
    { case: 'the same chat twice', split: { first: 'thread-a', second: 'thread-a' } },
    { case: 'a chat that is not a key', split: { first: 'thread-a', second: 7 } },
    { case: 'an empty key', split: { first: '', second: 'thread-a' } },
    { case: 'a list', split: ['thread-a', 'thread-b'] },
  ])('a saved pair naming $case is dropped and the chat order kept', ({ split }) => {
    const reloaded = parseAppState({
      recentBrains: [],
      terminalDockStates: {
        [BRAIN_A]: {
          agentsOrder: { order: ['thread-a', 'thread-b'], activeKey: 'thread-a', split },
        },
      },
    });

    expect(getTerminalDockState(reloaded ?? emptyState(), BRAIN_A).agentsOrder).toEqual({
      order: ['thread-a', 'thread-b'],
      activeKey: 'thread-a',
    });
  });

  test('a pair a window saves reaches the state file as well as the window', () => {
    let state = emptyState();
    const memories = createDockMemories();

    const result = rememberAgentsOrder(
      {
        order: ['thread-a', 'thread-b'],
        activeKey: 'thread-b',
        split: { first: 'thread-a', second: 'thread-b' },
      },
      {
        remember: (order) =>
          memories.rememberOrder(1, { kind: 'brain', brain: localBrain(1) }, 'agents', order),
        persist: (update) => {
          const outcome = commitTerminalDockState({
            current: state,
            stateKey: BRAIN_A,
            update,
            save: () => true,
          });
          state = outcome.state;
          return outcome.result;
        },
      },
    );

    const saved = {
      order: ['thread-a', 'thread-b'],
      activeKey: 'thread-b',
      split: { first: 'thread-a', second: 'thread-b' },
    };
    expect(result).toEqual({ ok: true });
    expect(
      resolveRestoredAgentsOrder({
        inMemory: memories.of(1, { kind: 'brain', brain: localBrain(1) }).orders?.agents,
        persisted: undefined,
      }),
    ).toEqual(saved);
    expect(
      resolveRestoredAgentsOrder({
        inMemory: undefined,
        persisted: getTerminalDockState(relaunch(state), BRAIN_A),
      }),
    ).toEqual(saved);
  });

  test('the live window order wins over the saved one', () => {
    expect(
      resolveRestoredAgentsOrder({
        inMemory: { order: ['thread-live'], activeKey: 'thread-live' },
        persisted: {
          ...getTerminalDockState(emptyState(), BRAIN_A),
          agentsOrder: { order: ['thread-saved'], activeKey: 'thread-saved' },
        },
      }),
    ).toEqual({ order: ['thread-live'], activeKey: 'thread-live' });
  });
});
