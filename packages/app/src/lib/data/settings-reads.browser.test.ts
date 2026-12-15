import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api';
import {
  focusManager,
  MutationObserver,
  type QueryClient,
  QueryObserver,
} from '@tanstack/react-query';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainActionOptions, brainDeletion } from './brain-actions';
import { createQueryClient } from './query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiOperation,
} from './settings-api.test-helper';
import type { SettingsLayerScope } from './settings-keys';
import {
  brainReadOptions,
  brainStorageUsageOptions,
  workspaceBrainsReadOptions,
  workspaceListReadOptions,
  workspaceUsageReadOptions,
} from './settings-reads';
import { createSameOriginSettingsWriteHost } from './settings-write-host.test-helper';

const ACCOUNT_ID = SETTINGS_API_ACCOUNT.userId;
const WORKSPACE_ID = 'ws_acme';
const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';

const BRAIN_SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: ACCOUNT_ID,
  workspaceId: WORKSPACE_ID,
  brainId: BRAIN_ID,
  brainPath: '/acme/docs',
};

const host = createSameOriginSettingsWriteHost();

let installed: SettingsApiFake | undefined;
let client: QueryClient | undefined;

afterEach(() => {
  const fake = installed;
  installed = undefined;
  client?.clear();
  client = undefined;
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fake?.uninstall();
});

function setUp(brainRole: SettingsApiBrainSeed['role'] = 'editor') {
  installed = installSettingsApi({
    workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
    brains: [
      {
        brainId: BRAIN_ID,
        workspaceId: WORKSPACE_ID,
        name: 'Docs',
        alias: 'docs',
        role: brainRole,
      },
    ],
  });
  client = createQueryClient();
  return { fake: installed, queries: client };
}

function requestsOf(fake: SettingsApiFake, operation: SettingsApiOperation): number {
  return fake.requests.filter((request) => request.operation === operation).length;
}

describe('the brain storage usage read', () => {
  test('ends in error when the server never answers within the public API deadline', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const { fake, queries } = setUp();
    const held = fake.hold('uploads.usage', { phase: 'request' });
    const options = brainStorageUsageOptions(BRAIN_SCOPE);

    const outcome = queries.query(options).then(
      () => 'answered',
      () => 'failed',
    );
    const request = await held.reached;
    expect(timeout).toHaveBeenCalledWith(PUBLIC_API_CLIENT_TIMEOUT_MS);
    expect(queries.getQueryState(options.queryKey)?.status).toBe('pending');

    deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));

    await vi.waitFor(() => expect(queries.getQueryState(options.queryKey)?.status).toBe('error'));
    expect(await outcome).toBe('failed');
    expect(request.init.signal?.aborted).toBe(true);
    held.release();
  });
});

function watchFocusRefreshes(queries: QueryClient) {
  focusManager.setFocused(true);
  queries.mount();
  onTestFinished(() => queries.unmount());
  let witnessReads = 0;
  const witness = new QueryObserver(queries, {
    queryKey: ['focus-witness'],
    queryFn: () => ++witnessReads,
    staleTime: 0,
  });
  onTestFinished(witness.subscribe(() => {}));
  return {
    loaded: () => vi.waitFor(() => expect(witnessReads).toBe(1)),
    focusWindow: async () => {
      const before = witnessReads;
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await vi.waitFor(() => expect(witnessReads).toBe(before + 1));
    },
  };
}

describe('the workspace and brain lists', () => {
  test('the workspace list asks the server for oldest first rather than relying on its default order', async () => {
    const { fake, queries } = setUp();

    await queries.query(workspaceListReadOptions(host, { accountId: ACCOUNT_ID }));

    expect(
      fake.requests
        .filter((request) => request.operation === 'workspaces.list')
        .map(({ params }) => params.sortOrder),
    ).toEqual(['asc']);
  });

  test('the workspace list answers a window focus within a minute from cache, and reads again after it', async () => {
    const loadedAt = new Date('2026-11-16T12:00:00Z').getTime();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(loadedAt);
    const { fake, queries } = setUp();
    const { loaded, focusWindow } = watchFocusRefreshes(queries);
    const read = workspaceListReadOptions(host, { accountId: ACCOUNT_ID });
    const observer = new QueryObserver(queries, read);
    onTestFinished(observer.subscribe(() => {}));
    const fetchStatus = () => queries.getQueryState(read.queryKey)?.fetchStatus;
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe('success'));
    expect(requestsOf(fake, 'workspaces.list')).toBe(1);
    await loaded();

    vi.setSystemTime(loadedAt + 15_000);
    await focusWindow();
    expect(fetchStatus()).toBe('idle');
    expect(requestsOf(fake, 'workspaces.list')).toBe(1);

    vi.setSystemTime(loadedAt + 61_000);
    await focusWindow();
    await vi.waitFor(() => expect(requestsOf(fake, 'workspaces.list')).toBe(2));
    await vi.waitFor(() => expect(fetchStatus()).toBe('idle'));
    expect(fake.violations).toEqual([]);
  });

  test('the brain list reads again on every window focus, even within a minute of its last answer', async () => {
    const loadedAt = new Date('2026-11-16T12:00:00Z').getTime();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(loadedAt);
    const { fake, queries } = setUp();
    const { loaded, focusWindow } = watchFocusRefreshes(queries);
    const read = workspaceBrainsReadOptions(host, {
      accountId: ACCOUNT_ID,
      workspaceId: WORKSPACE_ID,
    });
    const observer = new QueryObserver(queries, read);
    onTestFinished(observer.subscribe(() => {}));
    const fetchStatus = () => queries.getQueryState(read.queryKey)?.fetchStatus;
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe('success'));
    expect(requestsOf(fake, 'brains.list')).toBe(1);
    await loaded();

    vi.setSystemTime(loadedAt + 15_000);
    await focusWindow();
    await vi.waitFor(() => expect(requestsOf(fake, 'brains.list')).toBe(2));
    await vi.waitFor(() => expect(fetchStatus()).toBe('idle'));

    vi.setSystemTime(loadedAt + 30_000);
    await focusWindow();
    await vi.waitFor(() => expect(requestsOf(fake, 'brains.list')).toBe(3));
    await vi.waitFor(() => expect(fetchStatus()).toBe('idle'));
    expect(fake.violations).toEqual([]);
  });
});

describe('the single workspace read', () => {
  test('reads one workspace with its usage in a single request, as the workspace list shows it', async () => {
    const { fake, queries } = setUp();
    const scope = { accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID };

    const read = await queries.query(workspaceUsageReadOptions(host, scope));

    expect(fake.requests.map(({ operation, params }) => [operation, params])).toEqual([
      ['workspaces.get', { workspaceId: WORKSPACE_ID, includeUsage: 'true' }],
    ]);
    const listed = await host.accountApi.workspaces.list({ includeUsage: true });
    expect(read).toEqual(listed.items.find((entry) => entry.id === WORKSPACE_ID));
    expect(read.usage?.brainCount.used).toBe(1);
    expect(fake.violations).toEqual([]);
  });

  test('deleting a brain reads its workspace again, with the brain gone from the usage', async () => {
    const { fake, queries } = setUp('owner');
    const read = new QueryObserver(
      queries,
      workspaceUsageReadOptions(host, { accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID }),
    );
    onTestFinished(read.subscribe(() => {}));
    await vi.waitFor(() => expect(read.getCurrentResult().data?.usage?.brainCount.used).toBe(1));
    await queries.query(brainReadOptions(host, BRAIN_SCOPE));

    await new MutationObserver(
      queries,
      brainActionOptions(host, brainDeletion, BRAIN_SCOPE),
    ).mutate();

    await vi.waitFor(() => expect(read.getCurrentResult().data?.usage?.brainCount.used).toBe(0));
    expect(requestsOf(fake, 'workspaces.get')).toBe(2);
    expect(fake.violations).toEqual([]);
  });
});
