import type { CloudAccountImageSource } from '@inkeep/openknowledge-core/cloud-constants';
import {
  type CloudBrain,
  CurrentRevisionSchema,
  classifyPublicApiError,
  decodeRefusal,
  type GenericRefusal,
  isPrincipalMismatchRefusal,
  type KnownRefusal,
  onlyCloudBrain,
  type PublicApiClient,
  type PublicApiOutputs,
  paginate,
  publicApiCallMayHaveApplied,
  type WorkspaceRole,
} from '@inkeep/openknowledge-core/public-api';
import {
  hashKey,
  type MutationFunctionContext,
  type QueryClient,
  type QueryKey,
  type UseMutationOptions,
} from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { patchCachedReads } from '@/lib/data/cached-reads';
import { settingsAccessReads } from '@/lib/data/settings-access';
import {
  OLDEST_WORKSPACES_FIRST,
  type SettingsLayerScope,
  type SettingsScope,
  settingsKeys,
  settingsScopeKey,
  signedInAccountKey,
  workspaceReads,
} from '@/lib/data/settings-keys';
import { readAllPages } from '@/lib/data/settings-reads';
import { holdsOtherWorkspaceRoles, memberWorkspaceRole } from '@/lib/data/workspace-role';
import { folderSyncPausedMessage } from '@/lib/folder-sync-refusal';

export type CloudBrainScope = Pick<
  SettingsLayerScope<'project'>,
  'accountId' | 'workspaceId' | 'brainId'
>;

export interface SettingsWriteClients {
  readonly accountApi: PublicApiClient;
  readonly brainApi: (scope: CloudBrainScope) => PublicApiClient;
}

export interface SettingsWriteHost extends SettingsWriteClients {
  readonly closingPage: SettingsWriteClients;
}

interface SettingsWriteLayers {
  readonly 'me.settings.update': 'account';
  readonly 'me.update': 'account';
  readonly 'workspaces.update': 'workspace';
  readonly 'workspaces.members.update': 'workspace';
  readonly 'brains.update': 'project';
}

export type SettingsWriteOperation = keyof SettingsWriteLayers;

export type SettingsWriteLayer<TOperation extends SettingsWriteOperation> =
  SettingsWriteLayers[TOperation];

export type SettingsLayerOperation<TLayer extends SettingsScope['layer']> = {
  [O in SettingsWriteOperation]: SettingsWriteLayers[O] extends TLayer ? O : never;
}[SettingsWriteOperation];

export type SettingsWriteFailure =
  | { readonly kind: 'stale'; readonly currentRevision: string }
  | { readonly kind: 'superseded' }
  | { readonly kind: 'busy'; readonly accessMayHaveChanged: boolean }
  | { readonly kind: 'unusable' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'hidden' }
  | { readonly kind: 'declined'; readonly refusal: KnownRefusal | GenericRefusal }
  | { readonly kind: 'folder-sync-paused'; readonly message: string }
  | { readonly kind: 'unanswered' }
  | { readonly kind: 'failed' };

export type ReasonlessMeaning = Extract<
  SettingsWriteFailure,
  { readonly kind: 'busy' | 'unusable' }
>;

export const UNUSABLE_STORED_SETTINGS = { kind: 'unusable' } as const;
const BUSY = { kind: 'busy', accessMayHaveChanged: false } as const;
const ACCESS_RECHECK = { kind: 'busy', accessMayHaveChanged: true } as const;

const REASONLESS_MEANINGS = {
  'me.settings.update': { CONFLICT: UNUSABLE_STORED_SETTINGS },
  'me.update': {},
  'workspaces.update': { SERVICE_UNAVAILABLE: BUSY },
  'workspaces.members.update': { SERVICE_UNAVAILABLE: BUSY },
  'brains.update': { CONFLICT: ACCESS_RECHECK, SERVICE_UNAVAILABLE: BUSY },
} as const satisfies Record<SettingsWriteOperation, Readonly<Record<string, ReasonlessMeaning>>>;

export interface SettingsWriteAttempt {
  readonly leaves: readonly SettingLeaf[];
  readonly readVersion: number | undefined;
}

export class SettingsWriteError extends Error {
  override name = 'SettingsWriteError';
  readonly operation: string;
  readonly failure: SettingsWriteFailure;
  readonly attempt: SettingsWriteAttempt;

  constructor(
    operation: string,
    failure: SettingsWriteFailure,
    cause?: unknown,
    attempt: SettingsWriteAttempt = { leaves: [], readVersion: undefined },
  ) {
    super(`The ${operation} write ended ${failure.kind}.`, { cause });
    this.operation = operation;
    this.failure = failure;
    this.attempt = attempt;
  }
}

function carriesReason(data: unknown): boolean {
  return typeof data === 'object' && data !== null && 'reason' in data;
}

export function classifySettingsWriteFailure(
  operation: SettingsWriteOperation,
  error: unknown,
): SettingsWriteFailure {
  const meanings: Readonly<Record<string, ReasonlessMeaning>> = REASONLESS_MEANINGS[operation];
  const failure = classifySettingsChangeFailure(error, meanings);
  return failure.kind === 'declined' && failure.refusal.reason === 'busy'
    ? (meanings.CONFLICT ?? BUSY)
    : failure;
}

export function classifySettingsChangeFailure(
  error: unknown,
  meanings: Readonly<Record<string, ReasonlessMeaning>>,
): SettingsWriteFailure {
  if (isPrincipalMismatchRefusal(error)) return { kind: 'superseded' };
  const paused = folderSyncPausedMessage(error);
  if (paused !== undefined) return { kind: 'folder-sync-paused', message: paused };
  const classified = classifyPublicApiError(error);
  if (publicApiCallMayHaveApplied(classified)) return { kind: 'unanswered' };
  if (classified.source !== 'api') return { kind: 'failed' };
  const data = classified.defined ? classified.data : undefined;
  switch (classified.code) {
    case 'UNAUTHORIZED':
      return { kind: 'superseded' };
    case 'FORBIDDEN':
      return { kind: 'refused' };
    case 'NOT_FOUND':
      return { kind: 'hidden' };
    case 'PRECONDITION_FAILED': {
      const stale = CurrentRevisionSchema.safeParse(data);
      return stale.success
        ? { kind: 'stale', currentRevision: stale.data.currentRevision }
        : { kind: 'failed' };
    }
  }
  const refusal = carriesReason(data) ? decodeRefusal(data) : undefined;
  if (refusal !== undefined && refusal.reason !== 'membership_pending')
    return { kind: 'declined', refusal };
  return meanings[classified.code] ?? { kind: 'failed' };
}

function failureRechecksAccess(failure: SettingsWriteFailure): boolean {
  return failure.kind === 'refused' || (failure.kind === 'busy' && failure.accessMayHaveChanged);
}

function readsAfterFailure(
  failure: SettingsWriteFailure,
  resource: QueryKey,
  accessReads: readonly QueryKey[],
  staleReads: readonly QueryKey[],
): readonly QueryKey[] {
  if (failure.kind === 'stale') return [resource];
  if (failure.kind === 'unanswered') return [resource, ...staleReads];
  if (failureRechecksAccess(failure)) return accessReads;
  return [];
}

export interface SettingLeaf {
  readonly path: string;
  readonly value: unknown;
}

interface SettingsWriteShape<TScope extends SettingsScope, TIntent, TAnswer, TRead> {
  readonly operation: SettingsLayerOperation<TScope['layer']>;
  readonly resource: (scope: TScope) => QueryKey;
  readonly hasResource?: (read: TRead, scope: TScope) => boolean;
  readonly staleReads: (scope: TScope) => readonly QueryKey[];
  readonly refusalReads?: (scope: TScope) => readonly QueryKey[];
  readonly reread: (host: SettingsWriteClients, scope: TScope) => Promise<TRead>;
  readonly settings: (intent: TIntent) => readonly SettingLeaf[];
  readonly settingOf: (read: TRead, path: string, scope: TScope) => unknown;
  readonly store: (answer: TAnswer, current: TRead) => TRead;
  readonly storeElsewhere?: (client: QueryClient, scope: TScope, saved: TRead) => Promise<void>;
  readonly announce?: (saved: TRead) => void;
}

export interface UnrevisionedSettingsWrite<TScope extends SettingsScope, TIntent, TAnswer, TRead>
  extends SettingsWriteShape<TScope, TIntent, TAnswer, TRead> {
  readonly revisioned: false;
  readonly send: (host: SettingsWriteClients, scope: TScope, intent: TIntent) => Promise<TAnswer>;
}

export interface RevisionedSettingsWrite<TScope extends SettingsScope, TIntent, TAnswer, TRead>
  extends SettingsWriteShape<TScope, TIntent, TAnswer, TRead> {
  readonly revisioned: true;
  readonly send: (
    host: SettingsWriteClients,
    scope: TScope,
    intent: TIntent,
    revision: string,
  ) => Promise<TAnswer>;
  readonly revisionOf: (read: TRead) => string;
}

export type SettingsWrite<TScope extends SettingsScope, TIntent, TAnswer, TRead> =
  | UnrevisionedSettingsWrite<TScope, TIntent, TAnswer, TRead>
  | RevisionedSettingsWrite<TScope, TIntent, TAnswer, TRead>;

type Outputs = PublicApiOutputs;

type SignedInAccount = Outputs['me']['get'];

export type AccountProfileIntent =
  | { readonly name: string; readonly shownName: string }
  | { readonly imageSource: CloudAccountImageSource };

const NAME_CLEARED_FROM_PATH_PREFIX = 'name-cleared-from:';

function accountProfileLeaves(intent: AccountProfileIntent): SettingLeaf[] {
  if ('imageSource' in intent) return [{ path: 'imageSource', value: intent.imageSource }];
  return intent.name === ''
    ? [{ path: `${NAME_CLEARED_FROM_PATH_PREFIX}${intent.shownName}`, value: true }]
    : [{ path: 'name', value: intent.name }];
}

function accountProfileSetting(account: SignedInAccount, path: string): unknown {
  if (path === 'name') return account.name;
  if (path === 'imageSource') return account.imageSource;
  return path.startsWith(NAME_CLEARED_FROM_PATH_PREFIX)
    ? account.name !== path.slice(NAME_CLEARED_FROM_PATH_PREFIX.length)
    : undefined;
}

export const accountProfileWrite: UnrevisionedSettingsWrite<
  SettingsLayerScope<'account'>,
  AccountProfileIntent,
  SignedInAccount,
  SignedInAccount
> = {
  operation: 'me.update',
  revisioned: false,
  resource: (scope) => signedInAccountKey(scope.accountId),
  staleReads: (scope) => [
    settingsKeys(scope.accountId).workspaceMemberLists(),
    settingsKeys(scope.accountId).brainMemberLists(),
    settingsKeys(scope.accountId).workspaceBrainUsageLists(),
  ],
  reread: (host) => host.accountApi.me.get(),
  settings: accountProfileLeaves,
  settingOf: accountProfileSetting,
  send: (host, _scope, intent) =>
    host.accountApi.me.update(
      'imageSource' in intent ? { imageSource: intent.imageSource } : { name: intent.name },
    ),
  store: (answer) => answer,
};

type WorkspacePage = { readonly items: Outputs['workspaces']['list']['items'] };

function storeWorkspaceUpdate(
  answer: Outputs['workspaces']['update'],
  current: WorkspacePage,
): WorkspacePage {
  return {
    ...current,
    items: current.items.map((entry) => (entry.id === answer.id ? { ...entry, ...answer } : entry)),
  };
}

function rereadWorkspaces(host: SettingsWriteClients): Promise<WorkspacePage> {
  return readAllPages(paginate(host.accountApi.workspaces.list, OLDEST_WORKSPACES_FIRST));
}

export type WorkspaceDetailsIntent =
  | { readonly name: string; readonly description?: never }
  | { readonly name?: never; readonly description: string };

function workspaceDetailLeaves(intent: WorkspaceDetailsIntent): SettingLeaf[] {
  return intent.name === undefined
    ? [{ path: 'description', value: intent.description }]
    : [{ path: 'name', value: intent.name }];
}

export const workspaceDetailsWrite: UnrevisionedSettingsWrite<
  SettingsLayerScope<'workspace'>,
  WorkspaceDetailsIntent,
  Outputs['workspaces']['update'],
  WorkspacePage
> = {
  operation: 'workspaces.update',
  revisioned: false,
  resource: (scope) => settingsKeys(scope.accountId).workspaces(),
  hasResource: (page, scope) => page.items.some((entry) => entry.id === scope.workspaceId),
  staleReads: (scope) => workspaceReads(scope.accountId),
  reread: rereadWorkspaces,
  settings: workspaceDetailLeaves,
  settingOf: (page, path, scope) => {
    const entry = page.items.find((candidate) => candidate.id === scope.workspaceId);
    return path === 'name' ? entry?.name : path === 'description' ? entry?.description : undefined;
  },
  send: (host, scope, intent) =>
    host.accountApi.workspaces.update({ workspaceId: scope.workspaceId, ...intent }),
  store: storeWorkspaceUpdate,
};

type MemberPage = { readonly items: Outputs['workspaces']['members']['list']['items'] };

export interface WorkspaceMemberRoleIntent {
  readonly userId: string;
  readonly role: WorkspaceRole;
}

const MEMBER_ROLE_PATH_PREFIX = 'role:';

export function workspaceMemberRolePath(userId: string): string {
  return `${MEMBER_ROLE_PATH_PREFIX}${userId}`;
}

function memberRosterReads(scope: SettingsLayerScope<'workspace'>): readonly QueryKey[] {
  const keys = settingsKeys(scope.accountId);
  return [keys.workspaceRoster(scope.workspaceId), keys.workspaceActiveMembers(scope.workspaceId)];
}

const SEVERAL_WORKSPACE_ROLES = { kind: 'several-workspace-roles' } as const;

export const workspaceMemberRoleWrite: UnrevisionedSettingsWrite<
  SettingsLayerScope<'workspace'>,
  WorkspaceMemberRoleIntent,
  Outputs['workspaces']['members']['update'],
  MemberPage
> = {
  operation: 'workspaces.members.update',
  revisioned: false,
  resource: (scope) => settingsKeys(scope.accountId).workspaceRoster(scope.workspaceId),
  staleReads: (scope) => [
    ...memberRosterReads(scope),
    ...workspaceReads(scope.accountId),
    settingsKeys(scope.accountId).workspaceInvitations(scope.workspaceId),
  ],
  refusalReads: memberRosterReads,
  reread: (host, scope) =>
    readAllPages(
      paginate(host.accountApi.workspaces.members.list, {
        workspaceId: scope.workspaceId,
        status: 'all' as const,
      }),
    ),
  settings: ({ userId, role }) => [{ path: workspaceMemberRolePath(userId), value: role }],
  settingOf: (page, path) => {
    const member = page.items.find((item) => workspaceMemberRolePath(item.userId) === path);
    if (member === undefined) return undefined;
    return holdsOtherWorkspaceRoles(member)
      ? SEVERAL_WORKSPACE_ROLES
      : memberWorkspaceRole(member.role);
  },
  send: (host, scope, { userId, role }) =>
    host.accountApi.workspaces.members.update({ workspaceId: scope.workspaceId, userId, role }),
  store: (answer, current) => ({
    ...current,
    items: current.items.map((item) =>
      item.userId === answer.userId ? { ...item, role: answer.role } : item,
    ),
  }),
};

export type BrainDetailsIntent =
  | { readonly name: string; readonly alias?: string; readonly description?: string }
  | { readonly name?: string; readonly alias: string; readonly description?: string }
  | { readonly name?: string; readonly alias?: string; readonly description: string };

function brainDetailLeaves(intent: BrainDetailsIntent): SettingLeaf[] {
  const leaves: SettingLeaf[] = [];
  if (intent.name !== undefined) leaves.push({ path: 'name', value: intent.name });
  if (intent.alias !== undefined) leaves.push({ path: 'alias', value: intent.alias });
  if (intent.description !== undefined)
    leaves.push({ path: 'description', value: intent.description });
  return leaves;
}

export const brainDetailsWrite: UnrevisionedSettingsWrite<
  SettingsLayerScope<'project'>,
  BrainDetailsIntent,
  CloudBrain,
  CloudBrain
> = {
  operation: 'brains.update',
  revisioned: false,
  resource: (scope) => settingsKeys(scope.accountId).brain(scope.brainId),
  staleReads: (scope) => [
    settingsKeys(scope.accountId).brains(scope.workspaceId),
    settingsKeys(scope.accountId).brainLists(),
  ],
  reread: (host, scope) =>
    host.accountApi.brains.get({ brainId: scope.brainId }).then((brain) => onlyCloudBrain(brain)),
  settings: brainDetailLeaves,
  settingOf: (read, path) =>
    path === 'name'
      ? read.name
      : path === 'alias'
        ? read.alias
        : path === 'description'
          ? read.description
          : undefined,
  send: (host, scope, intent) =>
    host.accountApi.brains
      .update({
        brainId: scope.brainId,
        ...(intent.name === undefined ? {} : { name: intent.name }),
        ...(intent.alias === undefined ? {} : { alias: intent.alias }),
        ...(intent.description === undefined ? {} : { description: intent.description }),
      })
      .then((brain) => onlyCloudBrain(brain)),
  store: (answer, current) => ({ ...current, ...answer, capabilities: current.capabilities }),
  storeElsewhere: (client, scope, saved) =>
    patchCachedReads<Outputs['brains']['list']>(
      client,
      settingsKeys(scope.accountId).brainLists(),
      (listed) => ({
        ...listed,
        items: listed.items.map((item) =>
          item.id === scope.brainId
            ? { ...item, name: saved.name, description: saved.description }
            : item,
        ),
      }),
    ),
};

export interface SettingsCommit<TIntent> {
  readonly intent: TIntent;
  readonly leaves: readonly SettingLeaf[];
  readonly closingPage: boolean;
  readonly confirmation: SettingsConfirmation | undefined;
}

export type SettingsConfirmation = string | ReactElement;

export interface SettingsCommitOptions {
  readonly closingPage?: boolean;
  readonly confirmation?: SettingsConfirmation;
}

function sameSetting(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function isCommit(value: unknown): value is { readonly leaves: readonly SettingLeaf[] } {
  return (
    typeof value === 'object' && value !== null && 'leaves' in value && Array.isArray(value.leaves)
  );
}

export function settingsWriteKey(
  write: { readonly operation: SettingsWriteOperation },
  scope: SettingsScope,
): QueryKey {
  return ['ok-settings-write', write.operation, ...settingsScopeKey(scope)];
}

export interface SettingsWriteTrack<TRead> {
  readonly mutationKey: QueryKey;
  readonly resource: QueryKey;
  readonly settingOf: (read: TRead, path: string) => unknown;
  readonly observesSetting?: (read: TRead, path: string) => boolean;
}

export function settingsWriteTrack<TScope extends SettingsScope, TIntent, TAnswer, TRead>(
  write: SettingsWrite<TScope, TIntent, TAnswer, TRead>,
  scope: TScope,
): SettingsWriteTrack<TRead> {
  return {
    mutationKey: settingsWriteKey(write, scope),
    resource: write.resource(scope),
    settingOf: (read, path) => write.settingOf(read, path, scope),
  };
}

export function latestPendingLeaf<TRead>(
  client: QueryClient,
  track: SettingsWriteTrack<TRead>,
  path: string,
): SettingLeaf | undefined {
  const pending = client
    .getMutationCache()
    .findAll({ mutationKey: track.mutationKey, exact: true, status: 'pending' })
    .map((mutation) => mutation.state.variables)
    .filter(isCommit);
  for (const commit of pending.reverse()) {
    const leaf = commit.leaves.find((candidate) => candidate.path === path);
    if (leaf !== undefined) return leaf;
  }
  return undefined;
}

export function latestCommittedValue<TRead>(
  client: QueryClient,
  track: SettingsWriteTrack<TRead>,
  path: string,
): unknown {
  const pending = latestPendingLeaf(client, track, path);
  if (pending !== undefined) return pending.value;
  const read = client.getQueryData<TRead>(track.resource);
  return read === undefined ? undefined : track.settingOf(read, path);
}

export function prepareSettingsCommit<TIntent, TRead>(
  client: QueryClient,
  track: SettingsWriteTrack<TRead>,
  intent: TIntent,
  leaves: readonly SettingLeaf[],
  { closingPage = false, confirmation }: SettingsCommitOptions = {},
): SettingsCommit<TIntent> | undefined {
  const unchanged = leaves.every(({ path, value }) =>
    sameSetting(value, latestCommittedValue(client, track, path)),
  );
  if (unchanged) return undefined;
  return { intent, leaves, closingPage, confirmation };
}

export function settingsCommit<TScope extends SettingsScope, TIntent, TAnswer, TRead>(
  client: QueryClient,
  write: SettingsWrite<TScope, TIntent, TAnswer, TRead>,
  scope: TScope,
  intent: TIntent,
  options: SettingsCommitOptions = {},
): SettingsCommit<TIntent> | undefined {
  return prepareSettingsCommit(
    client,
    settingsWriteTrack(write, scope),
    intent,
    write.settings(intent),
    options,
  );
}

const SUPERSEDED = { kind: 'superseded' } as const;
const UNANSWERED = { kind: 'unanswered' } as const;

interface SettingsWriteBinding<TRead> {
  readonly operation: SettingsWriteOperation;
  readonly resource: QueryKey;
  readonly client: QueryClient;
  readonly current: TRead;
  readonly classify: (error: unknown) => SettingsWriteFailure;
  readonly reread: () => Promise<TRead>;
  readonly settingOf: (read: TRead, path: string) => unknown;
}

interface StoredAnswer<TAnswer, TRead> {
  readonly store: (answer: TAnswer, current: TRead) => TRead;
}

interface UnrevisionedWriteBinding<TIntent, TAnswer, TRead>
  extends SettingsWriteBinding<TRead>,
    StoredAnswer<TAnswer, TRead> {
  readonly send: (intent: TIntent) => Promise<TAnswer>;
}

interface RevisionedWriteBinding<TIntent, TAnswer, TRead>
  extends SettingsWriteBinding<TRead>,
    StoredAnswer<TAnswer, TRead> {
  readonly send: (intent: TIntent, revision: string) => Promise<TAnswer>;
  readonly revisionOf: (read: TRead) => string;
}

async function storeRead<TRead>(
  run: Pick<SettingsWriteBinding<TRead>, 'client' | 'resource' | 'current'>,
  next: (base: TRead) => TRead,
): Promise<TRead> {
  await run.client.cancelQueries({ queryKey: run.resource, exact: true });
  const stored = run.client.setQueryData<TRead>(run.resource, (latest) =>
    latest === undefined ? undefined : next(latest),
  );
  return stored ?? next(run.current);
}

function storeAnswer<TAnswer, TRead>(
  run: SettingsWriteBinding<TRead> & StoredAnswer<TAnswer, TRead>,
  answer: TAnswer,
): Promise<TRead> {
  return storeRead(run, (base) => run.store(answer, base));
}

export function settingsCommitVerdict<TRead>(
  track: Pick<SettingsWriteTrack<TRead>, 'settingOf' | 'observesSetting'>,
  leaves: readonly SettingLeaf[],
  read: TRead,
): 'saved' | 'not-saved' | undefined {
  const { observesSetting } = track;
  if (observesSetting && !leaves.every(({ path }) => observesSetting(read, path))) return undefined;
  return leaves.every(({ path, value }) => sameSetting(track.settingOf(read, path), value))
    ? 'saved'
    : 'not-saved';
}

async function settleUnanswered<TIntent, TRead>(
  run: SettingsWriteBinding<TRead>,
  commit: SettingsCommit<TIntent>,
  cause: unknown,
): Promise<TRead> {
  let fresh: TRead;
  try {
    await run.client.cancelQueries({ queryKey: run.resource, exact: true });
    fresh = await run.reread();
  } catch (error) {
    if (run.classify(error).kind === 'superseded')
      throw new SettingsWriteError(run.operation, SUPERSEDED, error);
    throw new SettingsWriteError(run.operation, UNANSWERED, cause);
  }
  const stored = await storeRead(run, () => fresh);
  if (settingsCommitVerdict(run, commit.leaves, fresh) === 'saved') return stored;
  throw new SettingsWriteError(run.operation, UNANSWERED, cause);
}

export async function sendUnrevisioned<TIntent, TAnswer, TRead>(
  run: UnrevisionedWriteBinding<TIntent, TAnswer, TRead>,
  commit: SettingsCommit<TIntent>,
): Promise<TRead> {
  let answer: TAnswer;
  try {
    answer = await run.send(commit.intent);
  } catch (error) {
    const failure = run.classify(error);
    if (failure.kind === 'unanswered') return settleUnanswered(run, commit, error);
    throw new SettingsWriteError(run.operation, failure, error);
  }
  return storeAnswer(run, answer);
}

async function sendRevisioned<TIntent, TAnswer, TRead>(
  run: RevisionedWriteBinding<TIntent, TAnswer, TRead>,
  commit: SettingsCommit<TIntent>,
): Promise<TRead> {
  const first = await sendAtRevision(run, commit.intent, run.revisionOf(run.current));
  const sent =
    first.outcome === 'stale'
      ? await sendAtRevision(run, commit.intent, first.currentRevision)
      : first;
  if (sent.outcome === 'stale') throw sent.error;
  if (sent.outcome === 'unanswered') return settleUnanswered(run, commit, sent.cause);
  return storeAnswer(run, sent.answer);
}

type SendOutcome<TAnswer> =
  | { readonly outcome: 'answered'; readonly answer: TAnswer }
  | { readonly outcome: 'unanswered'; readonly cause: unknown }
  | {
      readonly outcome: 'stale';
      readonly currentRevision: string;
      readonly error: SettingsWriteError;
    };

async function sendAtRevision<TIntent, TAnswer, TRead>(
  run: RevisionedWriteBinding<TIntent, TAnswer, TRead>,
  intent: TIntent,
  revision: string,
): Promise<SendOutcome<TAnswer>> {
  try {
    return { outcome: 'answered', answer: await run.send(intent, revision) };
  } catch (error) {
    const failure = run.classify(error);
    if (failure.kind === 'unanswered') return { outcome: 'unanswered', cause: error };
    const failed = new SettingsWriteError(run.operation, failure, error);
    if (failure.kind !== 'stale') throw failed;
    return { outcome: 'stale', currentRevision: failure.currentRevision, error: failed };
  }
}

async function runSettingsWrite<TScope extends SettingsScope, TIntent, TAnswer, TRead>(
  host: SettingsWriteHost,
  write: SettingsWrite<TScope, TIntent, TAnswer, TRead>,
  scope: TScope,
  resource: QueryKey,
  commit: SettingsCommit<TIntent>,
  { client }: MutationFunctionContext,
): Promise<TRead> {
  try {
    const current = client.getQueryData<TRead>(resource);
    if (current === undefined || write.hasResource?.(current, scope) === false)
      throw new SettingsWriteError(write.operation, SUPERSEDED);
    const clients = commit.closingPage ? host.closingPage : host;
    const run: SettingsWriteBinding<TRead> = {
      operation: write.operation,
      resource,
      client,
      current,
      classify: (error) => classifySettingsWriteFailure(write.operation, error),
      reread: () => write.reread(clients, scope),
      settingOf: (read, path) => write.settingOf(read, path, scope),
    };
    const store = (answer: TAnswer, base: TRead) => write.store(answer, base);
    const saved = await (write.revisioned
      ? sendRevisioned(
          {
            ...run,
            store,
            send: (intent, revision) => write.send(clients, scope, intent, revision),
            revisionOf: (read) => write.revisionOf(read),
          },
          commit,
        )
      : sendUnrevisioned(
          { ...run, store, send: (intent) => write.send(clients, scope, intent) },
          commit,
        ));
    await write.storeElsewhere?.(client, scope, saved);
    write.announce?.(saved);
    return saved;
  } catch (error) {
    if (!(error instanceof SettingsWriteError)) throw error;
    throw new SettingsWriteError(error.operation, error.failure, error.cause, {
      leaves: commit.leaves,
      readVersion: client.getQueryState(resource)?.dataUpdateCount,
    });
  }
}

export interface SettingsWriteReport<TIntent> {
  readonly failure?: (error: SettingsWriteError) => void;
  readonly saved?: (commit: SettingsCommit<TIntent>) => void;
}

export function settingsWriteOptions<TScope extends SettingsScope, TIntent, TAnswer, TRead>(
  host: SettingsWriteHost,
  write: SettingsWrite<TScope, TIntent, TAnswer, TRead>,
  scope: TScope,
  report: SettingsWriteReport<TIntent> = {},
): UseMutationOptions<TRead, SettingsWriteError, SettingsCommit<TIntent>> {
  const resource = write.resource(scope);
  const accessReads = settingsAccessReads(scope);
  const staleReads = write.staleReads(scope);
  return {
    mutationKey: settingsWriteKey(write, scope),
    scope: { id: hashKey(resource) },
    networkMode: 'offlineFirst',
    retry: false,
    meta: {
      staleReads,
      failureReads: (error) =>
        error instanceof SettingsWriteError
          ? [
              ...readsAfterFailure(error.failure, resource, accessReads, staleReads),
              ...(error.failure.kind === 'superseded' ? [] : (write.refusalReads?.(scope) ?? [])),
            ]
          : [],
      reportFailure: (error) => {
        if (error instanceof SettingsWriteError) report.failure?.(error);
      },
    },
    onSuccess: (_saved, commit) => report.saved?.(commit),
    mutationFn: (commit, context) =>
      runSettingsWrite(host, write, scope, resource, commit, context),
  };
}

export function settledUnconfirmedCommit<TRead>(
  track: Pick<SettingsWriteTrack<TRead>, 'settingOf' | 'observesSetting'>,
  error: SettingsWriteError,
  read: { readonly data: TRead | undefined; readonly dataUpdateCount: number } | undefined,
): 'saved' | 'not-saved' | undefined {
  if (error.failure.kind !== 'unanswered') return undefined;
  const { readVersion, leaves } = error.attempt;
  if (read?.data === undefined || readVersion === undefined) return undefined;
  if (read.dataUpdateCount <= readVersion) return undefined;
  return settingsCommitVerdict(track, leaves, read.data);
}
