import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createBranchStore } from './current-branch-store';

describe('createBranchStore', () => {
  test('initial snapshot is null before any subscription', () => {
    const store = createBranchStore(() => Promise.resolve('main'));
    expect(store.getSnapshot()).toBeNull();
  });

  test('first subscribe triggers exactly one read and notifies listeners of its answer', async () => {
    const fetchBranch = vi.fn(() => Promise.resolve('main'));
    const store = createBranchStore(fetchBranch);
    const listener = vi.fn(() => {});
    store.subscribe(listener);
    store.subscribe(listener);
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchBranch).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toBe('main');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('a failed read leaves the branch unknown', async () => {
    const store = createBranchStore(() => Promise.reject(new Error('network down')));
    store.subscribe(() => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot()).toBeNull();
  });

  test('a reset drops a reply still in flight and reads again on the next subscribe', async () => {
    const replies: Array<(branch: string) => void> = [];
    const store = createBranchStore(() => {
      const { promise, resolve } = Promise.withResolvers<string>();
      replies.push(resolve);
      return promise;
    });
    store.subscribe(() => {});
    store.reset();
    replies[0]?.('stale');
    await Promise.resolve();
    expect(store.getSnapshot()).toBeNull();

    store.subscribe(() => {});
    replies[1]?.('main');
    await Promise.resolve();
    expect(store.getSnapshot()).toBe('main');
  });
});

describe('the page branch store', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  interface PageShape {
    readonly shellMarker?: string;
    readonly pathname?: string;
    readonly desktopWindow?: 'showing-no-brain' | 'showing-a-local-brain';
    readonly settingUpBrain?: string;
  }

  async function readsOnFirstSubscribe({
    shellMarker,
    pathname = '/welcome',
    desktopWindow,
    settingUpBrain,
  }: PageShape = {}): Promise<number> {
    let reads = 0;
    vi.stubGlobal('window', {
      ...(desktopWindow === undefined ? {} : { okDesktop: {} }),
      location: { pathname },
      document: {
        querySelector: (selector: string) =>
          shellMarker !== undefined && selector === `meta[name="${LAUNCHER_SHELL_META_NAME}"]`
            ? { getAttribute: () => shellMarker }
            : null,
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.resetModules();
    const actualBrainServerFacts = await import('./brain-server-facts');
    vi.doMock('./brain-server-facts', () => ({
      ...actualBrainServerFacts,
      readShownBrainServerStatus: async () => {
        reads += 1;
        throw new TypeError('Failed to fetch');
      },
    }));
    const { initializeBrainScope, brainScopeFromPath } = await import('./brain-scope');
    initializeBrainScope(brainScopeFromPath(pathname));
    if (desktopWindow === 'showing-a-local-brain') {
      const { parseDeviceBrainId } = await import('@inkeep/openknowledge-core/names');
      const { enterListedBrain } = await import('@/lib/shown-brain-listing.test-helper');
      const brainId = parseDeviceBrainId('12345678-1234-4234-8234-123456789012');
      if (brainId === undefined) throw new Error('the fixture brain id did not parse');
      enterListedBrain({
        brain: { host: 'device', brainId },
        server: 'http://localhost:5200',
        name: 'repo',
        folder: '/Users/tester/repo',
      });
    }
    const { presentPendingBrain } = await import('./pending-brain-presentation');
    presentPendingBrain(settingUpBrain ?? null);
    const { subscribeToBranch } = await import('./current-branch-store');
    subscribeToBranch(() => {})();
    await Promise.resolve();
    return reads;
  }

  test('a Cloud launcher page asks no brain server for its branch', async () => {
    expect(await readsOnFirstSubscribe({ shellMarker: LAUNCHER_SHELL_META_CONTENT })).toBe(0);
  });

  test('a Cloud workspace home, which has no brain behind it, asks nothing for its branch', async () => {
    expect(
      await readsOnFirstSubscribe({
        shellMarker: CLOUD_WEB_SHELL_META_CONTENT,
        pathname: '/acme',
      }),
    ).toBe(0);
  });

  test('a Cloud brain page asks its brain for the branch', async () => {
    expect(
      await readsOnFirstSubscribe({
        shellMarker: CLOUD_WEB_SHELL_META_CONTENT,
        pathname: '/acme/handbook/',
      }),
    ).toBe(1);
  });

  test('a page served by a local brain server asks it for the branch', async () => {
    expect(await readsOnFirstSubscribe()).toBe(1);
  });

  test('a brain still being set up is not asked for its branch', async () => {
    expect(await readsOnFirstSubscribe({ settingUpBrain: 'brain-being-set-up' })).toBe(0);
  });

  test('a desktop window showing no brain, which has no brain service, asks nothing for its branch', async () => {
    expect(await readsOnFirstSubscribe({ desktopWindow: 'showing-no-brain' })).toBe(0);
  });

  test('a desktop window showing a local brain asks its brain service for the branch', async () => {
    expect(await readsOnFirstSubscribe({ desktopWindow: 'showing-a-local-brain' })).toBe(1);
  });
});
