import { fnv1aDigest } from '@inkeep/openknowledge-core/bridge';
import { OFFLINE_SHELL_CACHE_NAME } from '@inkeep/openknowledge-core/cloud-constants';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '../brain-capabilities';
import { enterBrain, switchBrainScope } from '../brain-scope';
import { readLastOpenBrains, rememberLastOpenBrain } from '../last-open-brain';
import { bindPageAccount, resetPageAccountForTests } from '../page-account';
import { installClients } from './clients/installed-clients';
import { createWebClients } from './clients/web-clients';
import { sweepPersistedResources } from './persisted-resources';
import { queryClient } from './query-client';
import {
  days,
  defineResource,
  endAccountSession,
  isResourceFresh,
  loadResource,
  readResource,
} from './resource';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer(location.origin));
const ENCODED_SERVER = encodeURIComponent(location.origin);
const BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';

const fetchNames = vi.fn<(team: string) => Promise<string[]>>();
const fetchNotes = vi.fn<() => Promise<string[]>>();
const fetchTeams = vi.fn<() => Promise<string[]>>();
const fetchFlags = vi.fn<() => Promise<string[]>>();

const notesSchema = z.array(z.string());

const teamNames = defineResource<string[], [string]>({
  name: 'team-names',
  version: 1,
  scope: 'project',
  fresh: 60_000,
  fetch: (_context, team) => fetchNames(team),
  persist: { maxAge: days(7), schema: z.array(z.string()) },
});

const brainNotes = defineResource<string[]>({
  name: 'project-notes',
  version: 1,
  scope: 'project',
  fetch: () => fetchNotes(),
  persist: { maxAge: days(7), schema: notesSchema },
});

const accountTeams = defineResource<string[]>({
  name: 'account-teams',
  version: 2,
  scope: 'account',
  fetch: () => fetchTeams(),
  persist: { maxAge: days(1), schema: z.array(z.string()) },
});

const appFlags = defineResource<string[]>({
  name: 'app-flags',
  version: 1,
  scope: 'app',
  fetch: () => fetchFlags(),
});

function brainCacheName(accountId: string, brainId: string, tail: string): string {
  return `ok@${ENCODED_SERVER}/a/${accountId}/b/${brainId}:cache-v1:${tail}`;
}

function accountCacheName(accountId: string, tail: string): string {
  return `ok@${ENCODED_SERVER}/a/${accountId}:cache-v1:${tail}`;
}

const DESIGN_TEAM = `team-names:1:${fnv1aDigest(JSON.stringify(['design']))}`;

function stored(savedAt: number, value: unknown, maxAge = days(7)): string {
  return JSON.stringify({ savedAt, expiresAt: savedAt + maxAge, value });
}

function storedNames(): string[] {
  return Object.keys(localStorage).sort();
}

function showCloudBrain(accountId: string, brainId = BRAIN): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: accountId,
    displayName: accountId,
    displayEmail: '',
    display_name: accountId,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  resetPageAccountForTests();
  bindPageAccount(accountId);
}

function leaveEveryBrain(): void {
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  resetPageAccountForTests();
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  queryClient.clear();
  leaveEveryBrain();
  for (const fetch of [fetchNames, fetchNotes, fetchTeams, fetchFlags]) fetch.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});

describe("a Cloud brain's cached values", () => {
  test('are shown at once under that brain and its account, treated as stale, and replaced by the next load', async () => {
    showCloudBrain('usr_1');
    const name = brainCacheName('usr_1', BRAIN, DESIGN_TEAM);
    localStorage.setItem(name, stored(Date.now() - 1_000, ['Ada']));
    fetchNames.mockResolvedValue(['Ada', 'Grace']);

    expect(readResource(teamNames, 'design')).toEqual(['Ada']);
    expect(isResourceFresh(teamNames, 'design')).toBe(false);
    expect(fetchNames).not.toHaveBeenCalled();

    expect(await loadResource(teamNames, {}, 'design')).toEqual(['Ada', 'Grace']);
    expect(storedNames()).toEqual([name]);
    expect(JSON.parse(localStorage.getItem(name) ?? 'null')).toMatchObject({
      value: ['Ada', 'Grace'],
    });
  });

  test('are never read under another brain or another account, including one whose id begins the same', async () => {
    showCloudBrain('usr_1');
    fetchNames.mockImplementation(async (team) => [team]);
    await loadResource(teamNames, {}, 'design');
    await loadResource(teamNames, {}, 'research');
    queryClient.clear();

    showCloudBrain('usr_12');
    expect(readResource(teamNames, 'design')).toBeUndefined();
    showCloudBrain('usr_1', OTHER_BRAIN);
    expect(readResource(teamNames, 'design')).toBeUndefined();

    showCloudBrain('usr_1');
    expect(readResource(teamNames, 'design')).toEqual(['design']);
    expect(readResource(teamNames, 'research')).toEqual(['research']);
  });

  test('are not stored before the brain binds its principal', async () => {
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: SERVER, accountId: 'usr_1' },
        workspaceId: 'wsp_9z8y',
        brainId: issued(parseCloudBrainId(BRAIN)),
      },
      name: 'Handbook',
    });
    setBrowserBrainId(BRAIN);
    fetchNotes.mockResolvedValue(['plan']);

    expect(await loadResource(brainNotes, {})).toEqual(['plan']);
    expect(storedNames()).toEqual([]);
  });

  test('read twice parse once, and an entry saved in the future is ignored and removed', () => {
    showCloudBrain('usr_1');
    const name = brainCacheName('usr_1', BRAIN, 'project-notes:1');
    localStorage.setItem(name, stored(Date.now() - 1_000, ['plan']));
    const parse = vi.spyOn(notesSchema, 'safeParse');

    expect(readResource(brainNotes)).toEqual(['plan']);
    expect(readResource(brainNotes)).toEqual(['plan']);
    expect(parse).toHaveBeenCalledOnce();

    localStorage.setItem(name, stored(Date.now() + days(1), ['plan']));
    expect(readResource(brainNotes)).toBeUndefined();
    expect(localStorage.getItem(name)).toBeNull();
  });
});

describe("an account's cached values", () => {
  test('are kept under the signed-in account, apart from an account whose id begins the same', async () => {
    showCloudBrain('usr_1');
    fetchTeams.mockResolvedValue(['Core']);
    await loadResource(accountTeams, {});
    expect(storedNames()).toEqual([accountCacheName('usr_1', 'account-teams:2')]);
    queryClient.clear();

    showCloudBrain('usr_12');
    expect(readResource(accountTeams)).toBeUndefined();
    showCloudBrain('usr_1', OTHER_BRAIN);
    expect(readResource(accountTeams)).toEqual(['Core']);
  });

  test('are not stored while nobody is signed in', async () => {
    fetchTeams.mockResolvedValue(['Core']);

    expect(await loadResource(accountTeams, {})).toEqual(['Core']);
    expect(storedNames()).toEqual([]);
  });
});

describe('ending an account session', () => {
  test("removes that account's cached values from memory and disk, and keeps app values, its other names and another account's", async () => {
    showCloudBrain('usr_1');
    fetchNames.mockResolvedValue(['Ada']);
    fetchTeams.mockResolvedValue(['Core']);
    fetchFlags.mockResolvedValue(['beta']);
    await loadResource(teamNames, {}, 'design');
    await loadResource(accountTeams, {});
    await loadResource(appFlags, {});
    const recents = `ok@${ENCODED_SERVER}/a/usr_1/b/${BRAIN}:omnibar-recents-v1`;
    const anotherAccount = accountCacheName('usr_12', 'account-teams:2');
    localStorage.setItem(recents, '[]');
    localStorage.setItem(anotherAccount, stored(Date.now(), ['Other']));

    await endAccountSession();

    expect(readResource(teamNames, 'design')).toBeUndefined();
    expect(readResource(accountTeams)).toBeUndefined();
    expect(readResource(appFlags)).toEqual(['beta']);
    expect(storedNames()).toEqual([anotherAccount, recents].sort());
  });

  test('forgets parsed values as well as stored ones', async () => {
    showCloudBrain('usr_1');
    const name = brainCacheName('usr_1', BRAIN, 'project-notes:1');
    const entry = stored(Date.now() - 1_000, ['plan']);
    localStorage.setItem(name, entry);
    const parse = vi.spyOn(notesSchema, 'safeParse');
    expect(readResource(brainNotes)).toEqual(['plan']);

    await endAccountSession();
    expect(localStorage.getItem(name)).toBeNull();
    localStorage.setItem(name, entry);
    expect(readResource(brainNotes)).toEqual(['plan']);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  test('cancels a load in flight and does not write its answer', async () => {
    showCloudBrain('usr_1');
    let release!: (names: string[]) => void;
    fetchNames.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const pending = loadResource(teamNames, {}, 'design');
    await vi.waitFor(() => expect(fetchNames).toHaveBeenCalled());

    const ended = endAccountSession();
    await expect(pending).rejects.toThrow();
    release(['Ada']);
    await ended;

    expect(storedNames()).toEqual([]);
    expect(readResource(teamNames, 'design')).toBeUndefined();
  });

  test("settles only once the saved app pages are deleted, and forgets this tab's last-open brains", async () => {
    showCloudBrain('usr_1');
    const savedPages = new Set([OFFLINE_SHELL_CACHE_NAME, 'ok-offline-assets-v1']);
    const deletion = Promise.withResolvers<void>();
    vi.stubGlobal('caches', {
      delete: async (name: string) => {
        await deletion.promise;
        return savedPages.delete(name);
      },
    });
    rememberLastOpenBrain({ accountId: 'usr_1', workspaceId: 'wsp_9z8y' }, BRAIN);
    let settled = false;

    const ended = endAccountSession().then(() => {
      settled = true;
    });
    expect(readLastOpenBrains({ accountId: 'usr_1', workspaceId: 'wsp_9z8y' })).toEqual({
      tab: null,
      browser: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    deletion.resolve();
    await ended;
    expect([...savedPages]).toEqual(['ok-offline-assets-v1']);
  });

  test('a storage that refuses every call never fails a load or the end of the session', async () => {
    showCloudBrain('usr_1');
    localStorage.setItem(accountCacheName('usr_1', 'account-teams:2'), stored(Date.now(), ['C']));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const method of ['getItem', 'setItem', 'removeItem', 'key'] as const)
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
    fetchNotes.mockResolvedValue(['plan']);

    expect(await loadResource(brainNotes, {})).toEqual(['plan']);
    await expect(endAccountSession()).resolves.toBeUndefined();
    expect(readResource(brainNotes)).toBeUndefined();
  });
});

describe('the cache sweep at page start', () => {
  test("removes expired entries and another account's copies of the shown brain, and keeps that account's own entries and other brains'", () => {
    const now = Date.now();
    showCloudBrain('usr_1');
    const current = brainCacheName('usr_1', BRAIN, 'project-notes:1');
    const anotherAccountsCopy = brainCacheName('usr_12', BRAIN, 'project-notes:1');
    const anotherAccountsOwn = accountCacheName('usr_12', 'account-teams:2');
    const anotherBrain = brainCacheName('usr_12', OTHER_BRAIN, 'project-notes:1');
    const expired = brainCacheName('usr_1', OTHER_BRAIN, 'project-notes:1');
    const notACache = `ok@${ENCODED_SERVER}/a/usr_12/b/${BRAIN}:omnibar-recents-v1`;
    localStorage.setItem(current, stored(now, ['plan']));
    localStorage.setItem(anotherAccountsCopy, stored(now, ['theirs']));
    localStorage.setItem(anotherAccountsOwn, stored(now, ['theirs']));
    localStorage.setItem(anotherBrain, stored(now, ['theirs']));
    localStorage.setItem(expired, stored(now - days(8), ['old']));
    localStorage.setItem(notACache, '[]');

    sweepPersistedResources();

    expect(storedNames()).toEqual([current, anotherAccountsOwn, anotherBrain, notACache].sort());
  });

  test('keeps every unexpired entry while nobody is signed in', () => {
    const now = Date.now();
    const entries = [
      brainCacheName('usr_1', BRAIN, 'project-notes:1'),
      brainCacheName('usr_12', BRAIN, 'project-notes:1'),
      accountCacheName('usr_12', 'account-teams:2'),
    ];
    for (const name of entries) localStorage.setItem(name, stored(now, ['kept']));

    sweepPersistedResources();

    expect(storedNames()).toEqual([...entries].sort());
  });
});
