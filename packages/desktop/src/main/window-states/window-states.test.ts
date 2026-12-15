import { randomUUID } from 'node:crypto';
import {
  type BrainRef,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { WindowReport } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import {
  type BrainShownChange,
  createShellWindowStates,
  type ShellWindowId,
} from './window-states.ts';

function windowId(value: number): ShellWindowId {
  return value as ShellWindowId;
}

function deviceBrain(): BrainRef {
  const brainId = parseDeviceBrainId(randomUUID());
  if (brainId === undefined) throw new Error('a fresh UUID is a brain id');
  return { host: 'device', brainId };
}

const server = parseCloudServer('https://cloud.example.test');
if (server === undefined) throw new Error('an https origin is a Cloud server');

function cloudBrain(workspaceId: string): Extract<BrainRef, { readonly host: 'cloud' }> {
  const brainId = parseCloudBrainId(randomUUID());
  if (brainId === undefined) throw new Error('a fresh UUID is a brain id');
  return { host: 'cloud', account: { server, accountId: 'acct-1' }, workspaceId, brainId };
}

function showing(brain: BrainRef, name: string | null = 'Notes'): WindowReport {
  return { view: { kind: 'brain', brain, name }, toasts: null };
}

const onThisComputersHome: WindowReport = {
  view: { kind: 'home', place: { host: 'device' } },
  toasts: null,
};

describe("main's per-window state", () => {
  test('a window has no state until it reports, and then holds what it reported', () => {
    const states = createShellWindowStates();
    const brain = deviceBrain();
    expect(states.window(windowId(1))).toBeUndefined();
    states.report(windowId(1), showing(brain));
    expect(states.window(windowId(1))).toMatchObject({
      window: 1,
      view: { kind: 'brain', brain, name: 'Notes' },
      toasts: null,
    });
  });

  test('a window that keeps its workspace but stops showing a brain address holds the new report', () => {
    const states = createShellWindowStates();
    const place = cloudBrain('ws-1');
    const workspace = { host: 'cloud', account: place.account, workspaceId: 'ws-1' } as const;
    states.report(windowId(1), {
      view: {
        kind: 'other',
        place: workspace,
        showsBrainAt: { server, path: '/acme/roadmap' },
      },
      toasts: workspace,
    });

    states.report(windowId(1), { view: { kind: 'other', place: workspace }, toasts: workspace });

    expect(states.window(windowId(1))?.view).toEqual({ kind: 'other', place: workspace });
  });

  test('a window that goes from another page to a Settings page in the same place holds the Settings report', () => {
    const states = createShellWindowStates();
    states.report(windowId(1), { view: { kind: 'other', place: null }, toasts: null });

    states.report(windowId(1), {
      view: { kind: 'other', place: null, settings: true },
      toasts: null,
    });

    expect(states.window(windowId(1))?.view).toEqual({
      kind: 'other',
      place: null,
      settings: true,
    });
  });

  test('windows are listed most recently focused first, with windows never focused last', () => {
    const states = createShellWindowStates();
    for (const id of [1, 2, 3]) states.report(windowId(id), onThisComputersHome);
    states.focused(windowId(2));
    states.focused(windowId(1));
    expect(states.windows().map((state) => state.window)).toEqual([1, 2, 3]);
    states.focused(windowId(2));
    expect(states.windows().map((state) => state.window)).toEqual([2, 1, 3]);
  });

  test('a focus that comes before a window first reports still orders it once it reports', () => {
    const states = createShellWindowStates();
    states.report(windowId(1), onThisComputersHome);
    states.focused(windowId(1));
    states.focused(windowId(2));
    states.report(windowId(2), onThisComputersHome);
    expect(states.windows().map((state) => state.window)).toEqual([2, 1]);
  });

  test('the windows showing a brain are the ones whose last report names it, last used first', () => {
    const states = createShellWindowStates();
    const brain = deviceBrain();
    states.report(windowId(1), showing(brain));
    states.report(windowId(2), showing(brain));
    states.report(windowId(3), showing(deviceBrain()));
    states.focused(windowId(2));
    states.focused(windowId(1));
    expect(states.showing(brain)).toEqual([1, 2]);
    states.report(windowId(1), onThisComputersHome);
    expect(states.showing(brain)).toEqual([2]);
  });

  test('one Cloud brain shown in two windows under different workspaces counts as one brain', () => {
    const states = createShellWindowStates();
    const brain = cloudBrain('wsp-a');
    const sameBrainOtherWorkspace: BrainRef = { ...brain, workspaceId: 'wsp-b' };
    states.report(windowId(1), showing(brain));
    states.report(windowId(2), showing(sameBrainOtherWorkspace));
    expect(states.showing({ host: 'cloud', server, brainId: brain.brainId })).toEqual([1, 2]);
    expect(states.shownBrains()).toHaveLength(1);
  });

  test('a brain is signalled once when the first window shows it and once when the last stops', () => {
    const states = createShellWindowStates();
    const brain = deviceBrain();
    const heard: BrainShownChange[] = [];
    states.onBrainShown((change) => heard.push(change));
    states.report(windowId(1), showing(brain));
    states.report(windowId(2), showing(brain));
    states.report(windowId(1), onThisComputersHome);
    expect(heard).toEqual([{ brain, shown: true }]);
    states.closed(windowId(2));
    expect(heard).toEqual([
      { brain, shown: true },
      { brain, shown: false },
    ]);
  });

  test('a report that names what the window already shows changes nothing', () => {
    const states = createShellWindowStates();
    const brain = deviceBrain();
    states.report(windowId(1), showing(brain));
    let changes = 0;
    states.onChange(() => {
      changes += 1;
    });
    states.report(windowId(1), showing({ ...brain }));
    expect(changes).toBe(0);
    states.report(windowId(1), showing(brain, 'Renamed notes'));
    expect(changes).toBe(1);
    expect(states.window(windowId(1))?.view).toMatchObject({ name: 'Renamed notes' });
  });

  test('a report from a new page of the window is held even when it names what the window already shows', () => {
    const states = createShellWindowStates();
    const brain = deviceBrain();
    states.report(windowId(1), { ...showing(brain), page: 'first' });

    states.report(windowId(1), { ...showing(brain), page: 'second' });

    expect(states.window(windowId(1))?.page).toBe('second');
  });

  test("a Home report with its workspace's new name replaces the name the window had", () => {
    const states = createShellWindowStates();
    const place = {
      host: 'cloud',
      account: { server, accountId: 'acct-1' },
      workspaceId: 'wsp-a',
    } as const;
    const onWorkspaceHome = (name: string): WindowReport => ({
      view: { kind: 'home', place, name },
      toasts: null,
    });
    states.report(windowId(1), onWorkspaceHome('Acme'));
    let changes = 0;
    states.onChange(() => {
      changes += 1;
    });
    states.report(windowId(1), onWorkspaceHome('Acme'));
    expect(changes).toBe(0);
    states.report(windowId(1), onWorkspaceHome('Acme Labs'));
    expect(changes).toBe(1);
    expect(states.window(windowId(1))?.view).toMatchObject({ name: 'Acme Labs' });
  });

  test('a window keeps every brain it has shown this run, most recently shown first', () => {
    const states = createShellWindowStates();
    const first = deviceBrain();
    const second = cloudBrain('wsp-a');
    states.report(windowId(1), showing(first));
    states.report(windowId(1), onThisComputersHome);
    states.report(windowId(1), showing(second));
    states.report(windowId(1), showing(first));
    expect(states.window(windowId(1))?.shownThisRun).toEqual([first, second]);
  });

  test('a closed window leaves the list', () => {
    const states = createShellWindowStates();
    states.report(windowId(1), onThisComputersHome);
    states.report(windowId(2), onThisComputersHome);
    states.closed(windowId(1));
    expect(states.windows().map((state) => state.window)).toEqual([2]);
    expect(states.window(windowId(1))).toBeUndefined();
  });
});
