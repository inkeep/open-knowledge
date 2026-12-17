import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { WindowTarget, WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import { emptyState, type SavedWindow, setSavedWindows } from '../state-store.ts';
import { FRAME, landingRig as rig } from './landing.test-helper.ts';
import {
  ACCOUNT,
  brainId,
  cloudBrain,
  cloudBrainRef,
  localBrain,
  localBrainRef,
  workspace,
} from './references.test-helper.ts';

const brainTarget = (brain: ReturnType<typeof localBrain>): WindowTarget => ({
  kind: 'brain',
  brain,
  destination: { kind: 'doc', path: storedDocumentPath('plan.md') },
});

const goalsTarget = (brain: ReturnType<typeof localBrain>): WindowTarget => ({
  kind: 'brain',
  brain,
  destination: { kind: 'doc', path: storedDocumentPath('goals.md') },
});

describe('landing a click from outside', () => {
  test('a window showing the brain takes the target as an event and comes forward', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: localBrainRef(1), name: 'Plans' });
    r.core.land(brainTarget(localBrain(1)));
    expect(r.sent()).toEqual([{ id: 1, target: brainTarget(localBrain(1)) }]);
    expect(r.raised).toEqual([1]);
    expect(r.opened).toHaveLength(1);
  });

  test('a link that arrives before a window opened with no target has reported lands in that window, which starts at it', () => {
    const r = rig();
    r.core.openNewWindow();
    r.core.land(brainTarget(localBrain(1)));
    expect(r.opened.map(({ target }) => target)).toEqual([null]);
    expect(r.sent()).toEqual([]);
    expect(r.raised).toEqual([1]);
    expect(r.load(1)).toEqual(brainTarget(localBrain(1)));
  });

  test('a second click on a brain whose window has not loaded yet becomes the target that window starts with', () => {
    const r = rig();
    r.core.land(brainTarget(localBrain(1)));
    r.core.land(goalsTarget(localBrain(1)));
    expect(r.opened.map(({ target }) => target)).toEqual([brainTarget(localBrain(1))]);
    expect(r.sent()).toEqual([]);
    expect(r.load(1)).toEqual(goalsTarget(localBrain(1)));
  });

  test('with no window at the brain the target opens in a new window that finds it waiting', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: localBrainRef(2), name: 'Busy' });
    r.core.land(brainTarget(localBrain(1)));
    expect(r.opened.map(({ target }) => target)).toEqual([null, brainTarget(localBrain(1))]);
    expect(r.sent()).toEqual([]);
    expect(r.load(2)).toEqual(brainTarget(localBrain(1)));
  });

  test('once a window reports, what it shows decides, not where it was headed', () => {
    const r = rig();
    r.core.land(brainTarget(localBrain(1)));
    r.report(1, { kind: 'home', place: { host: 'device' } });
    r.core.land(brainTarget(localBrain(2)));
    expect(r.sent()).toEqual([{ id: 1, target: brainTarget(localBrain(2)) }]);
    expect(r.opened).toHaveLength(1);
  });

  test('a Home window handed a brain is headed there until it reports, so a second click opens its own window', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } });
    r.core.land(brainTarget(localBrain(1)));
    r.core.land(brainTarget(localBrain(2)));
    expect(r.sent()).toEqual([{ id: 1, target: brainTarget(localBrain(1)) }]);
    expect(r.opened.map(({ id, target }) => ({ id, target }))).toEqual([
      { id: 1, target: null },
      { id: 2, target: brainTarget(localBrain(2)) },
    ]);
    r.report(1, { kind: 'brain', brain: localBrainRef(1), name: 'Plans' });
    r.core.land(goalsTarget(localBrain(1)));
    expect(r.sent().at(-1)).toEqual({ id: 1, target: goalsTarget(localBrain(1)) });
  });

  test('a Home window handed a brain stays headed there when it reports Home again before it moves', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } });
    r.core.land(brainTarget(localBrain(1)));
    r.report(1, { kind: 'home', place: { host: 'device' } });
    r.core.land(brainTarget(localBrain(2)));
    expect(r.sent()).toEqual([{ id: 1, target: brainTarget(localBrain(1)) }]);
    expect(r.opened.map(({ target }) => target)).toEqual([null, brainTarget(localBrain(2))]);
  });

  test('a window that can no longer take the target leaves it to a new window', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } });
    r.destroy(1);
    r.core.land(brainTarget(localBrain(1)));
    expect(r.sent()).toEqual([]);
    expect(r.opened.map(({ target }) => target)).toEqual([null, brainTarget(localBrain(1))]);
  });

  test('a landing that opens no window leaves a target nowhere when the window it picked or was given is gone', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } });
    r.destroy(1);
    r.core.land(brainTarget(localBrain(1)), { opensNoWindow: true });
    r.core.landIn(1, brainTarget(localBrain(2)), { opensNoWindow: true });
    expect(r.sent()).toEqual([]);
    expect(r.opened.map(({ target }) => target)).toEqual([null]);
  });

  test('a window is prepared for a brain only when it is not already showing that brain', () => {
    const r = rig();
    const prepared: number[] = [];
    const beforeHanding = (window: number) => {
      prepared.push(window);
    };
    r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: localBrainRef(1), name: 'Plans' });
    r.core.land(goalsTarget(localBrain(1)), { beforeHanding });
    r.core.openNewWindow();
    r.report(2, { kind: 'home', place: { host: 'device' } });
    r.core.land(brainTarget(localBrain(2)), { beforeHanding });
    r.core.land(brainTarget(localBrain(3)), { beforeHanding });
    expect(prepared).toEqual([2, 3]);
  });

  test('New Window opens a window with no target, so the new-tab landing runs in the page', () => {
    const r = rig();
    r.core.openNewWindow();
    expect(r.opened).toEqual([{ id: 1, target: null, placement: { bounds: null } }]);
  });

  test('Open in New Window opens a new window at the brain even when a window already shows it', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: localBrainRef(1), name: 'Plans' });
    expect(r.core.openWindowAt(brainTarget(localBrain(1)))).toBe(2);
    expect(r.opened.map(({ target }) => target)).toEqual([null, brainTarget(localBrain(1))]);
    expect(r.sent()).toEqual([]);
  });
});

const notice = (subject: Extract<WindowTarget, { kind: 'notice' }>['subject']): WindowTarget => ({
  kind: 'notice',
  account: ACCOUNT,
  workspaceId: 'ws_one',
  brainId: cloudBrain(1).brainId,
  subject,
});

const sharedFileNotice = notice({ kind: 'document', id: 'doc_1' });

describe('landing a notice', () => {
  test('a Home window handed a notice about a shared file is still taken as Home, so the next brain lands in it and it is saved at Home', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } });
    r.core.land(sharedFileNotice);
    r.core.saveWindows();
    expect(r.state().savedWindows).toEqual([
      { kind: 'main', target: { kind: 'home', place: { host: 'device' } }, bounds: FRAME },
    ]);
    r.core.land(brainTarget(localBrain(2)));
    expect(r.sent()).toEqual([
      { id: 1, target: sharedFileNotice },
      { id: 1, target: brainTarget(localBrain(2)) },
    ]);
    expect(r.opened).toHaveLength(1);
  });

  test.each([
    { about: 'a brain', subject: { kind: 'brain', id: brainId(1) } },
    { about: 'a comment', subject: { kind: 'comment_thread', id: 'thread_1' } },
  ] as const)(
    'a Home window handed a notice about $about is headed to its brain until it reports',
    ({ subject }) => {
      const r = rig();
      r.core.openNewWindow();
      r.report(1, { kind: 'home', place: { host: 'device' } });
      r.core.land(notice(subject));
      r.core.land(brainTarget(localBrain(2)));
      expect(r.sent()).toEqual([{ id: 1, target: notice(subject) }]);
      expect(r.opened.map(({ target }) => target)).toEqual([null, brainTarget(localBrain(2))]);
    },
  );

  test('repeated clicks on a notice about a shared file land in the one window opened for it', () => {
    const r = rig();
    r.core.land(sharedFileNotice);
    r.core.land(sharedFileNotice);
    r.core.land(sharedFileNotice);
    expect(r.opened.map(({ target }) => target)).toEqual([sharedFileNotice]);
    expect(r.load(1)).toEqual(sharedFileNotice);
  });

  test('repeated clicks on a notice about a shared file land in the window opened for it after it starts loading and before it reports', () => {
    const r = rig();
    r.core.land(sharedFileNotice);
    expect(r.load(1)).toEqual(sharedFileNotice);
    r.core.land(sharedFileNotice);
    r.core.land(sharedFileNotice);
    expect(r.opened.map(({ target }) => target)).toEqual([sharedFileNotice]);
    expect(r.sent()).toEqual([
      { id: 1, target: sharedFileNotice },
      { id: 1, target: sharedFileNotice },
    ]);
  });
});

const RESTORE = { fileExists: () => true };

describe("a brain page's web address", () => {
  const page = (brain: string, file: string): WindowTarget => ({
    kind: 'cloud-page',
    server: ACCOUNT.server,
    path: `/acme/${brain}/~/${file}`,
  });

  const showWiki = (r: ReturnType<typeof rig>): void => {
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' });
  };

  test('to the new name of the brain a window shows by its old name, once settled there, leaves that window known by the brain it shows', () => {
    const r = rig();
    r.core.openNewWindow();
    showWiki(r);
    r.core.landIn(1, page('team-wiki', 'plans.md'));
    r.report(
      1,
      { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' },
      r.lastDelivery(1),
    );

    r.core.land(page('wiki', 'goals.md'));

    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('wiki', 'goals.md') });
    expect(r.opened).toHaveLength(1);
  });

  const wikiView: WindowView = {
    kind: 'brain',
    brain: cloudBrainRef(1),
    name: 'Wiki',
    path: '/acme/wiki',
  };

  test('to the new name of the brain a window shows by its old name, once followed there, goes to that window again by the new name', () => {
    const r = rig();
    r.core.openNewWindow();
    showWiki(r);
    r.core.landIn(1, page('team-wiki', 'plans.md'));
    r.report(1, wikiView, r.lastDelivery(1));

    r.core.land(page('team-wiki', 'goals.md'));

    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('team-wiki', 'goals.md') });
    expect(r.opened).toHaveLength(1);
  });

  test('to the new name of the brain a window shows by its old name, refused there, leaves that window unknown by the new name', () => {
    const r = rig();
    r.core.openNewWindow();
    showWiki(r);
    r.core.landIn(1, page('team-wiki', 'plans.md'));
    const delivery = r.lastDelivery(1);
    r.core.targetNotFollowed(1, delivery);
    r.report(1, wikiView, delivery);

    r.core.land(page('team-wiki', 'goals.md'));

    expect(r.opened).toHaveLength(2);
  });

  test('by a name goes to the window whose own report shows that name before a window that took the name from a link it followed', () => {
    const r = rig();
    r.core.openNewWindow();
    r.core.openNewWindow();
    r.report(2, {
      kind: 'brain',
      brain: cloudBrainRef(2),
      name: 'Team wiki',
      path: '/acme/team-wiki',
    });
    showWiki(r);
    r.core.landIn(1, page('team-wiki', 'plans.md'));
    r.report(1, wikiView, r.lastDelivery(1));

    r.core.land(page('team-wiki', 'goals.md'));

    expect(r.sent().at(-1)).toEqual({ id: 2, target: page('team-wiki', 'goals.md') });
  });

  test('by the old name of the brain a window shows by its new name, once followed there, leaves the window saved by the name the brain list gives', () => {
    const r = rig();
    r.core.openNewWindow();
    const teamWiki: WindowView = { ...wikiView, path: '/acme/team-wiki' };
    r.report(1, teamWiki);
    r.core.landIn(1, page('wiki', 'plans.md'));
    r.report(1, teamWiki, r.lastDelivery(1));

    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([
      {
        kind: 'main',
        target: { kind: 'brain', brain: cloudBrain(1), path: '/acme/team-wiki' },
        bounds: FRAME,
      },
    ]);
    r.core.land(page('wiki', 'goals.md'));
    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('wiki', 'goals.md') });
  });

  test('of a brain renamed back to the name its window shows leaves the window saved without the former current name', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { ...wikiView, currentPath: '/acme/team-wiki' });
    r.report(1, { ...wikiView, currentPath: '/acme/wiki' });

    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([
      {
        kind: 'main',
        target: { kind: 'brain', brain: cloudBrain(1), path: '/acme/wiki' },
        bounds: FRAME,
      },
    ]);
  });

  test('of a renamed brain stays saved by both its names while its window does not know the current name', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { ...wikiView, currentPath: '/acme/team-wiki' });
    r.report(1, wikiView);

    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([
      {
        kind: 'main',
        target: {
          kind: 'brain',
          brain: cloudBrain(1),
          path: '/acme/wiki',
          currentPath: '/acme/team-wiki',
        },
        bounds: FRAME,
      },
    ]);
  });

  test('by a name goes to a guest window that reports a file there before a newer window whose own report no longer gives that name as current', () => {
    const r = rig();
    r.core.openNewWindow();
    r.core.openNewWindow();
    r.report(2, {
      kind: 'other',
      place: null,
      showsBrainAt: { server: ACCOUNT.server, path: '/acme/team-wiki' },
    });
    r.report(1, { ...wikiView, currentPath: '/acme/team-wiki' });
    r.report(1, wikiView);

    r.core.land(page('team-wiki', 'goals.md'));

    expect(r.sent().at(-1)).toEqual({ id: 2, target: page('team-wiki', 'goals.md') });
  });

  test('by a name goes to a guest window that shows a file there before a newer window that only keeps that name as the former name of its brain', () => {
    const r = rig();
    r.core.openNewWindow();
    r.core.openNewWindow();
    r.report(2, {
      kind: 'other',
      place: null,
      showsBrainAt: { server: ACCOUNT.server, path: '/acme/wiki' },
    });
    r.report(1, { ...wikiView, currentPath: '/acme/team-wiki' });
    r.report(1, { ...wikiView, path: '/acme/team-wiki', currentPath: '/acme/team-wiki' });

    r.core.land(page('wiki', 'goals.md'));

    expect(r.sent().at(-1)).toEqual({ id: 2, target: page('wiki', 'goals.md') });
  });

  test('by a name goes to a guest window that shows a file there before a window that took the name from a link it followed', () => {
    const r = rig();
    r.core.openNewWindow();
    r.core.openNewWindow();
    r.report(2, {
      kind: 'other',
      place: null,
      showsBrainAt: { server: ACCOUNT.server, path: '/acme/team-wiki' },
    });
    showWiki(r);
    r.core.landIn(1, page('team-wiki', 'plans.md'));
    r.report(1, wikiView, r.lastDelivery(1));

    r.core.land(page('team-wiki', 'goals.md'));

    expect(r.sent().at(-1)).toEqual({ id: 2, target: page('team-wiki', 'goals.md') });
  });

  test('to the new name of a brain, refused before the window first reported, leaves that window unknown by the new name', () => {
    const r = rig();
    r.core.openNewWindow();
    r.load(1);
    r.core.landIn(1, page('team-wiki', 'plans.md'));
    const delivery = r.lastDelivery(1);
    r.core.targetNotFollowed(1, delivery);
    r.report(1, wikiView, delivery);

    r.core.land(page('team-wiki', 'goals.md'));

    expect(r.opened).toHaveLength(2);
  });

  function windowOnWiki() {
    const r = rig();
    r.core.openNewWindow();
    showWiki(r);
    return r;
  }

  const savedWiki: SavedWindow = {
    kind: 'main',
    target: { kind: 'brain', brain: cloudBrain(1), path: '/acme/wiki' },
    bounds: FRAME,
  };

  test('of the brain a window shows leaves that window saved at the brain', () => {
    const r = windowOnWiki();
    r.core.landIn(1, page('wiki', 'plans.md'));
    showWiki(r);
    r.core.saveWindows();
    expect(r.state().savedWindows).toEqual([savedWiki]);
  });

  test('of the brain a window shows goes to that window, the second time as the first', () => {
    const r = windowOnWiki();
    r.core.land(page('wiki', 'plans.md'));
    r.core.land(page('wiki', 'goals.md'));
    expect(r.sent()).toEqual([
      { id: 1, target: page('wiki', 'plans.md') },
      { id: 1, target: page('wiki', 'goals.md') },
    ]);
    expect(r.opened).toHaveLength(1);
  });

  test('goes to the window that shows the brain after that window took the brain itself', () => {
    const r = windowOnWiki();
    r.core.land({ kind: 'brain', brain: cloudBrain(1) });
    r.core.land(page('wiki', 'plans.md'));
    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('wiki', 'plans.md') });
    expect(r.opened).toHaveLength(1);
  });

  test('of another brain that the window never reaches leaves it saved at the brain it shows', () => {
    const r = windowOnWiki();
    r.core.landIn(1, page('roadmap', 'plans.md'));
    showWiki(r);
    r.core.saveWindows();
    expect(r.state().savedWindows).toEqual([savedWiki]);
  });

  test('of a brain a Home window is headed for goes to that window, and one of another brain to its own', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: workspace('ws_one') });
    r.core.land(page('wiki', 'plans.md'));
    r.core.land(page('wiki', 'goals.md'));
    r.core.land(page('roadmap', 'plans.md'));
    expect(r.sent()).toEqual([
      { id: 1, target: page('wiki', 'plans.md') },
      { id: 1, target: page('wiki', 'goals.md') },
    ]);
    expect(r.opened.map(({ target }) => target)).toEqual([null, page('roadmap', 'plans.md')]);
  });

  test('device mode keeps dormant Cloud windows through restore and save', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true, cloudServer: null });
    expect(r.opened).toHaveLength(0);
    r.core.saveWindows();
    expect(r.state().savedWindows).toEqual([savedWiki]);
  });
  test('that started the app lands on the restored window of its brain, which starts at the page', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.core.land(page('wiki', 'plans.md'));
    expect(r.opened).toHaveLength(1);
    expect(r.load(1)).toEqual(page('wiki', 'plans.md'));
    r.core.saveWindows();
    expect(r.state().savedWindows).toEqual([savedWiki]);
  });

  const waitsForWiki: WindowView = {
    kind: 'other',
    place: null,
    waitsForBrain: { server: ACCOUNT.server, path: '/acme/wiki' },
  };

  test('that started the app and waits for sign-in, also after a second one, leaves the restored window saved at its brain', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.core.land(page('wiki', 'plans.md'));
    r.report(1, waitsForWiki);
    r.core.land(page('wiki', 'goals.md'));
    r.core.saveWindows();
    expect(r.opened).toHaveLength(1);
    expect(r.state().savedWindows).toEqual([savedWiki]);
  });

  test('that waits for sign-in keeps the restored window saved at its brain while the reloaded page waits, and releases it once that page goes to Settings', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.core.land(page('wiki', 'plans.md'));
    r.report(1, waitsForWiki);
    r.core.land(page('wiki', 'goals.md'));
    r.load(1);
    r.report(1, waitsForWiki);
    r.core.saveWindows();
    expect(r.state().savedWindows).toEqual([savedWiki]);

    r.report(1, { kind: 'other', place: null, settings: true });
    r.core.saveWindows();
    r.core.land(page('wiki', 'plans.md'));

    expect(r.state().savedWindows).toEqual([{ kind: 'main', target: null, bounds: FRAME }]);
    expect(r.opened).toHaveLength(2);
  });

  test('that waits for sign-in after a second link no longer holds the restored window once it goes to Settings', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.core.land(page('wiki', 'plans.md'));
    r.report(1, waitsForWiki);
    r.core.landIn(1, page('roadmap', 'plans.md'));
    r.report(1, { kind: 'other', place: null, settings: true }, r.lastDelivery(1));
    r.core.saveWindows();
    expect(r.state().savedWindows).toEqual([{ kind: 'main', target: null, bounds: FRAME }]);
  });

  test('that started the app at the saved name of a brain which another brain took restores the saved brain in a new window once the link shows the other brain', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.core.land(page('wiki', 'plans.md'));
    expect(r.load(1)).toEqual(page('wiki', 'plans.md'));

    r.report(1, { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' });

    expect(r.opened.map(({ target }) => target)).toEqual([
      { kind: 'brain', brain: cloudBrain(1) },
      { kind: 'brain', brain: cloudBrain(1) },
    ]);
  });

  test('that started the app at the saved name of its brain opens no second window once the link shows that brain', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.core.land(page('wiki', 'plans.md'));
    r.load(1);

    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' });

    expect(r.opened).toHaveLength(1);
  });

  test('that started the app at the saved name of a brain which another brain took restores the saved brain once the link shows a guest file there', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.core.land(page('wiki', 'plans.md'));
    r.load(1);

    r.report(1, {
      kind: 'other',
      place: null,
      showsBrainAt: { server: ACCOUNT.server, path: '/acme/wiki' },
    });

    expect(r.opened.map(({ target }) => target)).toEqual([
      { kind: 'brain', brain: cloudBrain(1) },
      { kind: 'brain', brain: cloudBrain(1) },
    ]);
  });

  test('that reaches a restored window after it took its restore still restores the saved brain once the link shows another brain', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.load(1);
    r.core.land(page('wiki', 'plans.md'));
    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('wiki', 'plans.md') });
    expect(r.opened).toHaveLength(1);

    r.report(
      1,
      { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' },
      r.lastDelivery(1),
    );

    expect(r.opened.map(({ target }) => target)).toEqual([
      { kind: 'brain', brain: cloudBrain(1) },
      { kind: 'brain', brain: cloudBrain(1) },
    ]);
  });

  test('that reaches a restored window after it took its restore decides on the restore only from what the window shows after it handled the link', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.load(1);
    r.core.land(page('wiki', 'plans.md'));
    r.report(1, { ...wikiView, path: '/acme/team-wiki' });
    expect(r.opened).toHaveLength(1);

    r.report(
      1,
      { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' },
      r.lastDelivery(1),
    );

    expect(r.opened.map(({ target }) => target)).toEqual([
      { kind: 'brain', brain: cloudBrain(1) },
      { kind: 'brain', brain: cloudBrain(1) },
    ]);
  });

  test('that reaches a restored window whose page then reloads for sign-in decides on the restore from what the reloaded page shows', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.load(1);
    r.core.land(page('wiki', 'plans.md'));
    r.report(1, waitsForWiki);
    r.load(1);

    r.report(1, { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' });

    expect(r.opened.map(({ target }) => target)).toEqual([
      { kind: 'brain', brain: cloudBrain(1) },
      { kind: 'brain', brain: cloudBrain(1) },
    ]);
  });

  test('that reaches a restored window followed by a link to another brain decides on the restore from the second link', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.load(1);
    r.core.land(page('wiki', 'plans.md'));
    const first = r.lastDelivery(1);
    r.report(1, waitsForWiki);
    r.core.landIn(1, page('roadmap', 'goals.md'));
    r.report(
      1,
      { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' },
      first,
    );
    expect(r.opened).toHaveLength(1);

    r.report(
      1,
      { kind: 'brain', brain: cloudBrainRef(3), name: 'Roadmap', path: '/acme/roadmap' },
      r.lastDelivery(1),
    );

    expect(r.opened.map(({ target }) => target)).toEqual([
      { kind: 'brain', brain: cloudBrain(1) },
      { kind: 'brain', brain: cloudBrain(1) },
    ]);
  });

  test('that reaches a restored window after its page reloaded for sign-in waits for the reloaded page to handle the second link', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.load(1);
    r.core.land(page('wiki', 'plans.md'));
    r.report(1, waitsForWiki);
    r.load(1);
    r.core.landIn(1, page('wiki', 'goals.md'));
    r.report(1, { ...wikiView, path: '/acme/team-wiki' });
    expect(r.opened).toHaveLength(1);

    r.report(
      1,
      { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' },
      r.lastDelivery(1),
    );

    expect(r.opened.map(({ target }) => target)).toEqual([
      { kind: 'brain', brain: cloudBrain(1) },
      { kind: 'brain', brain: cloudBrain(1) },
    ]);
  });

  test('that ends at a failed file in a restored window leaves that window saved as it was restored, with the address of its brain', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.load(1);
    r.core.land(page('wiki', 'plans.md'));
    r.report(1, waitsForWiki);
    r.report(1, { kind: 'other', place: null }, r.lastDelivery(1));

    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([savedWiki]);
  });

  test('that ends at a failed file, after which the reader shows a shared file of another brain, saves nothing for the brain the window was restored for', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.load(1);
    r.core.land(page('wiki', 'plans.md'));
    r.report(1, waitsForWiki);
    r.report(1, { kind: 'other', place: null }, r.lastDelivery(1));
    r.report(
      1,
      {
        kind: 'other',
        place: null,
        showsBrainAt: { server: ACCOUNT.server, path: '/acme/roadmap' },
      },
      r.lastDelivery(1),
    );

    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([{ kind: 'main', target: null, bounds: FRAME }]);
    expect(r.opened).toHaveLength(1);
  });

  test('that shows another brain at the saved name before the window handled a second link saves both that brain and the brain still owed', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.load(1);
    r.core.land(page('wiki', 'plans.md'));
    const first = r.lastDelivery(1);
    r.report(1, waitsForWiki);
    r.core.landIn(1, page('wiki', 'goals.md'));
    r.report(
      1,
      { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' },
      first,
    );

    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([
      {
        kind: 'main',
        target: { kind: 'brain', brain: cloudBrain(2), path: '/acme/wiki' },
        bounds: FRAME,
      },
      { ...savedWiki, bounds: { ...FRAME, x: FRAME.x + 28, y: FRAME.y + 28 } },
    ]);
  });

  test('that shows another brain in a maximized window saves the owed brain in a frame that is not maximized', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    const maximized = { ...FRAME, isMaximized: true };
    r.frames.set(1, maximized);
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.load(1);
    r.core.land(page('wiki', 'plans.md'));
    const first = r.lastDelivery(1);
    r.report(1, waitsForWiki);
    r.core.landIn(1, page('wiki', 'goals.md'));
    r.report(
      1,
      { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' },
      first,
    );

    r.core.saveWindows();

    expect(r.state().savedWindows?.map(({ bounds }) => bounds)).toEqual([
      maximized,
      { ...FRAME, x: FRAME.x + 28, y: FRAME.y + 28 },
    ]);
  });

  test('that reaches a restored window whose page restarts waits for a report of the new page, also when another window reports first', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.load(1);
    r.core.land(page('wiki', 'plans.md'));
    r.report(1, { kind: 'brain', brain: cloudBrainRef(3), name: 'Roadmap', path: '/acme/roadmap' });
    r.load(1);
    r.core.openNewWindow();
    r.report(2, { kind: 'home', place: { host: 'device' } });
    expect(r.opened).toHaveLength(2);

    r.report(1, { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' });

    expect(r.opened.map(({ target }) => target)).toEqual([
      { kind: 'brain', brain: cloudBrain(1) },
      null,
      { kind: 'brain', brain: cloudBrain(1) },
    ]);
  });

  test('that the reader leaves for Settings restores nothing, also when the window shows another brain at that name later', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.core.land(page('wiki', 'plans.md'));
    r.load(1);
    r.report(1, waitsForWiki);

    r.report(1, { kind: 'other', place: null, settings: true });
    r.report(1, { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' });

    expect(r.opened).toHaveLength(1);
  });

  test('that the reader leaves for a local brain restores nothing, also when the window shows a Cloud brain later', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.core.land(page('wiki', 'plans.md'));
    r.load(1);

    r.report(1, { kind: 'brain', brain: localBrainRef(3), name: 'Notes' });
    r.report(1, { kind: 'brain', brain: cloudBrainRef(2), name: 'New wiki', path: '/acme/wiki' });

    expect(r.opened).toHaveLength(1);
  });

  test('to a window that a reloaded page brought back to its own brain no longer holds that window for the link', () => {
    const r = windowOnWiki();
    r.core.landIn(1, page('roadmap', 'plans.md'));
    r.load(1);
    showWiki(r);

    r.core.land(page('roadmap', 'plans.md'));

    expect(r.opened).toHaveLength(2);
  });

  test('goes again to the window that shows a guest file of that brain after it settled the first link', () => {
    const r = rig();
    r.core.openNewWindow();
    r.core.openNewWindow();
    const guest: WindowView = {
      kind: 'other',
      place: null,
      showsBrainAt: { server: ACCOUNT.server, path: '/acme/wiki' },
    };
    r.report(1, guest);
    r.report(2, waitsForWiki);
    r.core.land(page('wiki', 'plans.md'));
    r.report(1, guest, r.lastDelivery(1));

    r.core.land(page('wiki', 'goals.md'));

    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('wiki', 'goals.md') });
  });

  test('of the new name of a renamed brain lands on the restored window that showed it', () => {
    const first = windowOnWiki();
    first.report(1, {
      kind: 'brain',
      brain: cloudBrainRef(1),
      name: 'Wiki',
      path: '/acme/wiki',
      currentPath: '/acme/team-wiki',
    });
    first.core.saveWindows();
    const r = rig(first.state());
    r.core.restoreSavedWindows({ fileExists: () => true });
    r.core.land(page('team-wiki', 'plans.md'));
    expect(r.opened).toHaveLength(1);
    expect(r.load(1)).toEqual(page('team-wiki', 'plans.md'));
  });

  test.each([
    ['Settings', { kind: 'other', place: null, settings: true }, null],
    [
      'Home',
      { kind: 'home', place: { host: 'device' } },
      { kind: 'home', place: { host: 'device' } },
    ],
  ] as const)(
    'that waits for sign-in no longer holds the restored window once it goes to %s',
    (_name, view, target) => {
      const r = rig(setSavedWindows(emptyState(), [savedWiki]));
      r.core.restoreSavedWindows({ fileExists: () => true });
      r.core.land(page('wiki', 'plans.md'));
      r.report(1, waitsForWiki);
      r.report(1, view);
      r.core.saveWindows();
      expect(r.state().savedWindows).toEqual([{ kind: 'main', target, bounds: FRAME }]);
    },
  );

  test('clicked in a window on its way to another brain: one of that brain joins it, one of the brain it leaves opens its own window', () => {
    const r = windowOnWiki();
    r.core.landIn(1, page('roadmap', 'plans.md'));
    r.core.land(page('roadmap', 'goals.md'));
    r.core.land(page('wiki', 'plans.md'));
    expect(r.sent()).toEqual([
      { id: 1, target: page('roadmap', 'plans.md') },
      { id: 1, target: page('roadmap', 'goals.md') },
    ]);
    expect(r.opened.map(({ target }) => target)).toEqual([null, page('wiki', 'plans.md')]);
  });

  test('that the window did not follow leaves it known by the brain it shows', () => {
    const r = windowOnWiki();
    r.core.landIn(1, page('roadmap', 'plans.md'));
    r.core.targetNotFollowed(1, r.lastDelivery(1));
    r.core.land(page('wiki', 'plans.md'));
    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('wiki', 'plans.md') });
    expect(r.opened).toHaveLength(1);
  });

  test('to the brain a window already shows, sent while it opened another brain, leaves that window first in line for its brain', () => {
    const r = rig();
    r.core.openNewWindow();
    r.core.openNewWindow();
    r.report(2, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' });
    showWiki(r);
    r.core.landIn(1, page('roadmap', 'plans.md'));
    r.core.landIn(1, page('wiki', 'plans.md'));

    r.core.land(page('wiki', 'goals.md'));

    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('wiki', 'goals.md') });
  });

  test('a refusal of the first of two links to one brain leaves the window known by the second, and the latest refusal releases it', () => {
    const r = windowOnWiki();
    const roadmap: WindowTarget = { kind: 'brain', brain: cloudBrain(3) };
    r.core.landIn(1, roadmap);
    const first = r.lastDelivery(1);
    r.core.landIn(1, roadmap);

    r.core.targetNotFollowed(1, first);
    r.core.land(roadmap);
    expect(r.opened).toHaveLength(1);

    r.core.targetNotFollowed(1, r.lastDelivery(1));
    r.core.land(roadmap);
    expect(r.opened).toHaveLength(2);
  });

  test('of a renamed brain stays saved by both its names after the restored window reports it by id at sign-in', () => {
    const renamed: SavedWindow = {
      kind: 'main',
      target: {
        kind: 'brain',
        brain: cloudBrain(1),
        path: '/acme/wiki',
        currentPath: '/acme/team-wiki',
      },
      bounds: FRAME,
    };
    const r = rig(setSavedWindows(emptyState(), [renamed]));
    r.core.restoreSavedWindows(RESTORE);
    r.report(1, { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) });

    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([renamed]);
  });

  test('goes to the window that shows its brain before a more recent window that waits there for sign-in', () => {
    const r = rig();
    r.core.openNewWindow();
    r.core.openNewWindow();
    showWiki(r);
    r.report(2, waitsForWiki);

    r.core.land(page('wiki', 'plans.md'));

    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('wiki', 'plans.md') });
  });

  test('handed to a window on a workspace Home leaves that Home saved while the window opens the page', () => {
    const r = rig();
    r.core.openNewWindow();
    const home: WindowView = { kind: 'home', place: workspace('ws-1') };
    r.report(1, home);
    r.core.landIn(1, page('roadmap', 'plans.md'));

    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([
      { kind: 'main', target: { kind: 'home', place: workspace('ws-1') }, bounds: FRAME },
    ]);
  });

  test('by the former name of a renamed brain leaves the restore of that brain by id in place', () => {
    const renamed: SavedWindow = {
      kind: 'main',
      target: {
        kind: 'brain',
        brain: cloudBrain(1),
        path: '/acme/wiki',
        currentPath: '/acme/team-wiki',
      },
      bounds: FRAME,
    };
    const r = rig(setSavedWindows(emptyState(), [renamed]));
    r.core.restoreSavedWindows(RESTORE);

    r.core.land(page('wiki', 'plans.md'));

    expect(r.opened).toHaveLength(2);
    expect(r.load(1)).toEqual({ kind: 'brain', brain: cloudBrain(1) });
  });

  test('of a renamed brain stays saved by its former name after the restored window shows its current name', () => {
    const renamed: SavedWindow = {
      kind: 'main',
      target: {
        kind: 'brain',
        brain: cloudBrain(1),
        path: '/acme/wiki',
        currentPath: '/acme/team-wiki',
      },
      bounds: FRAME,
    };
    const r = rig(setSavedWindows(emptyState(), [renamed]));
    r.core.restoreSavedWindows(RESTORE);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/team-wiki' });

    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([renamed]);
  });

  test('keeps the window it was handed to through a report the window made before it handled the link', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } }, 0);
    r.core.landIn(1, page('roadmap', 'plans.md'));
    const handed = r.lastDelivery(1);
    r.report(
      1,
      { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' },
      handed - 1,
    );

    r.core.land(page('roadmap', 'goals.md'));
    expect(r.opened).toHaveLength(1);

    r.report(1, { kind: 'other', place: null }, r.lastDelivery(1));
    r.core.land(page('roadmap', 'goals.md'));
    expect(r.opened).toHaveLength(2);
  });

  test('goes again to the window that shows a file of that brain to a guest', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, {
      kind: 'other',
      place: null,
      showsBrainAt: { server: ACCOUNT.server, path: '/acme/wiki' },
    });

    r.core.land(page('wiki', 'plans.md'));

    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('wiki', 'plans.md') });
    expect(r.opened).toHaveLength(1);
  });

  test('goes to the window that shows a file of that brain to a guest before a more recent window that waits there for sign-in', () => {
    const r = rig();
    r.core.openNewWindow();
    r.core.openNewWindow();
    r.report(1, {
      kind: 'other',
      place: null,
      showsBrainAt: { server: ACCOUNT.server, path: '/acme/wiki' },
    });
    r.report(2, waitsForWiki);

    r.core.land(page('wiki', 'plans.md'));

    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('wiki', 'plans.md') });
  });

  test('by a name another brain took over goes to the window that shows that brain by its current name', () => {
    const r = rig();
    r.core.openNewWindow();
    r.core.openNewWindow();
    r.report(2, { kind: 'brain', brain: cloudBrainRef(2), name: 'Wiki', path: '/acme/wiki' });
    r.report(1, {
      kind: 'brain',
      brain: cloudBrainRef(1),
      name: 'Team wiki',
      path: '/acme/wiki',
      currentPath: '/acme/team-wiki',
    });

    r.core.land(page('wiki', 'plans.md'));

    expect(r.sent().at(-1)).toEqual({ id: 2, target: page('wiki', 'plans.md') });
  });

  test('to a file a guest opens leaves the brain the window showed before unsaved once the file shows', () => {
    const r = windowOnWiki();
    r.core.landIn(1, page('roadmap', 'plans.md'));
    r.report(
      1,
      {
        kind: 'other',
        place: null,
        showsBrainAt: { server: ACCOUNT.server, path: '/acme/roadmap' },
      },
      r.lastDelivery(1),
    );

    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([{ kind: 'main', target: null, bounds: FRAME }]);
  });

  test('to the brain a restored window waits to sign in to by id keeps that brain saved', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows(RESTORE);
    r.report(1, { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) });

    r.core.land(page('wiki', 'plans.md'));
    r.report(1, waitsForWiki, r.lastDelivery(1));
    r.core.saveWindows();

    expect(r.state().savedWindows).toEqual([savedWiki]);
  });

  test('goes to the window that shows its brain before a more recent window that signs in to it by id', () => {
    const r = rig(setSavedWindows(emptyState(), [savedWiki]));
    r.core.restoreSavedWindows(RESTORE);
    r.report(1, { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) });
    r.core.openNewWindow();
    r.report(2, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' });
    r.report(1, { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) });

    r.core.land(page('wiki', 'plans.md'));

    expect(r.sent().at(-1)).toEqual({ id: 2, target: page('wiki', 'plans.md') });
  });

  test('keeps the window it was handed to through a report without a handled link', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } });
    r.core.landIn(1, page('roadmap', 'plans.md'));
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' });

    r.core.land(page('roadmap', 'goals.md'));

    expect(r.opened).toHaveLength(1);
    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('roadmap', 'goals.md') });
  });

  test('a refusal of an earlier target leaves the window known by the newer target it was sent', () => {
    const r = windowOnWiki();
    r.core.landIn(1, page('roadmap', 'plans.md'));
    const refused = r.lastDelivery(1);
    r.core.landIn(1, page('handbook', 'intro.md'));
    r.core.targetNotFollowed(1, refused);
    r.core.land(page('handbook', 'faq.md'));
    expect(r.sent().at(-1)).toEqual({ id: 1, target: page('handbook', 'faq.md') });
    expect(r.opened).toHaveLength(1);
  });
});

describe('landing in a chosen window', () => {
  const cloudTarget: WindowTarget = { kind: 'brain', brain: cloudBrain(3) };

  test('the chosen window takes the target and comes forward, even when a Home window could take it', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: localBrainRef(1), name: 'Notes' });
    r.core.openNewWindow();
    r.report(2, { kind: 'home', place: { host: 'device' } });

    r.core.landIn(1, cloudTarget);

    expect(r.sent()).toEqual([{ id: 1, target: cloudTarget }]);
    expect(r.raised).toEqual([1]);
    expect(r.opened).toHaveLength(2);
  });

  test('when the move window is gone the other window receives an ordinary brain target', () => {
    const r = rig();
    const brain = localBrain(1);
    const origin = r.core.openNewWindow();
    r.report(origin, { kind: 'brain', brain, name: 'Notes' });
    const other = r.core.openWindowAt({ kind: 'brain', brain });
    r.report(other, { kind: 'brain', brain, name: 'Notes' });
    r.destroy(origin);

    r.core.landIn(origin, { kind: 'brain', brain, reopenAfterMove: true });

    expect(r.sent()).toEqual([{ id: other, target: { kind: 'brain', brain } }]);
  });

  test('a chosen window that is gone leaves the target to the usual landing', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: localBrainRef(1), name: 'Notes' });
    r.core.openNewWindow();
    r.report(2, { kind: 'home', place: { host: 'device' } });
    r.destroy(1);

    r.core.landIn(1, cloudTarget);

    expect(r.sent()).toEqual([{ id: 2, target: cloudTarget }]);
    expect(r.raised).toEqual([2]);
    expect(r.opened).toHaveLength(2);
  });
});

describe('restoring the saved windows', () => {
  const savedWindows: SavedWindow[] = [
    { kind: 'main', target: { kind: 'brain', brain: cloudBrain(1) }, bounds: FRAME },
    { kind: 'lone-file', path: '/notes/todo.md', bounds: null },
    { kind: 'main', target: { kind: 'home', place: workspace('ws_one') }, bounds: null },
    { kind: 'note', brain: cloudBrain(1), path: storedDocumentPath('plans/q3.md'), bounds: FRAME },
    { kind: 'main', target: null, bounds: null },
  ];

  test('each saved window reopens with its target and its own frame, the most recently used raised, and the list is used once', () => {
    const r = rig(setSavedWindows(emptyState(), savedWindows));
    expect(r.core.restoreSavedWindows(RESTORE).restored).toBe(5);
    expect(r.opened).toEqual([
      { id: 1, target: null, placement: { bounds: null } },
      { id: 2, target: { kind: 'home', place: workspace('ws_one') }, placement: { bounds: null } },
      { id: 3, target: { kind: 'brain', brain: cloudBrain(1) }, placement: { bounds: FRAME } },
    ]);
    expect(r.loneFilesOpened).toEqual([{ path: '/notes/todo.md', placement: { bounds: null } }]);
    expect(r.notesRestored).toEqual([
      [{ brain: cloudBrain(1), path: storedDocumentPath('plans/q3.md'), bounds: FRAME }],
    ]);
    expect(r.raised).toEqual([3]);
    expect(r.state().savedWindows).toBeNull();
  });

  test('a click that started the app lands after the restore, on the restored window at its brain, which starts at the click', () => {
    const r = rig(setSavedWindows(emptyState(), savedWindows));
    r.core.restoreSavedWindows(RESTORE);
    const thread: WindowTarget = {
      kind: 'brain',
      brain: cloudBrain(1),
      destination: { kind: 'thread', thread: 'thread_1' },
    };
    r.core.land(thread);
    expect(r.opened).toHaveLength(3);
    expect(r.sent()).toEqual([]);
    expect(r.load(3)).toEqual(thread);
  });

  test('a click that started the app reaches a restored Home window whose page has not loaded yet', () => {
    const r = rig(
      setSavedWindows(emptyState(), [
        { kind: 'main', target: { kind: 'home', place: { host: 'device' } }, bounds: null },
      ]),
    );
    r.core.restoreSavedWindows(RESTORE);
    r.core.land(brainTarget(localBrain(1)));
    expect(r.opened).toHaveLength(1);
    expect(r.load(1)).toEqual(brainTarget(localBrain(1)));
  });

  test('a saved lone file that is no longer on disk is not reopened; the rest are', () => {
    const r = rig(setSavedWindows(emptyState(), savedWindows));
    const restoring = r.core.restoreSavedWindows({
      fileExists: (path) => path !== '/notes/todo.md',
    });
    expect(restoring.restored).toBe(4);
    expect(r.loneFilesOpened).toEqual([]);
    expect(r.opened).toHaveLength(3);
  });

  test('a target no restored window shows gets its own window', () => {
    const r = rig(setSavedWindows(emptyState(), savedWindows.slice(0, 1)));
    r.core.restoreSavedWindows(RESTORE);
    r.core.land(brainTarget(localBrain(9)));
    expect(r.opened.map(({ target }) => target)).toEqual([
      { kind: 'brain', brain: cloudBrain(1) },
      brainTarget(localBrain(9)),
    ]);
  });
});

describe('saving the windows at quit', () => {
  test('each window is saved by what it shows, in the order last used, with its own frame, and a later save replaces an earlier one', () => {
    const r = rig();
    for (let n = 0; n < 6; n += 1) r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    r.report(2, { kind: 'signed-out-cloud-brain', brain: cloudBrain(2) });
    r.report(3, { kind: 'home', place: { host: 'device' } });
    r.report(4, { kind: 'other', place: workspace('ws_two') });
    r.report(5, { kind: 'other', place: null });
    r.openLoneFiles.push({ path: '/notes/todo.md', bounds: FRAME });
    r.openNotes.push({ brain: localBrain(3), path: storedDocumentPath('today.md'), bounds: null });
    r.core.saveWindows();
    r.report(1, { kind: 'brain', brain: localBrainRef(7), name: 'Later' });
    r.core.saveWindows();
    expect(r.state().savedWindows).toEqual([
      { kind: 'main', target: { kind: 'brain', brain: localBrain(7) }, bounds: FRAME },
      { kind: 'main', target: null, bounds: null },
      { kind: 'main', target: { kind: 'home', place: workspace('ws_two') }, bounds: null },
      { kind: 'main', target: { kind: 'home', place: { host: 'device' } }, bounds: null },
      { kind: 'main', target: { kind: 'brain', brain: cloudBrain(2) }, bounds: null },
      { kind: 'main', target: null, bounds: null },
      { kind: 'lone-file', path: '/notes/todo.md', bounds: FRAME },
      { kind: 'note', brain: localBrain(3), path: storedDocumentPath('today.md'), bounds: null },
    ]);
  });

  test('a Home window handed a brain that goes there and comes back to Home is saved at Home', () => {
    const r = rig();
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } });
    r.core.land({
      kind: 'brain',
      brain: cloudBrain(1),
      destination: { kind: 'doc', path: storedDocumentPath('plan.md') },
    });
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    r.report(1, { kind: 'home', place: { host: 'device' } });
    r.core.saveWindows();
    expect(r.state().savedWindows).toEqual([
      { kind: 'main', target: { kind: 'home', place: { host: 'device' } }, bounds: FRAME },
    ]);
  });
});
