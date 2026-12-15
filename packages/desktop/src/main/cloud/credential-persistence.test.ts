import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOUD_KEYRING_SERVICE,
  createCloudCredentialStore,
  type KeyringEntryLike,
} from '@inkeep/openknowledge-core/cloud-auth';
import { credentialPersistence } from '@inkeep/openknowledge-core/server';
import { expect, test, vi } from 'vitest';
import { harness, ISSUER, memoryStore, ORIGIN, RESOURCE } from './front-door-auth.test-helper.ts';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'ok-credential-persistence-'));
  const vault = new Map<string, string>();
  const events: Array<Record<string, unknown>> = [];
  let locked = false;
  let journalWritable = true;
  const logger = {
    info: (fields: Record<string, unknown>, message?: string) =>
      events.push({ ...fields, message }),
    warn: (fields: Record<string, unknown>, message?: string) =>
      events.push({ ...fields, message }),
    debug: () => {},
  };
  const createEntry = (service: string, account: string): KeyringEntryLike => {
    const key = `${service}\0${account}`;
    return {
      getPassword: () => vault.get(key) ?? null,
      setPassword: (value) => {
        if (locked) throw Object.assign(new Error('synthetic secret marker'), { code: 'EACCES' });
        vault.set(key, value);
      },
      deletePassword: () => {
        if (locked) throw Object.assign(new Error('synthetic secret marker'), { code: 'EACCES' });
        return vault.delete(key);
      },
    };
  };
  const listAccounts = async (service: string) =>
    [...vault.keys()]
      .filter((key) => key.startsWith(`${service}\0`))
      .map((key) => key.slice(service.length + 1));
  const journal = credentialPersistence(directory, CLOUD_KEYRING_SERVICE);
  const openStore = () =>
    createCloudCredentialStore({
      logger,
      createEntry,
      listAccounts,
      persistence: {
        ...journal,
        record(account, value) {
          if (!journalWritable) throw Object.assign(new Error('journal full'), { code: 'ENOSPC' });
          journal.record(account, value);
        },
      },
    });
  const store = openStore();
  const h = harness(memoryStore(), 'ok', 'ok', { store, clientKind: 'desktop', logger });
  const close = () => h.auth.close();
  return {
    ...h,
    store,
    openStore,
    directory,
    events,
    logger,
    close,
    breakJournal: () => {
      journalWritable = false;
    },
    lock: () => {
      locked = true;
    },
    unlock: () => {
      locked = false;
    },
    cleanup: async () => {
      await close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('a recovered keyring persists the latest Desktop successor for restart', async () => {
  const h = await fixture();
  try {
    expect(await h.auth.ensure(ORIGIN, { interactive: true })).toBe(true);
    h.lock();
    expect(await h.auth.ensure(ORIGIN, { interactive: false })).toBe(true);
    h.unlock();
    expect(await h.auth.ensure(ORIGIN, { interactive: false })).toBe(true);
    expect(h.tokenForms).toHaveLength(3);
    await h.close();
    const durable = await h.openStore().read(ISSUER, RESOURCE);
    expect(
      durable !== null && durable.refreshToken === 'rt-3',
      'Restart retains the latest successor',
    ).toBe(true);
  } finally {
    await h.cleanup();
  }
});

test('pending persistence blocks stale restart reads and further rotation until storage recovers', async () => {
  const h = await fixture();
  try {
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.lock();
    await h.auth.ensure(ORIGIN, { interactive: false });
    await expect(h.openStore().read(ISSUER, RESOURCE)).rejects.toThrow(
      'newest sign-in could not be saved',
    );
    await expect(h.auth.ensure(ORIGIN, { interactive: false })).rejects.toMatchObject({
      code: 'token-refresh-failed',
    });
    expect(h.tokenForms).toHaveLength(2);
    expect(h.revokeForms).toHaveLength(0);
    expect(h.events.some((event) => event.state === 'pending')).toBe(true);
    const files = await readdir(h.directory);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(file).toMatch(/^[a-f0-9]{64}$/);
      expect(await readFile(join(h.directory, file), 'utf8')).toMatch(/^[a-f0-9]{64}$/);
    }
    h.unlock();
    const retry = h.timers.at(-1);
    if (!retry) throw new Error('expected persistence retry');
    expect(retry.ms).toBeLessThanOrEqual(60_000);
    retry.fn();
    await vi.waitFor(async () => {
      const durable = await h.openStore().read(ISSUER, RESOURCE);
      expect(durable !== null && durable.refreshToken === 'rt-2').toBe(true);
    });
    expect(h.tokenForms).toHaveLength(2);
    expect(h.events.some((event) => event.state === 'durable')).toBe(true);
  } finally {
    await h.cleanup();
  }
});

test('close retries pending persistence without revoking the successor', async () => {
  const h = await fixture();
  try {
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.lock();
    await h.auth.ensure(ORIGIN, { interactive: false });
    h.unlock();
    await h.close();
    const durable = await h.openStore().read(ISSUER, RESOURCE);
    expect(durable !== null && durable.refreshToken === 'rt-2').toBe(true);
    expect(h.revokeForms).toHaveLength(0);
  } finally {
    await h.cleanup();
  }
});

test('sign-out supersedes pending persistence and its queued retry', async () => {
  const h = await fixture();
  try {
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.lock();
    await h.auth.ensure(ORIGIN, { interactive: false });
    const retry = h.timers.at(-1);
    await expect(h.auth.signOut(ORIGIN)).rejects.toMatchObject({ code: 'EACCES' });
    h.unlock();
    expect(await h.auth.signOut(ORIGIN)).toBe('revoked');
    retry?.fn();
    await h.close();
    expect(await h.openStore().read(ISSUER, RESOURCE)).toBeNull();
    expect(h.tokenForms).toHaveLength(2);
    expect(h.revokeForms).toHaveLength(1);
  } finally {
    await h.cleanup();
  }
});

test.each(['sign-in', 'sign-out'] as const)(
  'restart never refreshes an older predecessor and permits explicit %s',
  async (action) => {
    const h = await fixture();
    let restarted: ReturnType<typeof harness> | undefined;
    try {
      await h.auth.ensure(ORIGIN, { interactive: true });
      h.lock();
      await h.auth.ensure(ORIGIN, { interactive: false });
      await h.close();
      h.unlock();
      restarted = harness(memoryStore(), 'ok', 'ok', {
        store: h.openStore(),
        clientKind: 'desktop',
      });
      expect((await restarted.auth.apiToken(ORIGIN, { interactive: false })).kind).toBe(
        'sign-in-required',
      );
      expect(await restarted.auth.accountStatus(ORIGIN)).toBe('signed-out');
      expect(restarted.tokenForms).toHaveLength(0);
      if (action === 'sign-in') {
        expect(await restarted.auth.ensure(ORIGIN, { interactive: true })).toBe(true);
        expect(restarted.tokenForms.map((form) => form.get('grant_type'))).toEqual([
          'authorization_code',
        ]);
        expect((await restarted.auth.apiToken(ORIGIN, { interactive: false })).kind).toBe('token');
      } else {
        expect(await restarted.auth.signOut(ORIGIN)).toBe('revoked');
        expect(await h.openStore().read(ISSUER, RESOURCE)).toBeNull();
      }
      expect(restarted.revokeForms).toHaveLength(1);
      expect(restarted.revokeForms[0]?.get('token') === 'rt-1').toBe(true);
    } finally {
      await restarted?.auth.close();
      await h.cleanup();
    }
  },
);

test('repeated close cannot overwrite a replacement broker sign-in', async () => {
  const h = await fixture();
  let restarted: ReturnType<typeof harness> | undefined;
  try {
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.lock();
    await h.auth.ensure(ORIGIN, { interactive: false });
    await h.auth.close();
    h.unlock();
    restarted = harness(memoryStore(), 'ok', 'ok', { store: h.openStore(), clientKind: 'desktop' });
    await restarted.auth.ensure(ORIGIN, { interactive: true });
    await h.auth.close();
    const durable = await h.openStore().read(ISSUER, RESOURCE);
    expect(durable !== null && durable.refreshToken === 'rt-1').toBe(true);
  } finally {
    await restarted?.auth.close();
    await h.cleanup();
  }
});

test.each(['cancel', 'close', 'sign-out'] as const)(
  'a rejected pending write cannot revive an interactive sign-in superseded by %s',
  async (action) => {
    const h = await fixture();
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<never>();
    const write = h.store.write.bind(h.store);
    let first = true;
    h.store.write = (...args) => {
      if (!first) return write(...args);
      first = false;
      started.resolve();
      return held.promise;
    };
    try {
      const controller = new AbortController();
      const signIn = h.auth
        .ensure(ORIGIN, { interactive: true, signal: controller.signal })
        .catch((error: unknown) => error);
      await started.promise;
      const cleanup =
        action === 'close'
          ? h.auth.close()
          : action === 'sign-out'
            ? h.auth.signOut(ORIGIN)
            : Promise.resolve(controller.abort());
      expect(await signIn).toMatchObject({ code: 'sign-in-cancelled' });
      held.reject(new Error('synthetic journal write failure'));
      await cleanup;
      await h.auth.close();
      expect(h.pointers).toHaveLength(0);
      expect(h.revokeForms).toHaveLength(1);
      expect(await h.openStore().read(ISSUER, RESOURCE)).toBeNull();
    } finally {
      await h.cleanup();
    }
  },
);

test('a Desktop without a keyring renews in memory, reads signed out after a restart, and saves when storage returns', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-memory-credential-'));
  const vault = new Map<string, string>();
  let available = false;
  const openStore = () =>
    createCloudCredentialStore({
      logger: { info() {}, warn() {}, debug() {} },
      persistence: credentialPersistence(directory, CLOUD_KEYRING_SERVICE),
      loadKeyring: async () => {
        if (!available) throw new Error('no secret service');
        return {
          findCredentialsAsync: async () => [...vault.keys()].map((account) => ({ account })),
          Entry: class {
            readonly account: string;
            constructor(_service: string, account: string) {
              this.account = account;
            }
            getPassword() {
              return vault.get(this.account) ?? null;
            }
            setPassword(value: string) {
              vault.set(this.account, value);
            }
            deletePassword() {
              return vault.delete(this.account);
            }
          },
        };
      },
      env: {},
    });
  let now = 1_700_000_000_000;
  const start = () =>
    harness(memoryStore(), 'ok', 'ok', {
      store: openStore(),
      clientKind: 'desktop',
      now: () => now,
    });
  const h = start();
  let restarted: ReturnType<typeof harness> | undefined;
  try {
    expect(await h.auth.accountStatus(ORIGIN)).toBe('signed-out');
    expect(await h.auth.ensure(ORIGIN, { interactive: true })).toBe(true);
    for (let renewal = 0; renewal < 2; renewal++) {
      now += 600_000;
      expect((await h.auth.apiToken(ORIGIN, { interactive: false })).kind).toBe('token');
    }
    expect(h.tokenForms.map((form) => form.get('grant_type'))).toEqual([
      'authorization_code',
      'refresh_token',
      'refresh_token',
    ]);
    expect(h.openExternal).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toHaveLength(1);
    await h.auth.close();
    restarted = start();
    expect(await restarted.auth.accountStatus(ORIGIN)).toBe('signed-out');
    expect(await restarted.auth.ensure(ORIGIN, { interactive: true })).toBe(true);
    now += 600_000;
    expect((await restarted.auth.apiToken(ORIGIN, { interactive: false })).kind).toBe('token');
    available = true;
    now += 600_000;
    expect((await restarted.auth.apiToken(ORIGIN, { interactive: false })).kind).toBe('token');
    await restarted.auth.close();
    const saved = await openStore().read(ISSUER, RESOURCE);
    expect(saved !== null && saved.refreshToken === 'rt-3').toBe(true);
  } finally {
    await restarted?.auth.close();
    await h.auth.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a stale predecessor revoked while offline remains discoverable after another restart', async () => {
  const h = await fixture();
  let offline: ReturnType<typeof harness> | undefined;
  let resumed: ReturnType<typeof harness> | undefined;
  try {
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.lock();
    await h.auth.ensure(ORIGIN, { interactive: false });
    await h.close();
    h.unlock();
    offline = harness(memoryStore(), 'ok', 'down', { store: h.openStore(), clientKind: 'desktop' });
    expect(await offline.auth.signOut(ORIGIN)).toBe('pending');
    expect(offline.revokeForms[0]?.get('token') === 'rt-1').toBe(true);
    expect(offline.tokenForms).toHaveLength(0);
    await offline.auth.close();
    const pending = await h.openStore().read(ISSUER, RESOURCE);
    expect(pending?.pendingRevocation).toBeDefined();
    resumed = harness(memoryStore(), 'ok', 'ok', { store: h.openStore(), clientKind: 'desktop' });
    await resumed.auth.resumePendingRevocations();
    expect(resumed.revokeForms).toHaveLength(1);
    expect(resumed.revokeForms[0]?.get('token') === 'rt-1').toBe(true);
    expect(resumed.tokenForms).toHaveLength(0);
    expect(await h.openStore().read(ISSUER, RESOURCE, { forRevocation: true })).toBeNull();
  } finally {
    await offline?.auth.close();
    await resumed?.auth.close();
    await h.cleanup();
  }
});

test('a malformed journal requires sign-in and interactive recovery replaces it', async () => {
  const h = await fixture();
  let restarted: ReturnType<typeof harness> | undefined;
  try {
    await h.auth.ensure(ORIGIN, { interactive: true });
    const files = await readdir(h.directory);
    expect(files).toHaveLength(1);
    const file = files[0];
    if (!file) throw new Error('Expected journal entry');
    await writeFile(join(h.directory, file), '');
    await expect(h.openStore().read(ISSUER, RESOURCE)).rejects.toMatchObject({
      name: 'CloudCredentialPersistenceCorruptError',
    });
    await h.close();
    restarted = harness(memoryStore(), 'ok', 'ok', {
      store: h.openStore(),
      clientKind: 'desktop',
      logger: h.logger,
    });
    await expect(restarted.auth.ensure(ORIGIN, { interactive: false })).rejects.toMatchObject({
      code: 'sign-in-required',
    });
    expect(await restarted.auth.apiToken(ORIGIN, { interactive: false })).toEqual({
      kind: 'signed-out',
    });
    expect(await restarted.auth.accountStatus(ORIGIN)).toBe('signed-out');
    expect(restarted.tokenForms).toHaveLength(0);
    expect(h.events).toContainEqual(
      expect.objectContaining({
        message: 'cloud.auth.persistence-restart-required',
        storageCode: 'journal-corrupt',
        authCode: 'sign-in-required',
      }),
    );
    expect(await restarted.auth.ensure(ORIGIN, { interactive: true })).toBe(true);
    expect(restarted.tokenForms.map((form) => form.get('grant_type'))).toEqual([
      'authorization_code',
    ]);
    expect(restarted.revokeForms).toHaveLength(1);
    expect((await restarted.auth.apiToken(ORIGIN, { interactive: false })).kind).toBe('token');
    const saved = await h.openStore().read(ISSUER, RESOURCE);
    expect(saved).not.toBeNull();
    expect(saved?.pendingRevocation).toBeUndefined();
  } finally {
    await restarted?.auth.close();
    await h.cleanup();
  }
});

test.each(['load', 'read'] as const)(
  'interactive sign-in replaces a malformed journal when the keyring cannot %s',
  async (operation) => {
    const h = await fixture();
    let restarted: ReturnType<typeof harness> | undefined;
    try {
      await h.auth.ensure(ORIGIN, { interactive: true });
      await h.close();
      const files = await readdir(h.directory);
      expect(files).toHaveLength(1);
      const file = files[0];
      if (!file) throw new Error('Expected journal entry');
      await writeFile(join(h.directory, file), '');
      const fail = () => {
        throw new Error('no secret service');
      };
      const store = createCloudCredentialStore({
        logger: h.logger,
        persistence: credentialPersistence(h.directory, CLOUD_KEYRING_SERVICE),
        ...(operation === 'load'
          ? { loadKeyring: async () => fail() }
          : {
              createEntry: () => ({
                getPassword: fail,
                setPassword: fail,
                deletePassword: fail,
              }),
              listAccounts: async () => [],
            }),
        env: {},
      });
      restarted = harness(memoryStore(), 'ok', 'ok', { store, clientKind: 'desktop' });
      await expect(restarted.auth.ensure(ORIGIN, { interactive: false })).rejects.toMatchObject({
        code: 'sign-in-required',
      });
      expect(await restarted.auth.ensure(ORIGIN, { interactive: true })).toBe(true);
      expect(restarted.tokenForms.map((form) => form.get('grant_type'))).toEqual([
        'authorization_code',
      ]);
      expect(restarted.revokeForms).toHaveLength(0);
      expect((await restarted.auth.apiToken(ORIGIN, { interactive: false })).kind).toBe('token');
      expect(await readFile(join(h.directory, file), 'utf8')).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await restarted?.auth.close();
      await h.cleanup();
    }
  },
);

test('pending sign-out survives a journal write failure and is revoked after restart', async () => {
  const h = await fixture();
  let offline: ReturnType<typeof harness> | undefined;
  let resumed: ReturnType<typeof harness> | undefined;
  try {
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.breakJournal();
    offline = harness(memoryStore(), 'ok', 'down', { store: h.openStore(), clientKind: 'desktop' });
    expect(await offline.auth.signOut(ORIGIN)).toBe('pending');
    await offline.auth.close();
    const pending = await h.openStore().read(ISSUER, RESOURCE);
    expect(pending?.pendingRevocation).toBeDefined();
    resumed = harness(memoryStore(), 'ok', 'ok', { store: h.openStore(), clientKind: 'desktop' });
    await resumed.auth.resumePendingRevocations();
    expect(resumed.revokeForms).toHaveLength(1);
    expect(resumed.tokenForms).toHaveLength(0);
    expect(await h.openStore().read(ISSUER, RESOURCE, { forRevocation: true })).toBeNull();
  } finally {
    await offline?.auth.close();
    await resumed?.auth.close();
    await h.cleanup();
  }
});

test('a healthy keyring deletion with a failed journal update leaves only a conservative sign-in prompt', async () => {
  const h = await fixture();
  try {
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.breakJournal();
    expect(await h.auth.signOut(ORIGIN)).toBe('revoked');
    expect(await h.openStore().read(ISSUER, RESOURCE, { forRevocation: true })).toBeNull();
    await expect(h.openStore().read(ISSUER, RESOURCE)).rejects.toMatchObject({
      name: 'CloudCredentialPersistencePendingError',
    });
  } finally {
    await h.cleanup();
  }
});

test('persistence diagnostics retain storage causes through retries and close', async () => {
  const h = await fixture();
  try {
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.lock();
    await h.auth.ensure(ORIGIN, { interactive: false });
    const retry = h.timers.at(-1);
    if (!retry) throw new Error('Expected persistence retry');
    retry.fn();
    await vi.waitFor(() =>
      expect(h.events).toContainEqual(
        expect.objectContaining({
          message: 'cloud.auth.persistence-retry-failed',
          resource: RESOURCE,
          storageCode: 'EACCES',
          authCode: 'token-refresh-failed',
        }),
      ),
    );
    h.breakJournal();
    h.unlock();
    await h.close();
    expect(h.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: 'cloud.auth.persistence-keyring-failed',
          projectUrl: RESOURCE,
          storageCode: 'EACCES',
          attempts: 1,
        }),
        expect.objectContaining({
          message: 'cloud.auth.persistence-journal-failed',
          projectUrl: RESOURCE,
          storageCode: 'ENOSPC',
          attempts: 3,
        }),
        expect.objectContaining({
          message: 'cloud.auth.persistence-successor-lost-at-close',
          resource: RESOURCE,
          storageCode: 'ENOSPC',
          authCode: 'token-refresh-failed',
        }),
      ]),
    );
    expect(JSON.stringify(h.events).includes('synthetic secret marker')).toBe(false);
    expect(h.revokeForms).toHaveLength(0);
  } finally {
    await h.cleanup();
  }
});

test.each([
  { operation: 'read', errorCode: undefined, failureCode: 'keyring-read-failed' },
  { operation: 'read', errorCode: 'GenericFailure', failureCode: 'keyring-failed' },
  { operation: 'load', errorCode: undefined, failureCode: 'keyring-load-failed' },
  { operation: 'load', errorCode: 'EACCES', failureCode: 'EACCES' },
])(
  'token-unavailable retains the $operation storage cause $failureCode',
  async ({ operation, errorCode, failureCode }) => {
    const events: Array<Record<string, unknown>> = [];
    const logger = {
      info() {},
      debug() {},
      warn: (fields: Record<string, unknown>, message: string) =>
        events.push({ ...fields, message }),
    };
    const fail = () => {
      throw Object.assign(new Error('synthetic secret marker'), { code: errorCode });
    };
    const store = createCloudCredentialStore({
      logger,
      ...(operation === 'read'
        ? {
            createEntry: () => ({
              getPassword: fail,
              setPassword() {},
              deletePassword: () => false,
            }),
          }
        : { loadKeyring: async () => fail() }),
      persistence: {
        read: () => ({ kind: 'expected', digest: 'a'.repeat(64), savedSignIn: true }),
        record() {},
        recordSavedSignIn() {},
        verify() {},
      },
    });
    const h = harness(memoryStore(), 'ok', 'ok', { store, clientKind: 'desktop', logger });
    try {
      expect(await h.auth.apiToken(ORIGIN, { interactive: false })).toEqual({
        kind: 'unavailable',
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          message: 'cloud.front-door.token-unavailable',
          authCode: null,
          failureCode,
        }),
      );
      expect(JSON.stringify(events)).not.toContain('synthetic secret marker');
    } finally {
      await h.auth.close();
    }
  },
);
