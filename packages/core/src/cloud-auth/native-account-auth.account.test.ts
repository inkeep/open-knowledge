import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FederatedMcpPointer } from '../federated-mcp-pointer.ts';
import { credentialPersistence } from './credential-persistence.ts';
import { createCloudCredentialStore, type KeyringEntryLike } from './credential-store.ts';
import {
  createNativeAccountAuth,
  type NativeAccountHolder,
  type SignedInAccount,
} from './native-account-auth.ts';
import { acceptEveryOrigin } from './trusted-origin.ts';

const ORIGIN = 'https://worker.example.com';
const ISSUER = 'https://cp.preview.inkeep.com/auth';
const SERVICE = 'test-host';
const ACCOUNT = { accountId: 'usr_testaccount01', email: 'person@example.com' };

type KeyringState = 'working' | 'cannot-load' | 'reads-fail' | 'writes-fail';

function idToken(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ok-account-read-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function computer() {
  const vault = new Map<string, string>();
  let keyring: KeyringState = 'working';
  let pointer: FederatedMcpPointer | undefined;
  let cloudReachable = true;
  let tokenHold: { readonly reached: () => void; readonly released: Promise<void> } | undefined;
  let revocationHold:
    | { readonly reached: () => void; readonly released: Promise<void> }
    | undefined;
  let storeWriteHold:
    | { readonly reached: () => void; readonly released: Promise<void> }
    | undefined;
  let refusingRenewals = false;
  let refusalsSent = 0;
  const warnings: { readonly fields: Record<string, unknown>; readonly message: string }[] = [];
  const notices: string[] = [];
  const revoked: string[] = [];
  const keyringModule = {
    Entry: class implements KeyringEntryLike {
      readonly key: string;
      constructor(service: string, account: string) {
        this.key = `${service}\0${account}`;
      }
      getPassword() {
        if (keyring === 'reads-fail') throw new Error('the keyring is locked');
        return vault.get(this.key) ?? null;
      }
      setPassword(value: string) {
        if (keyring === 'writes-fail') throw new Error('the keyring is locked');
        vault.set(this.key, value);
      }
      deletePassword() {
        return vault.delete(this.key);
      }
    },
    findCredentialsAsync: async (service: string) =>
      [...vault.keys()]
        .filter((key) => key.startsWith(`${service}\0`))
        .map((key) => ({ account: key.slice(service.length + 1) })),
  };

  function start(onAccountEndSaved?: (origin: string) => void): NativeAccountHolder {
    const authorizeUrls: URL[] = [];
    let issued = 0;
    const logger = {
      info: (_fields: Record<string, unknown>, message: string) => {
        notices.push(message);
      },
      warn: (fields: Record<string, unknown>, message: string) => {
        warnings.push({ fields, message });
      },
      debug() {},
    };
    const keyringStore = createCloudCredentialStore({
      logger,
      serviceName: SERVICE,
      persistence: credentialPersistence(join(dataDir, 'credential-persistence'), SERVICE),
      env: {},
      loadKeyring: async () => {
        if (keyring === 'cannot-load') throw new Error('no secret service');
        return keyringModule;
      },
    });
    const store: typeof keyringStore = {
      ...keyringStore,
      write: async (...args) => {
        const hold = storeWriteHold;
        if (hold) {
          storeWriteHold = undefined;
          hold.reached();
          await hold.released;
        }
        return keyringStore.write(...args);
      },
    };
    return createNativeAccountAuth({
      clientKind: 'desktop',
      onAccountEndSaved,
      acceptsOrigin: acceptEveryOrigin,
      store,
      keyringService: SERVICE,
      logger,
      env: {},
      publishPointer: (published) => {
        pointer = published;
      },
      forgetPointer: (resource) => {
        if (pointer?.resource === resource) pointer = undefined;
      },
      readPointer: () => pointer,
      openExternal: async (url) => {
        authorizeUrls.push(new URL(url));
      },
      setTimer: () => ({}),
      clearTimer: () => {},
      startLoopback: async () => ({
        port: 1,
        redirectUri: 'http://127.0.0.1:1/callback',
        waitForCode: async () => 'code',
        close: () => {},
      }),
      fetchImpl: async (url, init) => {
        if (!cloudReachable) throw new TypeError('fetch failed');
        if (url === `${ORIGIN}/.well-known/oauth-protected-resource/mcp`)
          return json({ resource: `${ORIGIN}/mcp`, authorization_servers: [ISSUER] });
        if (url === `${ISSUER}/.well-known/openid-configuration`)
          return json({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/authorize`,
            token_endpoint: `${ISSUER}/token`,
            revocation_endpoint: `${ISSUER}/revoke`,
            code_challenge_methods_supported: ['S256'],
          });
        if (url === `${ISSUER}/revoke`) {
          if (revocationHold) {
            revocationHold.reached();
            await revocationHold.released;
          }
          revoked.push(new URLSearchParams(String(init?.body)).get('token') ?? '');
          return new Response(null, { status: 200 });
        }
        if (url !== `${ISSUER}/token`) throw new Error(`unexpected request ${url}`);
        if (tokenHold) {
          tokenHold.reached();
          await tokenHold.released;
        }
        const form = new URLSearchParams(String(init?.body));
        if (refusingRenewals && form.get('grant_type') === 'refresh_token') {
          refusalsSent += 1;
          return json({ error: 'invalid_grant' }, 400);
        }
        issued += 1;
        return json({
          access_token: `at-${issued}`,
          refresh_token: `rt-${issued}`,
          expires_in: 600,
          id_token: idToken({
            iss: ISSUER,
            aud: form.get('client_id'),
            exp: Math.floor(Date.now() / 1000) + 3600,
            sub: ACCOUNT.accountId,
            email: ACCOUNT.email,
            nonce:
              form.get('grant_type') === 'authorization_code'
                ? authorizeUrls.at(-1)?.searchParams.get('nonce')
                : undefined,
          }),
        });
      },
    });
  }

  const hold = () => {
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    return {
      gate: { reached: () => reached.resolve(), released: released.promise },
      reached: reached.promise,
      release: released.resolve,
    };
  };

  return {
    start,
    pointer: () => pointer,
    warnings,
    notices,
    revoked,
    refusalsSent: () => refusalsSent,
    refuseRenewals: () => {
      refusingRenewals = true;
    },
    holdNextStoreWrite: () => {
      const held = hold();
      storeWriteHold = held.gate;
      return { reached: held.reached, release: held.release };
    },
    holdRevocations: () => {
      const held = hold();
      revocationHold = held.gate;
      return {
        reached: held.reached,
        release: () => {
          revocationHold = undefined;
          held.release();
        },
      };
    },
    keyring: (state: KeyringState) => {
      keyring = state;
    },
    emptyKeyring: () => {
      vault.clear();
    },
    cloud: (reachable: boolean) => {
      cloudReachable = reachable;
    },
    holdTokenAnswers: () => {
      const reached = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      tokenHold = { reached: () => reached.resolve(), released: released.promise };
      return {
        reached: reached.promise,
        release: () => {
          tokenHold = undefined;
          released.resolve();
        },
      };
    },
  };
}

const signedIn = (saved: boolean) => ({
  status: 'signed-in',
  accountId: ACCOUNT.accountId,
  email: ACCOUNT.email,
  saved,
});

const signedOut = { status: 'signed-out' } as const;

const currentToken = async (auth: NativeAccountHolder): Promise<string> => {
  const result = await auth.apiToken(ORIGIN, { interactive: false });
  if (result.kind !== 'token') throw new Error(`no token (${result.kind})`);
  return result.token.accessToken;
};

describe('the account the sign-in holds', () => {
  it('answers the account the sign-in’s id token named, saved once the keyring takes it', async () => {
    const auth = computer().start();
    expect(await auth.signedInAccount(ORIGIN)).toEqual({ status: 'signed-out' });

    await auth.ensure(ORIGIN, { interactive: true });

    expect(await auth.signedInAccount(ORIGIN)).toEqual(signedIn(true));
    await auth.close();
  });

  it('answers not saved for a sign-in the keyring could not take, which is held only in memory', async () => {
    const machine = computer();
    machine.keyring('cannot-load');
    const auth = machine.start();

    await auth.ensure(ORIGIN, { interactive: true });

    expect(await auth.signedInAccount(ORIGIN)).toEqual(signedIn(false));
    await auth.close();
  });

  it('answers signed in for a sign-in held in memory whatever the keyring does, and with no Cloud', async () => {
    const machine = computer();
    const auth = machine.start();
    await auth.ensure(ORIGIN, { interactive: true });

    machine.keyring('reads-fail');
    machine.cloud(false);

    expect(await auth.signedInAccount(ORIGIN)).toEqual(signedIn(true));
    await auth.close();
  });
});

describe('the account after the background process starts again', () => {
  it('answers a saved sign-in from its saved record while the Cloud cannot be reached', async () => {
    const machine = computer();
    const first = machine.start();
    await first.ensure(ORIGIN, { interactive: true });
    await first.close();
    machine.cloud(false);

    const restarted = machine.start();

    expect(await restarted.signedInAccount(ORIGIN)).toEqual(signedIn(true));
    await expect(restarted.ensure(ORIGIN, { interactive: false })).rejects.toMatchObject({
      code: 'cloud-unreachable',
    });
    expect(await restarted.signedInAccount(ORIGIN)).toEqual(signedIn(true));
    await restarted.close();
  });

  it('answers from the saved record while a renewal waits on the Cloud', async () => {
    const machine = computer();
    const first = machine.start();
    await first.ensure(ORIGIN, { interactive: true });
    await first.close();
    const held = machine.holdTokenAnswers();
    const restarted = machine.start();
    const renewal = restarted.ensure(ORIGIN, { interactive: false });
    await held.reached;

    expect(await restarted.signedInAccount(ORIGIN)).toEqual(signedIn(true));
    held.release();
    await renewal;
    await restarted.close();
  });

  it.each([
    ['cannot be loaded', 'cannot-load'],
    ['cannot be read', 'reads-fail'],
  ] as const)(
    'answers unreadable, never signed out, for a saved sign-in whose keyring %s, with or without the Cloud',
    async (_name, keyring) => {
      const machine = computer();
      const first = machine.start();
      await first.ensure(ORIGIN, { interactive: true });
      await first.close();
      machine.keyring(keyring);

      machine.cloud(false);
      const offline = machine.start();
      expect(await offline.signedInAccount(ORIGIN)).toEqual({ status: 'unreadable' });
      expect(await offline.accountStatus(ORIGIN)).toBe('unknown');
      await offline.close();

      machine.cloud(true);
      const online = machine.start();
      await online.ensure(ORIGIN, { interactive: false }).catch(() => false);
      expect(await online.signedInAccount(ORIGIN)).toEqual({ status: 'unreadable' });
      await online.close();
    },
  );

  it.each([
    ['cannot be loaded', 'cannot-load'],
    ['cannot be read', 'reads-fail'],
  ] as const)(
    'answers signed out after a sign-out still waiting on the Cloud, when the keyring %s',
    async (_name, keyring) => {
      const machine = computer();
      const first = machine.start();
      await first.ensure(ORIGIN, { interactive: true });
      machine.cloud(false);
      expect(await first.signOut(ORIGIN)).toBe('pending');
      await first.close();
      machine.keyring(keyring);

      const restarted = machine.start();

      expect(await restarted.signedInAccount(ORIGIN)).toEqual({ status: 'signed-out' });
      await restarted.close();
    },
  );

  it.each([
    ['still cannot be loaded', 'cannot-load'],
    ['can be read again', 'working'],
  ] as const)(
    'answers signed out for a sign-in that was never saved, when the keyring %s',
    async (_name, keyringAfter) => {
      const machine = computer();
      machine.keyring('cannot-load');
      const first = machine.start();
      await first.ensure(ORIGIN, { interactive: true });
      expect(await first.signedInAccount(ORIGIN)).toEqual(signedIn(false));
      await first.close();
      machine.keyring(keyringAfter);

      const restarted = machine.start();

      expect(await restarted.signedInAccount(ORIGIN)).toEqual({ status: 'signed-out' });
      expect(await restarted.accountStatus(ORIGIN)).toBe('signed-out');
      await restarted.close();
    },
  );

  it('removes the saved sign-in record when the restarted process finds the keyring cannot be loaded and no saved sign-in is recorded', async () => {
    const machine = computer();
    machine.keyring('cannot-load');
    const first = machine.start();
    await first.ensure(ORIGIN, { interactive: true });
    await first.close();
    expect(machine.pointer()?.resource).toBe(`${ORIGIN}/v1/mcp`);

    const restarted = machine.start();

    expect(await restarted.ensure(ORIGIN, { interactive: false })).toBe(false);
    expect(machine.pointer()).toBeUndefined();
    expect(await restarted.accountStatus(ORIGIN)).toBe('signed-out');
    await restarted.close();
  });

  it.each(['cannot-load', 'reads-fail'] as const)(
    'keeps the saved sign-in record when the restarted process finds a saved sign-in recorded and the keyring %s',
    async (state) => {
      const machine = computer();
      const first = machine.start();
      await first.ensure(ORIGIN, { interactive: true });
      await first.close();
      const saved = machine.pointer();
      expect(saved?.resource).toBe(`${ORIGIN}/v1/mcp`);
      machine.keyring(state);

      const restarted = machine.start();

      await expect(restarted.ensure(ORIGIN, { interactive: false })).rejects.toThrow();
      expect(machine.pointer()).toEqual(saved);
      expect(await restarted.accountStatus(ORIGIN)).toBe('unknown');
      await restarted.close();
    },
  );

  it('keeps the saved sign-in record while a sign-in the keyring could not take renews from memory', async () => {
    const machine = computer();
    machine.keyring('writes-fail');
    const auth = machine.start();
    await auth.ensure(ORIGIN, { interactive: true });
    const saved = machine.pointer();
    expect(saved?.resource).toBe(`${ORIGIN}/v1/mcp`);

    await auth.ensure(ORIGIN, { interactive: false });

    expect(machine.pointer()).toEqual(saved);
    await auth.close();
  });

  it('keeps the saved sign-in record and still names the account while the process holds the sign-in in memory and the keyring no longer holds the credential recorded as saved', async () => {
    const machine = computer();
    const auth = machine.start();
    await auth.ensure(ORIGIN, { interactive: true });
    const saved = machine.pointer();
    expect(saved?.resource).toBe(`${ORIGIN}/v1/mcp`);
    machine.emptyKeyring();

    await expect(auth.ensure(ORIGIN, { interactive: false })).rejects.toMatchObject({
      code: 'sign-in-required',
    });

    expect(machine.pointer()).toEqual(saved);
    expect(await auth.signedInAccount(ORIGIN)).toMatchObject({
      status: 'signed-in',
      accountId: ACCOUNT.accountId,
      email: ACCOUNT.email,
    });
    await auth.close();
  });
});

describe('announcing a change of the account', () => {
  it('announces a sign-in, a change of saved alone and a sign-out, and nothing for a renewal that changes neither', async () => {
    const machine = computer();
    const auth = machine.start();
    const announced: [string, SignedInAccount | null][] = [];
    auth.onSignedInAccountChange((origin, account) => announced.push([origin, account]));
    const answerAtLastAnnouncement = async (count: number) => {
      await vi.waitFor(() => expect(announced).toHaveLength(count));
      return auth.signedInAccount(ORIGIN);
    };

    await auth.ensure(ORIGIN, { interactive: true });
    expect(await answerAtLastAnnouncement(1)).toEqual(signedIn(true));

    machine.keyring('writes-fail');
    await auth.ensure(ORIGIN, { interactive: false });
    expect(await answerAtLastAnnouncement(2)).toEqual(signedIn(false));

    machine.keyring('working');
    await auth.ensure(ORIGIN, { interactive: false });
    expect(await answerAtLastAnnouncement(3)).toEqual(signedIn(true));

    await auth.ensure(ORIGIN, { interactive: false });
    await auth.signOut(ORIGIN);
    expect(await answerAtLastAnnouncement(4)).toEqual({ status: 'signed-out' });
    expect(announced).toEqual([
      [ORIGIN, signedIn(true)],
      [ORIGIN, signedIn(false)],
      [ORIGIN, signedIn(true)],
      [ORIGIN, { status: 'signed-out' }],
    ]);
    await auth.close();
  });
});

describe('the Cloud refusing a token it had just renewed', () => {
  it('ends the session once for two calls refused together, revokes its refresh token, and logs that the Cloud ended it', async () => {
    const machine = computer();
    const auth = machine.start();
    const announced: (SignedInAccount | null)[] = [];
    auth.onSignedInAccountChange((_origin, account) => announced.push(account));
    await auth.ensure(ORIGIN, { interactive: true });
    await vi.waitFor(() => expect(announced).toEqual([signedIn(true)]));
    const refused = await currentToken(auth);

    await Promise.all([
      auth.endRefusedSession(ORIGIN, refused),
      auth.endRefusedSession(ORIGIN, refused),
    ]);

    expect(await auth.signedInAccount(ORIGIN)).toEqual(signedOut);
    await vi.waitFor(() => expect(machine.revoked).toEqual(['rt-1']));
    await vi.waitFor(() => expect(announced).toEqual([signedIn(true), signedOut]));
    expect(
      machine.warnings.filter(({ message }) => message === 'cloud.front-door.signed-out'),
    ).toEqual([
      {
        message: 'cloud.front-door.signed-out',
        fields: expect.objectContaining({ code: 'access-token-refused' }),
      },
    ]);
    expect(machine.notices).toContain('cloud.front-door.signed-in');
    expect(machine.notices).not.toContain('cloud.front-door.signed-out-by-user');
    await expect(auth.apiToken(ORIGIN, { interactive: false })).resolves.toEqual({
      kind: 'signed-out',
    });
    await auth.close();
    expect(await machine.start().signedInAccount(ORIGIN)).toEqual(signedOut);
  });

  it('ends nothing when the refused token is no longer the current one', async () => {
    const machine = computer();
    const auth = machine.start();
    await auth.ensure(ORIGIN, { interactive: true });
    const older = await currentToken(auth);
    auth.rejectToken(ORIGIN, older);
    const renewed = await currentToken(auth);

    await auth.endRefusedSession(ORIGIN, older);

    expect(await auth.signedInAccount(ORIGIN)).toEqual(signedIn(true));
    expect(await currentToken(auth)).toBe(renewed);
    expect(machine.revoked).toEqual([]);
    await auth.close();
  });

  it('keeps the refresh token recorded for revocation when the Cloud cannot be reached, and revokes it once it can', async () => {
    const machine = computer();
    const auth = machine.start();
    await auth.ensure(ORIGIN, { interactive: true });
    const refused = await currentToken(auth);
    machine.cloud(false);

    await auth.endRefusedSession(ORIGIN, refused);

    expect(await auth.signedInAccount(ORIGIN)).toEqual(signedOut);
    await auth.close();
    expect(machine.revoked).toEqual([]);
    machine.cloud(true);
    const restarted = machine.start();
    await restarted.resumePendingRevocations();
    expect(machine.revoked).toEqual(['rt-1']);
    expect(await restarted.signedInAccount(ORIGIN)).toEqual(signedOut);
    await restarted.close();
  });
});

describe('a sign-out that meets the end of a sign-in it did not make', () => {
  const renewalDue = async (auth: NativeAccountHolder) => {
    await auth.ensure(ORIGIN, { interactive: true });
    auth.rejectToken(ORIGIN, await currentToken(auth));
  };

  it('cancels a renewal whose refusal is on its way and signs out', async () => {
    const machine = computer();
    const auth = machine.start();
    await renewalDue(auth);
    machine.refuseRenewals();
    const answer = machine.holdTokenAnswers();
    const renewal = auth.ensure(ORIGIN, { interactive: false });
    await answer.reached;

    const signingOut = auth.signOut(ORIGIN);
    answer.release();

    await expect(renewal).rejects.toMatchObject({ code: 'sign-in-cancelled' });
    expect(await signingOut).toBe('revoked');
    expect(machine.refusalsSent()).toBe(1);
    expect(await auth.signedInAccount(ORIGIN)).toEqual({ status: 'signed-out' });
    await auth.close();
    expect(await machine.start().signedInAccount(ORIGIN)).toEqual({ status: 'signed-out' });
  });

  it('cancels a refused renewal that is waiting on revocation and signs out', async () => {
    const machine = computer();
    const auth = machine.start();
    await renewalDue(auth);
    machine.refuseRenewals();
    const revocation = machine.holdRevocations();
    const renewal = auth.ensure(ORIGIN, { interactive: false });
    await revocation.reached;
    expect(await auth.signedInAccount(ORIGIN)).toEqual(signedOut);

    const signingOut = auth.signOut(ORIGIN);
    revocation.release();

    await expect(renewal).rejects.toMatchObject({ code: 'sign-in-cancelled' });
    await signingOut;
    expect(await auth.signedInAccount(ORIGIN)).toEqual({ status: 'signed-out' });
    await auth.close();
    expect(await machine.start().signedInAccount(ORIGIN)).toEqual({ status: 'signed-out' });
  });

  it.each([
    ['the end of a token the Cloud refused twice', false],
    ['the sign-out', true],
  ])('answers signed out when %s comes first', async (_first, signOutFirst) => {
    const machine = computer();
    const auth = machine.start();
    await auth.ensure(ORIGIN, { interactive: true });
    const refused = await currentToken(auth);

    if (signOutFirst) {
      await auth.signOut(ORIGIN);
      await auth.endRefusedSession(ORIGIN, refused);
    } else {
      const ending = auth.endRefusedSession(ORIGIN, refused);
      await auth.signOut(ORIGIN);
      await ending;
    }

    expect(await auth.signedInAccount(ORIGIN)).toEqual({ status: 'signed-out' });
    await auth.close();
    expect(await machine.start().signedInAccount(ORIGIN)).toEqual({ status: 'signed-out' });
  });
});

describe('a sign-in that does not complete', () => {
  it('reads signed out after a new sign-in is cancelled while its save is pending', async () => {
    const machine = computer();
    const ending = machine.start();
    await ending.ensure(ORIGIN, { interactive: true });
    ending.rejectToken(ORIGIN, await currentToken(ending));
    machine.refuseRenewals();
    await ending.ensure(ORIGIN, { interactive: false });
    expect(await ending.signedInAccount(ORIGIN)).toEqual(signedOut);
    await ending.close();

    const auth = machine.start();
    const save = machine.holdNextStoreWrite();
    const cancel = new AbortController();
    const signingIn = auth.ensure(ORIGIN, { interactive: true, signal: cancel.signal });
    await save.reached;
    cancel.abort();
    save.release();

    await expect(signingIn).rejects.toMatchObject({ code: 'sign-in-cancelled' });
    await auth.close();
    expect(await machine.start().signedInAccount(ORIGIN)).toEqual(signedOut);
  });
});

it('reports the account end once the sign-out write is saved', async () => {
  const machine = computer();
  const ended = vi.fn();
  const auth = machine.start(ended);
  await auth.ensure(ORIGIN, { interactive: true });
  const save = machine.holdNextStoreWrite();
  const signingOut = auth.signOut(ORIGIN);
  await save.reached;
  const beforeSave = ended.mock.calls.length;
  save.release();
  await signingOut;
  expect(beforeSave).toBe(0);
  await auth.signOut(ORIGIN);
  await auth.close();
  expect(ended.mock.calls).toEqual([[ORIGIN]]);
});

it('reports a refused session only for its current access token', async () => {
  const machine = computer();
  const ended = vi.fn();
  const auth = machine.start(ended);
  await auth.ensure(ORIGIN, { interactive: true });
  const superseded = await currentToken(auth);
  auth.rejectToken(ORIGIN, superseded);
  const current = await currentToken(auth);
  await auth.endRefusedSession(ORIGIN, superseded);
  expect(ended).not.toHaveBeenCalled();
  await auth.endRefusedSession(ORIGIN, current);
  await auth.close();
  expect(ended.mock.calls).toEqual([[ORIGIN]]);
});

it('reports the account end when a refused renewal is saved', async () => {
  const machine = computer();
  const ended = vi.fn();
  const auth = machine.start(ended);
  await auth.ensure(ORIGIN, { interactive: true });
  machine.refuseRenewals();
  expect(await auth.ensure(ORIGIN, { interactive: false })).toBe(false);
  await auth.close();
  expect(ended.mock.calls).toEqual([[ORIGIN]]);
});

it.each(['the next account request', 'shutdown'])(
  'reports a failed sign-out only when %s finishes saving it',
  async (recovery) => {
    const machine = computer();
    const ended = vi.fn();
    const auth = machine.start(ended);
    await auth.ensure(ORIGIN, { interactive: true });
    machine.keyring('writes-fail');
    await expect(auth.signOut(ORIGIN)).rejects.toThrow('the keyring is locked');
    expect(ended).not.toHaveBeenCalled();
    machine.keyring('working');
    if (recovery === 'the next account request') {
      expect(await auth.ensure(ORIGIN, { interactive: false })).toBe(false);
      expect(ended.mock.calls).toEqual([[ORIGIN]]);
    }
    await auth.close();
    expect(ended.mock.calls).toEqual([[ORIGIN]]);
  },
);

it('reports an interrupted renewal’s account end after the restart saves its revocation', async () => {
  const machine = computer();
  const first = machine.start();
  await first.ensure(ORIGIN, { interactive: true });
  machine.keyring('writes-fail');
  await first.ensure(ORIGIN, { interactive: false });
  await first.close();
  machine.keyring('working');
  const ended = vi.fn();
  const restarted = machine.start(ended);
  const save = machine.holdNextStoreWrite();
  const signingIn = restarted.ensure(ORIGIN, { interactive: true });
  await save.reached;
  const beforeSave = ended.mock.calls.length;
  save.release();
  expect(await signingIn).toBe(true);
  expect(beforeSave).toBe(0);
  await restarted.close();
  expect(ended.mock.calls).toEqual([[ORIGIN]]);
});
