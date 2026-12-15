import { CLOUD_BRAIN_ROOT_PATTERN } from '../cloud-brain-url.ts';
import { CLOUD_TOKEN_PROVIDER_TIMEOUT_MS } from '../cloud-token-protocol.ts';
import {
  CLI_CLIENT_ID,
  DESKTOP_CLIENT_ID,
  NATIVE_SIGN_IN_RESOURCE_PATH,
} from '../constants/cloud.ts';
import type { FederatedMcpPointer } from '../federated-mcp-pointer.ts';
import { isResourceId } from '../resource-id-format.ts';
import type { AccountToken, AccountTokenResult } from './account-token.ts';
import {
  type CloudCredentialStore,
  CloudKeyringReadError,
  CloudKeyringUnavailableError,
  storageFailureCode,
} from './credential-store.ts';

export type { AccountToken } from './account-token.ts';

import type {
  StoredCloudCredential,
  StoredPendingRevocation,
  StoredSignIn,
} from './credentials.ts';
import { type DiscoveryResult, discoverIssuer, type FetchLike } from './discovery.ts';
import {
  CloudAuthError,
  CloudCredentialPersistenceCorruptError,
  CloudCredentialPersistencePendingError,
  describeCloudError,
} from './errors.ts';
import {
  type LoopbackCallback,
  type LoopbackListenerOptions,
  startLoopbackListener,
} from './loopback.ts';
import { CLOUD_SIGN_IN_SCOPE } from './oauth-client.ts';
import {
  buildAuthorizeUrl,
  CloudIdTokenRefusedError,
  createPkcePair,
  exchangeCode,
  randomUrlSafe,
  refreshTokens,
  revokeRefreshToken,
  type TokenSet,
} from './oauth-flow.ts';

export interface CloudAuthLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  debug(fields: Record<string, unknown>, message: string): void;
}

const RENEW_LEAD_MS = 60_000;
const MIN_RENEW_DELAY_MS = 5_000;
const RETRY_DELAY_MS = 60_000;

export function nativeMcpResource(origin: string): string {
  return `${new URL(origin).origin}${NATIVE_SIGN_IN_RESOURCE_PATH}`;
}
const SIGNED_OUT_CODES: ReadonlySet<string> = new Set(['refresh-token-invalid', 'client-invalid']);

function apiResource(issuer: string): string {
  return `${new URL(issuer).origin}/v1`;
}

export interface NativeAccountAuthDeps {
  readonly logger: CloudAuthLogger;
  readonly store: CloudCredentialStore;
  readonly keyringService: string;
  readonly clientKind?: 'desktop' | 'cli';
  readonly app?: LoopbackListenerOptions['app'];
  readonly openExternal: (url: string) => Promise<void>;
  readonly publishPointer: (pointer: FederatedMcpPointer) => void;
  readonly forgetPointer: (resource: string) => void;
  readonly onAccountEndSaved?: (origin: string) => void;
  readonly readPointer?: () => FederatedMcpPointer | undefined;
  readonly fetchImpl?: FetchLike;
  readonly env?: Record<string, string | undefined>;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly startLoopback?: (options: LoopbackListenerOptions) => Promise<LoopbackCallback>;
  readonly acceptsOrigin: (origin: string) => boolean;
}

export interface AccountAuthOptions {
  readonly interactive: boolean;
  readonly signal?: AbortSignal;
}

export type NativeRevocationOutcome = 'revoked' | 'pending' | 'terminal';

export interface NativeAccountAuth {
  accountTokenResult(
    origin: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<AccountTokenResult>;
  ensure(origin: string, options: AccountAuthOptions): Promise<boolean>;
  accountStatus(origin: string): Promise<'signed-in' | 'signed-out' | 'unknown'>;
  apiToken(origin: string, options: AccountAuthOptions): Promise<AccountTokenResult>;
  rejectToken(origin: string, rejectedAccessToken: string): void;
  signOut(origin: string): Promise<NativeRevocationOutcome>;
  resumePendingRevocations(): Promise<void>;
  close(): Promise<void>;
}

export type SignedInAccount =
  | { readonly status: 'signed-out' }
  | {
      readonly status: 'signed-in';
      readonly accountId: string;
      readonly email: string | null;
      readonly saved: boolean;
    }
  | { readonly status: 'unreadable' };

export interface NativeAccountHolder extends NativeAccountAuth {
  signedInAccount(origin: string): Promise<SignedInAccount>;
  onSignedInAccountChange(
    listener: (origin: string, account: SignedInAccount | null) => void,
  ): () => void;
  endRefusedSession(origin: string, refusedAccessToken: string): Promise<void>;
}

interface SignInClient {
  readonly discovery: DiscoveryResult;
  readonly clientId: string;
}

interface Session extends SignInClient {
  readonly refreshToken: string | null;
  readonly accountId: string;
  readonly accountEmail: string | null;
}

type SavedSignIn = StoredSignIn | 'none' | 'unreadable';

function isSignIn(record: StoredCloudCredential | null): record is StoredSignIn {
  return record !== null && record.pendingRevocation === undefined;
}

interface Waiter {
  readonly interactive: boolean;
  readonly resolve: (value: boolean) => void;
  readonly reject: (error: unknown) => void;
}

interface Attempt {
  readonly generation: number;
  readonly waiters: Set<Waiter>;
  phase: 'silent' | 'interactive';
  loopback: LoopbackCallback | null;
  authorizeUrl: string | null;
}

interface AccountEntry {
  readonly resource: string;
  generation: number;
  discovery: DiscoveryResult | null;
  session: Session | null;
  cleanupSession: Session | null;
  endingIssuer: string | null;
  pendingPersistence: StoredCloudCredential | null;
  persistenceAttempts: number;
  persistenceFailureCode: string;
  token: AccountToken | null;
  attempt: Attempt | null;
  timer: unknown;
  storage: Promise<void>;
  work: Promise<void>;
  signIns: number;
  announced: string | undefined;
  announcing: Promise<void>;
}

function pendingRevocationRecord({
  clientId,
  refreshToken,
  endpoint,
}: {
  clientId: string | null;
  refreshToken: string | null;
  endpoint: string | null;
}): StoredPendingRevocation {
  return {
    clientId,
    refreshToken,
    session: null,
    accessToken: null,
    pendingRevocation: { endpoint },
  };
}

const LEGACY_NATIVE_PROJECT_PATH = new RegExp(`^/${CLOUD_BRAIN_ROOT_PATTERN}/([^/]+)$`);
// oxlint-disable-next-line ok/no-raw-uuid-validator -- an earlier app stored these credentials under a brain's UUID, and retiring them has to recognise it
const LEGACY_NATIVE_BRAIN_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isLegacyNativeProjectPath(pathname: string): boolean {
  const brainId = LEGACY_NATIVE_PROJECT_PATH.exec(pathname)?.[1];
  return (
    brainId !== undefined &&
    (isResourceId('brain', brainId) || LEGACY_NATIVE_BRAIN_UUID.test(brainId))
  );
}

function isLegacyNativeResource(resource: URL): boolean {
  return (
    !resource.search &&
    !resource.hash &&
    !resource.username &&
    !resource.password &&
    (resource.pathname === '/mcp' || isLegacyNativeProjectPath(resource.pathname))
  );
}

function readShowsNoSignIn(error: unknown): boolean {
  if (
    error instanceof CloudCredentialPersistencePendingError ||
    error instanceof CloudCredentialPersistenceCorruptError
  )
    return true;
  return (
    (error instanceof CloudKeyringUnavailableError || error instanceof CloudKeyringReadError) &&
    !error.credentialExpected
  );
}

export function createNativeAccountAuth(deps: NativeAccountAuthDeps): NativeAccountHolder {
  const now = deps.now ?? Date.now;
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number) => {
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      return handle;
    });
  const clearTimer =
    deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const startLoopback = deps.startLoopback ?? startLoopbackListener;
  const entries = new Map<string, AccountEntry>();
  let closed = false;
  let closing: Promise<void> | undefined;
  let recovery: Promise<void> | undefined;
  let recoveryTimer: unknown;
  const revocationWarnings = new Map<string, string>();
  const legacyRevocations = new Map<string, Promise<NativeRevocationOutcome>>();
  const accountListeners = new Set<(origin: string, account: SignedInAccount | null) => void>();

  function entryFor(origin: string): AccountEntry {
    const resource = nativeMcpResource(origin);
    let entry = entries.get(resource);
    if (!entry) {
      entry = {
        resource,
        generation: 0,
        discovery: null,
        session: null,
        cleanupSession: null,
        endingIssuer: null,
        pendingPersistence: null,
        persistenceAttempts: 0,
        persistenceFailureCode: 'credential-write-pending',
        token: null,
        attempt: null,
        timer: undefined,
        storage: Promise.resolve(),
        work: Promise.resolve(),
        signIns: 0,
        announced: undefined,
        announcing: Promise.resolve(),
      };
      entries.set(resource, entry);
    }
    return entry;
  }

  function cancelled(): CloudAuthError {
    return new CloudAuthError('sign-in-cancelled', 'This sign-in was superseded.');
  }

  function isCurrent(entry: AccountEntry, attempt: Attempt): boolean {
    return !closed && entry.generation === attempt.generation;
  }

  function assertCurrent(entry: AccountEntry, attempt: Attempt): void {
    if (!isCurrent(entry, attempt)) throw cancelled();
  }

  function clearRenewal(entry: AccountEntry): void {
    if (entry.timer !== undefined) clearTimer(entry.timer);
    entry.timer = undefined;
  }

  function invalidate(entry: AccountEntry): void {
    entry.generation += 1;
    clearRenewal(entry);
    const attempt = entry.attempt;
    entry.attempt = null;
    attempt?.loopback?.close();
    for (const waiter of attempt?.waiters ?? []) waiter.reject(cancelled());
  }

  function serializeStorage<T>(entry: AccountEntry, operation: () => Promise<T>): Promise<T> {
    const next = entry.storage.then(operation);
    entry.storage = next.then(
      () => {},
      () => {},
    );
    void entry.storage.then(() => announceAccount(entry));
    return next;
  }

  function accountSignature(entry: AccountEntry, account: SignedInAccount): string {
    if (account.status === 'signed-in') return `signed-in:${account.saved}:${entry.signIns}`;
    return account.status;
  }

  function announceAccount(entry: AccountEntry): void {
    if (closed || accountListeners.size === 0) return;
    entry.announcing = entry.announcing.then(async () => {
      const account = await signedInAccountOf(entry).catch((err: unknown) => {
        deps.logger.warn(
          {
            resource: entry.resource,
            authCode: err instanceof CloudAuthError ? err.code : null,
            failureCode: err instanceof CloudAuthError ? null : storageFailureCode(err),
          },
          'cloud.front-door.account-read-failed',
        );
        return null;
      });
      const signature = account === null ? 'unanswered' : accountSignature(entry, account);
      if (closed || signature === entry.announced) return;
      entry.announced = signature;
      const origin = new URL(entry.resource).origin;
      for (const listener of accountListeners) listener(origin, account);
    });
  }

  function revocationOutcome(
    resource: string,
    issuer: string,
    result: Awaited<ReturnType<typeof revokeRefreshToken>>,
  ): NativeRevocationOutcome {
    const key = `${issuer}|${resource}`;
    if (result.revoked) {
      revocationWarnings.delete(key);
      return 'revoked';
    }
    const legacy = isLegacyNativeResource(new URL(resource));
    if (!result.retryable || revocationWarnings.get(key) !== result.reason) {
      deps.logger.warn(
        {
          resource,
          issuer,
          reason: result.reason,
          retryable: result.retryable,
          serverRevocationConfirmed: false,
        },
        legacy
          ? result.retryable
            ? 'cloud.legacy-credential.revocation-pending'
            : 'cloud.legacy-credential.owner-retirement-required'
          : result.retryable
            ? 'cloud.front-door.revocation-pending'
            : 'cloud.front-door.revocation-terminal',
      );
    }
    if (result.retryable) revocationWarnings.set(key, result.reason);
    else revocationWarnings.delete(key);
    return result.retryable ? 'pending' : 'terminal';
  }

  function accountEndSaved(entry: AccountEntry, issuer: string): void {
    if (entry.endingIssuer !== issuer) return;
    entry.endingIssuer = null;
    deps.onAccountEndSaved?.(new URL(entry.resource).origin);
  }

  async function savePendingRevocation(
    entry: AccountEntry,
    issuer: string,
    record: StoredPendingRevocation,
  ): Promise<void> {
    const result = await deps.store.write(issuer, entry.resource, record, { durable: true });
    if (result === 'durable') accountEndSaved(entry, issuer);
  }

  async function recoverUnstoredSession(entry: AccountEntry): Promise<void> {
    const session = entry.cleanupSession;
    if (!session) return;
    const { issuer, metadata } = session.discovery;
    let persisted = false;
    try {
      await savePendingRevocation(
        entry,
        issuer,
        pendingRevocationRecord({
          clientId: session.clientId,
          refreshToken: session.refreshToken,
          endpoint: metadata.revocationEndpoint,
        }),
      );
      persisted = true;
    } catch {}
    const revocation = session.refreshToken
      ? await revokeRefreshToken({
          revocationEndpoint: metadata.revocationEndpoint,
          clientId: session.clientId,
          refreshToken: session.refreshToken,
          fetchImpl,
        })
      : { revoked: true as const };
    const outcome = revocationOutcome(entry.resource, issuer, revocation);
    if (outcome !== 'pending') {
      entry.cleanupSession = null;
      await deps.store.clear(issuer, entry.resource);
      accountEndSaved(entry, issuer);
      return;
    }
    if (persisted) {
      entry.cleanupSession = null;
      scheduleRevocation();
      return;
    }
    throw new Error(
      'Credential persistence and server revocation both failed. The sign-in could not be safely saved or ended; retry sign-out before closing.',
    );
  }

  function redeem<T extends TokenSet>(
    entry: AccountEntry,
    attempt: Attempt,
    kind: 'sign-in' | 'renewal',
    request: () => Promise<T>,
    successor: (tokens: T) => Session,
  ): Promise<void> {
    return serializeStorage(entry, async () => {
      assertCurrent(entry, attempt);
      const tokens = await request().catch((error: unknown) => {
        if (error instanceof CloudIdTokenRefusedError)
          deps.logger.warn(
            { resource: entry.resource, kind, refusal: error.refusal },
            'cloud.front-door.id-token-refused',
          );
        throw error;
      });
      if (!tokens.accessToken || !Number.isFinite(tokens.expiresAt))
        throw new CloudAuthError('sign-in-failed', 'The account token response is invalid.');
      const session = successor(tokens);
      const { issuer } = session.discovery;
      if (!isCurrent(entry, attempt) && attempt.phase === 'interactive') {
        entry.cleanupSession = session;
        await recoverUnstoredSession(entry);
        throw cancelled();
      }
      entry.session = session;
      if (kind === 'sign-in') entry.signIns += 1;
      entry.token = null;
      const record: StoredSignIn = {
        clientId: session.clientId,
        refreshToken: session.refreshToken,
        session: null,
        accessToken: { token: tokens.accessToken, expiresAt: tokens.expiresAt },
        accountId: session.accountId,
        accountEmail: session.accountEmail,
      };
      if (deps.clientKind === 'desktop') entry.pendingPersistence = record;
      try {
        const result = await deps.store.write(issuer, entry.resource, record, {
          durable: deps.clientKind === 'cli',
        });
        if (typeof result === 'string') entry.pendingPersistence = null;
        else entry.persistenceFailureCode = result.storageCode;
      } catch (error) {
        if (!isCurrent(entry, attempt) && attempt.phase === 'interactive') {
          entry.pendingPersistence = null;
          entry.session = null;
          entry.cleanupSession = session;
          await recoverUnstoredSession(entry);
          throw cancelled();
        }
        if (deps.clientKind === 'desktop') {
          schedulePersistence(entry, storageFailureCode(error));
          throw new CloudAuthError(
            'token-refresh-failed',
            'The newest sign-in is waiting for secure storage.',
          );
        }
        entry.session = null;
        entry.cleanupSession = session;
        clearRenewal(entry);
        deps.forgetPointer(entry.resource);
        await recoverUnstoredSession(entry);
        throw error;
      }
      if (!isCurrent(entry, attempt) && attempt.phase === 'interactive') {
        entry.pendingPersistence = null;
        entry.session = null;
        entry.cleanupSession = session;
        await recoverUnstoredSession(entry);
      }
      assertCurrent(entry, attempt);
      entry.token = {
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt,
        clientId: session.clientId,
        issuer,
        accountId: session.accountId,
      };
      deps.publishPointer({
        resource: entry.resource,
        issuer,
        keyringService: deps.keyringService,
      });
      if (entry.pendingPersistence) schedulePersistence(entry, entry.persistenceFailureCode);
      else schedule(entry, tokens.expiresAt);
    });
  }

  function schedulePersistence(entry: AccountEntry, storageCode: string): void {
    entry.persistenceFailureCode = storageCode;
    entry.persistenceAttempts += 1;
    if (closed) return;
    deps.logger.warn(
      {
        state: 'pending',
        clientKind: deps.clientKind,
        resource: entry.resource,
        attempts: entry.persistenceAttempts,
        storageCode,
      },
      'cloud.auth.persistence-pending',
    );
    const delay = Math.min(
      RETRY_DELAY_MS,
      MIN_RENEW_DELAY_MS * 2 ** Math.min(entry.persistenceAttempts - 1, 4),
    );
    clearRenewal(entry);
    const generation = entry.generation;
    entry.timer = setTimer(() => {
      entry.timer = undefined;
      void serializeStorage(entry, async () => {
        if (closed || entry.generation !== generation || !entry.pendingPersistence) return;
        await persistPending(entry);
        if (!closed && entry.generation === generation && entry.token)
          schedule(entry, entry.token.expiresAt);
      }).catch((error: unknown) => {
        deps.logger.warn(
          {
            resource: entry.resource,
            attempts: entry.persistenceAttempts,
            storageCode: entry.persistenceFailureCode,
            authCode: describeCloudError(error).code,
          },
          'cloud.auth.persistence-retry-failed',
        );
      });
    }, delay);
  }

  async function persistPending(entry: AccountEntry): Promise<void> {
    const record = entry.pendingPersistence;
    const session = entry.session;
    if (!record || !session) return;
    const generation = entry.generation;
    let durable = false;
    let code = 'credential-write-pending';
    try {
      const result = await deps.store.write(session.discovery.issuer, entry.resource, record);
      durable = result === 'durable';
      if (typeof result !== 'string') code = result.storageCode;
    } catch (error) {
      code = storageFailureCode(error);
    }
    if (!durable) {
      schedulePersistence(entry, code);
      throw new CloudAuthError(
        'token-refresh-failed',
        'The newest sign-in is waiting for secure storage.',
      );
    }
    entry.pendingPersistence = null;
    entry.persistenceAttempts = 0;
    if (!closed && entry.generation === generation && !entry.token && record.accessToken) {
      entry.token = {
        accessToken: record.accessToken.token,
        expiresAt: record.accessToken.expiresAt,
        clientId: session.clientId,
        issuer: session.discovery.issuer,
        accountId: session.accountId,
      };
      deps.publishPointer({
        resource: entry.resource,
        issuer: session.discovery.issuer,
        keyringService: deps.keyringService,
      });
    }
    deps.logger.info(
      { state: 'durable', clientKind: deps.clientKind, resource: entry.resource },
      'cloud.auth.persistence-durable',
    );
  }

  async function forgetRefused(
    entry: AccountEntry,
    attempt: Attempt,
    session: Session,
    code: string,
  ): Promise<void> {
    assertCurrent(entry, attempt);
    clearRenewal(entry);
    entry.token = null;
    entry.session = null;
    entry.pendingPersistence = null;
    entry.persistenceAttempts = 0;
    deps.forgetPointer(entry.resource);
    await serializeStorage(entry, async () => {
      assertCurrent(entry, attempt);
      entry.endingIssuer = session.discovery.issuer;
      if (code === 'refresh-token-invalid' && session.refreshToken) {
        await savePendingRevocation(
          entry,
          session.discovery.issuer,
          pendingRevocationRecord({
            clientId: session.clientId,
            refreshToken: session.refreshToken,
            endpoint: session.discovery.metadata.revocationEndpoint,
          }),
        );
      } else {
        await deps.store.clear(session.discovery.issuer, entry.resource);
        accountEndSaved(entry, session.discovery.issuer);
      }
    });
    if (
      code === 'refresh-token-invalid' &&
      session.refreshToken &&
      (await finishRevocation(
        entry,
        session.discovery.issuer,
        session.discovery.metadata.revocationEndpoint,
      )) === 'pending'
    ) {
      throw new CloudAuthError(
        'cloud-unreachable',
        'The previous authorization could not yet be revoked.',
      );
    }
    assertCurrent(entry, attempt);
    deps.logger.warn({ resource: entry.resource, code }, 'cloud.front-door.signed-out');
  }

  function schedule(entry: AccountEntry, expiresAt: number): void {
    clearRenewal(entry);
    const generation = entry.generation;
    const delay = Math.max(MIN_RENEW_DELAY_MS, expiresAt - RENEW_LEAD_MS - now());
    entry.timer = setTimer(() => {
      if (closed || entry.generation !== generation) return;
      entry.timer = undefined;
      void ensureEntry(entry, { interactive: false }).then(
        (renewed) => {
          if (renewed || closed || entry.generation !== generation) return;
          if (entry.session?.refreshToken) {
            schedule(entry, now() + RETRY_DELAY_MS + RENEW_LEAD_MS);
          } else if (entry.session) {
            deps.logger.warn(
              { resource: entry.resource, reason: 'refresh-token-missing' },
              'cloud.front-door.renew-failed',
            );
          }
        },
        (err: unknown) => {
          if (closed || entry.generation !== generation) return;
          deps.logger.warn(
            { resource: entry.resource, code: describeCloudError(err).code },
            'cloud.front-door.renew-failed',
          );
          if (entry.session?.refreshToken) schedule(entry, now() + RETRY_DELAY_MS + RENEW_LEAD_MS);
        },
      );
    }, delay);
  }

  async function browserSignIn(
    entry: AccountEntry,
    attempt: Attempt,
    client: SignInClient,
  ): Promise<void> {
    const { discovery } = client;
    const state = randomUrlSafe(24);
    const nonce = randomUrlSafe(16);
    const pkce = createPkcePair();
    const loopback = await startLoopback({
      state,
      app: deps.app,
      issuer: discovery.metadata.declaredIssuer,
      issParameterSupported: discovery.metadata.authorizationResponseIssParameterSupported,
    });
    attempt.loopback = loopback;
    try {
      assertCurrent(entry, attempt);
      const authorizeUrl = buildAuthorizeUrl({
        authorizationEndpoint: discovery.metadata.authorizationEndpoint,
        clientId: client.clientId,
        redirectUri: loopback.redirectUri,
        state,
        nonce,
        codeChallenge: pkce.challenge,
        resource: apiResource(discovery.issuer),
        scope: CLOUD_SIGN_IN_SCOPE,
      });
      attempt.authorizeUrl = authorizeUrl;
      const opened = deps.openExternal(authorizeUrl);
      const callback = loopback.waitForCode();
      const code = await Promise.race([callback, opened.then(() => callback)]);
      assertCurrent(entry, attempt);
      await redeem(
        entry,
        attempt,
        'sign-in',
        () =>
          exchangeCode({
            tokenEndpoint: discovery.metadata.tokenEndpoint,
            issuer: discovery.metadata.declaredIssuer,
            clientId: client.clientId,
            code,
            codeVerifier: pkce.verifier,
            nonce,
            redirectUri: loopback.redirectUri,
            resource: apiResource(discovery.issuer),
            fetchImpl,
            now,
          }),
        (tokens) => ({
          discovery,
          clientId: client.clientId,
          refreshToken: tokens.refreshToken,
          accountId: tokens.account.accountId,
          accountEmail: tokens.account.accountEmail,
        }),
      );
    } finally {
      loopback.close();
      attempt.loopback = null;
      attempt.authorizeUrl = null;
    }
  }

  function reopenSignInPage(authorizeUrl: string): void {
    void deps.openExternal(authorizeUrl).catch((error: unknown) => {
      deps.logger.warn({ err: error }, 'cloud.front-door.sign-in-reopen-failed');
    });
  }

  function scheduleRevocation(): void {
    if (closed || recoveryTimer !== undefined) return;
    recoveryTimer = setTimer(() => {
      recoveryTimer = undefined;
      void resumePendingRevocations().catch((error: unknown) => {
        deps.logger.warn(
          { code: describeCloudError(error).code },
          'cloud.front-door.revoke-pending',
        );
      });
    }, RETRY_DELAY_MS);
  }

  function resumePendingRevocations(): Promise<void> {
    if (closed) return Promise.resolve();
    if (recovery) return recovery;
    if (recoveryTimer !== undefined) {
      clearTimer(recoveryTimer);
      recoveryTimer = undefined;
    }
    recovery = (async () => {
      const records = await deps.store.list();
      const results = await Promise.allSettled(
        records.map(async ({ issuer, projectUrl: brainUrl }) => {
          if (closed) return;
          const resource = new URL(brainUrl);
          if (
            resource.href !== `${resource.origin}${NATIVE_SIGN_IN_RESOURCE_PATH}` &&
            !isLegacyNativeResource(resource)
          )
            return;
          const entry = entryFor(resource.origin);
          const pending = await serializeStorage(entry, () => deps.store.read(issuer, brainUrl));
          if (closed || !pending?.pendingRevocation) return;
          await finishRevocation(entry, issuer, pending.pendingRevocation.endpoint, brainUrl);
        }),
      );
      const failures = results.filter((result) => result.status === 'rejected');
      if (failures.length)
        throw new AggregateError(
          failures.map((failure) => failure.reason),
          'Pending sign-out recovery failed',
        );
    })()
      .catch((error: unknown) => {
        scheduleRevocation();
        throw error;
      })
      .finally(() => {
        recovery = undefined;
      });
    return recovery;
  }

  async function finishRevocation(
    entry: AccountEntry,
    issuer: string,
    endpoint: string | null,
    resource = entry.resource,
  ): Promise<NativeRevocationOutcome> {
    const revoke = async (): Promise<NativeRevocationOutcome> => {
      const stored = await deps.store.read(issuer, resource);
      if (!stored?.pendingRevocation) return 'revoked';
      if (!endpoint && !stored.pendingRevocation.endpoint) {
        try {
          const discovery = await discoverEntryIssuer(entry);
          if (discovery.issuer !== issuer || !discovery.issuerTrusted) return 'pending';
          entry.discovery = discovery;
          endpoint = discovery.metadata.revocationEndpoint;
        } catch {
          return 'pending';
        }
      }
      const result = stored.refreshToken
        ? await revokeRefreshToken({
            revocationEndpoint: endpoint ?? stored.pendingRevocation.endpoint,
            clientId: stored.clientId,
            refreshToken: stored.refreshToken,
            fetchImpl,
          })
        : { revoked: true as const };
      const outcome = revocationOutcome(resource, issuer, result);
      if (outcome !== 'pending') {
        await deps.store.clear(issuer, resource);
        if (!isLegacy) accountEndSaved(entry, issuer);
      }
      return outcome;
    };
    const key = `${issuer}|${resource}`;
    const isLegacy = resource !== entry.resource;
    if (isLegacy) {
      const existing = legacyRevocations.get(key);
      if (existing) return existing;
    }
    const work = (isLegacy ? revoke() : serializeStorage(entry, revoke)).then(
      (outcome) => {
        if (outcome === 'pending') scheduleRevocation();
        return outcome;
      },
      (error: unknown) => {
        scheduleRevocation();
        throw error;
      },
    );
    if (!isLegacy) return work;
    const pending = work.finally(() => legacyRevocations.delete(key));
    legacyRevocations.set(key, pending);
    return pending;
  }

  function endSession(
    entry: AccountEntry,
  ): Promise<{ readonly issuer: string; readonly endpoint: string | null } | null> {
    invalidate(entry);
    entry.token = null;
    deps.forgetPointer(entry.resource);
    return serializeStorage(entry, async () => {
      entry.pendingPersistence = null;
      entry.persistenceAttempts = 0;
      if (entry.session) entry.endingIssuer = entry.session.discovery.issuer;
      const session = entry.cleanupSession ?? entry.session;
      entry.cleanupSession = session;
      entry.session = null;
      const discovery = entry.discovery;
      const issuer =
        discovery?.issuer ??
        (await deps.store.list()).find((key) => key.projectUrl === entry.resource)?.issuer;
      if (!issuer) return null;
      const stored = await deps.store.read(issuer, entry.resource, { forRevocation: true });
      if (isSignIn(stored)) entry.endingIssuer = issuer;
      const refreshToken = session?.refreshToken ?? stored?.refreshToken ?? null;
      const clientId = session?.clientId ?? stored?.clientId ?? null;
      if (!refreshToken) {
        await deps.store.clear(issuer, entry.resource);
        accountEndSaved(entry, issuer);
        entry.session = null;
        entry.cleanupSession = null;
        return null;
      }
      const endpoint =
        discovery?.metadata.revocationEndpoint ?? stored?.pendingRevocation?.endpoint ?? null;
      await savePendingRevocation(
        entry,
        issuer,
        pendingRevocationRecord({ clientId, refreshToken, endpoint }),
      );
      entry.session = null;
      entry.cleanupSession = null;
      return { issuer, endpoint };
    });
  }

  async function savedIssuer(entry: AccountEntry): Promise<string | undefined> {
    if (entry.discovery) return entry.discovery.issuer;
    const pointer = deps.readPointer?.();
    if (pointer?.resource === entry.resource) return pointer.issuer;
    return (await deps.store.list()).find((key) => key.projectUrl === entry.resource)?.issuer;
  }

  async function savedSignIn(entry: AccountEntry): Promise<SavedSignIn> {
    try {
      const issuer = await savedIssuer(entry);
      const stored = issuer ? await deps.store.read(issuer, entry.resource) : null;
      return isSignIn(stored) && stored.refreshToken ? stored : 'none';
    } catch (err) {
      const keyring =
        err instanceof CloudKeyringUnavailableError || err instanceof CloudKeyringReadError;
      const pending = err instanceof CloudCredentialPersistencePendingError;
      const corrupt = err instanceof CloudCredentialPersistenceCorruptError;
      if (!keyring && !pending && !corrupt) throw err;
      deps.logger.warn(
        {
          resource: entry.resource,
          storageCode: corrupt
            ? 'journal-corrupt'
            : pending
              ? 'credential-write-pending'
              : storageFailureCode(err),
          signInSaved: keyring && err.credentialExpected,
        },
        'cloud.front-door.status-store-unreadable',
      );
      return keyring && err.credentialExpected ? 'unreadable' : 'none';
    }
  }

  async function savedSignInStatus(entry: AccountEntry): Promise<'unknown' | 'signed-out'> {
    try {
      return (await savedSignIn(entry)) === 'none' ? 'signed-out' : 'unknown';
    } catch (err) {
      deps.logger.warn(
        { resource: entry.resource, code: describeCloudError(err).code },
        'cloud.front-door.status-store-unreadable',
      );
      return 'unknown';
    }
  }

  async function signedInAccountOf(entry: AccountEntry): Promise<SignedInAccount> {
    const held = entry.session ?? (await savedSignIn(entry));
    if (held === 'none') return { status: 'signed-out' };
    if (held === 'unreadable') return { status: 'unreadable' };
    return {
      status: 'signed-in',
      accountId: held.accountId,
      email: held.accountEmail,
      saved: (await deps.store.backend()) === 'keyring',
    };
  }

  async function retireLegacyCredentials(
    entry: AccountEntry,
    attempt: Attempt,
    discovery: DiscoveryResult,
    retryRevocation: boolean,
  ): Promise<boolean> {
    const origin = new URL(entry.resource).origin;
    let pending = false;
    let keys: Awaited<ReturnType<CloudCredentialStore['list']>>;
    try {
      keys = await deps.store.list();
    } catch (error) {
      if (!(error instanceof CloudKeyringUnavailableError) || deps.clientKind !== 'desktop')
        throw error;
      return false;
    }
    for (const key of keys) {
      assertCurrent(entry, attempt);
      if (key.issuer !== discovery.issuer) continue;
      const resource = new URL(key.projectUrl);
      if (resource.origin !== origin || !isLegacyNativeResource(resource)) continue;
      const hasPending = await serializeStorage(entry, async () => {
        assertCurrent(entry, attempt);
        const stored = await deps.store.read(key.issuer, key.projectUrl);
        return Boolean(stored?.refreshToken && stored.pendingRevocation);
      });
      if (!hasPending) continue;
      if (!retryRevocation) {
        pending = true;
        scheduleRevocation();
        continue;
      }
      if (
        (await finishRevocation(
          entry,
          key.issuer,
          discovery.metadata.revocationEndpoint,
          key.projectUrl,
        )) === 'pending'
      )
        pending = true;
    }
    assertCurrent(entry, attempt);
    return pending;
  }

  function discoverEntryIssuer(entry: AccountEntry): Promise<DiscoveryResult> {
    return discoverIssuer(`${new URL(entry.resource).origin}/mcp`, { env, fetchImpl });
  }

  async function rediscoverAfterRefusal(
    entry: AccountEntry,
    attempt: Attempt,
    refusedIssuer: string,
  ): Promise<DiscoveryResult> {
    let current: DiscoveryResult;
    try {
      current = await discoverEntryIssuer(entry);
    } catch (error) {
      assertCurrent(entry, attempt);
      deps.logger.warn(
        { resource: entry.resource, issuer: refusedIssuer, code: describeCloudError(error).code },
        'cloud.front-door.rediscovery-failed',
      );
      throw error;
    }
    assertCurrent(entry, attempt);
    return current;
  }

  async function run(
    entry: AccountEntry,
    attempt: Attempt,
    rediscovered = false,
  ): Promise<boolean> {
    await entry.storage;
    assertCurrent(entry, attempt);
    if (entry.pendingPersistence) {
      await serializeStorage(entry, () => persistPending(entry));
      assertCurrent(entry, attempt);
    }
    if (entry.cleanupSession) {
      await serializeStorage(entry, () => recoverUnstoredSession(entry));
      assertCurrent(entry, attempt);
    }
    const cachedDiscovery = entry.discovery?.issuerTrusted ? entry.discovery : null;
    const discovery = cachedDiscovery ?? (await discoverEntryIssuer(entry));
    assertCurrent(entry, attempt);
    entry.discovery = discovery;
    if (!discovery.issuerTrusted) {
      deps.logger.warn(
        { resource: entry.resource, issuer: discovery.issuer },
        'cloud.front-door.issuer-untrusted',
      );
      return false;
    }
    const forgetEndedSignIn = () => {
      if (!entry.session && deps.readPointer?.()?.resource === entry.resource)
        deps.forgetPointer(entry.resource);
    };
    let stored: StoredCloudCredential | null;
    let storeRead = true;
    try {
      stored = await deps.store.read(discovery.issuer, entry.resource);
    } catch (error) {
      storeRead = false;
      if (
        readShowsNoSignIn(error) &&
        !(error instanceof CloudCredentialPersistencePendingError) &&
        !(error instanceof CloudCredentialPersistenceCorruptError)
      ) {
        assertCurrent(entry, attempt);
        forgetEndedSignIn();
      }
      if (
        error instanceof CloudKeyringUnavailableError &&
        deps.clientKind === 'desktop' &&
        (!error.credentialExpected || [...attempt.waiters].some((waiter) => waiter.interactive))
      ) {
        stored = null;
      } else if (
        error instanceof CloudCredentialPersistencePendingError ||
        error instanceof CloudCredentialPersistenceCorruptError
      ) {
        deps.logger.warn(
          {
            resource: entry.resource,
            storageCode:
              error instanceof CloudCredentialPersistenceCorruptError
                ? 'journal-corrupt'
                : 'credential-write-pending',
            authCode: 'sign-in-required',
          },
          'cloud.auth.persistence-restart-required',
        );
        if (entry.session && ![...attempt.waiters].some((waiter) => waiter.interactive))
          throw new CloudAuthError('sign-in-required', 'Sign in to your account to continue.');
        assertCurrent(entry, attempt);
        stored = await serializeStorage(entry, async () => {
          let refused: StoredCloudCredential | null = null;
          try {
            refused = await deps.store.read(discovery.issuer, entry.resource, {
              forRevocation: true,
            });
          } catch (readError) {
            if (
              deps.clientKind !== 'desktop' ||
              !(
                readError instanceof CloudKeyringUnavailableError ||
                readError instanceof CloudKeyringReadError
              )
            )
              throw readError;
          }
          assertCurrent(entry, attempt);
          forgetEndedSignIn();
          if (!refused) return null;
          const pending = pendingRevocationRecord({
            clientId: refused.clientId,
            refreshToken: refused.refreshToken,
            endpoint: refused.pendingRevocation?.endpoint ?? discovery.metadata.revocationEndpoint,
          });
          if (isSignIn(refused)) entry.endingIssuer = discovery.issuer;
          await savePendingRevocation(entry, discovery.issuer, pending);
          return pending;
        });
        if (![...attempt.waiters].some((waiter) => waiter.interactive)) {
          if (stored)
            await finishRevocation(entry, discovery.issuer, discovery.metadata.revocationEndpoint);
          throw new CloudAuthError('sign-in-required', 'Sign in to your account to continue.');
        }
      } else throw error;
    }
    assertCurrent(entry, attempt);
    await retireLegacyCredentials(entry, attempt, discovery, false);
    if (stored?.pendingRevocation) {
      if (
        (await finishRevocation(entry, discovery.issuer, discovery.metadata.revocationEndpoint)) ===
        'pending'
      )
        throw new CloudAuthError(
          'cloud-unreachable',
          'Sign-out revocation is still awaiting the server.',
        );
      assertCurrent(entry, attempt);
      stored = null;
    }
    const saved = isSignIn(stored) ? stored : null;
    const session: Session | null =
      entry.session ??
      (saved && saved.clientId !== null
        ? {
            discovery,
            clientId: saved.clientId,
            refreshToken: saved.refreshToken,
            accountId: saved.accountId,
            accountEmail: saved.accountEmail,
          }
        : null);
    assertCurrent(entry, attempt);
    const refreshToken = session?.refreshToken;
    if (storeRead && !saved?.refreshToken) forgetEndedSignIn();
    if (session && refreshToken) {
      try {
        await redeem(
          entry,
          attempt,
          'renewal',
          () =>
            refreshTokens({
              tokenEndpoint: discovery.metadata.tokenEndpoint,
              issuer: discovery.metadata.declaredIssuer,
              clientId: session.clientId,
              accountId: session.accountId,
              refreshToken,
              resource: apiResource(discovery.issuer),
              fetchImpl,
              now,
            }),
          (tokens) => ({
            ...session,
            refreshToken: tokens.refreshToken ?? refreshToken,
            accountEmail: tokens.account?.accountEmail ?? session.accountEmail,
          }),
        );
        return true;
      } catch (err) {
        assertCurrent(entry, attempt);
        const { code } = describeCloudError(err);
        deps.logger.warn(
          { resource: entry.resource, code },
          'cloud.front-door.stored-refresh-failed',
        );
        if (!SIGNED_OUT_CODES.has(code)) throw err;
        const rediscover = cachedDiscovery !== null && !rediscovered;
        if (rediscover) entry.discovery = null;
        let revocationPending: unknown;
        try {
          await forgetRefused(entry, attempt, session, code);
        } catch (error) {
          if (!rediscover || describeCloudError(error).code !== 'cloud-unreachable') throw error;
          revocationPending = error;
        }
        if (rediscover) {
          const refusedIssuer = session.discovery.issuer;
          const current = await rediscoverAfterRefusal(entry, attempt, refusedIssuer);
          entry.discovery = current;
          if (!current.issuerTrusted) {
            deps.logger.warn(
              { resource: entry.resource, issuer: current.issuer },
              'cloud.front-door.issuer-untrusted',
            );
            return false;
          }
          if (current.issuer !== refusedIssuer) {
            deps.logger.info(
              { resource: entry.resource, from: refusedIssuer, to: current.issuer },
              'cloud.front-door.issuer-moved',
            );
            return run(entry, attempt, true);
          }
        }
        if (revocationPending !== undefined) throw revocationPending;
      }
    }
    if (![...attempt.waiters].some((waiter) => waiter.interactive)) return false;
    attempt.phase = 'interactive';
    for (const waiter of attempt.waiters) {
      if (!waiter.interactive) waiter.resolve(false);
    }
    const client: SignInClient = {
      discovery,
      clientId: deps.clientKind === 'cli' ? CLI_CLIENT_ID : DESKTOP_CLIENT_ID,
    };
    assertCurrent(entry, attempt);
    if (await retireLegacyCredentials(entry, attempt, discovery, true))
      throw new CloudAuthError(
        'cloud-unreachable',
        'Previous sign-in revocation is temporarily unavailable. Retry signing in shortly.',
      );
    assertCurrent(entry, attempt);
    await browserSignIn(entry, attempt, client);
    assertCurrent(entry, attempt);
    deps.logger.info({ resource: entry.resource }, 'cloud.front-door.signed-in');
    return true;
  }

  function ensureEntry(entry: AccountEntry, options: AccountAuthOptions): Promise<boolean> {
    if (closed || options.signal?.aborted) return Promise.reject(cancelled());
    if (!deps.acceptsOrigin(new URL(entry.resource).origin)) {
      deps.logger.warn({ resource: entry.resource }, 'cloud.front-door.origin-refused');
      return Promise.resolve(false);
    }
    if (entry.attempt?.phase === 'interactive' && !options.interactive)
      return Promise.resolve(false);
    let attempt = entry.attempt;
    const start = !attempt;
    if (!attempt) {
      attempt = {
        generation: entry.generation,
        waiters: new Set(),
        phase: 'silent',
        loopback: null,
        authorizeUrl: null,
      };
      entry.attempt = attempt;
    } else if (options.interactive && attempt.authorizeUrl !== null) {
      reopenSignInPage(attempt.authorizeUrl);
    }
    const active = attempt;
    const promise = new Promise<boolean>((resolve, reject) => {
      const finish = () => {
        active.waiters.delete(waiter);
        options.signal?.removeEventListener('abort', abort);
      };
      const waiter: Waiter = {
        interactive: options.interactive,
        resolve: (result) => {
          finish();
          resolve(result);
        },
        reject: (error) => {
          finish();
          reject(error);
        },
      };
      const abort = () => {
        waiter.reject(cancelled());
        if (active.waiters.size === 0 && entry.attempt === active) invalidate(entry);
      };
      active.waiters.add(waiter);
      options.signal?.addEventListener('abort', abort, { once: true });
    });
    if (start) {
      const work = entry.work.then(() => run(entry, active));
      entry.work = work.then(
        () => {},
        () => {},
      );
      void work.then(
        (result) => {
          if (entry.attempt === active) entry.attempt = null;
          for (const waiter of active.waiters) waiter.resolve(result);
        },
        (error: unknown) => {
          if (entry.attempt === active) entry.attempt = null;
          for (const waiter of active.waiters) waiter.reject(error);
        },
      );
    }
    return promise;
  }

  async function apiToken(
    origin: string,
    options: AccountAuthOptions,
  ): Promise<AccountTokenResult> {
    if (closed || options.signal?.aborted) throw cancelled();
    const entry = entryFor(origin);
    const generation = entry.generation;
    const fresh = () =>
      entry.token &&
      Number.isFinite(entry.token.expiresAt) &&
      entry.token.expiresAt > now() + RENEW_LEAD_MS
        ? entry.token
        : null;
    const token = fresh();
    if (token) return { kind: 'token', token };
    try {
      const ready = await ensureEntry(entry, options);
      if (closed || options.signal?.aborted || entry.generation !== generation) throw cancelled();
      if (!ready) return { kind: 'signed-out' };
      const token = fresh();
      return token ? { kind: 'token', token } : { kind: 'renewal-failed' };
    } catch (error) {
      if (options.interactive || describeCloudError(error).code === 'sign-in-cancelled')
        throw error;
      const code = describeCloudError(error).code;
      deps.logger.warn(
        {
          resource: entry.resource,
          authCode: error instanceof CloudAuthError ? error.code : null,
          failureCode:
            error instanceof CloudAuthError ? null : storageFailureCode(error, 'request-failed'),
        },
        'cloud.front-door.token-unavailable',
      );
      if (code === 'sign-in-required') return { kind: 'sign-in-required' };
      if (error instanceof CloudAuthError) return { kind: 'renewal-failed' };
      if (
        error instanceof CloudKeyringUnavailableError &&
        !error.credentialExpected &&
        !entry.session?.refreshToken
      )
        return { kind: 'signed-out' };
      return { kind: 'unavailable' };
    }
  }

  return {
    resumePendingRevocations,
    async accountTokenResult(origin, options = {}) {
      const budget = options.timeoutMs ?? CLOUD_TOKEN_PROVIDER_TIMEOUT_MS;
      if (!Number.isFinite(budget) || budget <= 0 || budget > CLOUD_TOKEN_PROVIDER_TIMEOUT_MS)
        throw new Error('Invalid account token timeout budget.');
      return new Promise<AccountTokenResult>((resolve) => {
        let settled = false;
        const finish = (result: AccountTokenResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => finish({ kind: 'timeout' }), budget);
        apiToken(origin, { interactive: false }).then(finish, () =>
          finish({ kind: 'unavailable' }),
        );
      });
    },
    apiToken,
    rejectToken(origin, rejectedAccessToken) {
      const entry = entryFor(origin);
      if (entry.token?.accessToken === rejectedAccessToken) entry.token = null;
    },
    async accountStatus(origin) {
      const entry = entryFor(origin);
      try {
        const result = await apiToken(origin, { interactive: false });
        if (result.kind === 'token') return 'signed-in';
        if (result.kind === 'sign-in-required') return 'signed-out';
        if (result.kind !== 'signed-out')
          return entry.session?.refreshToken ? 'unknown' : savedSignInStatus(entry);
      } catch (error) {
        if (describeCloudError(error).code === 'sign-in-cancelled') throw error;
        if (entry.session?.refreshToken) return 'unknown';
        return savedSignInStatus(entry);
      }
      if (!entry.discovery?.issuerTrusted) return 'signed-out';
      return savedSignInStatus(entry);
    },
    async signOut(origin) {
      const entry = entryFor(origin);
      const pending = await endSession(entry);
      if (!pending) return 'revoked';
      const outcome = await finishRevocation(entry, pending.issuer, pending.endpoint);
      deps.logger.info(
        { resource: entry.resource, outcome },
        'cloud.front-door.signed-out-by-user',
      );
      return outcome;
    },
    async endRefusedSession(origin, refusedAccessToken) {
      const entry = entryFor(origin);
      if (entry.token?.accessToken !== refusedAccessToken) return;
      const pending = await endSession(entry);
      deps.logger.warn(
        { resource: entry.resource, code: 'access-token-refused' },
        'cloud.front-door.signed-out',
      );
      if (pending)
        void finishRevocation(entry, pending.issuer, pending.endpoint).catch((error: unknown) =>
          deps.logger.warn(
            { resource: entry.resource, code: describeCloudError(error).code },
            'cloud.front-door.revoke-pending',
          ),
        );
    },
    ensure(origin, options) {
      return ensureEntry(entryFor(origin), options);
    },
    signedInAccount(origin) {
      return signedInAccountOf(entryFor(origin));
    },
    onSignedInAccountChange(listener) {
      accountListeners.add(listener);
      return () => {
        accountListeners.delete(listener);
      };
    },
    close() {
      if (closing) return closing;
      closed = true;
      if (recoveryTimer !== undefined) clearTimer(recoveryTimer);
      recoveryTimer = undefined;
      for (const entry of entries.values()) {
        invalidate(entry);
        entry.token = null;
      }
      closing = (async () => {
        await recovery?.catch(() => {});
        await Promise.allSettled(legacyRevocations.values());
        await Promise.all(
          [...entries.values()].map((entry) =>
            serializeStorage(entry, async () => {
              if (entry.pendingPersistence)
                await persistPending(entry).catch((error: unknown) => {
                  deps.logger.warn(
                    {
                      resource: entry.resource,
                      attempts: entry.persistenceAttempts,
                      storageCode: entry.persistenceFailureCode,
                      authCode: describeCloudError(error).code,
                    },
                    'cloud.auth.persistence-successor-lost-at-close',
                  );
                });
              await recoverUnstoredSession(entry);
            }),
          ),
        );
      })();
      return closing;
    },
  };
}
