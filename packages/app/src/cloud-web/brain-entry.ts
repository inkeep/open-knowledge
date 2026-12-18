import {
  canonicalCloudBrainPath,
  isCloudBrainPath,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { brainBootstrapPath } from '@inkeep/openknowledge-core/public-api';
import { brainPathPrefix } from '@inkeep/openknowledge-core/utils/asset-href';
import { type Query, type QueryKey, queryOptions } from '@tanstack/react-query';
import { notFound, redirect } from '@tanstack/react-router';
import { noteBrainAccessChecked } from '@/lib/brain-admission';
import { getBrowserBrainId, isDesktopPage } from '@/lib/brain-capabilities';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { getBrainScope } from '@/lib/brain-scope';
import {
  accountSignInHref,
  getBrainSessionRevision,
  hasBrainSessionEnded,
  reportBrainSessionEnded,
} from '@/lib/brain-session-ended';
import { CLOUD_CREATION_SETTLES_WITHIN_MS } from '@/lib/cloud-creation-window';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { accountQueryPrefix, queryClient } from '@/lib/data/query-client';
import { docPathFromHash } from '@/lib/doc-hash';
import { startEarlyBrainData } from '@/lib/early-brain-data';
import { forgetRouteBrain, offlineRouteEntry } from '@/lib/offline-routes';
import {
  hasAccountSessionEnded,
  pageAccountChangeNoted,
  pageAccountId,
  subscribeAccountSession,
} from '@/lib/page-account';
import {
  type PendingBrainPath,
  type PendingBrainServerAnswer,
  pendingBrainAt,
  pendingBrainRoute,
} from '@/lib/pending-brain-record';
import { publicApiFetch, takeBrainRequestScope } from '@/lib/public-api-client';
import { readSavedPageList } from '@/lib/saved-page-list';
import {
  type AccessRead,
  accessFailure,
  type BrainAccessClassification,
  type BrainMembership,
  describeAccessFailure,
  pendingBrainAccess,
  readBrainAccess,
  readBrainMembership,
  type SavedBrainAccess,
} from './brain-access';
import {
  accessPresentation,
  afterEntryInterrupted,
  type BrainEntryAnswers,
  type EntryInterruption,
  enterBrain,
  forgetBrainEntry,
  NO_BRAIN_ENTRY_ANSWERS,
} from './brain-entry-state';
import { presentedBrainAccessAt } from './file-access';
import {
  accountApiOf,
  knownSignedInAccount,
  readShellQuery,
  readSignedInAccount,
  type SignedInAccount,
  signedInSessionQueryOptions,
  workspaceBrainApiOf,
} from './shell-data';

interface ParkedAnswer {
  readonly answered: Promise<void>;
  at: number | null;
}

interface EntryAttempt {
  revision: number;
}

interface EntryCheckOptions {
  readonly cancelled?: () => boolean;
  readonly attempt?: EntryAttempt;
}

interface StartedEntry {
  readonly brainPath: string;
  readonly path: DocumentPath | null;
  readonly access: Promise<BrainAccessClassification>;
  readonly attempt: EntryAttempt;
  readonly accountId?: string | null;
  readonly parked?: ParkedAnswer;
}

interface BrainEntry {
  readonly brainPath: string;
  readonly preload: boolean;
  readonly hash: string;
  readonly address?: string;
  readonly signal: AbortSignal;
}

export function openBrainRootByOneForm(): void {
  const { pathname, search, hash } = window.location;
  if (isCloudBrainPath(pathname) || brainPathPrefix(pathname) !== pathname) return;
  window.history.replaceState(window.history.state, '', `${pathname}/${search}${hash}`);
}

const BRAIN_ENTRY_REUSE_MS = 10_000;
const BRAIN_ENTRY_KEY = 'project-entry';
const BRAIN_MEMBERSHIP_KEY = 'project-entry-membership';
// precedent #project-scope-as-one-unit app-wide: only a rerun for the project last entered reuses its answers, and no read in flight before a recheck is reused after it, except the started entry check a recheck joins.
let entryAnswers: BrainEntryAnswers = NO_BRAIN_ENTRY_ANSWERS;
// precedent #project-scope-as-one-unit app-wide: an entry check started at page load, behind a saved brain, or settled before a Cloud page link enters or leaves a brain with uploads running; the next entry of that project and page takes it while its session and account still hold, and a parked answer only within ten seconds of answering.
let startedEntry: StartedEntry | null = null;

function entryDocPath(hash: string): DocumentPath | null {
  return docPathFromHash(hash.startsWith('#') ? hash : `#${hash}`);
}

function reuseFor(reuse: boolean): number {
  return reuse ? BRAIN_ENTRY_REUSE_MS : 0;
}

function brainMembershipQueryOptions(
  api: PublicApiClient,
  workspaceId: string,
  brainId: string,
  principalId: string,
  reuse: boolean,
) {
  return queryOptions({
    queryKey: [
      accountQueryPrefix(principalId),
      BRAIN_MEMBERSHIP_KEY,
      entryAnswers.generation,
      workspaceId,
      brainId,
    ],
    staleTime: (query: Query<BrainMembership>) =>
      reuseFor(reuse && query.state.data?.kind === 'member'),
    retry: false,
    networkMode: 'always',
    queryFn: ({ signal }) =>
      readBrainMembership(api, { workspaceId, brainId, principalId }, signal),
  });
}

function reusesMemberAnswer(queryKey: QueryKey, reuse: boolean): boolean {
  const known = queryClient.getQueryState<BrainMembership>(queryKey);
  return (
    reuse &&
    known?.data?.kind === 'member' &&
    !known.isInvalidated &&
    Date.now() - known.dataUpdatedAt < BRAIN_ENTRY_REUSE_MS
  );
}

function brainAccessQueryOptions(
  brainPath: string,
  hash: string,
  principalId: string,
  reuse: boolean,
) {
  const [, workspaceId = '', brainId = ''] = brainPath.split('/');
  const path = entryDocPath(hash);
  const api = accountApiOf(principalId);
  return queryOptions({
    queryKey: [
      accountQueryPrefix(principalId),
      BRAIN_ENTRY_KEY,
      entryAnswers.generation,
      workspaceId,
      brainId,
      path,
    ],
    staleTime: 0,
    retry: false,
    networkMode: 'always',
    queryFn: async ({ signal }) => {
      const membership = brainMembershipQueryOptions(api, workspaceId, brainId, principalId, reuse);
      const access = (readMembership: () => Promise<BrainMembership>) =>
        readBrainAccess(
          workspaceBrainApiOf(principalId, workspaceId),
          { workspaceId, brainId, principalId, path },
          signal,
          readMembership,
        );
      if (!reusesMemberAnswer(membership.queryKey, reuse))
        return access(() => readShellQuery(membership));
      const answered = await readShellQuery(membership);
      return answered.kind === 'member' ? answered : access(async () => answered);
    },
  });
}

export function startBrainData(brainId: string, principalId: string): void {
  const scope = takeBrainRequestScope();
  const brain = scope.brain?.kind === 'cloud' ? scope.brain.brain : null;
  const path = `${canonicalCloudBrainPath(brainId)}${brainBootstrapPath(brainId)}`;
  startEarlyBrainData(brainId, principalId, {
    config: () =>
      publicApiFetch('project')(path, {
        signal: scope.signal,
        headers: {
          [CLOUD_REQUEST_HEADER.expectedPrincipalId]: principalId,
          Accept: 'application/json',
        },
      }),
    listing:
      brain?.brainId === brainId &&
      brain.account.accountId === principalId &&
      pageAccountId() === principalId
        ? async () => {
            const { listBrainEntries } = await loadBrainListing();
            scope.signal.throwIfAborted();
            return listBrainEntries({ recursive: true }, scope.signal, scope, () =>
              readSavedPageList(brain),
            );
          }
        : undefined,
  });
}

export function startBrainEntryAtPageLoad(): void {
  const { pathname, hash } = window.location;
  const brainPath = brainPathPrefix(pathname);
  if (brainPath === null || isCloudBrainPath(pathname)) return;
  startedEntry = newEntry(brainPath, hash, stillAtAddress(brainPath));
}

function newEntry(brainPath: string, hash: string, stillWanted: () => boolean): StartedEntry {
  const attempt = { revision: getBrainSessionRevision() };
  return {
    brainPath,
    path: entryDocPath(hash),
    access: classifyBrainEntry(brainPath, hash, stillWanted, { attempt }),
    attempt,
  };
}

export interface CheckedEntry {
  readonly access: BrainAccessClassification;
  readonly current: () => boolean;
  readonly enter: () => void;
  readonly retire: () => void;
}

export async function checkBeforeBrainEntry(
  brainPath: string,
  hash: string,
  signal: AbortSignal,
): Promise<BrainAccessClassification> {
  const checked = await checkBeforeLeaving(brainPath, hash, () => signal.aborted);
  checked.enter();
  return checked.access;
}

export async function checkBeforeLeaving(
  brainPath: string,
  hash: string,
  cancelled: () => boolean,
): Promise<CheckedEntry> {
  const attempt = { revision: getBrainSessionRevision() };
  const accountId = pageAccountId();
  const { generation } = entryAnswers;
  const access = await classifyBrainEntry(brainPath, hash, () => !cancelled(), {
    cancelled,
    attempt,
  });
  const current = () => entryAnswers.generation === generation;
  let published: StartedEntry | null = null;
  return {
    access,
    current,
    enter: () => {
      if (access.kind === 'signed-out' || cancelled() || !current()) return;
      published = {
        brainPath,
        path: entryDocPath(hash),
        access: Promise.resolve(access),
        attempt,
        accountId,
      };
      startedEntry = published;
    },
    retire: () => {
      if (published !== null && startedEntry === published) startedEntry = null;
    },
  };
}

export async function brainIdAt(brainPath: string): Promise<string | null> {
  const account = await readSignedInAccount({ retry: false, networkMode: 'always' });
  const access = await readShellQuery(brainAccessQueryOptions(brainPath, '', account.id, false));
  return access.kind === 'member' ? access.brain.id : null;
}

function stillAtAddress(brainPath: string): () => boolean {
  return () => brainPathPrefix(window.location.pathname) === brainPath;
}

function takeStartedEntry(brainPath: string, hash: string): StartedEntry | null {
  const entry = startedEntry;
  const answeredAt = entry?.parked?.at ?? null;
  if (
    entry?.brainPath !== brainPath ||
    entry.path !== entryDocPath(hash) ||
    entry.attempt.revision !== getBrainSessionRevision() ||
    hasAccountSessionEnded() ||
    (entry.accountId !== undefined && entry.accountId !== pageAccountId()) ||
    (answeredAt !== null && Date.now() - answeredAt > BRAIN_ENTRY_REUSE_MS)
  ) {
    startedEntry = null;
    return null;
  }
  if (entry.parked === undefined) startedEntry = null;
  return entry;
}

function parkEntry(entry: StartedEntry): ParkedAnswer {
  if (entry.parked !== undefined) return entry.parked;
  const settle = () => {
    parked.at = Date.now();
  };
  const parked: ParkedAnswer = { answered: entry.access.then(settle, settle), at: null };
  startedEntry = { ...entry, parked };
  return parked;
}

export function resetBrainEntryForTests(): void {
  startedEntry = null;
  forgetBrainEntryAnswers();
}

export function brainEntryGeneration(): number {
  return entryAnswers.generation;
}

export function forgetBrainEntryAnswers(): void {
  entryAnswers = forgetBrainEntry(entryAnswers);
  if (startedEntry?.parked?.at !== null) startedEntry = null;
  void queryClient.invalidateQueries({
    queryKey: signedInSessionQueryOptions().queryKey,
    exact: true,
  });
}

interface InterruptedEntry {
  readonly kind: 'interrupted';
  readonly reason: EntryInterruption;
  readonly after:
    | { readonly after: 'account-read' | 'access-read' }
    | ({ readonly after: 'failed-read' } & ReturnType<typeof describeAccessFailure>);
}

function entryInterruption(revision: number, accountId: string | null): EntryInterruption | null {
  if (pageAccountChangeNoted()) return 'page-account-changed';
  if (accountId !== null && pageAccountId() !== accountId) return 'page-bound-to-another-account';
  if (revision !== getBrainSessionRevision()) return 'session-changed';
  return null;
}

function interruptedEntry(
  reason: EntryInterruption,
  after: InterruptedEntry['after'],
): InterruptedEntry {
  return { kind: 'interrupted', reason, after };
}

function pendingBrainPath(brainPath: string): PendingBrainPath | null {
  const [, workspaceAlias = '', alias = ''] = brainPath.split('/');
  return workspaceAlias === '' || alias === '' ? null : { workspaceAlias, alias };
}

function openingPendingBrain(
  account: SignedInAccount,
  brainPath: string,
): BrainAccessClassification | null {
  if (presentedBrainAccessAt(brainPath) !== null) return null;
  const path = pendingBrainPath(brainPath);
  const record = path === null ? undefined : pendingBrainAt(account.id, path);
  if (record?.phase !== 'accepted') return null;
  if (Date.now() - record.createdAt > CLOUD_CREATION_SETTLES_WITHIN_MS) return null;
  return pendingBrainAccess(record, account, 'skipped');
}

function reconcilePendingBrain(
  account: SignedInAccount,
  brainPath: string,
  access: BrainAccessClassification,
): BrainAccessClassification {
  const path = pendingBrainPath(brainPath);
  if (path === null || pendingBrainAt(account.id, path) === undefined) return access;
  const pendingWhileServerSays = (answer: PendingBrainServerAnswer) => {
    const route = pendingBrainRoute(account.id, path, answer);
    if (route.kind !== 'pending') return access;
    return pendingBrainAccess(
      route.record,
      account,
      answer.kind === 'unknown' ? 'failed' : 'answered',
    );
  };
  switch (access.kind) {
    case 'member':
      pendingBrainRoute(account.id, path, {
        kind: 'served',
        brainId: access.brain.id,
        ready: true,
      });
      return access;
    case 'setting-up':
      return pendingWhileServerSays({
        kind: 'served',
        brainId: access.brain.id,
        ready: false,
      });
    case 'none':
      return pendingWhileServerSays({ kind: 'absent' });
    case 'unavailable':
    case 'offline':
      return pendingWhileServerSays({ kind: 'unknown' });
    case 'pending':
    case 'saved':
    case 'file':
    case 'signed-out':
      return access;
  }
}

export async function classifyBrainEntry(
  brainPath: string,
  hash: string,
  stillWanted: () => boolean,
  options: EntryCheckOptions = {},
): Promise<BrainAccessClassification> {
  const checked = await checkEntryOnce(brainPath, hash, options);
  if (checked.kind !== 'interrupted') return checked;
  const outcome = afterEntryInterrupted(checked.reason, {
    sessionEnded: hasBrainSessionEnded(),
    stillWanted: stillWanted(),
  });
  console.warn('[brain-entry] access check interrupted', {
    reason: checked.reason,
    outcome,
    ...checked.after,
  });
  return outcome === 'check-again'
    ? classifyBrainEntry(brainPath, hash, stillWanted, options)
    : { kind: 'unavailable' };
}

async function checkEntryOnce(
  brainPath: string,
  hash: string,
  { cancelled, attempt }: EntryCheckOptions,
): Promise<BrainAccessClassification | InterruptedEntry> {
  const revision = getBrainSessionRevision();
  if (attempt !== undefined) attempt.revision = revision;
  const entered = enterBrain(entryAnswers, brainPath);
  entryAnswers = entered.answers;
  const { reuse } = entered;
  const knownAccount = knownSignedInAccount();
  if (knownAccount !== undefined) {
    const pending = openingPendingBrain(knownAccount, brainPath);
    if (pending !== null && entryInterruption(revision, knownAccount.id) === null) return pending;
  }
  let read: AccessRead = 'account';
  try {
    const account = await readSignedInAccount({
      retry: false,
      staleTime: reuseFor(reuse),
      networkMode: 'always',
    });
    const afterAccount = entryInterruption(revision, account.id);
    if (afterAccount !== null) return interruptedEntry(afterAccount, { after: 'account-read' });
    const opening = openingPendingBrain(account, brainPath);
    if (opening !== null) return opening;
    read = 'project';
    if (cancelled?.()) return { kind: 'unavailable' };
    const access = await readShellQuery(
      brainAccessQueryOptions(brainPath, hash, account.id, reuse),
    );
    const afterAccess = entryInterruption(revision, account.id);
    if (afterAccess !== null) return interruptedEntry(afterAccess, { after: 'access-read' });
    if (cancelled?.()) return { kind: 'unavailable' };
    const reconciled = reconcilePendingBrain(account, brainPath, access);
    if (
      reconciled.kind === 'member' &&
      getBrowserBrainId() === null &&
      getBrainScope().brainPath === brainPath
    )
      startBrainData(reconciled.brain.id, reconciled.principalId);
    return reconciled;
  } catch (error) {
    const afterFailure = entryInterruption(revision, null);
    if (afterFailure !== null)
      return interruptedEntry(afterFailure, {
        after: 'failed-read',
        ...describeAccessFailure(error, read),
      });
    return accessFailure(error, read);
  }
}

interface BrainEntryCheck {
  readonly access: BrainAccessClassification | null;
  readonly answered: Promise<void> | null;
}

const NO_ENTRY_CHECK: BrainEntryCheck = { access: null, answered: null };

function savedBrainAt(brainPath: string): SavedBrainAccess | null {
  if (isDesktopPage()) return null;
  const presented = presentedBrainAccessAt(brainPath);
  if (presented?.kind === 'saved') return presented;
  if (presented !== null) return null;
  const route = offlineRouteEntry(brainPath, configuredClients().cloudServer);
  const principal = route?.bootstrap.principal ?? null;
  if (route === null || principal === null) return null;
  return {
    kind: 'saved',
    brain: route.brain,
    name: route.name,
    config: route.bootstrap.config,
    principal,
  };
}

async function accountKnownOrAnswered(checking: Promise<BrainAccessClassification>): Promise<void> {
  if (pageAccountId() !== null) return;
  const bound = Promise.withResolvers<void>();
  const stop = subscribeAccountSession(() => {
    if (pageAccountId() !== null) bound.resolve();
  });
  try {
    await Promise.race([checking, bound.promise]);
  } finally {
    stop();
  }
}

export async function checkBrainEntry(entry: BrainEntry): Promise<BrainEntryCheck> {
  const { brainPath, preload, hash, signal } = entry;
  if (isCloudBrainPath(brainPath)) throw notFound();
  if (preload || signal.aborted) return NO_ENTRY_CHECK;
  const remembered = savedBrainAt(brainPath);
  const started =
    takeStartedEntry(brainPath, hash) ??
    newEntry(
      brainPath,
      hash,
      remembered === null ? () => !signal.aborted : stillAtAddress(brainPath),
    );
  const checking = started.access;
  if (remembered !== null) {
    const parked = parkEntry(started);
    const drawing = presentedBrainAccessAt(brainPath) === null;
    if (drawing) await accountKnownOrAnswered(checking);
    if (signal.aborted) return NO_ENTRY_CHECK;
    const saved = drawing ? savedBrainAt(brainPath) : null;
    if (saved !== null && (await Promise.race([checking, Promise.resolve(null)])) === null) {
      noteBrainAccessChecked(brainPath, 'awaiting');
      return { access: saved, answered: parked.answered };
    }
  }
  const cancelled = Promise.withResolvers<null>();
  const onAbort = () => cancelled.resolve(null);
  signal.addEventListener('abort', onAbort, { once: true });
  const access = await Promise.race([checking, cancelled.promise]).finally(() =>
    signal.removeEventListener('abort', onAbort),
  );
  if (access === null || signal.aborted) return NO_ENTRY_CHECK;
  noteBrainAccessChecked(
    brainPath,
    accessPresentation(access).answer === 'definitive'
      ? 'confirmed'
      : access.kind === 'unavailable'
        ? 'failed'
        : 'awaiting',
    access.kind === 'unavailable' ? access.retry : undefined,
  );
  if (access.kind === 'none' || access.kind === 'file') forgetRouteBrain(brainPath);
  if (access.kind === 'signed-out') {
    if (getBrainScope().brainPath === brainPath && getBrowserBrainId() !== null)
      reportBrainSessionEnded(brainPath);
    else
      throw redirect({
        href: accountSignInHref(brainPath, hash, entry.address),
        reloadDocument: true,
      });
  }
  return { access, answered: null };
}
