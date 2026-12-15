import { describe, expect, test, vi } from 'vitest';
import {
  type AppState,
  emptyState,
  getTerminalDockState,
  parseAppState,
  setTerminalDockState,
} from './state-store';
import type { TerminalScope } from './terminal-dock-memory';
import {
  commitTerminalDockState,
  commitTerminalLayout,
  commitTerminalShutdownState,
  parseTerminalLayoutWrite,
  shutdownStateByStateKey,
} from './terminal-dock-persistence';

describe('commitTerminalDockState', () => {
  test('publishes the new state only after the durable write succeeds', () => {
    const current = emptyState();
    const save = vi.fn(() => false);
    const outcome = commitTerminalDockState({
      current,
      stateKey: '/project',
      update: {
        terminalVisible: true,
        terminalSnapshot: {
          tabs: [{ ordinal: 1, customLabel: 'Build' }],
          activeOrdinal: 1,
        },
      },
      save,
    });

    expect(save).toHaveBeenCalledOnce();
    expect(outcome).toEqual({ state: current, result: { ok: false, reason: 'persist-failed' } });
    expect(getTerminalDockState(outcome.state, '/project')).toEqual({
      terminalVisible: false,
      terminalSnapshot: { tabs: [], activeOrdinal: null },
      agentPanelVisible: false,
    });
  });

  test('returns the committed state and explicit success after the write succeeds', () => {
    const outcome = commitTerminalDockState({
      current: emptyState(),
      stateKey: '/project',
      update: { terminalVisible: true },
      save: () => true,
    });

    expect(outcome.result).toEqual({ ok: true });
    expect(getTerminalDockState(outcome.state, '/project').terminalVisible).toBe(true);
  });

  test('skips the durable write when the normalized dock state is unchanged', () => {
    const terminalSnapshot = {
      tabs: [{ ordinal: 1, customLabel: 'Build' }],
      activeOrdinal: 1,
    };
    const current = setTerminalDockState(emptyState(), '/project', {
      terminalVisible: true,
      terminalSnapshot,
      agentPanelVisible: false,
    });
    const save = vi.fn(() => true);

    const outcome = commitTerminalDockState({
      current,
      stateKey: '/project',
      update: { terminalSnapshot: structuredClone(terminalSnapshot) },
      save,
    });

    expect(save).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: current, result: { ok: true } });
  });
});

describe('commitTerminalShutdownState', () => {
  const saved = setTerminalDockState(emptyState(), '/project', {
    terminalVisible: true,
    terminalSnapshot: {
      tabs: [
        { ordinal: 1, customLabel: null, launch: { kind: 'cli', cli: 'claude' } },
        { ordinal: 2, customLabel: 'Build', cwd: '/project/old' },
        { ordinal: 3, customLabel: null, cwd: '/project/kept' },
      ],
      activeOrdinal: 2,
    },
    agentPanelVisible: false,
  });

  test("saves each shell's folder at shutdown on its tab and leaves the rest of the tab set as it was", () => {
    const outcome = commitTerminalShutdownState({
      current: saved,
      stateKey: '/project',
      byOrdinal: new Map([
        [1, { cwd: '/project/docs', programRunning: true }],
        [2, { cwd: '/tmp/scratch', programRunning: null }],
        [7, { cwd: '/project/closed-tab', programRunning: null }],
      ]),
      save: () => true,
    });

    expect(outcome.result).toEqual({ ok: true });
    expect(getTerminalDockState(outcome.state, '/project').terminalSnapshot).toEqual({
      tabs: [
        {
          ordinal: 1,
          customLabel: null,
          cwd: '/project/docs',
          launch: { kind: 'cli', cli: 'claude' },
        },
        { ordinal: 2, customLabel: 'Build', cwd: '/tmp/scratch' },
        { ordinal: 3, customLabel: null, cwd: '/project/kept' },
      ],
      activeOrdinal: 2,
    });
  });

  test('a launched program that had already exited when its shell stopped is no longer offered to run again', () => {
    const outcome = commitTerminalShutdownState({
      current: saved,
      stateKey: '/project',
      byOrdinal: new Map([[1, { cwd: null, programRunning: false }]]),
      save: () => true,
    });

    expect(getTerminalDockState(outcome.state, '/project').terminalSnapshot.tabs[0]).toEqual({
      ordinal: 1,
      customLabel: null,
    });
  });

  test('a shell that reported neither a folder nor a verdict leaves its tab as it was saved', () => {
    const outcome = commitTerminalShutdownState({
      current: saved,
      stateKey: '/project',
      byOrdinal: new Map([
        [1, { cwd: null, programRunning: null }],
        [2, { cwd: null, programRunning: null }],
      ]),
      save: () => true,
    });

    expect(getTerminalDockState(outcome.state, '/project').terminalSnapshot).toEqual(
      getTerminalDockState(saved, '/project').terminalSnapshot,
    );
  });

  test('keeps the saved folders when the write fails', () => {
    const outcome = commitTerminalShutdownState({
      current: saved,
      stateKey: '/project',
      byOrdinal: new Map([[2, { cwd: '/tmp/scratch', programRunning: null }]]),
      save: () => false,
    });

    expect(outcome).toEqual({ state: saved, result: { ok: false, reason: 'persist-failed' } });
  });
});

describe('shutdownStateByStateKey', () => {
  test("only a window whose renderer saved the brain's tab set has its shells' state merged into it", () => {
    const project = '/project' as TerminalScope;
    const merged = shutdownStateByStateKey(
      [
        { windowId: 1, scope: project, ordinal: 1, cwd: '/project/docs', programRunning: null },
        {
          windowId: 2,
          scope: project,
          ordinal: 1,
          cwd: '/tmp/cold-start',
          programRunning: false,
        },
        { windowId: 1, scope: null, ordinal: 2, cwd: '/tmp/no-brain', programRunning: null },
      ],
      (windowId, stateKey) => windowId === 1 && stateKey === '/project',
    );

    expect([...merged].map(([stateKey, byOrdinal]) => [stateKey, [...byOrdinal]])).toEqual([
      ['/project', [[1, { cwd: '/project/docs', programRunning: null }]]],
    ]);
  });
});

describe('commitTerminalLayout', () => {
  const choose = (current: AppState, layout: AppState['terminalLayout']) =>
    commitTerminalLayout({ current, write: { intent: 'choice', layout }, save: () => true }).state;
  const seed = (current: AppState, layout: AppState['terminalLayout']) =>
    commitTerminalLayout({ current, write: { intent: 'seed', layout }, save: () => true }).state;

  test('a placement and width chosen before quitting are read back by the next launch', () => {
    const written: string[] = [];
    const outcome = commitTerminalLayout({
      current: emptyState(),
      write: { intent: 'choice', layout: { placement: 'right', rightWidth: 860 } },
      save: (state: AppState) => {
        written.push(JSON.stringify(state));
        return true;
      },
    });

    expect(outcome.result).toEqual({ ok: true });
    expect(written).toHaveLength(1);
    const relaunched = parseAppState(JSON.parse(written[0] ?? '{}'));
    expect(relaunched?.terminalLayout).toEqual({ placement: 'right', rightWidth: 860 });
  });

  test('choosing only the width keeps the saved placement', () => {
    const resized = choose(choose(emptyState(), { placement: 'right' }), { rightWidth: 812 });

    expect(resized.terminalLayout).toEqual({ placement: 'right', rightWidth: 812 });
  });

  test('a later choice replaces the saved one', () => {
    const moved = choose(choose(emptyState(), { placement: 'right' }), { placement: 'bottom' });

    expect(moved.terminalLayout).toEqual({ placement: 'bottom' });
  });

  test('a seed fills only the fields nothing has saved yet', () => {
    const seeded = seed(choose(emptyState(), { placement: 'right' }), {
      placement: 'bottom',
      rightWidth: 860,
    });

    expect(seeded.terminalLayout).toEqual({ placement: 'right', rightWidth: 860 });
  });

  test('a Cloud window seeding its layout cannot replace the layout a local window chose', () => {
    const localChoiceFirst = seed(choose(emptyState(), { placement: 'right' }), {
      placement: 'bottom',
    });
    const localSeedFirst = seed(seed(emptyState(), { placement: 'right' }), {
      placement: 'bottom',
    });

    expect(localChoiceFirst.terminalLayout).toEqual({ placement: 'right' });
    expect(localSeedFirst.terminalLayout).toEqual({ placement: 'right' });
  });

  test('the layout is shared by every brain window', () => {
    const chosen = choose(emptyState(), { placement: 'right' });

    expect(chosen.terminalDockStates).toEqual({});
    expect(chosen.terminalLayout).toEqual({ placement: 'right' });
  });

  test('skips the durable write when the layout is unchanged', () => {
    const current = choose(emptyState(), { placement: 'right', rightWidth: 860 });
    const save = vi.fn(() => true);

    const chosenAgain = commitTerminalLayout({
      current,
      write: { intent: 'choice', layout: { placement: 'right' } },
      save,
    });
    const seededOver = commitTerminalLayout({
      current,
      write: { intent: 'seed', layout: { placement: 'bottom' } },
      save,
    });

    expect(save).not.toHaveBeenCalled();
    expect(chosenAgain).toEqual({ state: current, result: { ok: true } });
    expect(seededOver).toEqual({ state: current, result: { ok: true } });
  });

  test('keeps the previous layout and reports the failure when the write fails', () => {
    const current = emptyState();

    const outcome = commitTerminalLayout({
      current,
      write: { intent: 'choice', layout: { placement: 'right' } },
      save: () => false,
    });

    expect(outcome).toEqual({ state: current, result: { ok: false, reason: 'persist-failed' } });
  });
});

describe('parseTerminalLayoutWrite', () => {
  test('accepts a choice or a seed of a placement, a width, or both, and normalizes the width', () => {
    expect(parseTerminalLayoutWrite({ intent: 'choice', layout: { placement: 'bottom' } })).toEqual(
      { intent: 'choice', layout: { placement: 'bottom' } },
    );
    expect(parseTerminalLayoutWrite({ intent: 'seed', layout: { rightWidth: 860.4 } })).toEqual({
      intent: 'seed',
      layout: { rightWidth: 860 },
    });
    expect(
      parseTerminalLayoutWrite({
        intent: 'choice',
        layout: { placement: 'right', rightWidth: 10 },
      }),
    ).toEqual({ intent: 'choice', layout: { placement: 'right', rightWidth: 324 } });
  });

  test('rejects a write without a known intent, or carrying an unknown placement or a non-numeric width', () => {
    expect(parseTerminalLayoutWrite({ layout: { placement: 'right' } })).toBeNull();
    expect(
      parseTerminalLayoutWrite({ intent: 'force', layout: { placement: 'right' } }),
    ).toBeNull();
    expect(parseTerminalLayoutWrite({ intent: 'choice', layout: ['right'] })).toBeNull();
    expect(
      parseTerminalLayoutWrite({ intent: 'choice', layout: { placement: 'sideways' } }),
    ).toBeNull();
    expect(parseTerminalLayoutWrite({ intent: 'seed', layout: { rightWidth: 'wide' } })).toBeNull();
    expect(
      parseTerminalLayoutWrite({ intent: 'seed', layout: { rightWidth: Number.NaN } }),
    ).toBeNull();
    expect(parseTerminalLayoutWrite(null)).toBeNull();
  });
});
