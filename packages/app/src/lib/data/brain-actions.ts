import {
  type BrainAudience,
  type CloudBrain,
  classifyPublicApiError,
  onlyCloudBrain,
  PAGE_LIMIT_MAX,
  type PublicApiInputs,
  type PublicApiOutputs,
  ReadableTrashEntrySchema,
} from '@inkeep/openknowledge-core/public-api';
import type { BrainRole } from '@inkeep/openknowledge-core/public-api/brain-permissions';
import {
  hashKey,
  type MutationFilters,
  MutationObserver,
  type QueryClient,
  type QueryKey,
  type UseMutationOptions,
} from '@tanstack/react-query';
import { type ActionFailure, classifyActionFailure } from '@/lib/data/action-failure';
import { patchCachedReads } from '@/lib/data/cached-reads';
import {
  type KeptFailures,
  type PendingActionSource,
  requireReadAfterEveryOutcome,
} from '@/lib/data/pending-action-inputs';
import { resourceFamilyKey } from '@/lib/data/resource';
import { forgetMentionPeople } from '@/lib/data/resources/mention-people';
import { type BrainAction, settingsAccessReads } from '@/lib/data/settings-access';
import {
  readKey,
  type SettingsLayerScope,
  settingsKeys,
  settingsScopeKey,
  workspaceReads,
} from '@/lib/data/settings-keys';
import {
  type LargestFileKind,
  type LargestFiles,
  largestFilesKey,
  largestFilesOfKindKey,
  readBrainMembers,
  readLargestFiles,
} from '@/lib/data/settings-reads';
import type { SettingsWriteClients } from '@/lib/data/settings-write';
import { unpublishOutcomeOf } from '@/lib/publish/unpublish-outcome';
import { documentAccess, shareBrain } from '@/lib/share/share-reads';

type BrainScope = SettingsLayerScope<'project'>;
type SitePages = PublicApiOutputs['brains']['site']['pages'];
type BrainTrash = PublicApiOutputs['brains']['trash']['list'];
export type BrainMember = Awaited<ReturnType<typeof readBrainMembers>>['items'][number];

interface BrainActionReads {
  readonly accountId: string;
  readonly brain: () => Promise<CloudBrain | null>;
  readonly members: () => Promise<readonly BrainMember[] | null>;
  readonly sitePage: (pageId: string) => Promise<SitePages['get'] | undefined>;
  readonly trash: () => Promise<BrainTrash>;
  readonly largestFiles: (kind: LargestFileKind) => Promise<LargestFiles>;
}

export type BrainActionFailure =
  | ActionFailure
  | { readonly kind: 'misaddressed' }
  | { readonly kind: 'outdated' }
  | { readonly kind: 'unconfirmed' };

const SUPERSEDED = { kind: 'superseded' } as const;
const HIDDEN = { kind: 'hidden' } as const;
const MISADDRESSED = { kind: 'misaddressed' } as const;
const UNCONFIRMED = { kind: 'unconfirmed' } as const;
const OUTDATED = { kind: 'outdated' } as const;
const UNANSWERED = { kind: 'unanswered' } as const;
const FAILED = { kind: 'failed' } as const;

export class BrainActionError extends Error {
  override name = 'ProjectActionError';
  readonly action: BrainAction;
  readonly failure: BrainActionFailure;

  constructor(action: BrainAction, failure: BrainActionFailure, cause?: unknown) {
    super(`The ${action} action ended ${failure.kind}.`, { cause });
    this.action = action;
    this.failure = failure;
  }
}

export interface BrainActionDefinition<TInput, TResult = unknown> {
  readonly send: (
    host: SettingsWriteClients,
    scope: BrainScope,
    input: TInput,
    client: QueryClient,
  ) => Promise<TResult>;
  readonly action: BrainAction;
  readonly landed: (
    reads: BrainActionReads,
    input: TInput,
  ) => Promise<boolean | 'unknown' | { readonly result: TResult }>;
  readonly staleReads: (scope: BrainScope) => readonly QueryKey[];
  readonly notFoundMayNameInput?: boolean;
  readonly refreshesOnFailure?: true;
  readonly removesBrain?: (input: TInput) => boolean;
  readonly mutationName?: string;
  readonly storeLanded?: (
    client: QueryClient,
    scope: BrainScope,
    input: TInput,
    answer: TResult | undefined,
  ) => Promise<void>;
}

export const brainDeletion: BrainActionDefinition<void> = {
  action: 'brains.delete',
  send: (host, scope) =>
    host.accountApi.brains.delete({
      params: { brainId: scope.brainId },
      query: { expectedWorkspaceId: scope.workspaceId },
    }),
  landed: async (reads) => (await reads.brain()) === null,
  staleReads: (scope) => [
    settingsKeys(scope.accountId).brains(scope.workspaceId),
    settingsKeys(scope.accountId).workspaceUsage(scope.workspaceId),
  ],
  removesBrain: () => true,
};

export type BrainTransferInput = Omit<PublicApiInputs['brains']['transfer'], 'brainId'>;

export const brainTransfer: BrainActionDefinition<BrainTransferInput> = {
  action: 'brains.transfer',
  send: (host, scope, request) =>
    host.accountApi.brains.transfer({ ...request, brainId: scope.brainId }),
  landed: async (reads, request) => {
    const read = await reads.brain();
    return read !== null && read.workspaceId === request.targetWorkspaceId;
  },
  staleReads: (scope) => {
    const keys = settingsKeys(scope.accountId);
    return [keys.brain(scope.brainId), keys.brainLists(), keys.brainTransferPreviews()];
  },
  notFoundMayNameInput: true,
};

function brainPeopleReads(scope: BrainScope): readonly QueryKey[] {
  const keys = settingsKeys(scope.accountId);
  return [
    keys.brain(scope.brainId),
    keys.brainMembers(scope.brainId),
    keys.brainAudience(scope.brainId),
    keys.workspaceActiveMembers(scope.workspaceId),
    keys.brainLists(),
  ];
}

type ListedMembers = Awaited<ReturnType<typeof readBrainMembers>>;

function unlistMember(
  client: QueryClient,
  scope: BrainScope,
  removed: (member: BrainMember) => boolean,
): Promise<void> {
  return patchCachedReads<ListedMembers>(
    client,
    settingsKeys(scope.accountId).brainMembers(scope.brainId),
    (listed) => ({
      ...listed,
      items: listed.items.filter((member) => !removed(member)),
    }),
  );
}

class MemberListUnreadable extends Error {
  override name = 'MemberListUnreadable';
}

async function listedRoles(
  reads: BrainActionReads,
): Promise<ReadonlyMap<string, BrainMember['role']>> {
  const members = await reads.members();
  if (members === null)
    throw new MemberListUnreadable('The member list cannot be read, so the change is unconfirmed.');
  return new Map(members.map(({ user, role }) => [user.id, role]));
}

const PEOPLE_ACTION = {
  staleReads: brainPeopleReads,
  refreshesOnFailure: true,
  storeLanded: async () => forgetMentionPeople(),
} as const;

const MEMBER_WRITE = {
  staleReads: (scope: BrainScope) => [
    ...brainPeopleReads(scope),
    ...workspaceReads(scope.accountId),
  ],
  refreshesOnFailure: true,
  storeLanded: async () => forgetMentionPeople(),
} as const;

export interface BrainMemberAssignment {
  readonly userId: string;
  readonly role: BrainRole;
}

export type BrainMembersAddAnswer = PublicApiOutputs['brains']['members']['add'];

export const brainMembersAddition: BrainActionDefinition<
  readonly BrainMemberAssignment[],
  BrainMembersAddAnswer
> = {
  ...MEMBER_WRITE,
  action: 'brains.members.add',
  send: (host, scope, members) =>
    host.accountApi.brains.members.add({
      brainId: scope.brainId,
      members: [...members],
    }),
  landed: async (reads, members) => {
    const roles = await listedRoles(reads);
    return members.every((member) => roles.get(member.userId) === member.role);
  },
};

export type BrainRoleChange = BrainMemberAssignment & BrainMemberTarget;

export const brainMemberRoleChange: BrainActionDefinition<BrainRoleChange> = {
  ...MEMBER_WRITE,
  action: 'brains.members.update',
  send: (host, scope, { userId, role, memberEtag }) =>
    host.accountApi.brains.members.update({
      params: { brainId: scope.brainId, userId },
      body: { role, ifMatch: memberEtag },
    }),
  landed: async (reads, { userId, role }) => (await listedRoles(reads)).get(userId) === role,
  notFoundMayNameInput: true,
};

export interface OwnerHandover {
  readonly owner: string;
  readonly leaver: string;
}

function ownedByAnotherThan(
  members: Iterable<readonly [string, BrainMember['role']]>,
  leaver: string,
): boolean {
  for (const [userId, role] of members) if (role === 'owner' && userId !== leaver) return true;
  return false;
}

class LookupBeforeWriteError extends Error {
  override name = 'LookupBeforeWriteError';
}

async function lookupBeforeWrite<T>(lookup: Promise<T>): Promise<T> {
  try {
    return await lookup;
  } catch (error) {
    throw new LookupBeforeWriteError('The lookup before the write failed.', { cause: error });
  }
}

export const brainOwnerAssignment: BrainActionDefinition<OwnerHandover, boolean> = {
  ...MEMBER_WRITE,
  action: 'brains.members.update',
  mutationName: 'brains.members.update.owner',
  send: async (host, scope, { owner, leaver }) => {
    const { items } = await lookupBeforeWrite(readBrainMembers(host, scope.brainId));
    if (
      ownedByAnotherThan(
        items.map(({ user, role }) => [user.id, role] as const),
        leaver,
      )
    )
      return false;
    const member = items.find(({ user }) => user.id === owner);
    if (member !== undefined)
      await host.accountApi.brains.members.update({
        params: { brainId: scope.brainId, userId: owner },
        body: { role: 'owner', ifMatch: member.etag },
      });
    else
      await host.accountApi.brains.members.add({
        brainId: scope.brainId,
        members: [{ userId: owner, role: 'owner' }],
      });
    return true;
  },
  landed: async (reads, { owner, leaver }) => {
    const roles = await listedRoles(reads);
    return ownedByAnotherThan(roles, leaver) ? { result: roles.get(owner) === 'owner' } : false;
  },
  notFoundMayNameInput: true,
};

export interface BrainMemberTarget {
  readonly userId: string;
  readonly memberEtag: string;
}

export const brainMemberRemoval: BrainActionDefinition<BrainMemberTarget> = {
  ...MEMBER_WRITE,
  action: 'brains.members.remove',
  send: (host, scope, { userId, memberEtag }) =>
    host.accountApi.brains.members.remove({
      params: { brainId: scope.brainId, userId },
      query: { ifMatch: memberEtag },
    }),
  landed: async (reads, { userId }) => !(await listedRoles(reads)).has(userId),
  notFoundMayNameInput: true,
  storeLanded: async (client, scope, { userId, memberEtag }) => {
    await unlistMember(
      client,
      scope,
      (member) => member.user.id === userId && member.etag === memberEtag,
    );
    forgetMentionPeople();
  },
};

export interface BrainLeave {
  readonly audience: BrainAudience;
}

export const brainLeave: BrainActionDefinition<BrainLeave> = {
  ...PEOPLE_ACTION,
  action: 'brains.leave',
  send: (host, scope) => host.accountApi.brains.leave({ brainId: scope.brainId }),
  landed: async (reads) => ((await listedRoles(reads)).has(reads.accountId) ? 'unknown' : true),
  notFoundMayNameInput: true,
  removesBrain: ({ audience }) => audience === 'restricted',
};

export type BrainAudienceChange =
  | {
      readonly audience: 'team';
      readonly audienceEtag: string;
      readonly keep?: never;
    }
  | {
      readonly audience: 'restricted';
      readonly audienceEtag: string;
      readonly keep: readonly BrainMemberAssignment[];
    };

export const brainAudienceChange: BrainActionDefinition<BrainAudienceChange> = {
  action: 'brains.audience.switch',
  send: (host, scope, change) =>
    host.accountApi.brains.audience.switch({
      brainId: scope.brainId,
      audience: change.audience,
      ifMatch: change.audienceEtag,
      keep: change.audience === 'restricted' ? [...change.keep] : [],
    }),
  ...PEOPLE_ACTION,
  staleReads: (scope) => [
    ...brainPeopleReads(scope),
    resourceFamilyKey(documentAccess),
    resourceFamilyKey(shareBrain),
  ],
  landed: async (reads, { audience }) => (await reads.brain())?.audience === audience,
};

function trackPageList(client: QueryClient, queryKey: QueryKey) {
  const cache = client.getQueryCache();
  const list = cache.find({ queryKey });
  const updates = list?.state.dataUpdateCount;
  return () =>
    cache.find({ queryKey }) === list &&
    (list === undefined ||
      (list.state.dataUpdateCount === updates && list.state.fetchStatus === 'idle'));
}

async function readPageAfterUnpublish(
  host: SettingsWriteClients,
  scope: BrainScope,
  client: QueryClient,
  pageId: string,
): Promise<SitePages['get'] | undefined> {
  const queryKey = settingsKeys(scope.accountId).brainSitePages(scope.brainId);
  await client.cancelQueries({ queryKey });
  const listUnchanged = trackPageList(client, queryKey);
  const page = await host.accountApi.brains.site.pages.get({ brainId: scope.brainId, pageId });
  return listUnchanged() ? page : undefined;
}

export const sitePageUnpublish: BrainActionDefinition<string, SitePages['unpublish'] | undefined> =
  {
    action: 'brains.site.pages.unpublish',
    send: async (host, scope, pageId, client) => {
      const queryKey = settingsKeys(scope.accountId).brainSitePages(scope.brainId);
      const listUnchanged = trackPageList(client, queryKey);
      const answer = await host.accountApi.brains.site.pages.unpublish({
        brainId: scope.brainId,
        pageId,
      });
      if (listUnchanged()) return answer;
      try {
        return await readPageAfterUnpublish(host, scope, client, pageId);
      } catch (error) {
        if (classifyActionFailure(error, 'read').kind === 'superseded') throw error;
        return undefined;
      }
    },
    landed: async (reads, pageId) => {
      const page = await reads.sitePage(pageId);
      if (unpublishOutcomeOf(page) === 'unpublished') return { result: page };
      return 'unknown';
    },
    staleReads: (scope) => [settingsKeys(scope.accountId).brainSitePages(scope.brainId)],
    notFoundMayNameInput: true,
    refreshesOnFailure: true,
    storeLanded: async (client, scope, pageId, answer) => {
      if (answer === undefined) return;
      await patchCachedReads<SitePages['list']>(
        client,
        settingsKeys(scope.accountId).brainSitePages(scope.brainId),
        (pages) => ({
          ...pages,
          items: pages.items.map((page) => (page.id === pageId ? answer : page)),
        }),
      );
    },
  };

function brainTrashKey(scope: BrainScope): QueryKey {
  return readKey(scope.accountId, ['brains', 'trash', 'list'], { brainId: scope.brainId });
}

export interface PathDeleteAction {
  readonly kind: 'file' | 'asset';
  readonly id: string;
  readonly path: string;
}

const LARGEST_FILE_KIND = {
  file: 'documents',
  asset: 'assets',
} as const satisfies Readonly<Record<PathDeleteAction['kind'], LargestFileKind>>;

async function itemListed(
  reads: BrainActionReads,
  { kind, id }: PathDeleteAction,
): Promise<boolean | 'unknown'> {
  const { items, complete } = await reads.largestFiles(LARGEST_FILE_KIND[kind]);
  if (items.some((item) => item.id === id)) return true;
  return complete ? false : 'unknown';
}

function recoversPath(entry: BrainTrash['items'][number], path: string): boolean {
  const parsed = ReadableTrashEntrySchema.safeParse(entry);
  if (!parsed.success) return true;
  const item = parsed.data;
  return (
    item.path === path ||
    ((item.kind === 'folder' || item.kind === 'unknown') && path.startsWith(`${item.path}/`))
  );
}

export type PathTrashAnswer =
  | PublicApiOutputs<'except-outputs'>['brains']['documents']['delete']
  | PublicApiOutputs<'except-outputs'>['brains']['assets']['delete'];

function deleteById(
  host: SettingsWriteClients,
  scope: BrainScope,
  { kind, id }: PathDeleteAction,
  permanent: boolean,
): Promise<PathTrashAnswer> {
  const { brains } = host.brainApi(scope);
  const query = permanent ? { permanent: true } : {};
  return kind === 'file'
    ? brains.documents.delete({ params: { brainId: scope.brainId, documentId: id }, query })
    : brains.assets.delete({ params: { brainId: scope.brainId, assetId: id }, query });
}

export const pathTrash: BrainActionDefinition<PathDeleteAction, PathTrashAnswer> = {
  action: 'brains.documents.delete',
  send: (host, scope, target) => deleteById(host, scope, target, false),
  landed: async (reads, target) => {
    const listed = await itemListed(reads, target);
    if (listed === true) return false;
    const { items } = await reads.trash();
    if (
      !items.some((entry) => ReadableTrashEntrySchema.safeParse(entry).data?.path === target.path)
    )
      return 'unknown';
    return listed === false ? true : 'unknown';
  },
  staleReads: (scope) => [
    largestFilesKey(scope),
    settingsKeys(scope.accountId).brainUsage(scope.brainId),
    brainTrashKey(scope),
  ],
  notFoundMayNameInput: true,
  refreshesOnFailure: true,
};

export const pathDeleteForGood: BrainActionDefinition<PathDeleteAction> = {
  action: 'brains.documents.delete',
  mutationName: 'brains.documents.delete.permanent',
  send: (host, scope, target) => deleteById(host, scope, target, true),
  landed: async (reads, target) => {
    const listed = await itemListed(reads, target);
    if (listed !== false) return listed === true ? false : listed;
    const { items, nextCursor } = await reads.trash();
    if (nextCursor !== null || items.some((entry) => recoversPath(entry, target.path)))
      return 'unknown';
    const listedAgain = await itemListed(reads, target);
    return listedAgain === 'unknown' ? listedAgain : !listedAgain;
  },
  staleReads: (scope) => [
    largestFilesKey(scope),
    settingsKeys(scope.accountId).brainUsage(scope.brainId),
  ],
  notFoundMayNameInput: true,
  refreshesOnFailure: true,
  storeLanded: (client, scope, { kind, id }) =>
    patchCachedReads<LargestFiles>(
      client,
      largestFilesOfKindKey(scope, LARGEST_FILE_KIND[kind]),
      (read) => ({ ...read, items: read.items.filter((item) => item.id !== id) }),
    ),
};

function isHidden(error: unknown): boolean {
  return classifyActionFailure(error, 'read').kind === 'hidden';
}

async function readBrain(
  host: SettingsWriteClients,
  scope: BrainScope,
): Promise<CloudBrain | null> {
  try {
    return onlyCloudBrain(await host.accountApi.brains.get({ brainId: scope.brainId }));
  } catch (error) {
    if (isHidden(error)) return null;
    throw error;
  }
}

async function readMembers(
  host: SettingsWriteClients,
  scope: BrainScope,
): Promise<readonly BrainMember[] | null> {
  try {
    return (await readBrainMembers(host, scope.brainId)).items;
  } catch (error) {
    if (isHidden(error)) return null;
    throw error;
  }
}

function actionReads(
  host: SettingsWriteClients,
  scope: BrainScope,
  client: QueryClient,
): BrainActionReads {
  return {
    accountId: scope.accountId,
    brain: () => readBrain(host, scope),
    members: () => readMembers(host, scope),
    sitePage: (pageId) => readPageAfterUnpublish(host, scope, client, pageId),
    trash: () =>
      host.brainApi(scope).brains.trash.list({ brainId: scope.brainId, limit: PAGE_LIMIT_MAX }),
    largestFiles: (kind) => readLargestFiles(host, scope, kind),
  };
}

async function settleNotFound<TInput, TResult>(
  host: SettingsWriteClients,
  definition: BrainActionDefinition<TInput, TResult>,
  scope: BrainScope,
  cause: unknown,
): Promise<never> {
  let read: CloudBrain | null;
  try {
    read = await readBrain(host, scope);
  } catch (error) {
    if (classifyActionFailure(error, 'read').kind === 'superseded')
      throw new BrainActionError(definition.action, SUPERSEDED, error);
    throw new BrainActionError(definition.action, UNCONFIRMED, cause);
  }
  throw new BrainActionError(definition.action, read === null ? HIDDEN : MISADDRESSED, cause);
}

async function settleUnanswered<TInput, TResult>(
  host: SettingsWriteClients,
  definition: BrainActionDefinition<TInput, TResult>,
  scope: BrainScope,
  input: TInput,
  cause: unknown,
  client: QueryClient,
): Promise<TResult | undefined> {
  let landed: boolean | 'unknown' | { readonly result: TResult };
  try {
    landed = await definition.landed(actionReads(host, scope, client), input);
  } catch (error) {
    if (classifyActionFailure(error, 'read').kind === 'superseded')
      throw new BrainActionError(definition.action, SUPERSEDED, error);
    throw new BrainActionError(definition.action, UNANSWERED, cause);
  }
  if (landed === 'unknown') throw new BrainActionError(definition.action, UNANSWERED, cause);
  if (!landed) throw new BrainActionError(definition.action, FAILED, cause);
  return landed === true ? undefined : landed.result;
}

type ListedBrains = PublicApiOutputs['brains']['list'];

function unlistRemovedBrain(client: QueryClient, scope: BrainScope): Promise<void> {
  return patchCachedReads<ListedBrains>(
    client,
    settingsKeys(scope.accountId).brainLists(),
    (listed) => ({
      ...listed,
      items: listed.items.filter((item) => item.id !== scope.brainId),
    }),
  );
}

const OUTCOME_UNKNOWN: { readonly [Kind in BrainActionFailure['kind']]: boolean } = {
  unanswered: true,
  unconfirmed: true,
  superseded: false,
  hidden: false,
  misaddressed: false,
  refused: false,
  declined: false,
  busy: false,
  outdated: false,
  failed: false,
};

export function brainActionOutcomeUnknown(error: unknown): boolean {
  return error instanceof BrainActionError && OUTCOME_UNKNOWN[error.failure.kind];
}

export function isOutdatedBrainAction(error: unknown): boolean {
  return error instanceof BrainActionError && error.failure.kind === 'outdated';
}

function endsRemoved(error: unknown): boolean {
  return error instanceof BrainActionError && error.failure.kind === 'hidden';
}

async function settleBrainAction<TInput, TResult>(
  host: SettingsWriteClients,
  definition: BrainActionDefinition<TInput, TResult>,
  scope: BrainScope,
  input: TInput,
  client: QueryClient,
): Promise<TResult | undefined> {
  try {
    return await definition.send(host, scope, input, client);
  } catch (thrown) {
    const lookupFailed = thrown instanceof LookupBeforeWriteError;
    const error = lookupFailed ? thrown.cause : thrown;
    const failure = classifyActionFailure(error, lookupFailed ? 'read' : 'write');
    const classified = classifyPublicApiError(error);
    if (
      failure.kind === 'unanswered' ||
      (definition.action === 'brains.site.pages.unpublish' &&
        classified.source === 'api' &&
        (classified.code === 'SERVICE_UNAVAILABLE' || classified.code === 'WRITE_OUTCOME_UNKNOWN'))
    )
      return settleUnanswered(host, definition, scope, input, error, client);
    if (definition.notFoundMayNameInput === true && failure.kind === 'hidden')
      return settleNotFound(host, definition, scope, error);
    if (classified.source === 'api' && classified.code === 'PRECONDITION_FAILED')
      throw new BrainActionError(definition.action, OUTDATED, error);
    throw new BrainActionError(definition.action, failure, error);
  }
}

async function runBrainAction<TInput, TResult>(
  host: SettingsWriteClients,
  definition: BrainActionDefinition<TInput, TResult>,
  scope: BrainScope,
  input: TInput,
  client: QueryClient,
): Promise<TResult | undefined> {
  const removesBrain = definition.removesBrain?.(input) === true;
  let result: TResult | undefined;
  try {
    result = await settleBrainAction(host, definition, scope, input, client);
  } catch (error) {
    if (removesBrain && endsRemoved(error)) await unlistRemovedBrain(client, scope);
    throw error;
  }
  if (removesBrain) await unlistRemovedBrain(client, scope);
  await definition.storeLanded?.(client, scope, input, result);
  return result;
}

function readsAfterFailure<TInput, TResult>(
  definition: BrainActionDefinition<TInput, TResult>,
  scope: BrainScope,
  kind: BrainActionFailure['kind'],
): readonly QueryKey[] {
  switch (kind) {
    case 'hidden':
      return [...settingsAccessReads(scope), ...definition.staleReads(scope)];
    case 'refused':
    case 'misaddressed':
    case 'busy':
    case 'outdated':
    case 'declined':
    case 'unanswered':
    case 'unconfirmed':
      return definition.refreshesOnFailure === true
        ? [...settingsAccessReads(scope), ...definition.staleReads(scope)]
        : settingsAccessReads(scope);
    case 'failed':
      return definition.refreshesOnFailure === true ? definition.staleReads(scope) : [];
    case 'superseded':
      return [];
  }
}

export function brainActionKey<TInput, TResult>(
  definition: BrainActionDefinition<TInput, TResult>,
  scope: BrainScope,
): QueryKey {
  return [
    'ok-project-action',
    definition.mutationName ?? definition.action,
    ...settingsScopeKey(scope),
  ];
}

export function pendingBrainAction<TInput, TResult>(
  definition: BrainActionDefinition<TInput, TResult>,
  scope: BrainScope,
  readKey: QueryKey,
  keptAfter: KeptFailures<BrainActionFailure['kind']> = OUTCOME_UNKNOWN,
): PendingActionSource<TInput> {
  requireReadAfterEveryOutcome(definition.action, readKey, {
    afterSuccess: definition.staleReads(scope),
    keptAfter,
    afterFailure: (kind) => readsAfterFailure(definition, scope, kind),
  });
  return {
    mutationKey: brainActionKey(definition, scope),
    readKey,
    inputOf: (variables) => variables as TInput,
    keptAfterFailure: (error) =>
      error instanceof BrainActionError && keptAfter[error.failure.kind] === true,
  };
}

function removalOf<TInput, TResult>(
  definition: BrainActionDefinition<TInput, TResult>,
  scope: BrainScope,
): (mutationKey: QueryKey, variables: unknown) => boolean {
  const key = hashKey(brainActionKey(definition, scope));
  return (mutationKey, variables) =>
    hashKey(mutationKey) === key && definition.removesBrain?.(variables as TInput) === true;
}

export function brainRemovalFilters(scope: BrainScope): MutationFilters {
  const removals = [removalOf(brainDeletion, scope), removalOf(brainLeave, scope)];
  return {
    predicate: ({ options: { mutationKey }, state }) =>
      mutationKey !== undefined &&
      removals.some((removes) => removes(mutationKey, state.variables)) &&
      (state.status === 'pending' || state.status === 'success' || endsRemoved(state.error)),
  };
}

export interface BrainMakePrivate {
  readonly audienceEtag: string;
  readonly keep: readonly BrainMemberAssignment[];
}

export function brainMakePrivateOptions(
  host: SettingsWriteClients,
  scope: BrainScope,
): UseMutationOptions<unknown, Error, BrainMakePrivate> {
  const staleReads = [...brainAudienceChange.staleReads(scope), ...workspaceReads(scope.accountId)];
  return {
    mutationKey: [...brainActionKey(brainAudienceChange, scope), 'make-private'],
    networkMode: 'offlineFirst',
    retry: false,
    meta: {
      staleReads,
      failureReads: (error) =>
        error instanceof BrainActionError && error.failure.kind !== 'superseded'
          ? [...settingsAccessReads(scope), ...staleReads]
          : [],
    },
    mutationFn: ({ audienceEtag, keep }, { client }) =>
      runBrainAction(
        host,
        brainAudienceChange,
        scope,
        { audience: 'restricted', audienceEtag, keep },
        client,
      ),
  };
}

export function brainActionOptions<TInput, TResult>(
  host: SettingsWriteClients,
  definition: BrainActionDefinition<TInput, TResult>,
  scope: BrainScope,
): UseMutationOptions<TResult | undefined, Error, TInput> {
  return {
    mutationKey: brainActionKey(definition, scope),
    networkMode: 'offlineFirst',
    retry: false,
    meta: {
      staleReads: definition.staleReads(scope),
      failureReads: (error) =>
        error instanceof BrainActionError
          ? readsAfterFailure(definition, scope, error.failure.kind)
          : [],
    },
    mutationFn: (input, { client }) => runBrainAction(host, definition, scope, input, client),
  };
}

export async function executeBrainAction<TInput, TResult>(
  client: QueryClient,
  host: SettingsWriteClients,
  definition: BrainActionDefinition<TInput, TResult>,
  scope: BrainScope,
  input: TInput,
): Promise<TResult | undefined> {
  const observer = new MutationObserver(client, brainActionOptions(host, definition, scope));
  try {
    return await observer.mutate(input);
  } finally {
    observer.reset();
  }
}
