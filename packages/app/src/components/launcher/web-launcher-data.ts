import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import type {
  BrainAudience,
  PublicApiClient,
  PublicApiErrorKind,
} from '@inkeep/openknowledge-core/public-api';
import { AliasSchema } from '@inkeep/openknowledge-core/public-api-alias';
import { IdempotencyKeySchema } from '@inkeep/openknowledge-core/resource-ids';
import { z } from 'zod';
import {
  broadcastAccountSignOut,
  broadcastAccountSignOutSettled,
  SIGN_OUT_REQUEST_TIMEOUT_MS,
} from '@/lib/account-sign-out';
import { beginBrainSessionSignOut, cancelBrainSessionSignOut } from '@/lib/brain-session-ended';
import { baseWithTail } from '@/lib/browser-storage/scoped-names';
import { type StoredItem, sessionItem } from '@/lib/browser-storage/web-storage';
import type { CatalogWorkspace } from '@/lib/cloud-brain-catalog';
import { CLOUD_CREATION_SETTLES_WITHIN_MS } from '@/lib/cloud-creation-window';
import { endAccountSession } from '@/lib/data/resource';
import { launcherAfterSignOut, signOutOutcome } from '@/lib/launcher-url';
import { pageAccountId } from '@/lib/page-account';
import { accountStorageScope } from '@/lib/storage-scope';
import { clearBrowserAppearance } from './clear-browser-appearance';
import { noteCreation } from './creation-watch';

const CREATE_POLL_MS = 1000;
const RETRIED_READ_WAIT_CAP_MS = 30_000;
const UNANSWERED_PAST_BOUND_MS = 2 * 60_000;

export function isUnauthorized(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (('code' in error && error.code === 'UNAUTHORIZED') ||
      ('status' in error && error.status === 401))
  );
}

export type CreateBrainFailure =
  | {
      readonly ok: false;
      readonly reason:
        | 'alias-taken'
        | 'unavailable'
        | 'forbidden'
        | 'failed'
        | 'try-again'
        | 'browser-storage-unavailable'
        | 'check-brain'
        | 'workspace-read-only';
    }
  | {
      readonly ok: false;
      readonly reason: 'plan-limit';
      readonly limit: string;
      readonly maximum: number;
    };

export type CreateBrainResult =
  | { readonly ok: true; readonly alias: string }
  | { readonly ok: false; readonly reason: 'signed-out' }
  | CreateBrainFailure;

export type CreationReach = 'reachable' | 'unreachable';

export interface AcceptedCreation {
  readonly brainId: string;
  readonly alias: string;
  readonly description: string;
}

type CreationStatus = 'pending' | 'succeeded' | 'failed';

function creationStatusOf(status: string): CreationStatus {
  if (status === 'failed') return 'failed';
  return status === 'ready' || status === 'suspended' ? 'succeeded' : 'pending';
}

async function readCreation(
  api: PublicApiClient,
  brainId: string,
  signal: AbortSignal,
): Promise<CreationStatus> {
  const [brain, { onlyCloudBrain }] = await Promise.all([
    api.brains.get({ brainId }, { signal }),
    import('@inkeep/openknowledge-core/public-api'),
  ]);
  return creationStatusOf(onlyCloudBrain(brain).status);
}

export interface CreateBrainInput {
  readonly workspace: CatalogWorkspace;
  readonly name: string;
  readonly description: string;
  readonly alias: string;
  readonly audience: BrainAudience;
}

// precedent #project-scope-as-one-unit app-wide: keyed by account, workspace, name and audience, so a creation keeps its key across project switches until the server settles it.
const unfinishedCreations = new Map<string, z.infer<typeof pendingCreationSchema>>();
const pendingCreationSchema = z.object({
  key: IdempotencyKeySchema,
  alias: AliasSchema,
  description: z.string(),
});

function storedCreation(item: StoredItem | undefined) {
  const raw = item?.read();
  if (!raw) return undefined;
  try {
    return pendingCreationSchema.safeParse(JSON.parse(raw)).data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function creationAttempt(input: Pick<CreateBrainInput, 'workspace' | 'name' | 'audience'>) {
  const account = pageAccountId();
  const identity = JSON.stringify([
    account,
    input.workspace.workspaceId,
    input.name,
    input.audience,
  ]);
  const item =
    account === null
      ? undefined
      : sessionItem(
          baseWithTail(ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.pendingBrains, ['create', identity]),
          accountStorageScope(account),
        );
  const previous = unfinishedCreations.get(identity) ?? storedCreation(item);
  return { identity, item, previous };
}

export function unfinishedCreationAlias(
  input: Pick<CreateBrainInput, 'workspace' | 'name' | 'audience'>,
): string | null {
  return creationAttempt(input).previous?.alias ?? null;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

async function creationRefusal(
  error: unknown,
  resuming: boolean,
): Promise<{ readonly failure: CreateBrainFailure; readonly ends: boolean }> {
  const {
    classifyPublicApiError,
    decodeRefusal,
    GENERIC_REFUSAL,
    PlanLimitSchema,
    scopeNotFoundResource,
  } = await import('@inkeep/openknowledge-core/public-api');
  const failure = classifyPublicApiError(error);
  const { reason } = failure.defined ? decodeRefusal(failure.data) : GENERIC_REFUSAL;
  const answered = (result: CreateBrainFailure) => ({
    failure: result,
    ends: result.reason !== 'try-again',
  });
  if (scopeNotFoundResource(error) === 'workspace')
    return { failure: { ok: false, reason: 'unavailable' }, ends: !resuming };
  if (failure.source === 'api' && failure.code === 'FORBIDDEN')
    return { failure: { ok: false, reason: 'forbidden' }, ends: !resuming };
  if (!failure.defined || failure.code !== 'CONFLICT')
    return answered({ ok: false, reason: 'try-again' });
  if (reason === 'idempotency_conflict') return answered({ ok: false, reason: 'check-brain' });
  if (reason === 'workspace_read_only')
    return answered({ ok: false, reason: 'workspace-read-only' });
  const planLimit = PlanLimitSchema.safeParse(failure.data);
  if (planLimit.success)
    return answered({
      ok: false,
      reason: 'plan-limit',
      limit: planLimit.data.limit,
      maximum: planLimit.data.maximum,
    });
  return answered({ ok: false, reason: reason === 'alias_taken' ? 'alias-taken' : 'try-again' });
}

export type AliasPreviewResult =
  | { readonly ok: true; readonly alias: string }
  | { readonly ok: false; readonly reason: 'unavailable' | 'forbidden' | 'failed' | 'signed-out' };

export async function previewBrainAlias(
  api: PublicApiClient,
  input: { readonly workspaceId: string; readonly name: string },
  signal: AbortSignal,
): Promise<AliasPreviewResult> {
  try {
    const { alias } = await api.workspaces.brainAliases.preview(input, { signal });
    return { ok: true, alias };
  } catch (error) {
    if (signal.aborted) return { ok: false, reason: 'failed' };
    if (isUnauthorized(error)) return { ok: false, reason: 'signed-out' };
    const { classifyPublicApiError, scopeNotFoundResource } = await import(
      '@inkeep/openknowledge-core/public-api'
    );
    if (scopeNotFoundResource(error) === 'workspace') return { ok: false, reason: 'unavailable' };
    const failure = classifyPublicApiError(error);
    if (failure.source === 'api' && failure.code === 'FORBIDDEN')
      return { ok: false, reason: 'forbidden' };
    console.warn('[launcher] project URL preview failed', error);
    return { ok: false, reason: 'failed' };
  }
}

const BUSY_ANSWER_KINDS: ReadonlySet<PublicApiErrorKind> = new Set([
  'unavailable',
  'rate-limited',
  'timeout',
  'internal',
]);

async function retriedReadReach(error: unknown): Promise<CreationReach | null> {
  const { classifyPublicApiError } = await import('@inkeep/openknowledge-core/public-api');
  const failure = classifyPublicApiError(error);
  if (failure.source === 'transport' || failure.source === 'gateway') return 'unreachable';
  if (failure.source === 'api' && BUSY_ANSWER_KINDS.has(failure.kind)) return 'reachable';
  return null;
}

export async function createCloudBrain(
  api: PublicApiClient,
  input: CreateBrainInput,
  options: {
    signal: AbortSignal;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    onAccepted?: (accepted: AcceptedCreation) => boolean;
    onReach?: (reach: CreationReach) => void;
  },
): Promise<CreateBrainResult> {
  const sleep = options.sleep ?? pause;
  const { identity, item, previous } = creationAttempt(input);
  const creation = previous ?? {
    key: crypto.randomUUID(),
    alias: input.alias,
    description: input.description,
  };
  if (item !== undefined && !item.write(JSON.stringify(creation)))
    return { ok: false, reason: 'browser-storage-unavailable' };
  unfinishedCreations.set(identity, creation);
  const { description } = creation;
  const request = {
    workspaceId: input.workspace.workspaceId,
    name: input.name,
    ...(description === '' ? {} : { description }),
    alias: creation.alias,
    audience: input.audience,
    idempotencyKey: creation.key,
  };
  const release = () => {
    if (unfinishedCreations.get(identity)?.key !== creation.key) return;
    unfinishedCreations.delete(identity);
    item?.remove();
  };
  let { alias } = creation;
  let brainId: string;
  try {
    const created = await api.brains.create(request, { signal: options.signal });
    if (created.status === 'failed') {
      stopFollowing(created.id);
      noteCreation({ kind: 'failed', brainId: created.id });
      release();
      return { ok: false, reason: 'failed' };
    }
    brainId = created.id;
    ({ alias } = created);
  } catch (error) {
    options.signal.throwIfAborted();
    if (isUnauthorized(error)) return { ok: false, reason: 'signed-out' };
    const refusal = await creationRefusal(error, previous !== undefined);
    if (refusal.ends) release();
    return refusal.failure;
  }
  const handedOff = options.onAccepted?.({ brainId, alias, description }) === true;
  const acceptedAt = Date.now();
  stopFollowing(brainId);
  noteCreation({
    kind: 'accepted',
    creation: {
      brainId,
      workspaceId: input.workspace.workspaceId,
      workspaceAlias: input.workspace.alias,
      name: input.name,
      description,
      alias,
      audience: input.audience,
    },
  });
  if (handedOff) {
    release();
    options.signal.throwIfAborted();
  }
  const follow = () => {
    void followDetachedCreation(api, { brainId, release, acceptedAt, sleep });
  };
  if (!handedOff)
    if (options.signal.aborted) follow();
    else options.signal.addEventListener('abort', follow, { once: true });
  try {
    return await waitForCreation(
      api,
      { brainId, release, alias },
      {
        ...options,
        sleep,
      },
    );
  } finally {
    options.signal.removeEventListener('abort', follow);
    if (!options.signal.aborted) noteCreation({ kind: 'ended', brainId });
  }
}

async function waitForCreation(
  api: PublicApiClient,
  creation: {
    readonly brainId: string;
    readonly release: () => void;
    readonly alias: string;
  },
  options: {
    signal: AbortSignal;
    sleep: (ms: number, signal: AbortSignal) => Promise<void>;
    onReach?: (reach: CreationReach) => void;
  },
): Promise<CreateBrainResult> {
  const { brainId } = creation;
  let retriedReads = 0;
  let busySince: number | null = null;
  for (;;) {
    let wait = CREATE_POLL_MS;
    try {
      const status = await readCreation(api, brainId, options.signal);
      retriedReads = 0;
      busySince = null;
      options.onReach?.('reachable');
      if (status === 'succeeded') {
        creation.release();
        return { ok: true, alias: creation.alias };
      }
      if (status === 'failed') {
        creation.release();
        return { ok: false, reason: 'failed' };
      }
    } catch (error) {
      options.signal.throwIfAborted();
      if (isUnauthorized(error)) return { ok: false, reason: 'signed-out' };
      const reach = await retriedReadReach(error);
      if (reach === null) throw error;
      if (reach === 'reachable') {
        const answeredAt = Date.now();
        busySince ??= answeredAt;
        if (answeredAt - busySince > CLOUD_CREATION_SETTLES_WITHIN_MS) {
          console.warn('[launcher] project creation status stayed busy', error);
          return { ok: false, reason: 'try-again' };
        }
      }
      retriedReads += 1;
      options.onReach?.(reach);
      wait = Math.min(CREATE_POLL_MS * 2 ** retriedReads, RETRIED_READ_WAIT_CAP_MS);
    }
    await options.sleep(wait, options.signal);
    options.signal.throwIfAborted();
  }
}

// precedent #project-scope-as-one-unit app-wide: one follower per creation whose dialog let go, keyed by the new brain, so a page or Brain switch does not stop the tab from learning how it ended.
const detachedFollowers = new Map<string, AbortController>();

function stopFollowing(brainId: string): void {
  detachedFollowers.get(brainId)?.abort();
  detachedFollowers.delete(brainId);
}

export function stopCreationFollowersForTests(): void {
  for (const follower of detachedFollowers.values()) follower.abort();
  detachedFollowers.clear();
  unfinishedCreations.clear();
}

export type CreationOutcome = 'succeeded' | 'failed' | 'unsettled';

type FollowedCreation = {
  readonly brainId: string;
  readonly acceptedAt: number;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

async function followDetachedCreation(
  api: PublicApiClient,
  creation: FollowedCreation & { readonly release: () => void },
): Promise<void> {
  const { brainId } = creation;
  stopFollowing(brainId);
  const controller = new AbortController();
  detachedFollowers.set(brainId, controller);
  const { signal } = controller;
  let outcome: CreationOutcome;
  try {
    outcome = await creationOutcome(api, creation, signal);
    if (outcome !== 'unsettled') creation.release();
  } catch (error) {
    if (signal.aborted) return;
    console.warn('[launcher] following a project creation stopped', { brainId }, error);
    outcome = 'unsettled';
  }
  if (signal.aborted) return;
  detachedFollowers.delete(brainId);
  noteCreation({ kind: outcome === 'failed' ? 'failed' : 'ended', brainId });
}

export function followCreation(
  api: PublicApiClient,
  creation: { readonly brainId: string; readonly acceptedAt: number },
  options: { signal: AbortSignal; sleep?: (ms: number, signal: AbortSignal) => Promise<void> },
): Promise<CreationOutcome> {
  return creationOutcome(api, { ...creation, sleep: options.sleep ?? pause }, options.signal);
}

async function creationOutcome(
  api: PublicApiClient,
  creation: FollowedCreation,
  signal: AbortSignal,
): Promise<CreationOutcome> {
  const { brainId, acceptedAt } = creation;
  let retriedReads = 0;
  let unansweredSince: number | null = null;
  for (;;) {
    const issuedAt = Date.now();
    const elapsedMs = issuedAt - acceptedAt;
    const pastBound = elapsedMs > CLOUD_CREATION_SETTLES_WITHIN_MS;
    let wait = CREATE_POLL_MS;
    try {
      const status = await readCreation(api, brainId, signal);
      retriedReads = 0;
      unansweredSince = null;
      if (status !== 'pending') return status;
      if (pastBound) {
        console.warn('[launcher] project creation had not settled when following it stopped', {
          brainId,
          status,
          elapsedMs,
        });
        return 'unsettled';
      }
    } catch (error) {
      signal.throwIfAborted();
      if (isUnauthorized(error)) return 'unsettled';
      if ((await retriedReadReach(error)) === null) {
        console.warn('[launcher] project creation status read refused', { brainId }, error);
        return 'unsettled';
      }
      if (pastBound) {
        unansweredSince ??= issuedAt;
        if (issuedAt - unansweredSince > UNANSWERED_PAST_BOUND_MS) {
          console.warn(
            '[launcher] project creation status went unread when following it stopped',
            { brainId, elapsedMs },
            error,
          );
          return 'unsettled';
        }
      }
      retriedReads += 1;
      wait = Math.min(CREATE_POLL_MS * 2 ** retriedReads, RETRIED_READ_WAIT_CAP_MS);
    }
    await creation.sleep(wait, signal);
    signal.throwIfAborted();
  }
}

export async function signOutBrowser(): Promise<string | null> {
  const began = beginBrainSessionSignOut();
  broadcastAccountSignOut();
  const href = await requestBrowserSignOut();
  if (href === null && began) cancelBrainSessionSignOut();
  return href;
}

async function requestBrowserSignOut(): Promise<string | null> {
  const response = await fetch('/auth/sign-out', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    credentials: 'same-origin',
    signal: AbortSignal.timeout(SIGN_OUT_REQUEST_TIMEOUT_MS),
  }).catch((error: unknown) => {
    console.warn('[launcher] sign-out failed', error);
    return null;
  });
  broadcastAccountSignOutSettled();
  if (response === null) return null;
  if (response.status !== 401 && !response.ok) {
    console.warn('[launcher] sign-out failed', response.status);
    return null;
  }
  if (response.status !== 401 && signOutOutcome(await response.json().catch(() => null)) !== null)
    return null;
  await endAccountSession();
  if (window.okDesktop === undefined) clearBrowserAppearance();
  return launcherAfterSignOut();
}
