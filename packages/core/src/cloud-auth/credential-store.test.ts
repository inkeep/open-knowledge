import { describe, expect, it, vi } from 'vitest';
import {
  CLOUD_CREDENTIAL_SEED_ENV,
  createCloudCredentialStore,
  type KeyringEntryLike,
  parseCloudCredentialSeed,
} from './credential-store.ts';
import {
  CLOUD_KEYRING_SERVICE,
  credentialAccount,
  parseStoredCredential,
  type StoredCloudCredential,
} from './credentials.ts';
import type { CloudAuthLogger } from './native-account-auth.ts';

const ISSUER = 'https://cp.preview.inkeep.com/auth';
const BRAIN = 'https://worker.example.com/projects/w1';

function fakeLogger(): CloudAuthLogger & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    info: () => {},
    debug: () => {},
    warn: (_data, message) => {
      warnings.push(message);
    },
  };
}

function fakeKeyring() {
  const vault = new Map<string, string>();
  const create = vi.fn((service: string, account: string): KeyringEntryLike => {
    const key = `${service}\0${account}`;
    return {
      getPassword: () => vault.get(key) ?? null,
      setPassword: (password) => {
        vault.set(key, password);
      },
      deletePassword: () => vault.delete(key),
    };
  });
  return { vault, create };
}

const record: StoredCloudCredential = {
  clientId: 'ok-desktop',
  refreshToken: 'rt-1',
  session: { cookieName: '__Secure-ok-project-w1.session_token', token: 'sess-1', expiresAt: 42 },
  accessToken: null,
  accountId: 'usr_person00001',
  accountEmail: 'person@example.com',
};

const pending: StoredCloudCredential = {
  clientId: 'ok-desktop',
  refreshToken: 'rotated',
  session: null,
  accessToken: null,
  pendingRevocation: { endpoint: `${ISSUER}/revoke` },
};

describe('createCloudCredentialStore', () => {
  it('keeps healthy keyring writes and deletes working when the journal cannot be written', async () => {
    const keyring = fakeKeyring();
    const logger = fakeLogger();
    const store = createCloudCredentialStore({
      logger,
      createEntry: keyring.create,
      persistence: {
        record: () => {
          throw Object.assign(new Error('journal unavailable'), { code: 'ENOSPC' });
        },
        recordSavedSignIn: () => {
          throw Object.assign(new Error('journal unavailable'), { code: 'ENOSPC' });
        },
        read: () => ({ kind: 'absent' }),
        verify: () => {},
      },
    });
    expect(await store.write(ISSUER, BRAIN, record)).toEqual({
      kind: 'pending',
      storageCode: 'ENOSPC',
    });
    expect(keyring.vault.size).toBe(1);
    expect(await store.read(ISSUER, BRAIN)).toEqual(record);
    await store.clear(ISSUER, BRAIN);
    expect(keyring.vault.size).toBe(0);
    expect(logger.warnings).toContain('cloud.auth.persistence-journal-failed');
  });

  it('round-trips a record through the keyring under the cloud namespace', async () => {
    const keyring = fakeKeyring();
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: keyring.create,
    });

    await expect(store.backend()).resolves.toBe('keyring');
    await store.write(ISSUER, BRAIN, record);
    await expect(store.read(ISSUER, BRAIN)).resolves.toEqual(record);

    expect(keyring.create).toHaveBeenCalledWith(
      CLOUD_KEYRING_SERVICE,
      credentialAccount(ISSUER, BRAIN),
    );

    await store.clear(ISSUER, BRAIN);
    await expect(store.read(ISSUER, BRAIN)).resolves.toBeNull();
  });

  it('persists durable cleanup after a transient keyring failure without retaining stale memory', async () => {
    const keyring = fakeKeyring();
    let locked = false;
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: (service, account) => {
        const entry = keyring.create(service, account);
        return {
          ...entry,
          getPassword: () => {
            if (locked) throw new Error('keyring locked');
            return entry.getPassword();
          },
        };
      },
    });
    await store.write(ISSUER, BRAIN, record);
    locked = true;
    await expect(store.read(ISSUER, BRAIN)).rejects.toThrow('keyring locked');
    await store.write(ISSUER, BRAIN, { ...record, refreshToken: 'rotated' });
    locked = false;
    await store.write(ISSUER, BRAIN, pending, { durable: true });
    await expect(store.read(ISSUER, BRAIN)).resolves.toEqual(pending);
    const restarted = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: keyring.create,
    });
    await expect(restarted.read(ISSUER, BRAIN)).resolves.toEqual(pending);
    await store.clear(ISSUER, BRAIN);
    await expect(restarted.read(ISSUER, BRAIN)).resolves.toBeNull();
  });

  it('reports failed durable deletion and allows retry after the keyring unlocks', async () => {
    const keyring = fakeKeyring();
    let locked = true;
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: (service, account) => {
        const entry = keyring.create(service, account);
        return {
          ...entry,
          deletePassword: () => {
            if (locked) throw new Error('keyring locked');
            return entry.deletePassword();
          },
        };
      },
    });
    await store.write(ISSUER, BRAIN, record);
    await expect(store.clear(ISSUER, BRAIN)).rejects.toThrow('keyring locked');
    const restarted = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: keyring.create,
    });
    await expect(restarted.read(ISSUER, BRAIN)).resolves.toEqual(record);
    locked = false;
    await store.clear(ISSUER, BRAIN);
    await expect(restarted.read(ISSUER, BRAIN)).resolves.toBeNull();
    await expect(store.clear(ISSUER, BRAIN)).resolves.toBeUndefined();
  });

  it('retains durable and memory credentials when deletion throws until retry succeeds', async () => {
    const keyring = fakeKeyring();
    let unavailable = false;
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: (service, account) => {
        const entry = keyring.create(service, account);
        return {
          ...entry,
          setPassword: (password) => {
            if (unavailable) throw new Error('keyring unavailable');
            entry.setPassword(password);
          },
          deletePassword: () => {
            if (unavailable) throw new Error('keyring unavailable');
            return entry.deletePassword();
          },
        };
      },
    });
    await store.write(ISSUER, BRAIN, record);
    const restarted = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: keyring.create,
    });
    await expect(restarted.read(ISSUER, BRAIN)).resolves.toEqual(record);
    unavailable = true;
    await store.write(ISSUER, BRAIN, pending);
    await expect(store.read(ISSUER, BRAIN)).resolves.toEqual(pending);
    await expect(store.clear(ISSUER, BRAIN)).rejects.toThrow('keyring unavailable');
    await expect(store.read(ISSUER, BRAIN)).resolves.toEqual(pending);
    await expect(restarted.read(ISSUER, BRAIN)).resolves.toEqual(record);
    unavailable = false;
    await store.clear(ISSUER, BRAIN);
    await expect(store.read(ISSUER, BRAIN)).resolves.toBeNull();
    await expect(restarted.read(ISSUER, BRAIN)).resolves.toBeNull();
  });

  it.each(['read', 'write'] as const)(
    'removes durable credentials after a %s failure switches the store to memory',
    async (failure) => {
      const keyring = fakeKeyring();
      const restarted = createCloudCredentialStore({
        logger: fakeLogger(),
        createEntry: keyring.create,
      });
      await restarted.write(ISSUER, BRAIN, record);
      const store = createCloudCredentialStore({
        logger: fakeLogger(),
        createEntry: (service, account) => {
          const entry = keyring.create(service, account);
          return {
            ...entry,
            getPassword: () => {
              if (failure === 'read') throw new Error('read failed');
              return entry.getPassword();
            },
            setPassword: () => {
              throw new Error('write failed');
            },
          };
        },
      });
      if (failure === 'read')
        await expect(store.read(ISSUER, BRAIN)).rejects.toThrow('read failed');
      await store.write(ISSUER, BRAIN, { ...record, refreshToken: 'rt-2' });
      await expect(store.backend()).resolves.toBe('memory');
      await store.clear(ISSUER, BRAIN);
      if (failure === 'read')
        await expect(store.read(ISSUER, BRAIN)).rejects.toThrow('read failed');
      else await expect(store.read(ISSUER, BRAIN)).resolves.toBeNull();
      await expect(restarted.read(ISSUER, BRAIN)).resolves.toBeNull();
    },
  );

  it('reports a failed durable deletion after memory fallback', async () => {
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: () => ({
        getPassword: () => null,
        setPassword: () => {
          throw new Error('write failed');
        },
        deletePassword: () => {
          throw new Error('delete failed');
        },
      }),
    });
    await store.write(ISSUER, BRAIN, record);
    await expect(store.backend()).resolves.toBe('memory');
    await expect(store.clear(ISSUER, BRAIN)).rejects.toThrow('delete failed');
    await expect(store.read(ISSUER, BRAIN)).resolves.toEqual(record);
  });

  it('enumerates durable and memory records after fallback and reports enumeration failures', async () => {
    const accounts = [credentialAccount(ISSUER, BRAIN)];
    const listAccounts = vi.fn(async () => accounts);
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      listAccounts,
      createEntry: () => ({
        getPassword: () => null,
        setPassword: () => {
          throw new Error('write failed');
        },
        deletePassword: () => false,
      }),
    });
    const otherBrain = 'https://worker.example.com/projects/w2';
    await store.write(ISSUER, BRAIN, record);
    await store.write(ISSUER, otherBrain, record);
    await expect(store.list()).resolves.toEqual([
      { issuer: ISSUER, projectUrl: BRAIN },
      { issuer: ISSUER, projectUrl: otherBrain },
    ]);
    listAccounts.mockRejectedValueOnce(new Error('list failed'));
    await expect(store.list()).rejects.toThrow('list failed');
  });

  it('preserves metadata enumeration when secret reads fail and requires persistent Linux storage', async () => {
    const accounts = [credentialAccount(ISSUER, BRAIN)];
    const listAccounts = vi.fn(async () => accounts);
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      listAccounts,
      loadKeyring: async () => ({
        Entry: class implements KeyringEntryLike {
          constructor(_service: string, _account: string, options?: unknown) {
            expect(options).toEqual({ linux: { store: 'secret-service' } });
          }
          getPassword(): string | null {
            throw new Error('secret cannot be read');
          }
          setPassword() {}
          deletePassword() {
            return false;
          }
        },
        findCredentialsAsync: async () => [],
      }),
    });
    await expect(store.list()).resolves.toEqual([{ issuer: ISSUER, projectUrl: BRAIN }]);
    await expect(store.read(ISSUER, BRAIN)).rejects.toThrow('secret cannot be read');
    await expect(store.list()).resolves.toEqual([{ issuer: ISSUER, projectUrl: BRAIN }]);
    listAccounts.mockRejectedValueOnce(new Error('metadata unavailable'));
    await expect(store.list()).rejects.toThrow('metadata unavailable');
  });

  it('keys records per issuer and per project', async () => {
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: fakeKeyring().create,
    });
    await store.write(ISSUER, BRAIN, record);
    await expect(store.read('https://other.inkeep.com/auth', BRAIN)).resolves.toBeNull();
    await expect(store.read(ISSUER, 'https://worker.example.com/projects/w2')).resolves.toBeNull();
  });

  it('uses the product-specific service without reading the Stable item', async () => {
    const keyring = fakeKeyring();
    const beta = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: keyring.create,
      serviceName: 'open-knowledge-beta-cloud',
    });
    await beta.write(ISSUER, BRAIN, record);
    expect(keyring.create).toHaveBeenCalledWith(
      'open-knowledge-beta-cloud',
      credentialAccount(ISSUER, BRAIN),
    );
    expect(keyring.vault.has(`${CLOUD_KEYRING_SERVICE}\0${credentialAccount(ISSUER, BRAIN)}`)).toBe(
      false,
    );
  });

  it('lists every saved sign-in in its own keyring service by issuer and project', async () => {
    const keyring = fakeKeyring();
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      loadKeyring: () =>
        Promise.resolve({
          Entry: class implements KeyringEntryLike {
            private readonly entry: KeyringEntryLike;
            constructor(service: string, account: string) {
              this.entry = keyring.create(service, account);
            }
            getPassword() {
              return this.entry.getPassword();
            }
            setPassword(password: string) {
              this.entry.setPassword(password);
            }
            deletePassword() {
              return this.entry.deletePassword();
            }
          },
          findCredentialsAsync: async (service: string) =>
            [...keyring.vault.keys()]
              .filter((key) => key.startsWith(`${service}\0`))
              .map((key) => ({ account: key.slice(service.length + 1) })),
        }),
    });
    await store.write(ISSUER, BRAIN, record);
    keyring.vault.set(`${CLOUD_KEYRING_SERVICE}\0not-a-record`, '{}');
    keyring.vault.set(`open-knowledge-beta-signin\0${credentialAccount(ISSUER, BRAIN)}`, '{}');
    await expect(store.list()).resolves.toEqual([{ issuer: ISSUER, projectUrl: BRAIN }]);
  });

  it('reports that durable records cannot be enumerated when the keyring cannot load', async () => {
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      loadKeyring: () => Promise.reject(new Error('no secret service')),
    });
    await store.write(ISSUER, BRAIN, record);
    await expect(store.list()).rejects.toThrow('no secret service');
    await expect(store.clear(ISSUER, BRAIN)).rejects.toThrow('no secret service');
    await expect(store.read(ISSUER, BRAIN)).resolves.toEqual(record);
  });

  it('refuses to list a keyring it has no way to enumerate', async () => {
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: fakeKeyring().create,
    });
    await expect(store.list()).rejects.toThrow('cannot list');
  });

  it('falls back to memory with a warning when the keyring cannot load', async () => {
    const logger = fakeLogger();
    const store = createCloudCredentialStore({
      logger,
      loadKeyring: () => Promise.reject(new Error('no secret service')),
    });

    await expect(store.backend()).resolves.toBe('memory');
    expect(logger.warnings.join(' ')).toContain('memory-only');

    await store.write(ISSUER, BRAIN, record);
    await expect(store.read(ISSUER, BRAIN)).resolves.toEqual(record);
  });

  it('falls back to memory when a keyring write throws at runtime', async () => {
    const logger = fakeLogger();
    const store = createCloudCredentialStore({
      logger,
      createEntry: () => ({
        getPassword: () => null,
        setPassword: () => {
          throw new Error('keyring locked');
        },
        deletePassword: () => false,
      }),
    });

    await store.write(ISSUER, BRAIN, record);
    await expect(store.backend()).resolves.toBe('memory');
    await expect(store.read(ISSUER, BRAIN)).resolves.toEqual(record);
  });
});

describe('parseStoredCredential', () => {
  it('rejects malformed payloads instead of throwing', () => {
    expect(parseStoredCredential('not json')).toBeNull();
    expect(parseStoredCredential('null')).toBeNull();
    expect(parseStoredCredential('{}')).toBeNull();
  });

  it('keeps a record whose client id was invalidated, so its refresh token survives the next launch', () => {
    expect(
      parseStoredCredential(JSON.stringify({ refreshToken: 'rt-1', accountId: 'usr_person00001' })),
    ).toEqual({
      clientId: null,
      refreshToken: 'rt-1',
      session: null,
      accessToken: null,
      accountId: 'usr_person00001',
      accountEmail: null,
    });
  });

  it('drops a session record that is missing its expiry', () => {
    const parsed = parseStoredCredential(
      JSON.stringify({
        clientId: 'c',
        session: { cookieName: 'n', token: 't' },
        accountId: 'usr_person00001',
      }),
    );
    expect(parsed).toEqual({
      clientId: 'c',
      refreshToken: null,
      session: null,
      accessToken: null,
      accountId: 'usr_person00001',
      accountEmail: null,
    });
  });
});

describe('parseCloudCredentialSeed', () => {
  const seedValue = JSON.stringify([{ issuer: ISSUER, projectUrl: BRAIN, credential: record }]);

  it('ignores the seed unless the smoke-harness flag is set', () => {
    expect(parseCloudCredentialSeed({ [CLOUD_CREDENTIAL_SEED_ENV]: seedValue })).toBeNull();
  });

  it('returns null when no seed is present', () => {
    expect(parseCloudCredentialSeed({ OK_DESKTOP_E2E_SMOKE: '1' })).toBeNull();
  });

  it('returns an empty list for the memory-only form', () => {
    expect(
      parseCloudCredentialSeed({ OK_DESKTOP_E2E_SMOKE: '1', [CLOUD_CREDENTIAL_SEED_ENV]: '[]' }),
    ).toEqual([]);
  });

  it('drops malformed entries and keeps well-formed ones', () => {
    const seeds = parseCloudCredentialSeed({
      OK_DESKTOP_E2E_SMOKE: '1',
      [CLOUD_CREDENTIAL_SEED_ENV]: JSON.stringify([
        { issuer: ISSUER },
        {
          issuer: ISSUER,
          projectUrl: BRAIN,
          credential: { accountEmail: 'person@example.com' },
        },
        { issuer: ISSUER, projectUrl: BRAIN, credential: record },
      ]),
    });
    expect(seeds).toEqual([{ issuer: ISSUER, projectUrl: BRAIN, credential: record }]);
  });

  it('refuses a seed that is not JSON or not an array', () => {
    expect(
      parseCloudCredentialSeed({ OK_DESKTOP_E2E_SMOKE: '1', [CLOUD_CREDENTIAL_SEED_ENV]: 'nope' }),
    ).toBeNull();
    expect(
      parseCloudCredentialSeed({ OK_DESKTOP_E2E_SMOKE: '1', [CLOUD_CREDENTIAL_SEED_ENV]: '{}' }),
    ).toBeNull();
  });
});

describe('createCloudCredentialStore with a test seed', () => {
  it('pins the backend to memory and serves the seeded record without touching the keyring', async () => {
    const keyring = fakeKeyring();
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: keyring.create,
      env: {
        OK_DESKTOP_E2E_SMOKE: '1',
        [CLOUD_CREDENTIAL_SEED_ENV]: JSON.stringify([
          { issuer: ISSUER, projectUrl: BRAIN, credential: record },
        ]),
      },
    });

    await expect(store.backend()).resolves.toBe('memory');
    await expect(store.read(ISSUER, BRAIN)).resolves.toEqual(record);
    await store.write(ISSUER, BRAIN, { ...record, refreshToken: 'rt-2' });
    await expect(store.read(ISSUER, BRAIN)).resolves.toMatchObject({ refreshToken: 'rt-2' });
    await store.clear(ISSUER, BRAIN);
    await expect(store.list()).resolves.toEqual([]);
    expect(keyring.create).not.toHaveBeenCalled();
    expect(keyring.vault.size).toBe(0);
  });

  it('pins the backend to memory for the empty seed form', async () => {
    const keyring = fakeKeyring();
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      createEntry: keyring.create,
      env: { OK_DESKTOP_E2E_SMOKE: '1', [CLOUD_CREDENTIAL_SEED_ENV]: '[]' },
    });

    await expect(store.backend()).resolves.toBe('memory');
    await expect(store.read(ISSUER, BRAIN)).resolves.toBeNull();
    expect(keyring.create).not.toHaveBeenCalled();
  });
});

function windowsCredentialManager() {
  const vault = new Map<string, string>();
  const key = (service: string, account: string) => `${service}\0${account}`;
  const create = (service: string, account: string): KeyringEntryLike => ({
    getPassword: () => vault.get(key(service, account)) ?? null,
    setPassword: (password) => {
      if (password.length > 1280)
        throw Object.assign(
          new Error('Attribute password is longer than the platform limit of 2560 chars'),
          { code: 'GenericFailure' },
        );
      vault.set(key(service, account), Buffer.from(password, 'utf8').toString('utf8'));
    },
    deletePassword: () => vault.delete(key(service, account)),
  });
  const listAccounts = async (service: string) =>
    [...vault.keys()]
      .filter((entry) => entry.startsWith(`${service}\0`))
      .map((entry) => entry.slice(service.length + 1));
  return { vault, create, listAccounts };
}

const longSignIn: StoredCloudCredential = {
  clientId: 'ok-desktop',
  refreshToken: `rt-${'r'.repeat(900)}`,
  session: { cookieName: '__Secure-ok-project-w1.session_token', token: 'sess-1', expiresAt: 42 },
  accessToken: { token: `at-${'a'.repeat(1417)}`, expiresAt: 99 },
  accountId: 'usr_person00001',
  accountEmail: 'person@example.com',
};

describe('createCloudCredentialStore on Windows Credential Manager', () => {
  it('keeps a sign-in longer than one Credential Manager entry across a restart', async () => {
    const manager = windowsCredentialManager();
    const deps = {
      logger: fakeLogger(),
      platform: 'win32' as const,
      createEntry: manager.create,
      listAccounts: manager.listAccounts,
    };

    expect(await createCloudCredentialStore(deps).write(ISSUER, BRAIN, longSignIn)).toBe('durable');

    const restarted = createCloudCredentialStore(deps);
    expect(await restarted.read(ISSUER, BRAIN)).toEqual(longSignIn);
    expect(await restarted.list()).toEqual([{ issuer: ISSUER, projectUrl: BRAIN }]);
  });

  it('leaves no pieces of an earlier sign-in behind after it is replaced or cleared', async () => {
    const manager = windowsCredentialManager();
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      platform: 'win32',
      createEntry: manager.create,
      listAccounts: manager.listAccounts,
    });
    const rotated: StoredCloudCredential = {
      ...longSignIn,
      accessToken: { token: `at-${'b'.repeat(2600)}`, expiresAt: 100 },
    };

    const fresh = windowsCredentialManager();
    await createCloudCredentialStore({
      logger: fakeLogger(),
      platform: 'win32',
      createEntry: fresh.create,
      listAccounts: fresh.listAccounts,
    }).write(ISSUER, BRAIN, rotated);

    await store.write(ISSUER, BRAIN, longSignIn);
    await store.write(ISSUER, BRAIN, rotated);
    expect(await store.read(ISSUER, BRAIN)).toEqual(rotated);
    expect(fresh.vault.size).toBeGreaterThan(1);
    expect(manager.vault.size).toBe(fresh.vault.size);

    await store.write(ISSUER, BRAIN, record);
    expect(await store.read(ISSUER, BRAIN)).toEqual(record);
    expect(manager.vault.size).toBe(1);

    await store.write(ISSUER, BRAIN, rotated);
    await store.clear(ISSUER, BRAIN);
    expect(manager.vault.size).toBe(0);
    expect(await store.read(ISSUER, BRAIN)).toBeNull();
  });

  it('reads a sign-in with a missing piece as signed out and warns', async () => {
    const manager = windowsCredentialManager();
    const logger = fakeLogger();
    const deps = {
      logger,
      platform: 'win32' as const,
      createEntry: manager.create,
      listAccounts: manager.listAccounts,
    };
    await createCloudCredentialStore(deps).write(ISSUER, BRAIN, longSignIn);
    const pieces = [...manager.vault.keys()].filter(
      (entry) => entry !== `${CLOUD_KEYRING_SERVICE}\0${credentialAccount(ISSUER, BRAIN)}`,
    );
    expect(pieces.length).toBeGreaterThan(1);
    manager.vault.delete(pieces[1] as string);

    expect(await createCloudCredentialStore(deps).read(ISSUER, BRAIN)).toBeNull();
    expect(logger.warnings).toContain('cloud.auth.credential-pieces-missing');
  });

  it('keeps a failed save from replacing the sign-in already stored, whichever write fails', async () => {
    const manager = windowsCredentialManager();
    const deps = {
      logger: fakeLogger(),
      platform: 'win32' as const,
      createEntry: manager.create,
      listAccounts: manager.listAccounts,
    };
    await createCloudCredentialStore(deps).write(ISSUER, BRAIN, longSignIn);
    const stored = new Map(manager.vault);
    const replacement: StoredCloudCredential = {
      ...longSignIn,
      accessToken: { token: `at-${'c'.repeat(2600)}`, expiresAt: 101 },
    };

    for (let failAt = 1; ; failAt += 1) {
      let writes = 0;
      const failing = createCloudCredentialStore({
        ...deps,
        createEntry: (service, account) => {
          const entry = manager.create(service, account);
          return {
            ...entry,
            setPassword: (password) => {
              writes += 1;
              if (writes === failAt)
                throw Object.assign(new Error('locked'), { code: 'GenericFailure' });
              entry.setPassword(password);
            },
          };
        },
      });
      await failing.write(ISSUER, BRAIN, replacement);
      if (writes < failAt) break;

      expect(manager.vault, `write ${failAt} failed`).toEqual(stored);
      expect(await createCloudCredentialStore(deps).read(ISSUER, BRAIN)).toEqual(longSignIn);
    }
    expect(await createCloudCredentialStore(deps).read(ISSUER, BRAIN)).toEqual(replacement);
  });

  it('reports a long save as durable when removing the earlier pieces fails', async () => {
    const manager = windowsCredentialManager();
    const deps = {
      logger: fakeLogger(),
      platform: 'win32' as const,
      createEntry: manager.create,
      listAccounts: manager.listAccounts,
    };
    await createCloudCredentialStore(deps).write(ISSUER, BRAIN, longSignIn);
    const rotated: StoredCloudCredential = {
      ...longSignIn,
      accessToken: { token: `at-${'d'.repeat(2600)}`, expiresAt: 102 },
    };
    const store = createCloudCredentialStore({
      ...deps,
      listAccounts: async () => {
        throw Object.assign(new Error('enumeration failed'), { code: 'GenericFailure' });
      },
    });

    expect(await store.write(ISSUER, BRAIN, rotated)).toBe('durable');
    expect(await createCloudCredentialStore(deps).read(ISSUER, BRAIN)).toEqual(rotated);
  });

  it.each(['listing', 'piece deletion'] as const)(
    'reports a sign-out whose %s fails, and the next sign-out removes every piece',
    async (failure) => {
      const manager = windowsCredentialManager();
      const own = credentialAccount(ISSUER, BRAIN);
      let failing = false;
      let failedDeletes = 0;
      const store = createCloudCredentialStore({
        logger: fakeLogger(),
        platform: 'win32',
        createEntry: (service, account) => {
          const entry = manager.create(service, account);
          return {
            ...entry,
            deletePassword: () => {
              if (
                failing &&
                failure === 'piece deletion' &&
                account !== own &&
                failedDeletes === 0
              ) {
                failedDeletes += 1;
                throw Object.assign(new Error('locked'), { code: 'GenericFailure' });
              }
              return entry.deletePassword();
            },
          };
        },
        listAccounts: async (service) => {
          if (failing && failure === 'listing')
            throw Object.assign(new Error('enumeration failed'), { code: 'GenericFailure' });
          return manager.listAccounts(service);
        },
      });
      await store.write(ISSUER, BRAIN, longSignIn);
      const saved = manager.vault.size;
      expect(saved).toBeGreaterThan(2);

      failing = true;
      await expect(store.clear(ISSUER, BRAIN)).rejects.toThrow();
      expect(manager.vault.size).toBe(failure === 'listing' ? saved : 2);

      failing = false;
      expect(await store.list()).toEqual([{ issuer: ISSUER, projectUrl: BRAIN }]);
      await store.clear(ISSUER, BRAIN);
      expect(manager.vault.size).toBe(0);
    },
  );

  it('keeps characters outside the Basic Multilingual Plane intact wherever a piece boundary falls', async () => {
    const manager = windowsCredentialManager();
    const deps = {
      logger: fakeLogger(),
      platform: 'win32' as const,
      createEntry: manager.create,
      listAccounts: manager.listAccounts,
    };

    for (const lead of ['', 'x']) {
      const signIn: StoredCloudCredential = {
        ...longSignIn,
        accountEmail: `${lead}${'\u{1F600}'.repeat(700)}@example.com`,
      };
      expect(await createCloudCredentialStore(deps).write(ISSUER, BRAIN, signIn)).toBe('durable');
      expect(await createCloudCredentialStore(deps).read(ISSUER, BRAIN)).toEqual(signIn);
    }
  });

  it('keeps a long sign-in in one entry outside Windows', async () => {
    const keyring = fakeKeyring();
    const store = createCloudCredentialStore({
      logger: fakeLogger(),
      platform: 'darwin',
      createEntry: keyring.create,
    });

    expect(await store.write(ISSUER, BRAIN, longSignIn)).toBe('durable');
    expect(keyring.vault.size).toBe(1);
    expect(await store.read(ISSUER, BRAIN)).toEqual(longSignIn);
  });
});
