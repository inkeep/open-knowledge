import { publicApiRefusalResponse } from '@inkeep/openknowledge-server/public-api-handler';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import { switchToWorkspace } from './brain-switch';
import { sidebarBrainRow } from './shell-brain-tree.test-helper';
import {
  closeShell,
  DOCS,
  LAUNCH,
  openShellAt,
  ROADMAP,
} from './shell-notification-toasts.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const HANDBOOK_PATH = '/docs/handbook';
const GUIDES = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c64',
  workspaceId: DOCS.workspaceId,
  name: 'Guides',
  alias: 'guides',
};
const GUIDES_PATH = `/${DOCS.alias}/${GUIDES.alias}`;
const SWITCH_KEPT_BRAIN =
  '[brain-session] the page could not sign in to the brain, so the switch kept the open brain';

afterEach(async () => {
  await closeShell();
  act(() => switchBrainScope(getBrainScope()));
});

function holdClassifications(...brainPaths: readonly string[]) {
  const held = new Map(
    brainPaths.map((brainPath) => {
      const [, workspace, brain] = brainPath.split('/');
      const path: string = `/v1/workspaces/${workspace}/brains/${brain}`;
      return [
        path,
        {
          projectPath: brainPath,
          answer: Promise.withResolvers<'admit' | 'refuse' | 'unavailable'>(),
        },
      ] as const;
    }),
  );
  const asked: string[] = [];
  const answered: string[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      const gate = held.get(url.pathname);
      if (gate === undefined) return previous(input, init);
      asked.push(gate.projectPath);
      const answer = await gate.answer.promise;
      answered.push(gate.projectPath);
      if (answer === 'unavailable') return new Response('Gateway refusal', { status: 401 });
      const alias = gate.projectPath.split('/').at(-1);
      const brain = [ROADMAP, LAUNCH, GUIDES].find((entry) => entry.alias === alias);
      const brainId = brain?.brainId ?? '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c63';
      url.pathname = `/v1/brains/${brainId}`;
      return answer === 'admit' ? previous(url, init) : publicApiRefusalResponse('NOT_FOUND');
    }),
  );
  routePublicApiRequests(window, (_scope, url, init) => fetch(url, init));
  const answer = (brainPath: string, value: 'admit' | 'refuse' | 'unavailable') => {
    for (const gate of held.values()) {
      if (gate.projectPath === brainPath) gate.answer.resolve(value);
    }
  };
  return {
    asked: (): readonly string[] => [...asked],
    answered: (): readonly string[] => [...answered],
    refuse: (brainPath: string) => answer(brainPath, 'refuse'),
    unavailable: (brainPath: string) => answer(brainPath, 'unavailable'),
    admit: (brainPath: string) => answer(brainPath, 'admit'),
  };
}

function sidebarRow(name: string): Promise<HTMLElement> {
  return waitFor(() => sidebarBrainRow(name));
}

function failureToast(title: string): HTMLElement | undefined {
  return shownNoticeCards().find(
    (shown) => shown.dataset.type === 'error' && shown.textContent?.includes(title),
  );
}

function switchStatus(): string {
  return document.querySelector('[data-slot="shell-switch-status"]')?.textContent ?? '';
}

function resolvedPaths(router: Awaited<ReturnType<typeof openShellAt>>['router']) {
  const resolved: string[] = [];
  const unsubscribe = router.subscribe('onResolved', ({ toLocation }) => {
    resolved.push(toLocation.pathname);
  });
  onTestFinished(unsubscribe);
  return (): readonly string[] => resolved.map((path) => path);
}

async function chooseWorkspaceSettings(router: Awaited<ReturnType<typeof openShellAt>>['router']) {
  const settings = within(screen.getByRole('navigation', { name: 'Workspace' })).getByRole('link', {
    name: 'Settings',
  });
  const settingsPath = new URL(settings.getAttribute('href') ?? '', location.href).pathname;
  expect(settingsPath.startsWith('/acme/~/settings/')).toBe(true);
  await userEvent.click(settings);
  await waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe(settingsPath));
  return settingsPath;
}

function landingOn(brain: { readonly alias: string; readonly name: string }) {
  return {
    workspace: DOCS.alias,
    name: DOCS.name,
    landing: async () => ({
      workspace: DOCS.alias,
      brain: brain.alias,
      name: brain.name,
      refreshBrains: () => {},
      focus: 'stay' as const,
    }),
  };
}

test('a sidebar click moves the URL to the brain before its access check answers', async () => {
  const shell = await openShellAt('/acme');
  const classifications = holdClassifications(`/acme/${ROADMAP.alias}`);

  await userEvent.click(await sidebarRow(ROADMAP.name));

  await waitFor(() => expect(shell.router.state.location.pathname).toBe(`/acme/${ROADMAP.alias}/`));
  expect(classifications.answered()).toEqual([]);

  classifications.refuse(`/acme/${ROADMAP.alias}`);
  await screen.findByRole('heading', { name: "This brain isn't available" });
  expect(classifications.answered()).toEqual([`/acme/${ROADMAP.alias}`]);
});

test.each([
  { address: 'a malformed page', hash: '#/notes//plan' },
  { address: 'a dot-segment page', hash: '#/%2E%2E/plan' },
])('a refused brain opened at $address address says the page is unavailable', async ({ hash }) => {
  const shell = await openShellAt('/acme');
  const classifications = holdClassifications(`/acme/${LAUNCH.alias}`);
  classifications.refuse(`/acme/${LAUNCH.alias}`);

  act(() => shell.router.history.push(`/acme/${LAUNCH.alias}/${hash}`));

  await screen.findByRole('heading', { name: "This page isn't available" });
  expect(screen.queryByRole('heading', { name: "This brain isn't available" })).toBeNull();
});

test('a sidebar switch to a brain that refuses its access check shows the brain unavailable and says it could not open it', async () => {
  const shell = await openShellAt('/acme');
  const classifications = holdClassifications(`/acme/${LAUNCH.alias}`);
  classifications.refuse(`/acme/${LAUNCH.alias}`);

  await userEvent.click(await sidebarRow(LAUNCH.name));

  await screen.findByRole('heading', { name: "This brain isn't available" });
  expect(shell.router.state.resolvedLocation?.pathname).toBe(`/acme/${LAUNCH.alias}/`);
  expect(screen.getByRole('link', { name: 'Go to Home' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  await waitFor(() => expect(switchStatus()).toBe(`Couldn't open ${LAUNCH.name}`));
});

async function pressEnterOnSidebarRow(name: string): Promise<void> {
  const row = await sidebarRow(name);
  row.focus();
  expect((row.getRootNode() as ShadowRoot).activeElement).toBe(row);
  await userEvent.keyboard('{Enter}');
}

test('Enter on a sidebar brain that refuses its access check moves focus to the heading of the page that says it is not available', async () => {
  await openShellAt('/acme');
  const classifications = holdClassifications(`/acme/${LAUNCH.alias}`);
  classifications.refuse(`/acme/${LAUNCH.alias}`);

  await pressEnterOnSidebarRow(LAUNCH.name);

  const heading = await screen.findByRole('heading', {
    name: "This brain isn't available",
  });
  await waitFor(() => expect(switchStatus()).toBe(`Couldn't open ${LAUNCH.name}`));
  await waitFor(() => expect(document.activeElement).toBe(heading));
});

test('a control focused while the access check runs keeps focus when the sidebar brain turns out not to be available', async () => {
  const shell = await openShellAt('/acme');
  const classifications = holdClassifications(`/acme/${LAUNCH.alias}`);
  const outside = document.createElement('button');
  outside.textContent = 'Search';
  document.body.append(outside);
  onTestFinished(() => outside.remove());

  await pressEnterOnSidebarRow(LAUNCH.name);
  await waitFor(() => expect(shell.router.state.location.pathname).toBe(`/acme/${LAUNCH.alias}/`));
  outside.focus();
  classifications.refuse(`/acme/${LAUNCH.alias}`);

  await screen.findByRole('heading', { name: "This brain isn't available" });
  await waitFor(() => expect(switchStatus()).toBe(`Couldn't open ${LAUNCH.name}`));
  expect(document.activeElement).toBe(outside);
});

test('Enter on a Home card for a brain that refuses its access check moves focus to the heading of the page that says it is not available', async () => {
  await openShellAt('/acme');
  const classifications = holdClassifications(`/acme/${LAUNCH.alias}`);
  classifications.refuse(`/acme/${LAUNCH.alias}`);
  const card = await screen.findByRole('link', { name: LAUNCH.name });
  card.focus();

  await userEvent.keyboard('{Enter}');

  const heading = await screen.findByRole('heading', {
    name: "This brain isn't available",
  });
  await waitFor(() => expect(document.activeElement).toBe(heading));
  await waitFor(() => expect(switchStatus()).toBe(`Couldn't open ${LAUNCH.name}`));
  expect(document.activeElement).toBe(heading);
});

test('a gateway 401 during a workspace switch falls back to workspace Home without account login', async () => {
  const shell = await openShellAt('/acme');
  const navigations = recordDocumentNavigations();
  const classifications = holdClassifications(GUIDES_PATH);
  classifications.unavailable(GUIDES_PATH);

  await act(() => switchToWorkspace(shell.router, landingOn(GUIDES)));

  expect(classifications.answered()).toEqual([GUIDES_PATH]);
  expect(shell.router.state.resolvedLocation?.pathname).toBe(`/${DOCS.alias}`);
  await waitFor(() => expect(failureToast("Couldn't open Guides")).toBeDefined());
  expect(navigations.urls()).toEqual([]);
});

test('Try again on a switch failure that fails again shows the new failure', async () => {
  const shell = await openShellAt('/acme');
  const classifications = holdClassifications(GUIDES_PATH);
  classifications.unavailable(GUIDES_PATH);
  await act(() => switchToWorkspace(shell.router, landingOn(GUIDES)));
  const first = await waitFor(() => {
    const shown = failureToast("Couldn't open Guides");
    expect(shown).toBeDefined();
    return shown as HTMLElement;
  });

  await userEvent.click(within(first).getByRole('button', { name: 'Try again' }));

  await waitFor(() => expect(classifications.answered()).toEqual([GUIDES_PATH, GUIDES_PATH]));
  await waitFor(() => expect(first.isConnected).toBe(false));
  await act(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  expect(failureToast("Couldn't open Guides")).toBeDefined();
});

test('a failure shown on a workspace Home stays gone after you leave that page and come back', async () => {
  const failureTitle = "Couldn't open Guides";
  const shell = await openShellAt('/acme');
  const viewport = page.getByRole('region', { name: 'Notifications', exact: true }).element();
  const events = recordLiveRegions();
  const failureWrites = () =>
    events().filter(
      ({ kind, element, state }) =>
        kind === 'write' && element === viewport && state.text.includes(failureTitle),
    );
  const classifications = holdClassifications(GUIDES_PATH);
  classifications.unavailable(GUIDES_PATH);

  await act(() => switchToWorkspace(shell.router, landingOn(GUIDES)));
  expect(shell.router.state.resolvedLocation?.pathname).toBe(`/${DOCS.alias}`);
  await waitFor(() => expect(failureToast(failureTitle)).toBeDefined());

  const initialWrites = failureWrites();
  expect(initialWrites.length).toBeGreaterThan(0);
  await act(() => shell.router.navigate({ to: '/~/account' }));
  await waitFor(() => {
    expect(shell.router.state.resolvedLocation?.pathname).toBe('/~/account');
    expect(failureToast(failureTitle)).toBeUndefined();
  });
  await act(async () => shell.router.history.back());
  await waitFor(() => expect(shell.router.state.resolvedLocation?.pathname).toBe(`/${DOCS.alias}`));

  expect(failureToast(failureTitle)).toBeUndefined();
  expect(failureWrites()).toEqual(initialWrites);
});

test('a workspace chosen while a sidebar switch still waits on its access check withdraws that switch, which never shows', async () => {
  const shell = await openShellAt('/acme');
  const resolved: string[] = [];
  const unsubscribe = shell.router.subscribe('onResolved', ({ toLocation }) => {
    resolved.push(toLocation.pathname);
  });
  const classifications = holdClassifications(`/acme/${ROADMAP.alias}`, HANDBOOK_PATH);

  await userEvent.click(await sidebarRow(ROADMAP.name));
  await waitFor(() => expect(shell.router.state.location.pathname).toBe(`/acme/${ROADMAP.alias}/`));

  const switching = switchToWorkspace(shell.router, {
    workspace: DOCS.alias,
    name: DOCS.name,
    landing: async () => ({
      workspace: DOCS.alias,
      brain: 'handbook',
      name: 'Handbook',
      refreshBrains: () => {},
      focus: 'stay',
    }),
  });
  await waitFor(() => expect(shell.router.state.location.pathname).toBe('/acme'));

  classifications.refuse(`/acme/${ROADMAP.alias}`);
  await waitFor(() => expect(classifications.answered()).toEqual([`/acme/${ROADMAP.alias}`]));
  classifications.refuse(HANDBOOK_PATH);
  await act(() => switching);

  await waitFor(() => expect(shell.router.state.resolvedLocation?.pathname).toBe(`/${DOCS.alias}`));
  unsubscribe();
  expect(resolved.filter((path) => path.startsWith(`/acme/${ROADMAP.alias}`))).toEqual([]);
  await waitFor(() => expect(failureToast("Couldn't open Handbook")).toBeDefined());

  expect(shell.router.history.length).toBe(2);
  act(() => shell.router.history.back());
  await waitFor(() => expect(shell.router.state.resolvedLocation?.pathname).toBe('/acme'));
  expect(shell.router.history.canGoBack()).toBe(false);
});

test('a workspace switch that lands on its Home never says the workspace could not open, even when Home arrives before the switch settles', async () => {
  const shell = await openShellAt('/acme');
  const navigate = shell.router.navigate.bind(shell.router);
  const saidOnArrival: string[] = [];
  vi.spyOn(shell.router, 'navigate').mockImplementation(async (options) => {
    await navigate(options);
    await waitFor(() => expect(switchStatus()).not.toBe(`Opening ${DOCS.name}`));
    saidOnArrival.push(switchStatus());
  });

  await act(() =>
    switchToWorkspace(shell.router, {
      workspace: DOCS.alias,
      name: DOCS.name,
      landing: async () => null,
    }),
  );

  expect(shell.router.state.resolvedLocation?.pathname).toBe(`/${DOCS.alias}`);
  expect(saidOnArrival).toEqual(['']);
  expect(switchStatus()).toBe('');
});

test('a page chosen while a workspace switch waits on its landing access check stays shown when that access check then refuses, and the abandoned switch reports nothing', async () => {
  const shell = await openShellAt('/acme');
  const warn = vi.spyOn(console, 'warn');
  const classifications = holdClassifications(HANDBOOK_PATH);

  const switching = switchToWorkspace(
    shell.router,
    landingOn({ alias: 'handbook', name: 'Handbook' }),
  );
  await waitFor(() => expect(classifications.asked()).toEqual([`${HANDBOOK_PATH}`]));
  expect(shell.router.state.location.pathname).toBe('/acme');

  const resolved = resolvedPaths(shell.router);
  const settingsPath = await chooseWorkspaceSettings(shell.router);
  expect(classifications.answered()).toEqual([]);

  classifications.refuse(HANDBOOK_PATH);
  await act(() => switching);

  expect(classifications.answered()).toEqual([`${HANDBOOK_PATH}`]);
  expect(resolved()).toEqual([settingsPath]);
  expect(shell.router.state.location.pathname).toBe(settingsPath);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(switchStatus()).not.toContain('Handbook');
  expect(warn).not.toHaveBeenCalledWith(SWITCH_KEPT_BRAIN, expect.anything());
});

test('a page chosen while a workspace switch preloads its admitted landing stays shown when the preload then completes, and the abandoned switch never navigates', async () => {
  const shell = await openShellAt('/acme', [GUIDES]);
  const classifications = holdClassifications(GUIDES_PATH);
  classifications.admit(GUIDES_PATH);
  const preload = shell.router.preloadRoute.bind(shell.router);
  const preloading = Promise.withResolvers<void>();
  const preloads: string[] = [];
  vi.spyOn(shell.router, 'preloadRoute').mockImplementation(async (options) => {
    preloads.push(shell.router.buildLocation(options).pathname);
    const preloaded = preload(options);
    await preloading.promise;
    return preloaded;
  });

  const switching = switchToWorkspace(shell.router, landingOn(GUIDES));
  await waitFor(() => expect(preloads).toEqual([`${GUIDES_PATH}/`]));
  expect(classifications.answered()).toEqual([`${GUIDES_PATH}`]);
  expect(shell.router.state.location.pathname).toBe('/acme');

  const resolved = resolvedPaths(shell.router);
  const settingsPath = await chooseWorkspaceSettings(shell.router);

  preloading.resolve();
  await act(() => switching);

  expect(resolved()).toEqual([settingsPath]);
  expect(shell.router.state.location.pathname).toBe(settingsPath);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(switchStatus()).not.toContain(GUIDES.name);
});
