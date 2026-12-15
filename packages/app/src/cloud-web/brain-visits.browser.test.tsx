import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { act, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { SETTINGS_API_ACCOUNT, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { forgetBrainEntryAnswers } from './brain-entry';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { sidebarBrainNames } from './shell-brain-tree.test-helper';
import { holdBrainSignIns } from './switcher-search.test-helper';

vi.mock('@/App', () => ({ BrainProviders: () => <output>Brain content</output> }));

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const ATLAS = {
  brainId: 'brn_01hzx3k8m2n4p6q8r0s2t4v6w8',
  workspaceId: ACME.workspaceId,
  name: 'Atlas',
  alias: 'atlas',
  lastOpenedAt: '2026-11-02T12:00:00.000Z',
};
const BEACON = {
  brainId: 'brn_01hzx3k8m2n4p6q8r0s2t4v6w9',
  workspaceId: ACME.workspaceId,
  name: 'Beacon',
  alias: 'beacon',
  lastOpenedAt: '2026-11-01T12:00:00.000Z',
};

afterEach(() => cleanupCloudWeb());

function visits(fake: SettingsApiFake) {
  return fake.requests.filter((request) => request.operation === 'me.brains.markOpened');
}

function visitedBrains(fake: SettingsApiFake): string[] {
  return visits(fake).map((request) => request.params.brainId ?? '');
}

function reads(fake: SettingsApiFake, operation: 'brains.list' | 'brains.get'): number {
  return fake.requests.filter((request) => request.operation === operation).length;
}

async function openCloudWebAt(path: string) {
  const shell = renderCloudWebAt(
    path,
    { workspaces: [ACME], brains: [ATLAS, BEACON] },
    holdBrainSignIns,
  );
  await shell.shownAt(path);
  const go = async (to: string) => {
    act(() => shell.router.history.push(to));
    await shell.shownAt(to);
  };
  return { ...shell, go };
}

test('entering Beacon, then Atlas, then Beacon records three visits through the signed-in account, each for the brain shown and each followed by one read of the list, and Home then lists Beacon first', async () => {
  const { fake, go } = await openCloudWebAt('/acme');
  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Atlas', 'Beacon']));
  const readsAtHome = reads(fake, 'brains.list');

  for (const [path, entered] of [
    ['/acme/beacon/', [BEACON]],
    ['/acme/atlas/', [BEACON, ATLAS]],
    ['/acme/beacon/', [BEACON, ATLAS, BEACON]],
  ] as const) {
    const listReads = reads(fake, 'brains.list');
    await go(path);
    await vi.waitFor(() => expect(reads(fake, 'brains.list')).toBeGreaterThan(listReads));
    expect(visitedBrains(fake)).toEqual(entered.map((brain) => brain.brainId));
  }
  await go('/acme');

  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Beacon', 'Atlas']));
  expect(reads(fake, 'brains.list')).toBe(readsAtHome + 3);
  expect(
    visits(fake).map(({ scope, destination, init }) => ({
      scope,
      destination,
      account: new Headers(init.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
    })),
  ).toEqual(
    Array.from({ length: 3 }, () => ({
      scope: 'account',
      destination: '',
      account: SETTINGS_API_ACCOUNT.userId,
    })),
  );
});

test('entering Beacon lists it first as soon as the visit is recorded, while the list is still being read again', async () => {
  const { fake, go } = await openCloudWebAt('/acme');
  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Atlas', 'Beacon']));
  const reread = fake.hold('brains.list', { phase: 'request' });
  onTestFinished(() => reread.release());

  await go('/acme/beacon/');
  await reread.reached;
  expect(visitedBrains(fake)).toEqual([BEACON.brainId]);
  await go('/acme');

  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Beacon', 'Atlas']));
});

test('Home, then Beacon, then Home, then Beacon records two visits, one each time Beacon starts showing', async () => {
  const { fake, go } = await openCloudWebAt('/acme');

  await go('/acme/beacon/');
  await vi.waitFor(() => expect(visitedBrains(fake)).toEqual([BEACON.brainId]));
  await go('/acme');
  await go('/acme/beacon/');

  await vi.waitFor(() => expect(visitedBrains(fake)).toEqual([BEACON.brainId, BEACON.brainId]));
});

test('inside a brain, moving to another of its documents, a fresh check of access that answers the same membership, and preloading another brain record no further visit', async () => {
  const { router, fake } = await openCloudWebAt('/acme/atlas/');
  await vi.waitFor(() => expect(visitedBrains(fake)).toEqual([ATLAS.brainId]));

  act(() => router.history.push('/acme/atlas/#roadmap'));
  await vi.waitFor(() => expect(router.state.resolvedLocation?.hash).toBe('roadmap'));

  const accessReads = reads(fake, 'brains.get');
  await act(async () => {
    forgetBrainEntryAnswers();
    await router.invalidate({ sync: true });
  });
  await vi.waitFor(() => expect(reads(fake, 'brains.get')).toBeGreaterThan(accessReads));

  const preloaded = await router.preloadRoute({
    to: '/$workspace/$brain/',
    params: { workspace: ACME.alias, brain: BEACON.alias },
  });
  expect(preloaded?.map((match) => match.routeId)).toContain('/$workspace/$brain');

  expect(visitedBrains(fake)).toEqual([ATLAS.brainId]);
});

test('a visit that gets no answer holds up neither the brain nor the next entry, and one that fails is not sent again and leaves the list as it was read', async () => {
  const { fake, go } = await openCloudWebAt('/acme');
  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Atlas', 'Beacon']));
  const unanswered = fake.hold('me.brains.markOpened');
  const listReads = reads(fake, 'brains.list');

  await go('/acme/beacon/');
  await unanswered.reached;
  expect(await screen.findByText('Brain content')).toBeTruthy();
  fake.failNext('me.brains.markOpened', { status: 500, applied: false });
  await go('/acme/atlas/');
  await vi.waitFor(() => expect(visitedBrains(fake)).toEqual([BEACON.brainId, ATLAS.brainId]));
  expect(screen.getByText('Brain content')).toBeTruthy();

  unanswered.release();
  await go('/acme');

  await vi.waitFor(() => expect(sidebarBrainNames()).toEqual(['Beacon', 'Atlas']));
  expect(reads(fake, 'brains.list')).toBe(listReads + 1);
  expect(visitedBrains(fake)).toEqual([BEACON.brainId, ATLAS.brainId]);
});
