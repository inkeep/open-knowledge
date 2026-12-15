import { afterEach, expect, onTestFinished, test } from 'vitest';
import {
  currentRoute,
  pageRoutesInPath,
  pushRoute,
  pushRouteClosingSettings,
  routeHref,
  subscribeRoute,
  writeRouteWithoutNavigation,
} from './app-route';
import { brainScopeFromPath, switchBrainScope } from './brain-scope';

const BRAIN_ID = '11111111-2222-4333-8444-555555555555';

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

test('a page at an alias brain address links to the page in its path', () => {
  switchBrainScope(brainScopeFromPath('/acme/handbook/'));
  expect(pageRoutesInPath()).toBe(true);
  expect(routeHref('#/docs/onboarding')).toBe('/acme/handbook/~/docs/onboarding');
});

test.each(['brains', 'projects'])(
  'a page at a /%s/<id> address keeps its page links in the hash',
  (root) => {
    switchBrainScope(brainScopeFromPath(`/${root}/${BRAIN_ID}/`));
    expect(pageRoutesInPath()).toBe(false);
    expect(routeHref('#/docs/onboarding')).toBe('#/docs/onboarding');
  },
);

function shownAddress(): string {
  return `${window.location.pathname}${window.location.search}`;
}

function nextPopState(): Promise<void> {
  return new Promise((resolve) =>
    window.addEventListener('popstate', () => resolve(), { once: true }),
  );
}

test('a note restored behind open brain settings keeps them open in one history entry, and Back closes them', async () => {
  const original = window.location.href;
  try {
    switchBrainScope(brainScopeFromPath('/acme/handbook/'));
    window.history.pushState({}, '', '/acme/handbook/?settings=people');

    pushRoute('#/notes');

    expect(shownAddress()).toBe('/acme/handbook/~/notes?settings=people');
    expect(window.history.state?.brainSettingsOpenedHere).toBe(false);
    const back = nextPopState();
    window.history.back();
    await back;
    expect(shownAddress()).toBe('/acme/handbook/');
  } finally {
    window.history.replaceState(null, '', original);
  }
});

test('a note someone asks to see closes open brain settings', () => {
  const original = window.location.href;
  try {
    switchBrainScope(brainScopeFromPath('/acme/handbook/'));
    window.history.pushState({}, '', '/acme/handbook/~/notes?settings=people');

    pushRouteClosingSettings('#/plan');

    expect(shownAddress()).toBe('/acme/handbook/~/plan');
  } finally {
    window.history.replaceState(null, '', original);
  }
});

test.each([
  ['with', () => pushRoute('#/plan')],
  ['without', () => writeRouteWithoutNavigation('push', '#/plan', {})],
])(
  'a This Mac note opened behind open brain settings %s announcing it keeps them open in one history entry',
  async (_announcing, openNote) => {
    const original = window.location.href;
    try {
      switchBrainScope(brainScopeFromPath(`/this-device/${BRAIN_ID}/`));
      window.history.pushState({}, '', `/this-device/${BRAIN_ID}/?settings=preferences#/notes`);

      openNote();

      expect(`${shownAddress()}${window.location.hash}`).toBe(
        `/this-device/${BRAIN_ID}/?settings=preferences#/plan`,
      );
      const back = nextPopState();
      window.history.back();
      await back;
      expect(`${shownAddress()}${window.location.hash}`).toBe(`/this-device/${BRAIN_ID}/#/notes`);
    } finally {
      window.history.replaceState(null, '', original);
    }
  },
);

test('a This Mac note opened behind open brain settings tells the editor once', async () => {
  const original = window.location.href;
  try {
    switchBrainScope(brainScopeFromPath(`/this-device/${BRAIN_ID}/`));
    window.history.pushState({}, '', `/this-device/${BRAIN_ID}/?settings=preferences#/notes`);
    const heard: string[] = [];
    onTestFinished(subscribeRoute((previous) => heard.push(`${previous} to ${currentRoute()}`)));

    pushRoute('#/plan');

    await expect.poll(() => heard).toEqual(['#/notes to #/plan']);
  } finally {
    window.history.replaceState(null, '', original);
  }
});

test('closing the last This Mac note behind open brain settings goes home in the same page', async () => {
  const original = window.location.href;
  try {
    switchBrainScope(brainScopeFromPath(`/this-device/${BRAIN_ID}/`));
    window.history.pushState({}, '', `/this-device/${BRAIN_ID}/?settings=preferences#/notes`);
    const heard: string[] = [];
    onTestFinished(subscribeRoute((previous) => heard.push(`${previous} to ${currentRoute()}`)));

    pushRoute('');

    await expect.poll(() => heard).toEqual(['#/notes to ']);
    expect(shownAddress()).toBe(`/this-device/${BRAIN_ID}/?settings=preferences`);
    const back = nextPopState();
    window.history.back();
    await back;
    expect(`${shownAddress()}${window.location.hash}`).toBe(`/this-device/${BRAIN_ID}/#/notes`);
  } finally {
    window.history.replaceState(null, '', original);
  }
});
