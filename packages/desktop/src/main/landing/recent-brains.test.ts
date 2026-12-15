import { describe, expect, test } from 'vitest';
import { type AppState, emptyState } from '../state-store.ts';
import { createShellWindowStates, type ShellWindowId } from '../window-states/window-states.ts';
import { trackRecentBrains } from './recent-brains.ts';
import {
  ACCOUNT,
  cloudBrain,
  cloudBrainRef,
  localBrain,
  localBrainRef,
} from './references.test-helper.ts';

function windowId(n: number): ShellWindowId {
  return n as ShellWindowId;
}

function rig() {
  let state: AppState = emptyState();
  let clock = Date.parse('2026-11-16T10:00:00.000Z');
  let refreshes = 0;
  const states = createShellWindowStates();
  const recents = trackRecentBrains({
    views: states,
    state: {
      read: () => state,
      write: (next) => {
        state = next;
      },
    },
    now: () => {
      clock += 60_000;
      return new Date(clock);
    },
    onRecentsChanged: () => {
      refreshes += 1;
    },
  });
  const names = () => recents.list().map(({ name }) => name);
  return { states, recents, names, refreshes: () => refreshes };
}

describe("the File menu's recent brains, from what windows report", () => {
  test('a window that starts showing a brain records it under its reported name, most recent first', () => {
    const r = rig();
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: localBrainRef(1), name: 'Plans' },
      toasts: null,
    });
    r.states.report(windowId(2), {
      view: { kind: 'brain', brain: cloudBrainRef(2), name: 'Team Wiki' },
      toasts: null,
    });
    expect(r.recents.list()).toEqual([
      { brain: cloudBrain(2), name: 'Team Wiki', openedAt: '2026-11-16T10:02:00.000Z' },
      { brain: localBrain(1), name: 'Plans', openedAt: '2026-11-16T10:01:00.000Z' },
    ]);
    expect(r.refreshes()).toBe(2);
  });

  test('every visit counts, while bringing a window forward does not', () => {
    const r = rig();
    const show = (view: Parameters<typeof r.states.report>[1]['view']) =>
      r.states.report(windowId(1), { view, toasts: null });
    show({ kind: 'brain', brain: localBrainRef(1), name: 'Plans' });
    show({ kind: 'brain', brain: localBrainRef(2), name: 'Journal' });
    show({ kind: 'brain', brain: localBrainRef(1), name: 'Plans' });
    expect(r.names()).toEqual(['Plans', 'Journal']);
    r.states.report(windowId(2), {
      view: { kind: 'brain', brain: localBrainRef(2), name: 'Journal' },
      toasts: null,
    });
    expect(r.names()).toEqual(['Journal', 'Plans']);
    const before = r.refreshes();
    r.states.focused(windowId(1));
    expect(r.names()).toEqual(['Journal', 'Plans']);
    expect(r.refreshes()).toBe(before);
  });

  test('a renamed brain is listed once, under its new name', () => {
    const r = rig();
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: localBrainRef(1), name: 'Plans' },
      toasts: null,
    });
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: localBrainRef(1), name: 'Plans for Q3' },
      toasts: null,
    });
    expect(r.names()).toEqual(['Plans for Q3']);
  });

  test('a brain renamed while a window shows it keeps its place and the time it was opened', () => {
    const r = rig();
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: cloudBrainRef(1), name: 'Team Wiki' },
      toasts: null,
    });
    r.states.report(windowId(2), {
      view: { kind: 'brain', brain: localBrainRef(2), name: 'Journal' },
      toasts: null,
    });
    const before = r.refreshes();
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: cloudBrainRef(1), name: 'Handbook' },
      toasts: null,
    });
    expect(r.recents.list()).toEqual([
      { brain: localBrain(2), name: 'Journal', openedAt: '2026-11-16T10:02:00.000Z' },
      { brain: cloudBrain(1), name: 'Handbook', openedAt: '2026-11-16T10:01:00.000Z' },
    ]);
    expect(r.refreshes()).toBe(before + 1);
  });

  test('a renamed brain opened again in another window counts as an opening', () => {
    const r = rig();
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: cloudBrainRef(1), name: 'Team Wiki' },
      toasts: null,
    });
    r.states.report(windowId(2), {
      view: { kind: 'brain', brain: localBrainRef(2), name: 'Journal' },
      toasts: null,
    });
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: cloudBrainRef(1), name: 'Handbook' },
      toasts: null,
    });
    r.states.report(windowId(3), {
      view: { kind: 'brain', brain: cloudBrainRef(1), name: 'Handbook' },
      toasts: null,
    });
    expect(r.recents.list()).toEqual([
      { brain: cloudBrain(1), name: 'Handbook', openedAt: '2026-11-16T10:03:00.000Z' },
      { brain: localBrain(2), name: 'Journal', openedAt: '2026-11-16T10:02:00.000Z' },
    ]);
  });

  test('a brain is listed once its name is known', () => {
    const r = rig();
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: localBrainRef(1), name: null },
      toasts: null,
    });
    expect(r.names()).toEqual([]);
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: localBrainRef(1), name: 'Plans' },
      toasts: null,
    });
    expect(r.names()).toEqual(['Plans']);
  });

  test('a window sitting signed out at a Cloud brain adds nothing', () => {
    const r = rig();
    r.states.report(windowId(1), {
      view: { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) },
      toasts: null,
    });
    expect(r.names()).toEqual([]);
  });

  test("a sign-out drops that Cloud's brains, and brains opened after signing in come back", () => {
    const r = rig();
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: localBrainRef(1), name: 'Plans' },
      toasts: null,
    });
    r.states.report(windowId(2), {
      view: { kind: 'brain', brain: cloudBrainRef(2), name: 'Team Wiki' },
      toasts: null,
    });
    r.recents.accountSignedOut(ACCOUNT.server);
    expect(r.names()).toEqual(['Plans']);
    r.states.report(windowId(2), {
      view: { kind: 'signed-out-cloud-brain', brain: cloudBrain(2) },
      toasts: null,
    });
    r.states.report(windowId(2), {
      view: { kind: 'brain', brain: cloudBrainRef(2), name: 'Team Wiki' },
      toasts: null,
    });
    expect(r.names()).toEqual(['Team Wiki', 'Plans']);
  });

  test('Clear menu empties the list', () => {
    const r = rig();
    r.states.report(windowId(1), {
      view: { kind: 'brain', brain: localBrainRef(1), name: 'Plans' },
      toasts: null,
    });
    r.recents.clear();
    expect(r.names()).toEqual([]);
  });
});
