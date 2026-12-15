import { randomBytes } from 'node:crypto';
import {
  CLOUD_KEYRING_SERVICE,
  credentialAccount,
  parseStoredCredential,
  type StoredCloudCredential,
} from './credentials.ts';
import type { CloudAuthLogger } from './native-account-auth.ts';

export type CloudCredentialBackend = 'keyring' | 'memory';
type CloudCredentialWriteResult =
  | 'durable'
  | 'memory'
  | { readonly kind: 'pending'; readonly storageCode: string };

export interface KeyringEntryLike {
  getPassword(): string | null;
  setPassword(password: string): void;
  deletePassword(): boolean | undefined;
}

type KeyringEntryFactory = (service: string, account: string) => KeyringEntryLike;

type KeyringAccountLister = (service: string) => Promise<readonly string[]>;

interface StoredCloudCredentialKey {
  readonly issuer: string;
  readonly projectUrl: string;
}

export interface CloudCredentialStore {
  backend(): Promise<CloudCredentialBackend>;
  read(
    issuer: string,
    brainUrl: string,
    options?: { forRevocation: true },
  ): Promise<StoredCloudCredential | null>;
  write(
    issuer: string,
    brainUrl: string,
    record: StoredCloudCredential,
    options?: { durable: boolean },
  ): Promise<CloudCredentialWriteResult>;
  clear(issuer: string, brainUrl: string): Promise<void>;
  list(): Promise<readonly StoredCloudCredentialKey[]>;
}

export interface CloudCredentialPersistence {
  record(account: string, value: string | null): void;
  recordSavedSignIn(account: string, value: string): void;
  read(
    account: string,
  ):
    | { kind: 'absent' }
    | { kind: 'cleared' }
    | { kind: 'expected'; digest: string; savedSignIn: boolean };
  verify(expected: ReturnType<CloudCredentialPersistence['read']>, value: string | null): void;
}

export interface CloudCredentialStoreDeps {
  readonly logger: CloudAuthLogger;
  readonly platform?: NodeJS.Platform;
  readonly serviceName?: string;
  readonly persistence?: CloudCredentialPersistence;
  readonly createEntry?: KeyringEntryFactory;
  readonly listAccounts?: KeyringAccountLister;
  readonly loadKeyring?: () => Promise<{
    Entry: new (
      service: string,
      account: string,
      options?: { linux: { store: 'secret-service' } },
    ) => KeyringEntryLike;
    findCredentialsAsync: (service: string) => Promise<Array<{ account: string }>>;
  }>;
  readonly env?: Record<string, string | undefined>;
}

export interface CloudCredentialSeed {
  readonly issuer: string;
  readonly projectUrl: string;
  readonly credential: StoredCloudCredential;
}

export class CloudKeyringUnavailableError extends Error {
  readonly credentialExpected: boolean;

  constructor(cause: unknown, credentialExpected = false) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'CloudKeyringUnavailableError';
    this.credentialExpected = credentialExpected;
  }
}

export class CloudKeyringReadError extends Error {
  readonly credentialExpected: boolean;

  constructor(cause: unknown, credentialExpected = false) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'CloudKeyringReadError';
    this.credentialExpected = credentialExpected;
  }
}

export const CLOUD_CREDENTIAL_SEED_ENV = 'OK_CLOUD_TEST_CREDENTIAL_SEED';

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// STOP: test-only seam; it keeps an Electron smoke run off the developer's real keychain.
export function parseCloudCredentialSeed(
  env: Record<string, string | undefined>,
): CloudCredentialSeed[] | null {
  if (env.OK_DESKTOP_E2E_SMOKE !== '1') return null;
  const raw = env[CLOUD_CREDENTIAL_SEED_ENV];
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const seeds: CloudCredentialSeed[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const entry = item as Record<string, unknown>;
    const issuer = asNonEmptyString(entry.issuer);
    const brainUrl = asNonEmptyString(entry.projectUrl);
    if (!issuer || !brainUrl) continue;
    const credential = parseStoredCredential(JSON.stringify(entry.credential ?? null));
    if (!credential) continue;
    seeds.push({ issuer, projectUrl: brainUrl, credential });
  }
  return seeds;
}

const STORAGE_ERROR_CODES = new Set([
  'EACCES',
  'EPERM',
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EIO',
  'ENOENT',
  'EMFILE',
  'ENFILE',
  'EBUSY',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

export function storageFailureCode(error: unknown, fallback = 'storage-failed'): string {
  if (error instanceof CloudKeyringUnavailableError)
    return storageFailureCode(error.cause, 'keyring-load-failed');
  if (error instanceof CloudKeyringReadError)
    return storageFailureCode(error.cause, 'keyring-read-failed');
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    if (STORAGE_ERROR_CODES.has(error.code)) return error.code;
    if (error.code === 'GenericFailure') return 'keyring-failed';
  }
  return fallback;
}

const WINDOWS_PIECE_CHARS = 1024;
const PIECES_HEADER = /^ok-credential-pieces:v1:([0-9a-f]{16}):(\d+):(\d+)$/;
const PIECE_ACCOUNT = /#ok-piece-[0-9a-f]{16}-\d+$/;

interface PiecesHeader {
  readonly generation: string;
  readonly count: number;
  readonly length: number;
}

function parsePiecesHeader(stored: string | null): PiecesHeader | null {
  const match = stored === null ? null : PIECES_HEADER.exec(stored);
  if (!match) return null;
  const [, generation = '', count = '0', length = '0'] = match;
  return { generation, count: Number(count), length: Number(length) };
}

function piecesPrefix(account: string): string {
  return `${account}#ok-piece-`;
}

function pieceAccount(account: string, generation: string, index: number): string {
  return `${piecesPrefix(account)}${generation}-${index}`;
}

function endsOnHighSurrogate(value: string, end: number): boolean {
  const code = value.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff;
}

function splitPieces(value: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < value.length) {
    let end = Math.min(start + WINDOWS_PIECE_CHARS, value.length);
    if (end < value.length && endsOnHighSurrogate(value, end)) end -= 1;
    pieces.push(value.slice(start, end));
    start = end;
  }
  return pieces;
}

interface PieceRemovalFailure {
  readonly step: 'list' | 'delete';
  readonly error: unknown;
}

export function createCloudCredentialStore(deps: CloudCredentialStoreDeps): CloudCredentialStore {
  const memory = new Map<string, string>();
  const durableAccounts = new Set<string>();
  const persistenceAttempts = new Map<string, number>();
  let resolvedBackend: CloudCredentialBackend | null = null;
  let factory: KeyringEntryFactory | null = deps.createEntry ?? null;
  let lister: KeyringAccountLister | null = deps.listAccounts ?? null;
  let probe: Promise<CloudCredentialBackend> | null = null;
  let keyringLoadError: unknown;
  const serviceName = deps.serviceName ?? CLOUD_KEYRING_SERVICE;
  const persistence = deps.persistence;
  const splitsLongValues = (deps.platform ?? process.platform) === 'win32';

  const seeds = parseCloudCredentialSeed(deps.env ?? process.env);
  if (seeds) {
    factory = null;
    resolvedBackend = 'memory';
    for (const seed of seeds) {
      memory.set(credentialAccount(seed.issuer, seed.projectUrl), JSON.stringify(seed.credential));
    }
    deps.logger.warn(
      { seeded: seeds.length },
      'cloud credential store is running in test seed mode; credentials are memory-only',
    );
  }

  const fallbackToMemory = (reason: string): CloudCredentialBackend => {
    if (resolvedBackend !== 'memory') {
      deps.logger.warn(
        { reason },
        'cloud credential keyring unavailable; credentials are memory-only until persistence recovers',
      );
    }
    resolvedBackend = 'memory';
    return 'memory';
  };

  const ensureBackend = (): Promise<CloudCredentialBackend> => {
    if (resolvedBackend === 'keyring' || seeds) return Promise.resolve(resolvedBackend ?? 'memory');
    probe ??= (async () => {
      if (factory) {
        resolvedBackend = 'keyring';
        return resolvedBackend;
      }
      const loadKeyring = deps.loadKeyring;
      try {
        if (!loadKeyring) throw new Error('No credential keyring loader is configured');
        const mod = await loadKeyring();
        if (!lister) {
          const listLoaded = async (service: string) =>
            (await mod.findCredentialsAsync(service)).map((credential) => credential.account);
          await listLoaded(serviceName);
          lister = listLoaded;
        }
        factory = (service, account) =>
          new mod.Entry(service, account, { linux: { store: 'secret-service' } });
        keyringLoadError = undefined;
        resolvedBackend = 'keyring';
        return resolvedBackend;
      } catch (err) {
        keyringLoadError = new CloudKeyringUnavailableError(err);
        return fallbackToMemory(storageFailureCode(err, 'keyring-load-failed'));
      }
    })().finally(() => {
      probe = null;
    });
    return probe;
  };

  const readEntry = (
    entries: KeyringEntryFactory,
    account: string,
    brainUrl: string,
  ): string | null => {
    const stored = entries(serviceName, account).getPassword();
    const header = parsePiecesHeader(stored);
    if (header === null) return stored;
    const pieces = Array.from({ length: header.count }, (_, index) =>
      entries(serviceName, pieceAccount(account, header.generation, index)).getPassword(),
    );
    const found = pieces.filter((piece) => piece !== null).length;
    const value = found === header.count ? pieces.join('') : null;
    if (value !== null && value.length === header.length) return value;
    deps.logger.warn(
      {
        projectUrl: brainUrl,
        reason: value === null ? 'piece-missing' : 'length-mismatch',
        pieces: header.count,
        found,
      },
      'cloud.auth.credential-pieces-missing',
    );
    return null;
  };

  const removePieces = async (
    entries: KeyringEntryFactory,
    account: string,
    keep: string | null,
  ): Promise<PieceRemovalFailure | null> => {
    if (!splitsLongValues || !lister) return null;
    const prefix = piecesPrefix(account);
    let listed: readonly string[];
    try {
      listed = await lister(serviceName);
    } catch (error) {
      return { step: 'list', error };
    }
    let failure: PieceRemovalFailure | null = null;
    for (const name of listed) {
      if (!name.startsWith(prefix)) continue;
      if (keep !== null && name.startsWith(`${prefix}${keep}-`)) continue;
      try {
        entries(serviceName, name).deletePassword();
      } catch (error) {
        failure ??= { step: 'delete', error };
      }
    }
    return failure;
  };

  const sweepPieces = async (
    entries: KeyringEntryFactory,
    account: string,
    brainUrl: string,
    keep: string | null,
  ): Promise<void> => {
    const failure = await removePieces(entries, account, keep);
    if (failure === null) return;
    deps.logger.warn(
      {
        projectUrl: brainUrl,
        step: failure.step,
        storageCode: storageFailureCode(failure.error, 'keyring-sweep-failed'),
      },
      'cloud.auth.credential-pieces-left',
    );
  };

  const writeEntry = async (
    entries: KeyringEntryFactory,
    account: string,
    brainUrl: string,
    value: string,
  ): Promise<void> => {
    if (!splitsLongValues || value.length <= WINDOWS_PIECE_CHARS) {
      entries(serviceName, account).setPassword(value);
      await sweepPieces(entries, account, brainUrl, null);
      return;
    }
    const kept = parsePiecesHeader(entries(serviceName, account).getPassword())?.generation ?? null;
    const generation = randomBytes(8).toString('hex');
    const pieces = splitPieces(value);
    try {
      for (const [index, piece] of pieces.entries())
        entries(serviceName, pieceAccount(account, generation, index)).setPassword(piece);
      entries(serviceName, account).setPassword(
        `ok-credential-pieces:v1:${generation}:${pieces.length}:${value.length}`,
      );
    } catch (error) {
      await sweepPieces(entries, account, brainUrl, kept);
      throw error;
    }
    await sweepPieces(entries, account, brainUrl, generation);
  };

  const readRaw = async (
    account: string,
    brainUrl: string,
    forRevocation = false,
  ): Promise<string | null> => {
    if (memory.has(account)) return memory.get(account) ?? null;
    const expected =
      !forRevocation && persistence ? persistence.read(account) : { kind: 'absent' as const };
    const savedSignIn = expected.kind === 'expected' && expected.savedSignIn;
    await ensureBackend();
    if (keyringLoadError) throw new CloudKeyringUnavailableError(keyringLoadError, savedSignIn);
    if (!factory) return null;
    let value: string | null;
    try {
      value = readEntry(factory, account, brainUrl);
    } catch (err) {
      fallbackToMemory(storageFailureCode(err, 'keyring-read-failed'));
      throw new CloudKeyringReadError(err, savedSignIn);
    }
    if (value !== null) durableAccounts.add(account);
    const pendingRevocation =
      value !== null && parseStoredCredential(value)?.pendingRevocation !== undefined;
    if (!forRevocation && !pendingRevocation) {
      if (expected.kind === 'cleared') return null;
      persistence?.verify(expected, value);
    }
    return value;
  };

  const recordPersistence = (
    account: string,
    brainUrl: string,
    record: (journal: CloudCredentialPersistence) => void,
  ): string | null => {
    try {
      if (persistence) record(persistence);
      return null;
    } catch (error) {
      const storageCode = storageFailureCode(error, 'journal-write-failed');
      deps.logger.warn(
        {
          projectUrl: brainUrl,
          storageCode,
          state: 'pending',
          attempts: persistenceAttempts.get(account) ?? 1,
        },
        'cloud.auth.persistence-journal-failed',
      );
      return storageCode;
    }
  };

  const writeRaw = async (
    account: string,
    resource: string,
    value: string,
    options: { readonly durable: boolean; readonly signIn: boolean },
  ): Promise<CloudCredentialWriteResult> => {
    const { durable } = options;
    const attempt = (persistenceAttempts.get(account) ?? 0) + 1;
    persistenceAttempts.set(account, attempt);
    let storageCode = recordPersistence(account, resource, (journal) =>
      journal.record(account, value),
    );
    memory.set(account, value);
    await ensureBackend();
    if (factory) {
      try {
        await writeEntry(factory, account, resource, value);
        durableAccounts.add(account);
        if (storageCode === null && options.signIn)
          storageCode = recordPersistence(account, resource, (journal) =>
            journal.recordSavedSignIn(account, value),
          );
        if (storageCode === null) {
          memory.delete(account);
          persistenceAttempts.delete(account);
        }
        resolvedBackend = memory.size === 0 ? 'keyring' : 'memory';
        return storageCode === null ? 'durable' : { kind: 'pending', storageCode };
      } catch (err) {
        storageCode = storageFailureCode(err, 'keyring-write-failed');
        fallbackToMemory(storageCode);
        deps.logger.warn(
          { projectUrl: resource, storageCode, attempts: attempt, state: 'pending' },
          'cloud.auth.persistence-keyring-failed',
        );
        if (durable) throw err;
      }
    }
    if (durable && !seeds)
      throw new Error('Credential storage is unavailable for durable logout recovery');
    if (seeds) return 'durable';
    return durableAccounts.has(account)
      ? {
          kind: 'pending',
          storageCode: storageCode ?? storageFailureCode(keyringLoadError, 'keyring-load-failed'),
        }
      : 'memory';
  };

  const clearRaw = async (account: string, resource: string): Promise<void> => {
    recordPersistence(account, resource, (journal) => journal.record(account, null));
    await ensureBackend();
    if (keyringLoadError) throw keyringLoadError;
    if (factory) {
      const failure = await removePieces(factory, account, null);
      if (failure !== null) throw failure.error;
      factory(serviceName, account).deletePassword();
    }
    memory.delete(account);
    durableAccounts.delete(account);
    persistenceAttempts.delete(account);
  };

  return {
    async backend() {
      const backend = await ensureBackend();
      return memory.size > 0 ? 'memory' : backend;
    },
    async read(issuer, brainUrl, options) {
      const raw = await readRaw(
        credentialAccount(issuer, brainUrl),
        brainUrl,
        options?.forRevocation,
      );
      if (raw === null) return null;
      const credential = parseStoredCredential(raw);
      if (credential === null)
        deps.logger.warn(
          { issuer, projectUrl: brainUrl, reason: 'stored-credential-unparseable' },
          'cloud.auth.credential-unusable',
        );
      return credential;
    },
    async write(issuer, brainUrl, record, options) {
      const result = await writeRaw(
        credentialAccount(issuer, brainUrl),
        brainUrl,
        JSON.stringify(record),
        { durable: options?.durable ?? false, signIn: record.pendingRevocation === undefined },
      );
      deps.logger.debug(
        {
          issuer,
          projectUrl: brainUrl,
          hasRefreshToken: record.refreshToken !== null,
          hasSession: record.session !== null,
        },
        'cloud.auth.credential-stored',
      );
      return result;
    },
    async clear(issuer, brainUrl) {
      await clearRaw(credentialAccount(issuer, brainUrl), brainUrl);
      deps.logger.debug({ issuer, projectUrl: brainUrl }, 'cloud.auth.credential-cleared');
    },
    async list() {
      await ensureBackend();
      if (keyringLoadError) throw keyringLoadError;
      if (factory && !lister) throw new Error('the keyring cannot list its records');
      const listAccounts = factory ? lister : null;
      const listed = listAccounts ? await listAccounts(serviceName) : [];
      const accounts = [...new Set([...listed, ...memory.keys()])].filter(
        (account) => !PIECE_ACCOUNT.test(account),
      );
      return accounts.flatMap((account) => {
        const separator = account.indexOf('|');
        return separator > 0
          ? [{ issuer: account.slice(0, separator), projectUrl: account.slice(separator + 1) }]
          : [];
      });
    },
  };
}
