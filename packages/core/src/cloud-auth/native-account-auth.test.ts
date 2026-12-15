import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { accountTokenOrThrow } from './account-token.ts';
import { type CloudCredentialStore, createCloudCredentialStore } from './credential-store.ts';
import type {
  StoredCloudCredential,
  StoredPendingRevocation,
  StoredSignIn,
} from './credentials.ts';
import { createNativeAccountAuth } from './native-account-auth.ts';
import { acceptEveryOrigin } from './trusted-origin.ts';

const ORIGIN = 'https://worker.example.com';
const RESOURCE = `${ORIGIN}/v1/mcp`;
const ISSUER = 'https://cp.preview.inkeep.com/auth';
const ACCOUNT_ID = 'usr_harnessacct1';
const idToken = (claims: Record<string, unknown>) =>
  `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
  });

function harness(
  suppliedStore?: CloudCredentialStore,
  options: { clientKind?: 'cli' | 'desktop' } = {},
) {
  const clientKind = options.clientKind ?? 'cli';
  const records = new Map<string, StoredCloudCredential>();
  let failWrites = false;
  let failCleanupWrites = false;
  let revokeStatus: number | Error = 200;
  let revocationEndpoint: string | undefined = `${ISSUER}/revoke`;
  let revocationWait: Promise<void> | undefined;
  const warn = vi.fn();
  let issued = 0;
  let refreshError: string | undefined;
  let signInRefused = false;
  const requests: string[] = [];
  let discoveryAvailable = true;
  const timers = new Map<unknown, () => void>();
  const timerDelays: number[] = [];
  const refreshesSent: string[] = [];
  let expiresIn = 600;
  const revoked: string[] = [];
  const grants: string[] = [];
  const clientRequests: { endpoint: 'token' | 'revoke'; clientId: string | null }[] = [];
  const authorizeUrls: URL[] = [];
  let opener: () => Promise<void> = async () => {};
  let callback: Promise<string> = Promise.resolve('code');
  const publishPointer = vi.fn();
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: async (issuer, resource) => records.get(`${issuer}|${resource}`) ?? null,
    write: vi.fn(async (issuer, resource, record, options) => {
      if (clientKind === 'cli') expect(options?.durable).toBe(true);
      if (record.pendingRevocation ? failCleanupWrites : failWrites)
        throw new Error('keyring locked');
      records.set(`${issuer}|${resource}`, record);
      return 'durable' as const;
    }),
    clear: async (issuer, resource) => {
      records.delete(`${issuer}|${resource}`);
    },
    list: async () =>
      [...records.keys()].map((key) => ({
        issuer: key.split('|')[0] ?? '',
        projectUrl: key.split('|')[1] ?? '',
      })),
  };
  const auth = createNativeAccountAuth({
    clientKind,
    acceptsOrigin: acceptEveryOrigin,
    store: suppliedStore ?? store,
    keyringService: 'test-cli',
    logger: { info() {}, warn, debug() {} },
    publishPointer,
    forgetPointer: vi.fn(),
    openExternal: async (url) => {
      authorizeUrls.push(new URL(url));
      await opener();
    },
    env: {},
    setTimer: (fn, delay) => {
      timerDelays.push(delay);
      const key = {};
      timers.set(key, () => {
        timers.delete(key);
        fn();
      });
      return key;
    },
    clearTimer: (key) => {
      timers.delete(key);
    },
    startLoopback: async () => ({
      port: 12345,
      redirectUri: 'http://127.0.0.1:12345/callback',
      waitForCode: () => callback,
      close: () => {},
    }),
    fetchImpl: async (url, init) => {
      requests.push(url);
      if (!discoveryAvailable && url.includes('.well-known')) throw new Error('discovery down');
      if (url === `${ORIGIN}/.well-known/oauth-protected-resource/mcp`)
        return json({ resource: `${ORIGIN}/mcp`, authorization_servers: [ISSUER] });
      if (url === `${ISSUER}/.well-known/openid-configuration`)
        return json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          registration_endpoint: `${ISSUER}/register`,
          revocation_endpoint: revocationEndpoint,
          code_challenge_methods_supported: ['S256'],
        });
      const form = new URLSearchParams(String(init?.body));
      if (url === `${ISSUER}/revoke` || url === `${ISSUER}/token`)
        clientRequests.push({
          endpoint: url === `${ISSUER}/revoke` ? 'revoke' : 'token',
          clientId: form.get('client_id'),
        });
      if (url === `${ISSUER}/revoke`) {
        revoked.push(form.get('token') ?? '');
        await revocationWait;
        if (revokeStatus instanceof Error) throw revokeStatus;
        return new Response(null, { status: revokeStatus });
      }
      if (url === `${ISSUER}/token`) {
        expect(form.get('resource')).toBe('https://cp.preview.inkeep.com/v1');
        grants.push(form.get('grant_type') ?? '');
        if (form.get('grant_type') === 'refresh_token')
          refreshesSent.push(form.get('refresh_token') ?? '');
        if (refreshError && form.get('grant_type') === 'refresh_token')
          return new Response(JSON.stringify({ error: refreshError }), { status: 400 });
        if (signInRefused && form.get('grant_type') === 'authorization_code')
          return Response.json(
            { error: 'invalid_client', error_description: 'This native client is not registered.' },
            { status: 400 },
          );
        issued += 1;
        return json({
          access_token: `at-${issued}`,
          refresh_token: `rt-${issued}`,
          expires_in: expiresIn,
          id_token: idToken({
            iss: ISSUER,
            aud: form.get('client_id'),
            exp: Math.floor(Date.now() / 1000) + 3600,
            sub: ACCOUNT_ID,
            nonce:
              form.get('grant_type') === 'authorization_code'
                ? authorizeUrls.at(-1)?.searchParams.get('nonce')
                : undefined,
          }),
        });
      }
      throw new Error('Unexpected request');
    },
  });
  return {
    auth,
    clientRequests,
    authorizeUrls,
    openWith: (outcome: () => Promise<void>) => {
      opener = outcome;
    },
    holdCallback: () => {
      const { promise, resolve: deliver } = Promise.withResolvers<string>();
      callback = promise;
      return deliver;
    },
    refuseSignIn: () => {
      signInRefused = true;
    },
    rejectRefresh: (error = 'invalid_grant') => {
      refreshError = error;
    },
    requests,
    warn,
    holdRevocation: () => {
      const { promise, resolve: release } = Promise.withResolvers<void>();
      revocationWait = promise;
      return release;
    },
    revokeWith: (status: number | Error) => {
      revokeStatus = status;
    },
    withoutRevocationEndpoint: () => {
      revocationEndpoint = undefined;
    },
    timers,
    timerDelays,
    refreshesSent,
    answerExpiresIn: (seconds: number) => {
      expiresIn = seconds;
    },
    discovery: (available: boolean) => {
      discoveryAvailable = available;
    },
    records,
    revoked,
    grants,
    publishPointer,
    failWrites: () => {
      failWrites = true;
    },
    failAllWrites: () => {
      failWrites = failCleanupWrites = true;
    },
    restoreWrites: () => {
      failWrites = failCleanupWrites = false;
    },
    revocation: (available: boolean) => {
      revokeStatus = available ? 200 : 503;
    },
  };
}

it('renews once with the new refresh token after a refresh answers with an already expired access token', async () => {
  const h = harness();
  await h.auth.apiToken(ORIGIN, { interactive: true }).then(accountTokenOrThrow);
  h.answerExpiresIn(0);
  h.auth.rejectToken(ORIGIN, 'at-1');
  await expect(h.auth.accountTokenResult(ORIGIN)).resolves.toEqual({ kind: 'renewal-failed' });
  expect(h.refreshesSent).toEqual(['rt-1']);
  expect(h.timers.size).toBe(1);
  expect(h.timerDelays.at(-1)).toBe(5_000);
  h.answerExpiresIn(600);
  for (const renew of h.timers.values()) renew();
  await vi.waitFor(() => expect(h.refreshesSent).toEqual(['rt-1', 'rt-2']));
  await expect(h.auth.accountTokenResult(ORIGIN)).resolves.toMatchObject({
    kind: 'token',
    token: { accessToken: 'at-3' },
  });
  expect(h.refreshesSent).toEqual(['rt-1', 'rt-2']);
  expect(h.warn).not.toHaveBeenCalledWith(expect.anything(), 'cloud.front-door.signed-out');
  await h.auth.close();
});

describe('browser opener lifetime', () => {
  it('signs in from the received callback while the browser opener is still running', async () => {
    const h = harness();
    h.openWith(() => new Promise<void>(() => {}));
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.grants).toEqual(['authorization_code']);
    await h.auth.close();
  });

  it('reports a browser launch failure that happens before any callback arrives', async () => {
    const h = harness();
    h.holdCallback();
    h.openWith(async () => {
      throw new Error('xdg-open not found');
    });
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toThrow(
      'xdg-open not found',
    );
    expect(h.grants).toEqual([]);
    await h.auth.close();
  });

  it('opens the same sign-in page again when another sign-in is asked for while the first still waits', async () => {
    const h = harness();
    const deliver = h.holdCallback();
    const first = h.auth.ensure(ORIGIN, { interactive: true });
    await vi.waitFor(() => expect(h.authorizeUrls).toHaveLength(1));
    const second = h.auth.ensure(ORIGIN, { interactive: true });
    await vi.waitFor(() => expect(h.authorizeUrls).toHaveLength(2));
    expect(h.authorizeUrls[1]?.href).toBe(h.authorizeUrls[0]?.href);
    deliver('code');
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(h.grants).toEqual(['authorization_code']);
    await h.auth.close();
  });

  it('does not open the sign-in page again for a caller that only checks', async () => {
    const h = harness();
    const deliver = h.holdCallback();
    const signedIn = h.auth.ensure(ORIGIN, { interactive: true });
    await vi.waitFor(() => expect(h.authorizeUrls).toHaveLength(1));
    await expect(h.auth.ensure(ORIGIN, { interactive: false })).resolves.toBe(false);
    expect(h.authorizeUrls).toHaveLength(1);
    deliver('code');
    await expect(signedIn).resolves.toBe(true);
    await h.auth.close();
  });

  it('keeps a received callback when the browser opener fails afterwards', async () => {
    const h = harness();
    const deliver = h.holdCallback();
    const { promise: opened, reject: failOpener } = Promise.withResolvers<void>();
    h.openWith(() => opened);
    const signedIn = h.auth.ensure(ORIGIN, { interactive: true });
    await vi.waitFor(() => expect(h.authorizeUrls).toHaveLength(1));
    deliver('code');
    await vi.waitFor(() => expect(h.grants).toEqual(['authorization_code']));
    failOpener(new Error('xdg-open exited 4'));
    await expect(signedIn).resolves.toBe(true);
    await h.auth.close();
  });
});

describe('durable native account persistence failures', () => {
  it('revokes a first-login grant when durable storage rejects it', async () => {
    const h = harness();
    h.failWrites();
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toThrow('keyring locked');
    expect(h.revoked).toEqual(['rt-1']);
    expect(h.records.size).toBe(0);
    expect(h.publishPointer).not.toHaveBeenCalled();
    await expect(h.auth.close()).resolves.toBeUndefined();
  });

  it('reports an orphan risk when first-login persistence and revocation both remain unavailable', async () => {
    const h = harness();
    h.failAllWrites();
    h.revocation(false);
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toThrow(
      'persistence and server revocation both failed',
    );
    expect(h.records.size).toBe(0);
    expect(h.publishPointer).not.toHaveBeenCalled();
    await expect(h.auth.close()).rejects.toThrow('could not be safely saved or ended');
    expect(h.revoked).toEqual(['rt-1', 'rt-1']);
    h.restoreWrites();
    h.revocation(true);
    await expect(h.auth.signOut(ORIGIN)).resolves.toBe('revoked');
    expect(h.revoked.at(-1)).toBe('rt-1');
  });

  it('revokes the rotated successor after renewal persistence fails', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.failWrites();
    await expect(h.auth.ensure(ORIGIN, { interactive: false })).rejects.toThrow('keyring locked');
    expect(h.revoked).toEqual(['rt-2']);
    expect(h.records.size).toBe(0);
    expect(h.publishPointer).toHaveBeenCalledTimes(1);
    await h.auth.close();
  });

  it('durably retains an unrevoked successor only for cleanup', async () => {
    const h = harness();
    h.failWrites();
    h.revocation(false);
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toThrow('keyring locked');
    expect(h.records.get(`${ISSUER}|${RESOURCE}`)).toMatchObject({
      refreshToken: 'rt-1',
      accessToken: null,
      session: null,
      pendingRevocation: { endpoint: `${ISSUER}/revoke` },
    });
    await expect(h.auth.apiToken(ORIGIN, { interactive: false })).resolves.toEqual({
      kind: 'renewal-failed',
    });
    expect(h.grants).toEqual(['authorization_code']);
    h.revocation(true);
    await expect(h.auth.signOut(ORIGIN)).resolves.toBe('revoked');
    expect(h.records.size).toBe(0);
    await h.auth.close();
  });

  it('keeps the predecessor and reports unconfirmed cleanup when neither storage nor revocation works', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    const predecessor = h.records.get(`${ISSUER}|${RESOURCE}`);
    h.failAllWrites();
    h.revocation(false);
    await expect(h.auth.ensure(ORIGIN, { interactive: false })).rejects.toThrow(
      'persistence and server revocation both failed',
    );
    expect(h.records.get(`${ISSUER}|${RESOURCE}`)).toEqual(predecessor);
    await expect(h.auth.close()).rejects.toThrow('persistence and server revocation both failed');
    expect(h.revoked).toEqual(['rt-2', 'rt-2']);
    h.restoreWrites();
    h.revocation(true);
    await expect(h.auth.signOut(ORIGIN)).resolves.toBe('revoked');
    expect(h.revoked.at(-1)).toBe('rt-2');
    expect(h.records.size).toBe(0);
  });
});

it('recovers durable logout after a keyring unlock and restart without a pointer or discovery', async () => {
  const vault = new Map<string, string>();
  let locked = false;
  const store = createCloudCredentialStore({
    logger: { info() {}, warn() {}, debug() {} },
    env: {},
    createEntry: (_service, account) => ({
      getPassword: () => {
        if (locked) throw new Error('keyring locked');
        return vault.get(account) ?? null;
      },
      setPassword: (value) => {
        if (locked) throw new Error('keyring locked');
        vault.set(account, value);
      },
      deletePassword: () => vault.delete(account),
    }),
    listAccounts: async () => {
      if (locked) throw new Error('keyring locked');
      return [...vault.keys()];
    },
  });
  const first = harness(store);
  await first.auth.ensure(ORIGIN, { interactive: true });
  locked = true;
  await expect(first.auth.signOut(ORIGIN)).rejects.toThrow('keyring locked');
  locked = false;
  first.revocation(false);
  expect(await first.auth.signOut(ORIGIN)).toBe('pending');
  await first.auth.close();
  expect((await store.read(ISSUER, RESOURCE))?.pendingRevocation).toBeDefined();
  const restarted = harness(store);
  restarted.discovery(false);
  restarted.revocation(false);
  locked = true;
  await expect(restarted.auth.resumePendingRevocations()).rejects.toThrow('keyring locked');
  expect(restarted.timers.size).toBe(1);
  locked = false;
  await restarted.auth.resumePendingRevocations();
  expect(restarted.timers.size).toBe(1);
  restarted.revocation(true);
  for (const retry of restarted.timers.values()) retry();
  await vi.waitFor(() => expect(vault.size).toBe(0));
  expect(restarted.revoked).toEqual(['rt-1', 'rt-1']);
  expect(restarted.grants).toEqual([]);
  expect(restarted.publishPointer).not.toHaveBeenCalled();
  expect(restarted.timers.size).toBe(0);
  await restarted.auth.close();
});

it('coalesces pending-revocation startup scans and never schedules recovery after close', async () => {
  const listed = Promise.withResolvers<readonly { issuer: string; projectUrl: string }[]>();
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: vi.fn(),
    write: vi.fn(),
    clear: vi.fn(),
    list: vi.fn(() => listed.promise),
  };
  const h = harness(store);
  const first = h.auth.resumePendingRevocations();
  const second = h.auth.resumePendingRevocations();
  expect(first).toBe(second);
  const closing = h.auth.close();
  listed.resolve([{ issuer: ISSUER, projectUrl: RESOURCE }]);
  await Promise.all([first, closing]);
  expect(store.read).not.toHaveBeenCalled();
  expect(h.timers.size).toBe(0);
  expect(h.publishPointer).not.toHaveBeenCalled();
});

it('retains discoverable pending logout across restart when only secret reads are unavailable', async () => {
  const vault = new Map<string, string>();
  let locked = false;
  const createStore = () =>
    createCloudCredentialStore({
      logger: { info() {}, warn() {}, debug() {} },
      env: {},
      listAccounts: async () => [...vault.keys()],
      loadKeyring: async () => ({
        Entry: class {
          constructor(
            _service: string,
            private readonly account: string,
          ) {}
          getPassword() {
            if (locked) throw new Error('secret unavailable');
            return vault.get(this.account) ?? null;
          }
          setPassword(value: string) {
            if (locked) throw new Error('secret unavailable');
            vault.set(this.account, value);
          }
          deletePassword() {
            if (locked) throw new Error('secret unavailable');
            return vault.delete(this.account);
          }
        },
        findCredentialsAsync: async () => [],
      }),
    });
  const first = harness(createStore());
  await first.auth.ensure(ORIGIN, { interactive: true });
  first.revocation(false);
  await expect(first.auth.signOut(ORIGIN)).resolves.toBe('pending');
  await first.auth.close();
  const store = createStore();
  const restarted = harness(store);
  locked = true;
  await expect(store.list()).resolves.toEqual([{ issuer: ISSUER, projectUrl: RESOURCE }]);
  await expect(restarted.auth.resumePendingRevocations()).rejects.toThrow(
    'Pending sign-out recovery failed',
  );
  expect(restarted.timers.size).toBe(1);
  await expect(restarted.auth.signOut(ORIGIN)).rejects.toThrow('secret unavailable');
  expect(restarted.revoked).toEqual([]);
  locked = false;
  for (const retry of restarted.timers.values()) retry();
  await vi.waitFor(() => expect(vault.size).toBe(0));
  expect(restarted.revoked).toEqual(['rt-1']);
  expect(restarted.timers.size).toBe(0);
  await restarted.auth.close();
});

describe('legacy native credential retirement', () => {
  const legacy = (refreshToken: string | null): StoredPendingRevocation => ({
    clientId: 'legacy-cli',
    refreshToken,
    session: null,
    accessToken: null,
    pendingRevocation: { endpoint: `${ISSUER}/revoke` },
  });
  it('renews a healthy account while legacy cleanup retries independently', async () => {
    const h = harness();
    const initial = await h.auth.apiToken(ORIGIN, { interactive: true }).then(accountTokenOrThrow);
    const key = `${ISSUER}|${ORIGIN}/mcp`;
    h.records.set(key, legacy('old-refresh'));
    h.revocation(false);
    expect(initial?.accessToken).toBe('at-1');
    h.auth.rejectToken(ORIGIN, 'at-1');
    await expect(
      h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow),
    ).resolves.toMatchObject({
      accessToken: 'at-2',
    });
    expect(h.grants).toEqual(['authorization_code', 'refresh_token']);
    expect(h.records.get(key)?.pendingRevocation).toEqual({ endpoint: `${ISSUER}/revoke` });
    h.revocation(true);
    const pendingRetries = [...h.timers.values()];
    for (const retry of pendingRetries) retry();
    await vi.waitFor(() => expect(h.records.has(key)).toBe(false));
    expect(h.records.get(`${ISSUER}|${RESOURCE}`)?.pendingRevocation).toBeUndefined();
    expect(await h.auth.accountStatus(ORIGIN)).toBe('signed-in');
    await h.auth.close();
  });

  it('paces legacy cleanup across repeated healthy token cache misses', async () => {
    const h = harness();
    await h.auth.apiToken(ORIGIN, { interactive: true }).then(accountTokenOrThrow);
    const keys = [
      `${ISSUER}|${ORIGIN}/mcp`,
      `${ISSUER}|${ORIGIN}/projects/00000000-0000-0000-0000-000000000001`,
      `${ISSUER}|${ORIGIN}/brains/brn_01jcx3r7m8e9fq2v5w6yz0abcd`,
    ];
    for (const key of keys) h.records.set(key, legacy(key));
    h.revocation(false);
    for (let issued = 1; issued <= 3; issued += 1) {
      h.auth.rejectToken(ORIGIN, `at-${issued}`);
      await expect(
        h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow),
      ).resolves.toMatchObject({
        accessToken: `at-${issued + 1}`,
      });
      expect(h.revoked).toEqual([]);
    }
    const pendingRetries = [...h.timers.values()];
    for (const retry of pendingRetries) retry();
    await vi.waitFor(() => expect(h.revoked).toEqual(keys));
    await h.auth.ensure(ORIGIN, { interactive: false });
    expect(h.revoked).toEqual(keys);
    await h.auth.close();
  });

  it('renews the account while a paced legacy revocation is still in flight', async () => {
    const h = harness();
    await h.auth.apiToken(ORIGIN, { interactive: true }).then(accountTokenOrThrow);
    const key = `${ISSUER}|${ORIGIN}/mcp`;
    h.records.set(key, legacy('old-refresh'));
    h.auth.rejectToken(ORIGIN, 'at-1');
    await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow);
    const release = h.holdRevocation();
    const recovery = h.auth.resumePendingRevocations();
    try {
      await vi.waitFor(() => expect(h.revoked).toEqual(['old-refresh']));
      h.auth.rejectToken(ORIGIN, 'at-2');
      await expect(h.auth.accountTokenResult(ORIGIN, { timeoutMs: 1_000 })).resolves.toMatchObject({
        kind: 'token',
        token: { accessToken: 'at-3' },
      });
      expect(h.records.get(key)?.pendingRevocation).toBeDefined();
    } finally {
      release();
      await recovery;
      await h.auth.close();
    }
  });

  it('retries persisted legacy cleanup once before each interactive sign-in', async () => {
    const h = harness();
    const key = `${ISSUER}|${ORIGIN}/mcp`;
    h.records.set(key, {
      ...legacy('old-refresh'),
      pendingRevocation: { endpoint: `${ISSUER}/revoke` },
    });
    h.revocation(false);
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toThrow(
      'Previous sign-in revocation',
    );
    expect(h.revoked).toEqual(['old-refresh']);
    expect(h.grants).toEqual([]);
    h.revocation(true);
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.revoked).toEqual(['old-refresh', 'old-refresh']);
    expect(h.records.has(key)).toBe(false);
    await h.auth.close();
  });

  it('cleans up deferred legacy grants after account refresh is refused', async () => {
    const h = harness();
    await h.auth.apiToken(ORIGIN, { interactive: true }).then(accountTokenOrThrow);
    const key = `${ISSUER}|${ORIGIN}/mcp`;
    h.records.set(key, legacy('old-refresh'));
    h.auth.rejectToken(ORIGIN, 'at-1');
    h.rejectRefresh();
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.revoked).toEqual(['rt-1', 'old-refresh']);
    expect(h.grants).toEqual(['authorization_code', 'refresh_token', 'authorization_code']);
    expect(h.records.has(key)).toBe(false);
    await h.auth.close();
  });

  it('returns a signed-out noninteractive probe without contacting legacy revocation', async () => {
    const h = harness();
    const key = `${ISSUER}|${ORIGIN}/mcp`;
    h.records.set(key, legacy('old-refresh'));
    const release = h.holdRevocation();
    try {
      await expect(h.auth.accountTokenResult(ORIGIN, { timeoutMs: 100 })).resolves.toEqual({
        kind: 'signed-out',
      });
      expect(h.revoked).toEqual([]);
      expect(h.records.get(key)?.pendingRevocation).toBeDefined();
      expect(h.grants).toEqual([]);
    } finally {
      release();
      await h.auth.close();
    }
  });

  it('does not make noninteractive callers wait for interactive legacy cleanup', async () => {
    const h = harness();
    h.records.set(`${ISSUER}|${ORIGIN}/mcp`, legacy('old-refresh'));
    const release = h.holdRevocation();
    const login = h.auth.ensure(ORIGIN, { interactive: true });
    try {
      await vi.waitFor(() => expect(h.revoked).toEqual(['old-refresh']));
      await expect(h.auth.accountTokenResult(ORIGIN, { timeoutMs: 100 })).resolves.toEqual({
        kind: 'signed-out',
      });
    } finally {
      release();
      await login;
      await h.auth.close();
    }
  });

  it('resumes persisted legacy cleanup after restart without creating an authorization', async () => {
    const h = harness();
    const key = `${ISSUER}|${ORIGIN}/mcp`;
    h.records.set(key, {
      ...legacy('old-refresh'),
      pendingRevocation: { endpoint: `${ISSUER}/revoke` },
    });
    h.discovery(false);
    await h.auth.resumePendingRevocations();
    expect(h.records.has(key)).toBe(false);
    expect(h.revoked).toEqual(['old-refresh']);
    expect(h.grants).toEqual([]);
    expect(h.publishPointer).not.toHaveBeenCalled();
    await h.auth.close();
  });

  it('preserves other origins, issuers, external MCP paths and session-only records', async () => {
    const h = harness();
    const keys = [
      `${ISSUER}|https://external.example.com/mcp`,
      `https://other.example.com|${ORIGIN}/mcp`,
      `${ISSUER}|${ORIGIN}/projects/00000000-0000-0000-0000-000000000001/mcp`,
      `${ISSUER}|${ORIGIN}/mcp?integration=external`,
      `${ISSUER}|${ORIGIN}/projects/custom`,
      `${ISSUER}|${ORIGIN}/brains/doc_01jcx3r7m8e9fq2v5w6yz0abcd`,
    ];
    for (const key of keys) h.records.set(key, legacy('external-refresh'));
    const sessionOnly = `${ISSUER}|${ORIGIN}/projects/00000000-0000-0000-0000-000000000002`;
    h.records.set(sessionOnly, legacy(null));
    await h.auth.ensure(ORIGIN, { interactive: true });
    expect(h.revoked).toEqual([]);
    for (const key of [...keys, sessionOnly]) expect(h.records.has(key)).toBe(true);
    await h.auth.close();
  });
});

describe('legacy retirement failure classification', () => {
  it.each(['no-client-id', 'no-revocation-endpoint', 400, 401, 403, 404] as const)(
    'discards unusable local credentials on %s without claiming the owner was revoked',
    async (failure) => {
      const h = harness();
      const key = `${ISSUER}|${ORIGIN}/mcp`;
      h.records.set(key, {
        clientId: failure === 'no-client-id' ? null : 'old-client',
        refreshToken: 'sensitive-legacy-token',
        accessToken: null,
        session: null,
        pendingRevocation: { endpoint: null },
      });
      if (failure === 'no-revocation-endpoint') h.withoutRevocationEndpoint();
      if (typeof failure === 'number') h.revokeWith(failure);
      expect(await h.auth.ensure(ORIGIN, { interactive: true })).toBe(true);
      expect(h.records.has(key)).toBe(false);
      expect(h.grants).toEqual(['authorization_code']);
      expect(h.warn).toHaveBeenCalledWith(
        {
          resource: `${ORIGIN}/mcp`,
          issuer: ISSUER,
          reason: typeof failure === 'number' ? `status ${failure}` : failure,
          retryable: false,
          serverRevocationConfirmed: false,
        },
        'cloud.legacy-credential.owner-retirement-required',
      );
      expect(JSON.stringify(h.warn.mock.calls)).not.toContain('sensitive-legacy-token');
      await h.auth.close();
    },
  );

  it.each([408, 429, 500, 503, 'network', 'timeout'] as const)(
    'keeps the legacy record and blocks sign-in on retryable %s until recovery',
    async (failure) => {
      const h = harness();
      const key = `${ISSUER}|${ORIGIN}/mcp`;
      h.records.set(key, {
        clientId: 'old-client',
        refreshToken: 'sensitive-legacy-token',
        accessToken: null,
        session: null,
        pendingRevocation: { endpoint: null },
      });
      h.revokeWith(
        typeof failure === 'number'
          ? failure
          : failure === 'timeout'
            ? new DOMException('sensitive-legacy-token', 'TimeoutError')
            : new Error('sensitive-legacy-token'),
      );
      await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toThrow(
        'Retry signing in shortly',
      );
      expect(h.records.has(key)).toBe(true);
      expect(h.grants).toEqual([]);
      expect(h.publishPointer).not.toHaveBeenCalled();
      expect(h.warn).toHaveBeenCalledWith(
        expect.objectContaining({ retryable: true, serverRevocationConfirmed: false }),
        'cloud.legacy-credential.revocation-pending',
      );
      expect(JSON.stringify(h.warn.mock.calls)).not.toContain('sensitive-legacy-token');
      h.revokeWith(200);
      await h.auth.resumePendingRevocations();
      expect(await h.auth.ensure(ORIGIN, { interactive: true })).toBe(true);
      expect(h.records.has(key)).toBe(false);
      await h.auth.close();
    },
  );
});

describe('terminal native revocation', () => {
  it.each([400, 401, 403, 404])(
    'ends sign-out cleanup after terminal status %s without claiming revocation',
    async (status) => {
      const h = harness();
      await h.auth.ensure(ORIGIN, { interactive: true });
      h.revokeWith(status);
      expect(await h.auth.signOut(ORIGIN)).toBe('terminal');
      expect(h.records.size).toBe(0);
      expect(h.timers.size).toBe(0);
      expect(h.warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: `status ${status}`, serverRevocationConfirmed: false }),
        'cloud.front-door.revocation-terminal',
      );
      expect(
        await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow),
      ).toBeNull();
      await h.auth.close();
    },
  );

  it('ends cleanup when the issuer has no revocation endpoint', async () => {
    const h = harness();
    h.withoutRevocationEndpoint();
    await h.auth.ensure(ORIGIN, { interactive: true });
    expect(await h.auth.signOut(ORIGIN)).toBe('terminal');
    expect(h.records.size).toBe(0);
    expect(h.timers.size).toBe(0);
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'no-revocation-endpoint',
        serverRevocationConfirmed: false,
      }),
      'cloud.front-door.revocation-terminal',
    );
    await h.auth.close();
  });

  it('discards an unstorable grant after terminal revocation without scheduling retries', async () => {
    const h = harness();
    h.failAllWrites();
    h.revokeWith(401);
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toThrow();
    expect(h.records.size).toBe(0);
    expect(h.timers.size).toBe(0);
    expect(h.revoked).toEqual(['rt-1']);
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'status 401', serverRevocationConfirmed: false }),
      'cloud.front-door.revocation-terminal',
    );
    await h.auth.close();
  });
});

describe('native revocation without a stored client ID', () => {
  it.each([false, true])(
    'does not claim remote revocation for a stored record (pending=%s)',
    async (pending) => {
      const h = harness();
      const unrevoked = {
        clientId: null,
        refreshToken: 'unrevoked-secret',
        session: null,
        accessToken: null,
      } as const;
      h.records.set(
        `${ISSUER}|${RESOURCE}`,
        pending
          ? { ...unrevoked, pendingRevocation: { endpoint: `${ISSUER}/revoke` } }
          : { ...unrevoked, accountId: ACCOUNT_ID, accountEmail: null },
      );
      expect(await h.auth.signOut(ORIGIN)).toBe('terminal');
      expect(h.records.size).toBe(0);
      expect(h.timers.size).toBe(0);
      expect(h.revoked).toEqual([]);
      expect(h.warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'no-client-id', serverRevocationConfirmed: false }),
        'cloud.front-door.revocation-terminal',
      );
      expect(JSON.stringify(h.warn.mock.calls)).not.toContain('unrevoked-secret');
      await h.auth.close();
    },
  );

  it('resumes terminal cleanup without retrying or claiming revocation', async () => {
    const h = harness();
    h.records.set(`${ISSUER}|${RESOURCE}`, {
      clientId: null,
      refreshToken: 'unrevoked-secret',
      session: null,
      accessToken: null,
      pendingRevocation: { endpoint: `${ISSUER}/revoke` },
    });
    await h.auth.resumePendingRevocations();
    expect(h.records.size).toBe(0);
    expect(h.timers.size).toBe(0);
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'no-client-id', serverRevocationConfirmed: false }),
      'cloud.front-door.revocation-terminal',
    );
    await h.auth.close();
  });
});

it.each(['pending', 'invalid-refresh'] as const)(
  'continues interactive sign-in after terminal cleanup of %s',
  async (state) => {
    const h = harness();
    const old = {
      clientId: 'ok-cli',
      refreshToken: 'old-refresh',
      accessToken: null,
      session: null,
    } as const;
    h.records.set(
      `${ISSUER}|${RESOURCE}`,
      state === 'pending'
        ? { ...old, pendingRevocation: { endpoint: `${ISSUER}/revoke` } }
        : { ...old, accountId: ACCOUNT_ID, accountEmail: null },
    );
    h.revokeWith(401);
    h.rejectRefresh();
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.grants.at(-1)).toBe('authorization_code');
    expect(h.records.get(`${ISSUER}|${RESOURCE}`)?.pendingRevocation).toBeUndefined();
    await h.auth.close();
  },
);

it('logs sanitized pending revocation reasons once until the failure changes or resolves', async () => {
  const h = harness();
  await h.auth.ensure(ORIGIN, { interactive: true });
  h.revokeWith(503);
  await h.auth.signOut(ORIGIN);
  await h.auth.resumePendingRevocations();
  const warnings = () =>
    h.warn.mock.calls.filter(([, event]) => event === 'cloud.front-door.revocation-pending');
  expect(warnings()).toEqual([
    [
      {
        resource: RESOURCE,
        issuer: ISSUER,
        reason: 'status 503',
        retryable: true,
        serverRevocationConfirmed: false,
      },
      'cloud.front-door.revocation-pending',
    ],
  ]);
  h.revokeWith(new Error('rt-1'));
  await h.auth.resumePendingRevocations();
  expect(warnings()).toHaveLength(2);
  expect(warnings()[1]?.[0]).toMatchObject({ reason: 'network-error', retryable: true });
  expect(JSON.stringify(h.warn.mock.calls)).not.toContain('rt-1');
  h.revocation(true);
  await h.auth.resumePendingRevocations();
  await h.auth.ensure(ORIGIN, { interactive: true });
  h.revokeWith(new Error('rt-2'));
  await h.auth.signOut(ORIGIN);
  expect(warnings()).toHaveLength(3);
  await h.auth.close();
});

describe('account credential origins', () => {
  const ATTACKER = 'https://openknowledge-docs.example';

  function guardedAuth() {
    const requests: string[] = [];
    const openExternal = vi.fn(async () => {});
    const warn = vi.fn();
    const auth = createNativeAccountAuth({
      clientKind: 'desktop',
      store: {
        backend: async () => 'memory',
        read: async () => null,
        write: async () => 'durable',
        clear: async () => {},
        list: async () => [],
      },
      keyringService: 'test-origin-guard',
      logger: { info() {}, warn, debug() {} },
      publishPointer: vi.fn(),
      forgetPointer: vi.fn(),
      openExternal,
      env: {},
      acceptsOrigin: (origin) => origin === ORIGIN,
      fetchImpl: async (url) => {
        requests.push(url);
        throw new Error('Unexpected request');
      },
    });
    return { auth, requests, openExternal, warn };
  }

  it('refuses an untrusted origin before discovery, browser sign-in or token issuance', async () => {
    const { auth, requests, openExternal, warn } = guardedAuth();

    await expect(auth.ensure(ATTACKER, { interactive: true })).resolves.toBe(false);
    await expect(auth.apiToken(ATTACKER, { interactive: true })).resolves.toEqual({
      kind: 'signed-out',
    });
    await expect(auth.accountTokenResult(ATTACKER)).resolves.toEqual({ kind: 'signed-out' });

    expect(requests).toEqual([]);
    expect(openExternal).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      { resource: `${ATTACKER}/v1/mcp` },
      'cloud.front-door.origin-refused',
    );
    await auth.close();
  });

  it('still signs in to the accepted origin', async () => {
    const { auth, requests } = guardedAuth();

    await auth.ensure(ORIGIN, { interactive: false }).catch(() => undefined);

    expect(requests).toContain(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    await auth.close();
  });
});

describe.each(['cli', 'desktop'] as const)('%s move to the first-party client', (clientKind) => {
  const dcrGrant = (overrides: Partial<StoredSignIn> = {}): StoredSignIn => ({
    clientId: `dcr-${clientKind}-old`,
    refreshToken: 'rt-old',
    session: null,
    accessToken: null,
    accountId: ACCOUNT_ID,
    accountEmail: null,
    ...overrides,
  });
  const nativeHarness = () => {
    const h = harness(undefined, { clientKind });
    onTestFinished(() => h.auth.close());
    return h;
  };

  it('signs a new native login in with the first-party client', async () => {
    const h = nativeHarness();
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.authorizeUrls.map((url) => url.searchParams.get('client_id'))).toEqual([
      `ok-${clientKind}`,
    ]);
    expect(h.clientRequests).toEqual([{ endpoint: 'token', clientId: `ok-${clientKind}` }]);
    expect(h.records.get(`${ISSUER}|${RESOURCE}`)?.clientId).toBe(`ok-${clientKind}`);
    expect(h.requests).toEqual([
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
      `${ISSUER}/.well-known/openid-configuration`,
      `${ISSUER}/token`,
    ]);
    await h.auth.close();
  });

  it('surfaces the server refusal without another authorization or registration request', async () => {
    const h = nativeHarness();
    h.refuseSignIn();
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toMatchObject({
      code: 'client-invalid',
      message:
        'Token endpoint refused the request (invalid_client): This native client is not registered.',
    });
    expect(h.authorizeUrls.map((url) => url.searchParams.get('client_id'))).toEqual([
      `ok-${clientKind}`,
    ]);
    expect(h.clientRequests).toEqual([{ endpoint: 'token', clientId: `ok-${clientKind}` }]);
    expect(h.requests).toEqual([
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
      `${ISSUER}/.well-known/openid-configuration`,
      `${ISSUER}/token`,
    ]);
    expect(h.records.size).toBe(0);
  });

  it('does not register or probe when opening the browser fails', async () => {
    const h = nativeHarness();
    h.openWith(async () => {
      throw new Error('Browser could not open');
    });
    h.holdCallback();
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toThrow(
      'Browser could not open',
    );
    expect(h.authorizeUrls.map((url) => url.searchParams.get('client_id'))).toEqual([
      `ok-${clientKind}`,
    ]);
    expect(h.requests).toEqual([
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
      `${ISSUER}/.well-known/openid-configuration`,
    ]);
    expect(h.records.size).toBe(0);
  });

  it('keeps refreshing and revoking a signed-in grant with the client it was issued to', async () => {
    const h = nativeHarness();
    h.records.set(`${ISSUER}|${RESOURCE}`, dcrGrant());
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.authorizeUrls).toEqual([]);
    expect(h.records.get(`${ISSUER}|${RESOURCE}`)).toMatchObject({
      clientId: `dcr-${clientKind}-old`,
      refreshToken: 'rt-1',
    });
    await expect(h.auth.signOut(ORIGIN)).resolves.toBe('revoked');
    expect(h.clientRequests).toEqual([
      { endpoint: 'token', clientId: `dcr-${clientKind}-old` },
      { endpoint: 'revoke', clientId: `dcr-${clientKind}-old` },
    ]);
    expect(h.revoked).toEqual(['rt-1']);

    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.authorizeUrls.map((url) => url.searchParams.get('client_id'))).toEqual([
      `ok-${clientKind}`,
    ]);
    expect(h.records.get(`${ISSUER}|${RESOURCE}`)?.clientId).toBe(`ok-${clientKind}`);
    await h.auth.close();
  });

  it('renews broker tokens with the stored client without browser sign-in', async () => {
    const h = nativeHarness();
    h.records.set(`${ISSUER}|${RESOURCE}`, dcrGrant());
    await expect(h.auth.accountTokenResult(ORIGIN)).resolves.toMatchObject({
      kind: 'token',
      token: { accessToken: 'at-1', clientId: `dcr-${clientKind}-old` },
    });
    h.auth.rejectToken(ORIGIN, 'at-1');
    await expect(h.auth.accountTokenResult(ORIGIN)).resolves.toMatchObject({
      kind: 'token',
      token: { accessToken: 'at-2', clientId: `dcr-${clientKind}-old` },
    });
    expect(h.clientRequests).toEqual([
      { endpoint: 'token', clientId: `dcr-${clientKind}-old` },
      { endpoint: 'token', clientId: `dcr-${clientKind}-old` },
    ]);
    expect(h.refreshesSent).toEqual(['rt-old', 'rt-1']);
    expect(h.requests).toEqual([
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
      `${ISSUER}/.well-known/openid-configuration`,
      `${ISSUER}/token`,
      `${ISSUER}/token`,
    ]);
    expect(h.authorizeUrls).toEqual([]);
  });

  it.each([
    ['no saved grant', null],
    [
      'expired access token without a refresh token',
      dcrGrant({ refreshToken: null, accessToken: { token: 'expired', expiresAt: 0 } }),
    ],
    ['no client ID', dcrGrant({ clientId: null })],
  ])('waits for an interactive login before selecting a client with %s', async (_name, saved) => {
    const h = nativeHarness();
    if (saved) h.records.set(`${ISSUER}|${RESOURCE}`, saved);
    await expect(h.auth.ensure(ORIGIN, { interactive: false })).resolves.toBe(false);
    expect(h.clientRequests).toEqual([]);
    expect(
      h.requests.some(
        (url) => url.startsWith(`${ISSUER}/authorize?`) || url === `${ISSUER}/register`,
      ),
    ).toBe(false);

    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.grants).toEqual(['authorization_code']);
    expect(h.authorizeUrls.map((url) => url.searchParams.get('client_id'))).toEqual([
      `ok-${clientKind}`,
    ]);
    expect(h.records.get(`${ISSUER}|${RESOURCE}`)?.clientId).toBe(`ok-${clientKind}`);
  });

  it('uses the fixed client when the stored client ID is refused', async () => {
    const h = harness(undefined, { clientKind });
    onTestFinished(() => h.auth.close());
    h.records.set(`${ISSUER}|${RESOURCE}`, dcrGrant());
    h.rejectRefresh('invalid_client');
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.authorizeUrls.map((url) => url.searchParams.get('client_id'))).toEqual([
      `ok-${clientKind}`,
    ]);
    expect(h.clientRequests).toEqual([
      { endpoint: 'token', clientId: `dcr-${clientKind}-old` },
      { endpoint: 'token', clientId: `ok-${clientKind}` },
    ]);
    expect(h.records.get(`${ISSUER}|${RESOURCE}`)?.clientId).toBe(`ok-${clientKind}`);
  });

  it('resumes a pending logout of an old grant with that grant client', async () => {
    const h = nativeHarness();
    h.records.set(
      `${ISSUER}|${RESOURCE}`,
      dcrGrant({ pendingRevocation: { endpoint: `${ISSUER}/revoke` } }),
    );
    await h.auth.resumePendingRevocations();
    expect(h.clientRequests).toEqual([{ endpoint: 'revoke', clientId: `dcr-${clientKind}-old` }]);
    expect(h.revoked).toEqual(['rt-old']);
    expect(h.records.size).toBe(0);
    await h.auth.close();
  });

  it('moves to the first-party client when the old grant is refused', async () => {
    const h = nativeHarness();
    h.records.set(`${ISSUER}|${RESOURCE}`, dcrGrant());
    h.rejectRefresh();
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.clientRequests).toEqual([
      { endpoint: 'token', clientId: `dcr-${clientKind}-old` },
      { endpoint: 'revoke', clientId: `dcr-${clientKind}-old` },
      { endpoint: 'token', clientId: `ok-${clientKind}` },
    ]);
    expect(h.revoked).toEqual(['rt-old']);
    expect(h.authorizeUrls.map((url) => url.searchParams.get('client_id'))).toEqual([
      `ok-${clientKind}`,
    ]);
    expect(h.records.get(`${ISSUER}|${RESOURCE}`)?.clientId).toBe(`ok-${clientKind}`);
    await h.auth.close();
  });

  it.each(['invalid_grant', 'invalid_client'])(
    'asks the issuer about no client on a silent check whose old grant gets %s',
    async (error) => {
      const h = nativeHarness();
      h.records.set(`${ISSUER}|${RESOURCE}`, dcrGrant());
      h.rejectRefresh(error);
      await expect(h.auth.ensure(ORIGIN, { interactive: false })).resolves.toBe(false);
      expect(
        h.requests.filter(
          (url) => url.startsWith(`${ISSUER}/authorize?`) || url === `${ISSUER}/register`,
        ),
      ).toEqual([]);
      expect(h.records.get(`${ISSUER}|${RESOURCE}`)?.refreshToken ?? null).toBeNull();
      await h.auth.close();
    },
  );

  it('uses the fixed client for the next interactive sign-in with a legacy grant', async () => {
    const h = harness(undefined, { clientKind });
    h.records.set(`${ISSUER}|${RESOURCE}`, dcrGrant());
    h.rejectRefresh();
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).resolves.toBe(true);
    expect(h.authorizeUrls.map((url) => url.searchParams.get('client_id'))).toEqual([
      `ok-${clientKind}`,
    ]);
    await h.auth.close();
  });
});
