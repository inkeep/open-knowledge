import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NATIVE_SIGN_IN_RESOURCE_PATH } from '@inkeep/openknowledge-core';
import {
  type FederatedMcpPointer,
  selectedCloudServer,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  type AccountTokenResult,
  acceptEveryOrigin,
  accountTokenOrThrow,
  type CloudCredentialStore,
  CloudKeyringReadError,
  CloudKeyringUnavailableError,
  createCloudCredentialStore,
  createNativeAccountAuth,
  type NativeAccountHolder,
  type NativeRevocationOutcome,
  type SignedInAccount,
} from '@inkeep/openknowledge-core/cloud-auth';
import { ISOLATED_PROFILE } from '@inkeep/openknowledge-core/constants/product';
import {
  type AppCloudToken,
  atomicWriteFileSync,
  readFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import {
  type ClearHostSignInResult,
  clearHostSignInCredentials,
} from '../auth/github-credential-cleanup.ts';
import { brainCliProductName } from '../brain/running-product.ts';
import { refreshDiscoverySkill, skillRefreshLog } from '../integrations/discovery-skill-index.ts';
import { launchCloudLoginUrl } from './browser.ts';
import {
  cliCloudKeyringService,
  cliCloudPointerPath,
  cliCloudStateDirectory,
  peekCliCloudPointer,
  readCliCloudPointer,
  retiredCliCloudKeyringServices,
} from './pointer.ts';

const quietLogger = { info: () => {}, warn: () => {}, debug: () => {} };
const stateDirectory = cliCloudStateDirectory;

export { readCliCloudPointer };

const owners = new Map<string, Promise<unknown>>();
const activeDatabases = new Set<DatabaseSync>();

export class CliAuthBusyError extends Error {
  constructor() {
    super('Another CLI sign-in operation is still running. Finish or cancel it, then try again.');
    this.name = 'CliAuthBusyError';
  }
}

function untilAborted(turn: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return turn;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    void turn.then(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    });
  });
}

export async function withCliAuthLock<T>(
  home: string,
  operation: () => Promise<T>,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<T> {
  const key = stateDirectory(home);
  if (timeoutMs === 0 && owners.has(key)) throw new CliAuthBusyError();
  const turn = (owners.get(key) ?? Promise.resolve()).then(
    () => undefined,
    () => undefined,
  );
  const work = untilAborted(turn, signal).then(() =>
    acquireCliAuthLock(home, operation, timeoutMs, signal),
  );
  const held = work.then(
    () => turn,
    () => turn,
  );
  owners.set(key, held);
  const leave = () => {
    if (owners.get(key) === held) owners.delete(key);
  };
  try {
    return await work;
  } finally {
    if (signal?.aborted) void held.then(leave);
    else leave();
  }
}

async function acquireCliAuthLock<T>(
  home: string,
  operation: () => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  const directory = stateDirectory(home);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'owner.sqlite');
  const db = new DatabaseSync(path);
  activeDatabases.add(db);
  chmodSync(path, 0o600);
  db.exec('PRAGMA busy_timeout = 0');
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      signal?.throwIfAborted();
      try {
        db.exec('CREATE TABLE IF NOT EXISTS ownership (id INTEGER PRIMARY KEY)');
        db.exec('BEGIN EXCLUSIVE');
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
        if (Date.now() >= deadline) throw new CliAuthBusyError();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    try {
      return await operation();
    } finally {
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
    activeDatabases.delete(db);
  }
}

export type CliSignInStatus =
  | { readonly status: 'signed-in' | 'unknown'; readonly email: string | null }
  | { readonly status: 'signed-out' };

export interface CliSignedInAccount {
  readonly origin: string;
  readonly account: SignedInAccount;
}

export interface CliCloudAuthDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: CloudCredentialStore;
  readonly createAuth?: typeof createNativeAccountAuth;
  readonly openExternal?: (url: string) => Promise<void>;
  readonly clearRetiredSignIn?: (service: string) => Promise<ClearHostSignInResult>;
}

export type CliCloudAuth = ReturnType<typeof createCliCloudAuth>;

export function selectedCredentialStore(
  store: CloudCredentialStore,
  server: string | null | undefined,
): CloudCredentialStore {
  if (server === undefined) return store;
  return {
    ...store,
    list: async () =>
      server === null
        ? []
        : (await store.list()).filter((entry) => URL.parse(entry.projectUrl)?.origin === server),
  };
}

export function loadCliNativeConfig() {
  return import('../native/native-config-static.ts');
}

export function createCliCloudAuth(home = homedir(), deps: CliCloudAuthDeps = {}) {
  const keyringService = cliCloudKeyringService(home);
  const selected = selectedCloudServer(deps.env);
  const clearCachedBrainNames = () => {
    if (readFederatedMcpPointer(home, selected) === undefined) {
      const channel = brainCliProductName();
      refreshDiscoverySkill(home, skillRefreshLog(home, channel), { kind: 'signed-out' }, channel);
    }
  };
  const all =
    deps.store ??
    createCloudCredentialStore({
      logger: quietLogger,
      serviceName: keyringService,
      listAccounts:
        process.platform === 'darwin'
          ? async (service) => (await loadCliNativeConfig()).listKeyringAccounts(service)
          : undefined,
      loadKeyring: () => import('@napi-rs/keyring'),
    });
  const store = selectedCredentialStore(all, selected);
  const holdsOnlyPendingRevocation = async (issuer: string, resource: string) => {
    try {
      return (await store.read(issuer, resource))?.pendingRevocation !== undefined;
    } catch (error) {
      if (error instanceof CloudKeyringUnavailableError || error instanceof CloudKeyringReadError)
        return false;
      throw error;
    }
  };
  const forgetPointer = () => {
    rmSync(cliCloudPointerPath(home), { force: true });
    clearCachedBrainNames();
  };
  const storedRecords = (listed: ReturnType<CloudCredentialStore['list']> = store.list()) =>
    listed.catch((error: unknown) => {
      if (error instanceof CloudKeyringUnavailableError) return [];
      throw error;
    });
  const pendingRevocationRemains = async () => {
    const reads = await Promise.allSettled(
      (await store.list()).map((record) => store.read(record.issuer, record.projectUrl)),
    );
    if (
      reads.some(
        (read) => read.status === 'fulfilled' && read.value?.pendingRevocation !== undefined,
      )
    )
      return true;
    const unread = reads.find((read) => read.status === 'rejected');
    if (unread) throw unread.reason;
    return false;
  };
  const retryPendingRevocations = (auth: NativeAccountHolder) =>
    auth.resumePendingRevocations().catch(() => {});
  const recoverPointer = async (
    listed?: ReturnType<CloudCredentialStore['list']>,
    publish: (pointer: FederatedMcpPointer) => void = (pointer) =>
      atomicWriteFileSync(cliCloudPointerPath(home), JSON.stringify(pointer)),
  ) => {
    const pointer = readCliCloudPointer(home, deps.env);
    if (pointer && !(await holdsOnlyPendingRevocation(pointer.issuer, pointer.resource)))
      return pointer;
    if (pointer) forgetPointer();
    const stored = await storedRecords(listed);
    const native = stored.filter(
      (record) => new URL(record.projectUrl).pathname === NATIVE_SIGN_IN_RESOURCE_PATH,
    );
    const pendingOnly = await Promise.all(
      native.map((record) => holdsOnlyPendingRevocation(record.issuer, record.projectUrl)),
    );
    const records = native.filter((_, index) => !pendingOnly[index]);
    if (records.length > 1)
      throw new Error(
        'Multiple CLI authorizations require recovery. Select a cloud server before continuing.',
      );
    const record = records[0];
    if (!record) return undefined;
    const recovered = { resource: record.projectUrl, issuer: record.issuer, keyringService };
    publish(recovered);
    return recovered;
  };
  const run = <T>(
    operation: (
      auth: NativeAccountHolder,
      pointerWritten: () => boolean,
      held: { hold: (pointer: FederatedMcpPointer) => void; publish: () => boolean },
    ) => Promise<T>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) =>
    withCliAuthLock(
      home,
      async () => {
        const launches = new Set<() => void>();
        let ended = false;
        let startedInteractiveSignIn = false;
        let pointerWritten = false;
        let heldPointer: FederatedMcpPointer | undefined;
        const publishHeld = () => {
          const pointer = heldPointer;
          heldPointer = undefined;
          if (!pointer || pointerWritten) return false;
          atomicWriteFileSync(cliCloudPointerPath(home), JSON.stringify(pointer));
          return true;
        };
        const signInEnded = (issuer: string, resource: string) => {
          try {
            const pointer = heldPointer ?? readCliCloudPointer(home, deps.env);
            if (pointer?.issuer === issuer && pointer.resource === resource) {
              heldPointer = undefined;
              forgetPointer();
            }
          } catch (error) {
            if (typeof (error as NodeJS.ErrnoException).code !== 'string') throw error;
          }
        };
        const pinnedOrigin = ISOLATED_PROFILE?.cloudOrigin ?? selected;
        const auth = (deps.createAuth ?? createNativeAccountAuth)({
          logger: quietLogger,
          acceptsOrigin:
            pinnedOrigin === undefined ? acceptEveryOrigin : (origin) => origin === pinnedOrigin,
          store: {
            ...store,
            async write(issuer, resource, record, options) {
              const result = await store.write(issuer, resource, record, options);
              if (record.pendingRevocation !== undefined) signInEnded(issuer, resource);
              return result;
            },
            async clear(issuer, resource) {
              await store.clear(issuer, resource);
              signInEnded(issuer, resource);
            },
          },
          keyringService,
          clientKind: 'cli',
          openExternal: (url) => {
            startedInteractiveSignIn = true;
            if (deps.openExternal !== undefined) return deps.openExternal(url);
            return new Promise((resolve) => {
              process.stderr.write(`Complete sign-in in your browser: ${url}\n`);
              launches.add(
                launchCloudLoginUrl(url, (error) => {
                  if (error && !ended)
                    process.stderr.write(
                      'Could not open a browser. Open the sign-in URL above manually.\n',
                    );
                  resolve();
                }),
              );
            });
          },
          publishPointer: (pointer) => {
            if (!startedInteractiveSignIn) {
              const current = peekCliCloudPointer(home, deps.env);
              if (
                current?.resource === pointer.resource &&
                current.issuer === pointer.issuer &&
                current.keyringService === pointer.keyringService
              )
                return;
            }
            atomicWriteFileSync(cliCloudPointerPath(home), JSON.stringify(pointer));
            pointerWritten = true;
          },
          forgetPointer: () => {},
          setTimer: () => undefined,
          clearTimer: () => {},
        });
        try {
          return await operation(auth, () => pointerWritten, {
            hold: (pointer) => {
              heldPointer = pointer;
            },
            publish: publishHeld,
          });
        } finally {
          ended = true;
          for (const release of launches) release();
          await auth.close();
          publishHeld();
        }
      },
      timeoutMs,
      signal,
    );
  const signOutTerminal = async (auth: NativeAccountHolder): Promise<NativeRevocationOutcome> => {
    await retryPendingRevocations(auth);
    const pointer = await recoverPointer();
    const outcome = pointer ? await auth.signOut(new URL(pointer.resource).origin) : 'revoked';
    if (pointer) forgetPointer();
    for (const service of retiredCliCloudKeyringServices(home))
      await (deps.clearRetiredSignIn ?? clearHostSignInCredentials)(service);
    return outcome !== 'pending' && (await pendingRevocationRemains()) ? 'pending' : outcome;
  };
  return {
    pointer: () => run(() => recoverPointer()),
    async login(origin: string, signal?: AbortSignal) {
      if (selected !== undefined && origin !== selected)
        throw new Error('Use the server selected by OK_CLOUD_ORIGIN.');
      const url = new URL(origin);
      if (
        url.origin !== origin ||
        (url.protocol !== 'https:' &&
          !(
            url.protocol === 'http:' &&
            (['127.0.0.1', 'localhost'].includes(url.hostname) ||
              origin === ISOLATED_PROFILE?.cloudOrigin)
          ))
      )
        throw new Error('Use a secure cloud origin URL without a path.');
      return run(async (auth, pointerWritten, held) => {
        const previous = await recoverPointer(undefined, held.hold);
        if (previous && new URL(previous.resource).origin !== origin)
          throw new Error('Sign out of the current CLI account before changing servers.');
        const signedIn = await auth.ensure(origin, { interactive: true, signal });
        const current =
          held.publish() || pointerWritten() || !signedIn
            ? undefined
            : readCliCloudPointer(home, deps.env);
        if (current) atomicWriteFileSync(cliCloudPointerPath(home), JSON.stringify(current));
        await retryPendingRevocations(auth);
        clearCachedBrainNames();
        return signedIn;
      });
    },
    async status() {
      return run(async (auth): Promise<CliSignInStatus> => {
        await retryPendingRevocations(auth);
        const listed = store.list();
        await listed.catch((error: unknown) => {
          if (error instanceof CloudKeyringUnavailableError) throw error;
        });
        const pointer = await recoverPointer(listed);
        if (!pointer) return { status: 'signed-out' };
        const origin = new URL(pointer.resource).origin;
        const status = await auth.accountStatus(origin);
        if (status === 'signed-out') return { status };
        const account = await auth.signedInAccount(origin);
        return { status, email: account.status === 'signed-in' ? account.email : null };
      }, 0);
    },
    async signedInAccount() {
      return run(async (auth): Promise<CliSignedInAccount | undefined> => {
        const pointer = await recoverPointer();
        if (!pointer) return undefined;
        const origin = new URL(pointer.resource).origin;
        return { origin, account: await auth.signedInAccount(origin) };
      }, 0);
    },
    async logout() {
      return run(signOutTerminal);
    },
    async logoutIf(replaced: () => boolean, signal: AbortSignal) {
      return run(
        async (auth): Promise<NativeRevocationOutcome | 'kept'> =>
          replaced() ? signOutTerminal(auth) : 'kept',
        Number.POSITIVE_INFINITY,
        signal,
      );
    },
    async token(resource: string): Promise<AppCloudToken | undefined> {
      return run(async (auth) => {
        const pointer = await recoverPointer();
        if (!pointer) return undefined;
        if (resource !== pointer.resource && resource !== `${new URL(pointer.issuer).origin}/v1`)
          return undefined;
        const origin = new URL(pointer.resource).origin;
        const options = { interactive: false };
        if (!(await auth.ensure(origin, options))) return undefined;
        const token = accountTokenOrThrow(await auth.apiToken(origin, options));
        return token ? { token: token.accessToken, expiresAt: token.expiresAt } : undefined;
      });
    },
    async apiToken(origin: string): Promise<AccountTokenResult> {
      return run(async (auth): Promise<AccountTokenResult> => {
        const pointer = await recoverPointer();
        if (!pointer || new URL(pointer.resource).origin !== origin) return { kind: 'signed-out' };
        const options = { interactive: false };
        if (!(await auth.ensure(origin, options))) return { kind: 'signed-out' };
        return auth.apiToken(origin, options);
      });
    },
    async reject(resource: string, token: string) {
      return withCliAuthLock(home, async () => {
        const pointer = await recoverPointer();
        if (!pointer) return;
        const stored = await store.read(pointer.issuer, pointer.resource);
        if (
          stored?.accessToken?.token === token &&
          (resource === pointer.resource || resource === `${new URL(pointer.issuer).origin}/v1`)
        ) {
          await store.write(pointer.issuer, pointer.resource, { ...stored, accessToken: null });
        }
      });
    },
  };
}
