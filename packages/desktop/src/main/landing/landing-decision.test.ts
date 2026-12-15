import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { WindowTarget, WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import { decideLanding, type LandingCandidate } from './landing-decision.ts';
import {
  ACCOUNT,
  cloudBrain,
  cloudBrainRef,
  localBrain,
  localBrainRef,
  workspace,
} from './references.test-helper.ts';
import { placementOfTarget, placementOfView } from './targets.ts';

function window(id: number, view: WindowView): LandingCandidate<number> {
  return {
    window: id,
    placement: placementOfView(view),
    confirmed: true,
    startingWithNoTarget: false,
    displaysBrain:
      view.kind === 'brain' || (view.kind === 'other' && view.showsBrainAt !== undefined),
    reported: placementOfView(view),
  };
}

function startingWithNoTarget(id: number): LandingCandidate<number> {
  return {
    window: id,
    placement: placementOfTarget(null),
    confirmed: false,
    startingWithNoTarget: true,
    displaysBrain: false,
    reported: undefined,
  };
}

const brainTarget = (brain: BrainIdentity): WindowTarget => ({
  kind: 'brain',
  brain,
  destination: { kind: 'doc', path: storedDocumentPath('notes/plan.md') },
});

describe('where a click from outside lands (W14)', () => {
  test.each([
    ['brain', brainTarget(localBrain(1))],
    ['Home', { kind: 'home', place: workspace('ws_one') } satisfies WindowTarget],
  ] as const)(
    'a window opened with no target whose page has not reported yet takes a %s link, as a window on Home does',
    (_kind, target) => {
      expect(decideLanding(target, [startingWithNoTarget(5)])).toEqual({
        kind: 'reuse',
        window: 5,
      });
    },
  );

  test('a window whose page reported a view elsewhere with no place still leaves a brain link to a new window', () => {
    expect(
      decideLanding(brainTarget(localBrain(1)), [window(6, { kind: 'other', place: null })]),
    ).toEqual({ kind: 'open' });
  });

  test('a window already showing the brain comes forward and takes the target, the most recently used first', () => {
    const decision = decideLanding(brainTarget(localBrain(1)), [
      window(7, { kind: 'brain', brain: localBrainRef(2), name: 'Other' }),
      window(8, { kind: 'brain', brain: localBrainRef(1), name: 'Plans' }),
      window(9, { kind: 'brain', brain: localBrainRef(1), name: 'Plans' }),
    ]);
    expect(decision).toEqual({ kind: 'reuse', window: 8 });
  });

  test('a window signed out at the brain counts as already at it', () => {
    const decision = decideLanding(brainTarget(cloudBrain(1)), [
      window(3, { kind: 'home', place: workspace('ws_one') }),
      window(4, { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) }),
    ]);
    expect(decision).toEqual({ kind: 'reuse', window: 4 });
  });

  test('a window showing another brain is never changed: with no Home window the target opens in a new one', () => {
    const decision = decideLanding(brainTarget(cloudBrain(1)), [
      window(5, { kind: 'brain', brain: cloudBrainRef(2), name: 'Same workspace' }),
      window(6, { kind: 'other', place: workspace('ws_one') }),
    ]);
    expect(decision).toEqual({ kind: 'open' });
  });

  test('with no window at the brain, the most recently used window sitting on Home is reused', () => {
    const decision = decideLanding(brainTarget(localBrain(1)), [
      window(10, { kind: 'brain', brain: localBrainRef(2), name: 'Busy' }),
      window(11, { kind: 'home', place: { host: 'device' } }),
      window(12, { kind: 'home', place: workspace('ws_two') }),
    ]);
    expect(decision).toEqual({ kind: 'reuse', window: 11 });
  });

  test("a brain page's web address goes to the window showing that brain, else a Home window, else a new one", () => {
    const target: WindowTarget = {
      kind: 'cloud-page',
      server: ACCOUNT.server,
      path: '/acme/roadmap/~/plans/q3#goals',
    };
    const shownAt = (id: number, brain: number, path: string) =>
      window(id, { kind: 'brain', brain: cloudBrainRef(brain), name: 'Shown', path });
    const home = window(3, { kind: 'home', place: workspace('ws_one') });
    const roadmap = shownAt(2, 2, '/acme/roadmap');
    const neighbor = shownAt(1, 1, '/acme/roadmap-2');
    expect(decideLanding(target, [home, neighbor, roadmap])).toEqual({ kind: 'reuse', window: 2 });
    expect(decideLanding(target, [neighbor, home])).toEqual({ kind: 'reuse', window: 3 });
    expect(decideLanding(target, [neighbor])).toEqual({ kind: 'open' });
    const headedThere: LandingCandidate<number> = {
      window: 4,
      placement: placementOfTarget(target),
      confirmed: false,
      startingWithNoTarget: false,
      displaysBrain: false,
      reported: undefined,
    };
    expect(decideLanding(target, [headedThere, roadmap])).toEqual({ kind: 'reuse', window: 2 });
    expect(decideLanding(target, [home, headedThere])).toEqual({ kind: 'reuse', window: 4 });
    const restored = { ...shownAt(5, 2, '/acme/roadmap'), confirmed: false };
    expect(decideLanding(target, [restored, roadmap])).toEqual({ kind: 'reuse', window: 2 });
    const renamed = window(6, {
      kind: 'brain',
      brain: cloudBrainRef(2),
      name: 'Shown',
      path: '/acme/plans',
      currentPath: '/acme/roadmap',
    });
    expect(decideLanding(target, [home, renamed])).toEqual({ kind: 'reuse', window: 6 });
  });

  test('a notice that names a brain lands by the brain rule', () => {
    const notice: WindowTarget = {
      kind: 'notice',
      account: ACCOUNT,
      workspaceId: 'ws_one',
      brainId: cloudBrainRef(1).brainId,
      subject: { kind: 'comment_thread', id: 'thread_1' },
    };
    const decision = decideLanding(notice, [
      window(1, { kind: 'home', place: workspace('ws_one') }),
      window(2, { kind: 'brain', brain: cloudBrainRef(1, 'ws_one'), name: 'Roadmap' }),
    ]);
    expect(decision).toEqual({ kind: 'reuse', window: 2 });
  });

  test("This Mac's Home with an arrival reuses a window on This Mac's Home first, then any Home", () => {
    const arrival: WindowTarget = {
      kind: 'this-mac-home',
      arrival: { kind: 'folder-not-a-brain', folder: '/Users/someone/notes' },
    };
    expect(
      decideLanding(arrival, [
        window(1, { kind: 'home', place: workspace('ws_one') }),
        window(2, { kind: 'home', place: { host: 'device' } }),
      ]),
    ).toEqual({ kind: 'reuse', window: 2 });
    expect(
      decideLanding(arrival, [
        window(3, { kind: 'brain', brain: localBrainRef(1), name: 'Busy' }),
        window(4, { kind: 'home', place: workspace('ws_one') }),
      ]),
    ).toEqual({ kind: 'reuse', window: 4 });
  });

  test('a workspace notice with no brain brings a window on that workspace forward without changing it, else opens one', () => {
    const summary: WindowTarget = {
      kind: 'notice',
      account: ACCOUNT,
      workspaceId: 'ws_two',
      brainId: null,
      subject: { kind: 'workspace', id: 'ws_two' },
    };
    expect(
      decideLanding(summary, [
        window(1, { kind: 'brain', brain: cloudBrainRef(1, 'ws_one'), name: 'One' }),
        window(2, { kind: 'brain', brain: cloudBrainRef(2, 'ws_two'), name: 'Two' }),
      ]),
    ).toEqual({ kind: 'focus', window: 2 });
    expect(
      decideLanding(summary, [
        window(1, { kind: 'brain', brain: cloudBrainRef(1, 'ws_one'), name: 'One' }),
      ]),
    ).toEqual({ kind: 'open' });
  });

  test('with no window at all the target opens in a new window', () => {
    expect(decideLanding(brainTarget(localBrain(1)), [])).toEqual({ kind: 'open' });
  });
});
