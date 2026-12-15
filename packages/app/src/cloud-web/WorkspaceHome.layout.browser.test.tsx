import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  answerDesktopAccount,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { shellQueries } from './shell-data';
import { localBrain } from './this-mac-home.test-helper';

const workspace = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const seededBrains = ['Field notes', 'Handbook', 'Roadmap'].map((name, index) => ({
  workspaceId: workspace.workspaceId,
  brainId: `00000000-0000-4000-8000-00000000000${index}`,
  name,
  alias: name.toLowerCase().replace(' ', '-'),
}));

withAppStylesheet();
beforeEach(startPageSessionAfresh);
afterEach(cleanupCloudWeb);

async function expectCenteredCards(section: string, card: string) {
  const group = await screen.findByRole('region', { name: section });
  await within(group).findByRole('link', { name: card });
  const cards = within(group).getAllByRole('listitem');
  const pane = screen.getByRole('main');
  for (const [width, height] of [
    [1280, 800],
    [1680, 1050],
  ] as const) {
    await page.viewport(width, height);
    const bounds = pane.getBoundingClientRect();
    const above =
      within(pane).getByRole('heading', { level: 1 }).getBoundingClientRect().top - bounds.top;
    const below =
      bounds.bottom - Math.max(...cards.map((item) => item.getBoundingClientRect().bottom));
    expect(above).toBeGreaterThan(0);
    expect(Math.abs(above - below)).toBeLessThanOrEqual(2);
  }
}

function sharedGuides(owner: typeof workspace, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    workspace: owner,
    id: `00000000-0000-4000-8000-00000000001${index}`,
    brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
    title: `Guide ${index + 1}`,
    url: `https://example.com/${owner.alias}/handbook/~/guide-${index + 1}`,
    sharedBy: { userId: 'user-sharer', name: 'Lee', image: null, email: 'sharer@example.test' },
    grantVersion: 'grant_1',
    sharedAt: '2026-11-03T14:29:52Z',
    createdAt: '2026-11-03T14:29:52Z',
  }));
}

test('centers the workspace greeting and recent brains together', async () => {
  renderCloudWebAt('/acme', { workspaces: [workspace], brains: seededBrains });
  await expectCenteredCards('Jump back in', 'Roadmap');
});

test('centers the guest greeting and shared files together', async () => {
  const guestWorkspace = { workspaceId: 'ws_review', alias: 'review', name: 'Review' };
  renderCloudWebAt('/review', {
    workspaces: [workspace],
    brains: seededBrains,
    sharedFilePages: [sharedGuides(guestWorkspace, 3)],
  });
  await expectCenteredCards('Shared with you', 'Guide 3');
});

test('keeps the group in place when the shared files arrive after the brains', async () => {
  await page.viewport(1680, 1050);
  let sharedRead: { readonly reached: Promise<unknown>; release(): void } | undefined;
  const greetingTops: { cards?: number; shared?: number } = {};
  const recorder = new MutationObserver(() => {
    const pane = document.querySelector('main');
    const greeting = pane?.querySelector('h1');
    if (pane === null || greeting === null || greeting === undefined) return;
    const top = greeting.getBoundingClientRect().top;
    if (
      greetingTops.cards === undefined &&
      within(pane).queryAllByRole('link', { name: 'Roadmap' }).length > 0
    )
      greetingTops.cards = top;
    if (
      greetingTops.shared === undefined &&
      within(pane).queryAllByRole('link', { name: 'Guide 2' }).length > 0
    )
      greetingTops.shared = top;
  });
  recorder.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => recorder.disconnect());
  renderCloudWebAt(
    '/acme',
    {
      workspaces: [workspace],
      brains: seededBrains,
      sharedFilePages: [sharedGuides(workspace, 2)],
    },
    undefined,
    (fake) => {
      sharedRead = fake.hold('me.sharedDocuments.list');
    },
  );
  if (sharedRead === undefined) throw new Error('The shared files read was not held');
  await sharedRead.reached;
  const brains = shellQueries(SETTINGS_API_ACCOUNT.userId).brains(workspace.workspaceId);
  await waitFor(() => expect(queryClient.getQueryState(brains.queryKey)?.status).toBe('success'));
  await new Promise((resolve) => requestAnimationFrame(resolve));
  await new Promise((resolve) => requestAnimationFrame(resolve));
  sharedRead.release();
  const shared = await screen.findByRole('region', { name: 'Shared with you' });
  await within(shared).findByRole('link', { name: 'Guide 2' });
  expect(greetingTops.shared).toBeDefined();
  expect(greetingTops.cards).toBe(greetingTops.shared);
});

test('keeps the greeting and last shared page reachable when Home overflows', async () => {
  await page.viewport(1280, 800);
  const sharedFiles = sharedGuides(workspace, 6);
  renderCloudWebAt('/acme', {
    workspaces: [workspace],
    brains: seededBrains,
    sharedFilePages: [sharedFiles],
  });
  const recent = await screen.findByRole('region', { name: 'Jump back in' });
  await within(recent).findByRole('link', { name: 'Roadmap' });
  const shared = await screen.findByRole('region', { name: 'Shared with you' });
  const lastGuide = await within(shared).findByRole('link', { name: 'Guide 6' });
  const pane = screen.getByRole('main');
  const bounds = pane.getBoundingClientRect();
  const greeting = within(pane).getByRole('heading', { level: 1 }).getBoundingClientRect();
  expect(pane.scrollTop).toBe(0);
  expect(greeting.top).toBeGreaterThanOrEqual(bounds.top);
  expect(greeting.bottom).toBeLessThan(bounds.bottom);
  expect(lastGuide.getBoundingClientRect().bottom).toBeGreaterThan(bounds.bottom);
  const scrolled = new Promise((resolve) => {
    pane.addEventListener('scrollend', resolve, { once: true });
  });
  await userEvent.wheel(pane, { delta: { y: pane.scrollHeight } });
  await scrolled;
  expect(lastGuide.getBoundingClientRect().bottom).toBeLessThanOrEqual(bounds.bottom);
});

test('centers the device greeting and recent brains together', async () => {
  await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/this-device/',
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      endpoint.answerLocal('brains.list', () => ({
        items: seededBrains.map((brain) => localBrain(brain.brainId, brain.name)),
        nextCursor: null,
      }));
    },
  });
  await expectCenteredCards('Jump back in', 'Roadmap');
});

test('centers the device group in the space below the arrival notice', async () => {
  await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'this-mac-home',
      arrival: { kind: 'folder-not-a-brain', folder: '/Users/ada/Documents/Notes' },
    },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      endpoint.answerLocal('brains.list', () => ({
        items: seededBrains.map((brain) => localBrain(brain.brainId, brain.name)),
        nextCursor: null,
      }));
    },
  });
  const group = await screen.findByRole('region', { name: 'Jump back in' });
  await within(group).findByRole('link', { name: 'Roadmap' });
  const pane = screen.getByRole('main');
  const notice = within(pane).getByRole('button', { name: 'Dismiss' }).parentElement;
  if (notice === null) throw new Error('The Dismiss button sits outside its notice');
  const cards = within(group).getAllByRole('listitem');
  await page.viewport(1680, 1050);
  const above =
    within(pane).getByRole('heading', { level: 1 }).getBoundingClientRect().top -
    notice.getBoundingClientRect().bottom;
  const below =
    pane.getBoundingClientRect().bottom -
    Math.max(...cards.map((item) => item.getBoundingClientRect().bottom));
  expect(above).toBeGreaterThan(0);
  expect(Math.abs(above - below)).toBeLessThanOrEqual(2);
});
