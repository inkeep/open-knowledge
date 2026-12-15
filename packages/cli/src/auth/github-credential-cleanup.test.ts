import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import {
  clearHostSignInCredentials,
  clearTokenFromAllBackends,
} from './github-credential-cleanup.ts';

interface KeyringCall {
  service: string;
  account: string;
}

const keyring = {
  failingServices: new Map<string, 'open' | 'get' | 'delete'>(),
  deleteCalls: [] as KeyringCall[],
  stored: new Map<string, string>(),
};

const nativeAccounts = {
  throwOnList: false,
  calls: [] as string[],
};

beforeEach(() => {
  vi.doMock('@napi-rs/keyring', mockKeyring);
  keyring.failingServices.clear();
  keyring.deleteCalls = [];
  keyring.stored.clear();
  nativeAccounts.throwOnList = false;
  nativeAccounts.calls = [];
});

class MockKeyringEntry {
  constructor(
    private readonly service: string,
    private readonly account: string,
  ) {
    if (keyring.failingServices.get(service) === 'open') throw new Error('entry construct failed');
  }
  getPassword(): string | null {
    if (keyring.failingServices.get(this.service) === 'get') throw new Error('read denied');
    return keyring.stored.get(`${this.service}:${this.account}`) ?? null;
  }
  deletePassword(): boolean {
    if (keyring.failingServices.get(this.service) === 'delete') throw new Error('delete denied');
    keyring.deleteCalls.push({ service: this.service, account: this.account });
    return keyring.stored.delete(`${this.service}:${this.account}`);
  }
}

function unavailableKeyring(): never {
  throw new Error('keyring unavailable');
}

function mockKeyring() {
  return {
    Entry: MockKeyringEntry,
    findCredentialsAsync: async (service: string) => {
      if (keyring.failingServices.get(service) === 'get') throw new Error('list denied');
      const prefix = `${service}:`;
      return [...keyring.stored.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ account: key.slice(prefix.length) }));
    },
  };
}

vi.doMock('../native/native-config-static.ts', () => ({
  listKeyringAccounts: (service: string) => {
    nativeAccounts.calls.push(service);
    if (nativeAccounts.throwOnList || keyring.failingServices.get(service) === 'get')
      throw new Error('list denied');
    const prefix = `${service}:`;
    return [...keyring.stored.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  },
}));

const SAVED = JSON.stringify({ login: 'alice', token: 'gho_saved' });

function writeAuthFile(path: string, entries: Record<string, unknown>): void {
  writeFileSync(path, yamlStringify(entries), { mode: 0o600 });
}

function readAuthFile(path: string): Record<string, unknown> {
  return yamlParse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
}

describe('clearTokenFromAllBackends', () => {
  let tmpDir: string;
  let authFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ok-credential-cleanup-'));
    authFile = join(tmpDir, 'auth.yml');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('touches nothing and creates no file when nothing is stored', async () => {
    const result = await clearTokenFromAllBackends('github.com', authFile);
    expect(result.touched).toEqual([]);
    expect(existsSync(authFile)).toBe(false);
    expect(keyring.deleteCalls.filter((c) => c.service === 'open-knowledge')).toEqual([]);
  });

  test('removes the host from auth.yml, keeps other hosts and keeps the file private', async () => {
    writeAuthFile(authFile, {
      'github.com': { login: 'alice', token: 'gho_gh' },
      'gitlab.com': { login: 'bob', token: 'glpat_gl' },
    });

    const result = await clearTokenFromAllBackends('github.com', authFile);

    expect(result.touched).toEqual(['file']);
    expect(readAuthFile(authFile)).toEqual({ 'gitlab.com': { login: 'bob', token: 'glpat_gl' } });
    if (process.platform !== 'win32') expect(statSync(authFile).mode & 0o777).toBe(0o600);
  });

  test('treats an unparseable auth.yml as holding no token', async () => {
    writeFileSync(authFile, 'github.com: [unclosed', 'utf-8');

    const result = await clearTokenFromAllBackends('github.com', authFile);

    expect(result.touched).toEqual([]);
    expect(readFileSync(authFile, 'utf-8')).toBe('github.com: [unclosed');
  });

  test('removes a keychain entry', async () => {
    keyring.stored.set('open-knowledge:github.com', SAVED);

    const result = await clearTokenFromAllBackends('github.com', authFile);

    expect(result.touched).toEqual(['keychain']);
    expect(keyring.stored.has('open-knowledge:github.com')).toBe(false);
    expect(existsSync(authFile)).toBe(false);
  });

  test('clears both places when both hold a token', async () => {
    writeAuthFile(authFile, { 'github.com': { login: 'alice', token: 'gho_file' } });
    keyring.stored.set('open-knowledge:github.com', SAVED);

    const result = await clearTokenFromAllBackends('github.com', authFile);

    expect([...result.touched].sort()).toEqual(['file', 'keychain']);
    expect(readAuthFile(authFile)).toEqual({});
    expect(keyring.stored.size).toBe(0);
  });

  test('reports a keyring load failure even when it clears auth.yml', async () => {
    vi.doMock('@napi-rs/keyring', unavailableKeyring);
    writeAuthFile(authFile, { 'github.com': { login: 'alice', token: 'gho_file' } });

    const result = await clearTokenFromAllBackends('github.com', authFile);

    expect(result).toEqual({
      touched: ['file'],
      keychainError: 'Error',
      keychainServices: ['open-knowledge'],
      keychainOperation: 'load',
    });
    expect(readAuthFile(authFile)).toEqual({});
  });

  test('reports an entry it cannot open when there is no auth.yml', async () => {
    keyring.failingServices.set('open-knowledge', 'open');

    expect(await clearTokenFromAllBackends('github.com', authFile)).toEqual({
      touched: [],
      keychainError: 'Error',
      keychainServices: ['open-knowledge'],
      keychainOperation: 'open',
    });
  });

  test('names the keychain item it could not delete', async () => {
    keyring.stored.set('open-knowledge:github.com', SAVED);
    keyring.failingServices.set('open-knowledge', 'delete');

    const result = await clearTokenFromAllBackends('github.com', authFile);

    expect(result).toEqual({
      touched: [],
      keychainError: 'Error',
      keychainServices: ['open-knowledge'],
      keychainOperation: 'delete',
    });
  });
});

describe('clearTokenFromAllBackends per channel', () => {
  let fakeHome: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), 'ok-credential-cleanup-channel-'));
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('USERPROFILE', fakeHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(fakeHome, { recursive: true, force: true });
  });

  test('Beta clears only its own keychain service and auth.yml', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    keyring.stored.set('open-knowledge:github.com', SAVED);
    keyring.stored.set('open-knowledge-beta:github.com', SAVED);
    for (const dir of ['.openknowledge', '.openknowledge-beta']) {
      mkdirSync(join(fakeHome, dir), { recursive: true });
      writeAuthFile(join(fakeHome, dir, 'auth.yml'), { 'github.com': { token: 't' } });
    }

    const result = await clearTokenFromAllBackends('github.com');

    expect([...result.touched].sort()).toEqual(['file', 'keychain']);
    expect(keyring.deleteCalls.map((c) => c.service)).toEqual(['open-knowledge-beta']);
    expect(keyring.stored.has('open-knowledge:github.com')).toBe(true);
    expect(readAuthFile(join(fakeHome, '.openknowledge-beta', 'auth.yml'))).toEqual({});
    expect(readAuthFile(join(fakeHome, '.openknowledge', 'auth.yml'))).toEqual({
      'github.com': { token: 't' },
    });
  });

  test('Cloud removes a token that only its retired keychain service holds', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    keyring.stored.set('open-knowledge-cloud-cli:github.com', SAVED);

    const result = await clearTokenFromAllBackends('github.com', join(fakeHome, 'unused.yml'));

    expect(result).toEqual({
      touched: ['keychain'],
      keychainError: undefined,
      keychainServices: undefined,
      keychainOperation: undefined,
    });
    expect(keyring.stored.size).toBe(0);
  });

  test('Cloud names a retired keychain item it could not delete', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    keyring.stored.set('open-knowledge-cloud-cli:github.com', SAVED);
    keyring.failingServices.set('open-knowledge-cloud-cli', 'delete');

    const result = await clearTokenFromAllBackends('github.com', join(fakeHome, 'unused.yml'));

    expect(result).toEqual({
      touched: [],
      keychainError: 'Error',
      keychainServices: ['open-knowledge-cloud-cli'],
      keychainOperation: 'delete',
    });
  });

  test('Cloud names every keychain service it could not check when the keyring cannot load', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    vi.doMock('@napi-rs/keyring', unavailableKeyring);

    const result = await clearTokenFromAllBackends('github.com', join(fakeHome, 'unused.yml'));

    expect(result).toEqual({
      touched: [],
      keychainError: 'Error',
      keychainServices: ['open-knowledge-cloud', 'open-knowledge-cloud-cli'],
      keychainOperation: 'load',
    });
  });

  test('Cloud names both keychain items it could not delete', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    keyring.stored.set('open-knowledge-cloud:github.com', SAVED);
    keyring.stored.set('open-knowledge-cloud-cli:github.com', SAVED);
    keyring.failingServices.set('open-knowledge-cloud', 'delete');
    keyring.failingServices.set('open-knowledge-cloud-cli', 'delete');

    const result = await clearTokenFromAllBackends('github.com', join(fakeHome, 'unused.yml'));

    expect(result).toEqual({
      touched: [],
      keychainError: 'Error',
      keychainServices: ['open-knowledge-cloud', 'open-knowledge-cloud-cli'],
      keychainOperation: 'delete',
    });
  });

  test('Cloud reports a failed deletion even after the current keychain item could not be opened', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    keyring.stored.set('open-knowledge-cloud-cli:github.com', SAVED);
    keyring.failingServices.set('open-knowledge-cloud', 'open');
    keyring.failingServices.set('open-knowledge-cloud-cli', 'delete');

    const result = await clearTokenFromAllBackends('github.com', join(fakeHome, 'unused.yml'));

    expect(result).toEqual({
      touched: [],
      keychainError: 'Error',
      keychainServices: ['open-knowledge-cloud', 'open-knowledge-cloud-cli'],
      keychainOperation: 'delete',
    });
  });

  test('Cloud reports an open failure when no keychain item can be opened', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    keyring.failingServices.set('open-knowledge-cloud', 'open');
    keyring.failingServices.set('open-knowledge-cloud-cli', 'open');

    const result = await clearTokenFromAllBackends('github.com', join(fakeHome, 'unused.yml'));

    expect(result).toEqual({
      touched: [],
      keychainError: 'Error',
      keychainServices: ['open-knowledge-cloud', 'open-knowledge-cloud-cli'],
      keychainOperation: 'open',
    });
  });

  test.each([
    ['open', 'open'],
    ['get', 'read'],
  ] as const)(
    'Cloud still clears retired items when %s fails on the current service',
    async (failure, operation) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
      keyring.stored.set('open-knowledge-cloud-cli:github.com', SAVED);
      keyring.failingServices.set('open-knowledge-cloud', failure);

      const result = await clearTokenFromAllBackends('github.com', join(fakeHome, 'unused.yml'));

      expect(result).toEqual({
        touched: ['keychain'],
        keychainError: 'Error',
        keychainServices: ['open-knowledge-cloud'],
        keychainOperation: operation,
      });
      expect(keyring.deleteCalls.map((c) => c.service)).toEqual(['open-knowledge-cloud-cli']);
    },
  );
});

describe('clearHostSignInCredentials', () => {
  test('removes every entry under the selected host keyring service without touching other editions on non-darwin', async () => {
    keyring.stored.set('open-knowledge-host:https://app.openknowledge.com', 'header');
    keyring.stored.set(
      'open-knowledge-host:https://app.openknowledge.com#ok-piece-0123456789abcdef-0',
      'chunk',
    );
    keyring.stored.set('open-knowledge-beta-host:https://app.openknowledge.com', 'beta');
    keyring.stored.set('open-knowledge-cloud-host:https://app.openknowledge.com', 'cloud');

    const result = await clearHostSignInCredentials('open-knowledge-host', 'win32');

    expect(result).toEqual({ removed: 2, keychainError: undefined });
    expect(nativeAccounts.calls).toEqual([]);
    expect([...keyring.stored.keys()].sort()).toEqual([
      'open-knowledge-beta-host:https://app.openknowledge.com',
      'open-knowledge-cloud-host:https://app.openknowledge.com',
    ]);
  });

  test('lists accounts attribute-only on darwin without touching other editions', async () => {
    keyring.stored.set('open-knowledge-host:https://app.openknowledge.com', 'stable');
    keyring.stored.set('open-knowledge-cloud-host:https://app.openknowledge.com', 'cloud');

    const result = await clearHostSignInCredentials('open-knowledge-host', 'darwin');

    expect(result).toEqual({ removed: 1, keychainError: undefined });
    expect(nativeAccounts.calls).toEqual(['open-knowledge-host']);
    expect([...keyring.stored.keys()]).toEqual([
      'open-knowledge-cloud-host:https://app.openknowledge.com',
    ]);
  });

  test('reports keychain list failures without throwing', async () => {
    keyring.failingServices.set('open-knowledge-beta-host', 'get');

    expect(await clearHostSignInCredentials('open-knowledge-beta-host', 'linux')).toEqual({
      removed: 0,
      keychainError: 'Error',
    });
    expect(await clearHostSignInCredentials('open-knowledge-beta-host', 'darwin')).toEqual({
      removed: 0,
      keychainError: 'Error',
    });
  });

  test('reports keyring module load failures instead of returning not-present', async () => {
    vi.doMock('@napi-rs/keyring', unavailableKeyring);

    const result = await clearHostSignInCredentials('open-knowledge-host', 'linux');

    expect(result).toEqual({ removed: 0, keychainError: 'Error' });
  });
});
