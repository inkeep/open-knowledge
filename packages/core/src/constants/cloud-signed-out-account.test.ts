import { afterEach, describe, expect, it, vi } from 'vitest';
import { type StorageScope, storageName } from '../names/keys.ts';
import {
  type CloudAccountRef,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '../names/references.ts';
import {
  ACCOUNT_BASES_REMOVED_AT_SIGN_OUT,
  APP_BASES_REMOVED_AT_SIGN_OUT,
  clearSignedOutAccount,
  clearSignedOutAccountAt,
  OFFLINE_SHELL_CACHE_NAME,
} from './cloud.ts';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.example'));
const SIGNED_OUT: CloudAccountRef = { server: SERVER, accountId: 'usr_1' };
const LONGER_ID: CloudAccountRef = { server: SERVER, accountId: 'usr_12' };
const CLOUD_BRAIN_ID = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const LOCAL_BRAIN_ID = issued(parseDeviceBrainId('11111111-2222-4333-8444-555555555555'));

function name(base: string, scope: StorageScope): string {
  return issued(storageName(base, scope));
}

function accountScopes(account: CloudAccountRef): readonly StorageScope[] {
  return [
    { per: 'account', account },
    { per: 'workspace', workspace: { host: 'cloud', account, workspaceId: 'wsp_9z8y' } },
    { per: 'brain', brain: { host: 'cloud', account, brainId: CLOUD_BRAIN_ID } },
  ];
}

function webStorage(seed: readonly string[]) {
  const entries = new Map(seed.map((key) => [key, '1']));
  return {
    entries,
    area: {
      get length() {
        return entries.size;
      },
      key: (index: number) => [...entries.keys()][index] ?? null,
      removeItem: (key: string) => entries.delete(key),
    },
  };
}

function cacheStorage(names: readonly string[]) {
  const stored = new Set(names);
  return { stored, caches: { delete: async (cache: string) => stored.delete(cache) } };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a sign-out clears the signed-out account's removable names", () => {
  const removable = Object.values(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT);

  it('removes each declared base under the account, its workspaces and its Cloud brains, in both storage areas', async () => {
    const signedOutNames = accountScopes(SIGNED_OUT).flatMap((scope) =>
      removable.map((base) => name(base, scope)),
    );
    const local = webStorage(signedOutNames);
    const session = webStorage([
      name(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.lastOpen, accountScopes(SIGNED_OUT)[1]),
    ]);
    vi.stubGlobal('localStorage', local.area);
    vi.stubGlobal('sessionStorage', session.area);

    expect(await clearSignedOutAccount(SIGNED_OUT)).toBe(signedOutNames.length + 1);
    expect([...local.entries.keys()]).toEqual([]);
    expect([...session.entries.keys()]).toEqual([]);
  });

  it("keeps an account's other names, another account whose id begins the same, a local brain's names and app-wide names", async () => {
    const brainScope = accountScopes(SIGNED_OUT)[2];
    const kept = [
      name('ydoc-v1:main:notes%2Fplan', brainScope),
      name('replay-outbox-v1:main:notes%2Fplan', brainScope),
      name('recovered-edits-v2', brainScope),
      name('pending-documents-v1:main', brainScope),
      name('ask-ai-draft-v2', accountScopes(SIGNED_OUT)[0]),
      ...accountScopes(LONGER_ID).flatMap((scope) => removable.map((base) => name(base, scope))),
      name(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.deviceBrainSettings, {
        per: 'brain',
        brain: { host: 'device', brainId: LOCAL_BRAIN_ID },
      }),
      ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.deviceBrainSettings,
      'ok-theme-v1',
    ];
    const local = webStorage(kept);
    vi.stubGlobal('localStorage', local.area);
    vi.stubGlobal('sessionStorage', webStorage([]).area);

    expect(await clearSignedOutAccount(SIGNED_OUT)).toBe(0);
    expect([...local.entries.keys()]).toEqual(kept);
  });

  it('deletes the offline shell cache before it resolves', async () => {
    const offline = cacheStorage([OFFLINE_SHELL_CACHE_NAME, 'ok-offline-assets-v1']);
    vi.stubGlobal('localStorage', webStorage([]).area);
    vi.stubGlobal('sessionStorage', webStorage([]).area);
    vi.stubGlobal('caches', offline.caches);

    await clearSignedOutAccount(SIGNED_OUT);

    expect([...offline.stored]).toEqual(['ok-offline-assets-v1']);
  });

  it('says which part it could not clear, and still clears the rest', async () => {
    const lastOpen = name(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.lastOpen, accountScopes(SIGNED_OUT)[1]);
    const session = webStorage([lastOpen]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('localStorage', {
      get length(): never {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
    vi.stubGlobal('sessionStorage', session.area);

    expect(await clearSignedOutAccount(SIGNED_OUT)).toBe(1);
    expect([...session.entries.keys()]).toEqual([]);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      '[sign-out] localStorage could not be cleared',
    ]);
  });
  it.each([
    ['the signed-out account', SIGNED_OUT],
    ['another account', LONGER_ID],
    ['no known account', undefined],
  ] as const)(
    'removes the offline routes at a sign-out of %s, and keeps names that only begin like them',
    async (_, account) => {
      const routes = APP_BASES_REMOVED_AT_SIGN_OUT.offlineRoutes;
      const kept = [`${routes}-old`, `${routes}:elsewhere`];
      const local = webStorage([routes, ...kept]);
      vi.stubGlobal('localStorage', local.area);
      vi.stubGlobal('sessionStorage', webStorage([]).area);

      expect(await clearSignedOutAccount(account)).toBe(1);
      expect([...local.entries.keys()]).toEqual(kept);
    },
  );

  it('with no account known, removes no names and still deletes the offline shell cache', async () => {
    const kept = removable.map((base) => name(base, accountScopes(SIGNED_OUT)[0]));
    const local = webStorage(kept);
    const offline = cacheStorage([OFFLINE_SHELL_CACHE_NAME]);
    vi.stubGlobal('localStorage', local.area);
    vi.stubGlobal('sessionStorage', webStorage([]).area);
    vi.stubGlobal('caches', offline.caches);

    expect(await clearSignedOutAccount(undefined)).toBe(0);
    expect([...local.entries.keys()]).toEqual(kept);
    expect([...offline.stored]).toEqual([]);
  });
});

describe('a sign-out page names the signed-out account by its origin and account id', () => {
  const removable = Object.values(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT);

  it("clears the names the app made under that origin's server and that account only", async () => {
    const signedOut = removable.map((base) => name(base, accountScopes(SIGNED_OUT)[0]));
    const kept = removable.map((base) => name(base, accountScopes(LONGER_ID)[0]));
    const local = webStorage([...signedOut, ...kept]);
    vi.stubGlobal('localStorage', local.area);
    vi.stubGlobal('sessionStorage', webStorage([]).area);

    expect(await clearSignedOutAccountAt('https://app.example', 'usr_1')).toBe(signedOut.length);
    expect([...local.entries.keys()]).toEqual(kept);
  });

  it('removes no names when the page carries no account id', async () => {
    const kept = removable.map((base) => name(base, accountScopes(SIGNED_OUT)[0]));
    const local = webStorage(kept);
    vi.stubGlobal('localStorage', local.area);
    vi.stubGlobal('sessionStorage', webStorage([]).area);

    expect(await clearSignedOutAccountAt('https://app.example', undefined)).toBe(0);
    expect([...local.entries.keys()]).toEqual(kept);
  });
});
