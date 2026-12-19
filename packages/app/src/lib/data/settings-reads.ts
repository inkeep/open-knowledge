import {
  type BrainAudience,
  classifyPublicApiError,
  isListingCursorRefused,
  knownRows,
  onlyCloudBrain,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  type PublicApiOutputs,
  paginate,
} from '@inkeep/openknowledge-core/public-api';
import type { FileKind } from '@inkeep/openknowledge-core/schemas/api';
import {
  ACCOUNT_SETTINGS,
  BRAIN_SETTINGS,
  readBrainSettingsAnswer,
  readCloudAccountRows,
  readLocalMySettingsAnswer,
  readSettingsAnswer,
  type SettingsList,
  settingsAnswerIssues,
} from '@inkeep/openknowledge-core/settings';
import {
  type DefaultError,
  infiniteQueryOptions,
  type QueryKey,
  queryOptions,
} from '@tanstack/react-query';
import {
  FILE_INVITATIONS_FOR_YOU_LIMIT,
  INVITATIONS_FOR_YOU_LIMIT,
  isFileInvitationForYou,
  isWorkspaceInvitationForYou,
} from '@/lib/invitations-for-you';
import { readListPages } from '@/lib/list-pages';
import { type PlanOffers, planOffers } from '@/lib/plan-offers';
import { warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';
import { noteRetainedAssetUsage } from '@/lib/storage-usage-store';
import { noteBrainStatusChanges } from './brain-status-telemetry';
import { walkEveryPage } from './page-walk';
import { isReopeningBrain, withoutReopeningBrains } from './reopening-brains';
import { retryTransientOnceWhileOnline } from './resource-error';
import type { AccountSession } from './session-actions';
import {
  type BrainBytesSort,
  OLDEST_WORKSPACES_FIRST,
  type SettingsLayerScope,
  settingsKeys,
  settingsScopeKey,
} from './settings-keys';
import type { SettingsWriteClients } from './settings-write';
import { pickablePeoplePage } from './workspace-people';

type AccountClients = Pick<SettingsWriteClients, 'accountApi'>;

const AUTHORIZED_LIST_FRESH_MS = 60_000;
const PLAN_OFFERS_FRESH_MS = 300_000;

function unreadableSettings(procedure: string, fields: readonly string[] = ['settings']): never {
  warnUnreadablePublicApiResponse('settings', procedure, null, fields);
  throw new Error(unreadableAnswerGuidance());
}

export function decodeBrainSettingsResponse(
  answer: unknown,
  procedure: 'brains.settings.get' | 'brains.settings.update',
) {
  const reading = readBrainSettingsAnswer(BRAIN_SETTINGS, answer);
  if (!reading)
    return unreadableSettings(procedure, settingsAnswerIssues('file', BRAIN_SETTINGS, answer));
  if (procedure === 'brains.settings.update' && reading.unreadable !== undefined)
    return unreadableSettings(procedure);
  return reading;
}

export function decodeAccountSettingsResponse(answer: unknown, procedure: string) {
  return (
    readCloudAccountRows(ACCOUNT_SETTINGS, answer) ??
    unreadableSettings(procedure, settingsAnswerIssues('cloud-account', ACCOUNT_SETTINGS, answer))
  );
}

export function decodeLocalMySettingsResponse(
  answer: unknown,
  procedure: 'me.settings.get' | 'me.settings.update',
) {
  const reading = readLocalMySettingsAnswer(ACCOUNT_SETTINGS, answer);
  if (!reading)
    return unreadableSettings(
      procedure,
      settingsAnswerIssues('local-my', ACCOUNT_SETTINGS, answer),
    );
  if (
    procedure === 'me.settings.update' &&
    (reading.unreadable !== undefined || reading.cloudUnreachable !== undefined)
  )
    return unreadableSettings(procedure);
  return reading;
}

export function decodeSettingsResponse<L extends SettingsList>(
  list: L,
  answer: unknown,
  procedure:
    | 'device.settings.get'
    | 'device.settings.update'
    | 'device.brains.settings.get'
    | 'device.brains.settings.update',
) {
  const reading = readSettingsAnswer(list, answer);
  if (!reading) return unreadableSettings(procedure, settingsAnswerIssues('file', list, answer));
  if (procedure.endsWith('.update') && reading.unreadable !== undefined)
    return unreadableSettings(procedure);
  return reading;
}

export async function readAllPages<TItem>(
  pages: AsyncIterable<TItem>,
): Promise<{ items: TItem[]; nextCursor: null }> {
  const items: TItem[] = [];
  for await (const item of pages) items.push(item);
  return { items, nextCursor: null };
}

export class SessionListIncomplete extends Error {
  override name = 'SessionListIncomplete';
  readonly read: readonly AccountSession[];
  constructor(read: readonly AccountSession[], options: { readonly cause: unknown }) {
    super('A later page of your sessions could not be read.', options);
    this.read = read;
  }
}

function retryIncompleteOnceWhileOnline(failureCount: number, error: DefaultError): boolean {
  return retryTransientOnceWhileOnline(
    failureCount,
    error instanceof SessionListIncomplete && error.cause instanceof Error ? error.cause : error,
  );
}

type Workspace = PublicApiOutputs['workspaces']['list']['items'][number];
export type KnownWorkspace = Exclude<Workspace, { kind: 'unknown' }>;

function knownWorkspace(workspace: Workspace): KnownWorkspace {
  if (workspace.kind === 'unknown') throw new Error('Unrecognized workspace type.');
  return workspace;
}

export async function readWorkspaces(clients: AccountClients, signal?: AbortSignal) {
  const page = await readAllPages(
    paginate(
      (input) => clients.accountApi.workspaces.list(input, { signal }),
      OLDEST_WORKSPACES_FIRST,
    ),
  );
  const otherWorkspaces = page.items.filter((entry) => entry.kind === 'unknown');
  return {
    ...page,
    items: knownRows(page.items),
    ...(otherWorkspaces.length ? { otherWorkspaces } : {}),
  };
}

export function workspaceListReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'workspace'>, 'accountId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).workspaces(),
    queryFn: ({ signal }) => readWorkspaces(clients, signal),
    networkMode: 'offlineFirst',
    staleTime: AUTHORIZED_LIST_FRESH_MS,
    retry: retryTransientOnceWhileOnline,
  });
}

export function workspaceReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'workspace'>, 'accountId' | 'workspaceId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).workspace(scope.workspaceId),
    queryFn: ({ signal }) =>
      clients.accountApi.workspaces
        .get({ workspaceId: scope.workspaceId }, { signal })
        .then(knownWorkspace),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export function workspaceUsageReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'workspace'>, 'accountId' | 'workspaceId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).workspaceUsage(scope.workspaceId),
    queryFn: ({ signal }) =>
      clients.accountApi.workspaces
        .get({ workspaceId: scope.workspaceId, includeUsage: true }, { signal })
        .then(knownWorkspace),
    meta: { channels: ['capacity'] },
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

type ListedBrain = PublicApiOutputs['brains']['list']['items'][number];

function endsRecentRead(brain: ListedBrain): boolean {
  return (brain.lastOpenedAt ?? null) === null || brain.status === 'ready';
}

export function lastOpenedReadyBrainReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'workspace'>, 'accountId' | 'workspaceId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).lastOpenedReadyBrain(scope.workspaceId),
    queryFn: async ({ signal }) => {
      const items: ListedBrain[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await clients.accountApi.brains.list(
          {
            workspaceId: scope.workspaceId,
            sortBy: 'lastOpenedAt',
            sortOrder: 'desc',
            limit: 1,
            ...(cursor === undefined ? {} : { cursor }),
          },
          { signal },
        );
        for (const brain of page.items) {
          if (isReopeningBrain(brain)) continue;
          items.push(brain);
          if (endsRecentRead(brain)) return { items, nextCursor: page.nextCursor };
        }
        if (page.nextCursor === null) return { items, nextCursor: null };
        cursor = page.nextCursor;
      }
    },
    networkMode: 'offlineFirst',
    staleTime: AUTHORIZED_LIST_FRESH_MS,
    retry: retryTransientOnceWhileOnline,
  });
}

export function largestBrainsReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'workspace'>, 'accountId' | 'workspaceId'>,
  sortBy: BrainBytesSort = 'size',
) {
  return infiniteQueryOptions({
    queryKey: settingsKeys(scope.accountId).largestBrains(scope.workspaceId, sortBy),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const items: ListedBrain[] = [];
      let cursor = pageParam;
      for (;;) {
        const page = await clients.accountApi.brains.list(
          {
            workspaceId: scope.workspaceId,
            includeUsage: true,
            sortBy,
            sortOrder: 'desc',
            limit: PAGE_LIMIT_DEFAULT,
            ...(cursor === undefined ? {} : { cursor }),
          },
          { signal },
        );
        items.push(...page.items.filter((brain) => !isReopeningBrain(brain)));
        if (items.length >= PAGE_LIMIT_DEFAULT || page.nextCursor === null)
          return { items, nextCursor: page.nextCursor };
        cursor = page.nextCursor;
      }
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export function workspaceRosterReadOptions(
  clients: AccountClients,
  scope: SettingsLayerScope<'workspace'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).workspaceRoster(scope.workspaceId),
    queryFn: ({ signal }) =>
      readAllPages(
        paginate((input) => clients.accountApi.workspaces.members.list(input, { signal }), {
          workspaceId: scope.workspaceId,
          status: 'all' as const,
        }),
      ),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

const ACTIVE_MEMBERS_WITHOUT_ACCOUNT = ['workspace-active-members', 'no-account'] as const;

export function workspaceActiveMembersReadOptions(
  connect: () => Promise<AccountClients>,
  scope: { readonly accountId: string | null; readonly workspaceId: string },
) {
  const { accountId, workspaceId } = scope;
  return queryOptions({
    queryKey:
      accountId === null
        ? ACTIVE_MEMBERS_WITHOUT_ACCOUNT
        : settingsKeys(accountId).workspaceActiveMembers(workspaceId),
    queryFn: async ({ signal }) => {
      if (accountId === null) throw new Error('Workspace members are read only for an account.');
      const { accountApi } = await connect();
      return readAllPages(
        paginate((input) => accountApi.workspaces.members.list(input, { signal }), {
          workspaceId,
          status: 'active' as const,
        }),
      );
    },
    enabled: accountId !== null,
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export function workspacePickablePeopleReadOptions(
  connect: () => Promise<AccountClients>,
  scope: { readonly accountId: string | null; readonly workspaceId: string },
) {
  return {
    ...workspaceActiveMembersReadOptions(connect, scope),
    select: pickablePeoplePage,
  };
}

export function workspaceInvitationsReadOptions(
  clients: AccountClients,
  scope: SettingsLayerScope<'workspace'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).workspaceInvitations(scope.workspaceId),
    queryFn: ({ signal }) =>
      readAllPages(
        paginate((input) => clients.accountApi.workspaces.invitations.list(input, { signal }), {
          workspaceId: scope.workspaceId,
        }),
      ),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export function workspaceSentInvitationsReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'workspace'>, 'accountId' | 'workspaceId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).workspaceSentInvitations(scope.workspaceId),
    queryFn: ({ signal }) =>
      readAllPages(
        paginate((input) => clients.accountApi.workspaces.invitations.list(input, { signal }), {
          workspaceId: scope.workspaceId,
          sender: 'me' as const,
          status: 'pending' as const,
        }),
      ),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export function brainInvitationsReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'project'>, 'accountId' | 'workspaceId' | 'brainId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).brainInvitations(scope.brainId),
    queryFn: ({ signal }) =>
      readAllPages(
        paginate((input) => clients.accountApi.workspaces.invitations.list(input, { signal }), {
          workspaceId: scope.workspaceId,
          brainId: scope.brainId,
          kind: 'workspace' as const,
        }),
      ),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export function workspaceCompanyDomainsReadOptions(
  clients: AccountClients,
  scope: SettingsLayerScope<'workspace'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).workspaceCompanyDomains(scope.workspaceId),
    queryFn: ({ signal }) =>
      readAllPages(
        paginate((input) => clients.accountApi.workspaces.companyDomains.list(input, { signal }), {
          workspaceId: scope.workspaceId,
        }),
      ),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export function brainReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'project'>, 'accountId' | 'brainId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).brain(scope.brainId),
    queryFn: ({ signal }) =>
      clients.accountApi.brains
        .get({ brainId: scope.brainId }, { signal })
        .then((brain) => onlyCloudBrain(brain)),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export async function readPlanOffers(
  clients: AccountClients,
  signal: AbortSignal,
): Promise<PlanOffers> {
  const [plans, trialOffers] = await Promise.all([
    readAllPages(paginate((input) => clients.accountApi.plans.list(input, { signal }), {})),
    readAllPages(paginate((input) => clients.accountApi.trialOffers.list(input, { signal }), {})),
  ]);
  return planOffers(plans.items, trialOffers.items, Date.now());
}

export function planOffersReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'workspace'>, 'accountId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).planOffers(),
    queryFn: ({ signal }) => readPlanOffers(clients, signal),
    networkMode: 'offlineFirst',
    staleTime: PLAN_OFFERS_FRESH_MS,
    retry: retryTransientOnceWhileOnline,
  });
}

export function planReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'workspace'>, 'accountId'>,
  planId: string,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).plan(planId),
    queryFn: ({ signal }) => clients.accountApi.plans.get({ planId }, { signal }),
    networkMode: 'offlineFirst',
    staleTime: PLAN_OFFERS_FRESH_MS,
    retry: retryTransientOnceWhileOnline,
  });
}

export function invitationsForYouReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'account'>, 'accountId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).invitationsForYou(),
    queryFn: ({ signal }) => readInvitationsForYou(clients, signal),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export async function readInvitationsForYou(clients: AccountClients, signal?: AbortSignal) {
  const page = await clients.accountApi.me.invitations.list(
    { kind: 'workspace', limit: INVITATIONS_FOR_YOU_LIMIT, includeTotalCount: true },
    { signal },
  );
  return { ...page, items: page.items.filter(isWorkspaceInvitationForYou) };
}

export function fileInvitationsForYouReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'account'>, 'accountId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).fileInvitationsForYou(),
    queryFn: async ({ signal }) => {
      const page = await clients.accountApi.me.invitations.list(
        { kind: 'document', limit: FILE_INVITATIONS_FOR_YOU_LIMIT },
        { signal },
      );
      return { ...page, items: page.items.filter(isFileInvitationForYou) };
    },
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export function companyWorkspacesReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'account'>, 'accountId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).companyWorkspaces(),
    queryFn: ({ signal }) =>
      readAllPages(
        paginate((input) => clients.accountApi.me.joinableWorkspaces.list(input, { signal }), {
          limit: PAGE_LIMIT_MAX,
        }),
      ),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export function workspaceBrainsReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'workspace'>, 'accountId' | 'workspaceId'>,
) {
  const queryKey = settingsKeys(scope.accountId).brains(scope.workspaceId);
  return queryOptions({
    queryKey,
    queryFn: async ({ signal, client }) => {
      const listed = await readAllPages(
        paginate((input) => clients.accountApi.brains.list(input, { signal }), {
          workspaceId: scope.workspaceId,
        }),
      );
      const read = { nextCursor: listed.nextCursor, ...withoutReopeningBrains(listed.items) };
      noteBrainStatusChanges(client.getQueryData<typeof read>(queryKey)?.items, read.items);
      return read;
    },
    networkMode: 'offlineFirst',
    staleTime: AUTHORIZED_LIST_FRESH_MS,
    refetchOnWindowFocus: 'always',
    retry: retryTransientOnceWhileOnline,
  });
}

export function brainUsageReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'project'>, 'accountId' | 'brainId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).brainUsage(scope.brainId),
    queryFn: ({ signal }) =>
      clients.accountApi.brains
        .get({ brainId: scope.brainId, includeUsage: true }, { signal })
        .then((brain) => {
          if (brain.kind !== 'cloud') return null;
          noteRetainedAssetUsage(brain.usage?.retainedAssetStorage);
          return brain.usage ?? null;
        }),
    meta: { channels: ['capacity'] },
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

const LISTING_ATTEMPTS = 3;

export async function readPagesRestartingOnConflict<TItem>(pages: () => AsyncIterable<TItem>) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readAllPages(pages());
    } catch (error) {
      const failure = classifyPublicApiError(error);
      if (attempt >= LISTING_ATTEMPTS || failure.source !== 'api' || failure.code !== 'CONFLICT')
        throw error;
    }
  }
}

function readMemberPages(
  clients: AccountClients,
  input: { readonly brainId: string; readonly accessFrom?: 'brain' | 'workspace' },
  signal: AbortSignal | undefined,
) {
  return readPagesRestartingOnConflict(() =>
    paginate((page) => clients.accountApi.brains.members.list(page, { signal }), {
      ...input,
      limit: PAGE_LIMIT_MAX,
    }),
  );
}

export async function readBrainMembers(
  clients: AccountClients,
  brainId: string,
  signal?: AbortSignal,
) {
  const { items } = await readMemberPages(clients, { brainId, accessFrom: 'brain' }, signal);
  return {
    items: items.map((member) => {
      if (member.etag === null) throw new Error('Direct brain role has no etag.');
      return { ...member, etag: member.etag };
    }),
  };
}

export function readWorkspaceBrainAccess(
  clients: AccountClients,
  brainId: string,
  signal?: AbortSignal,
) {
  return readMemberPages(clients, { brainId, accessFrom: 'workspace' }, signal);
}

export function readEveryoneWithBrainAccess(
  clients: AccountClients,
  brainId: string,
  signal?: AbortSignal,
) {
  return readMemberPages(clients, { brainId }, signal);
}

const BRAIN_MEMBERS_WITHOUT_ACCOUNT = ['project-members', 'no-account'] as const;

export function brainMembersReadOptions(
  connect: () => Promise<AccountClients>,
  scope: { readonly accountId: string | null; readonly brainId: string },
) {
  const { accountId, brainId } = scope;
  return queryOptions({
    queryKey:
      accountId === null
        ? BRAIN_MEMBERS_WITHOUT_ACCOUNT
        : settingsKeys(accountId).brainMembers(brainId),
    queryFn: async ({ signal }) => {
      if (accountId === null)
        throw new Error('The members of a brain are read only for an account.');
      return readBrainMembers(await connect(), brainId, signal);
    },
    enabled: accountId !== null,
    networkMode: 'offlineFirst',
    staleTime: 0,
    retry: retryTransientOnceWhileOnline,
  });
}

export function brainAudienceReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'project'>, 'accountId' | 'brainId'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).brainAudience(scope.brainId),
    queryFn: ({ signal }) =>
      clients.accountApi.brains.audience.get({ brainId: scope.brainId }, { signal }),
    networkMode: 'offlineFirst',
    staleTime: 0,
    retry: retryTransientOnceWhileOnline,
  });
}

export function brainTransferPreviewReadOptions(
  clients: AccountClients,
  scope: Pick<SettingsLayerScope<'project'>, 'accountId' | 'brainId'>,
  target: { readonly workspaceId: string; readonly audience: BrainAudience } | null,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).brainTransferPreview(
      scope.brainId,
      target?.workspaceId ?? '',
      target?.audience ?? 'restricted',
    ),
    queryFn: ({ signal }) => {
      if (target === null) throw new Error('A transfer preview needs a target workspace.');
      return clients.accountApi.brains.previewTransfer(
        {
          brainId: scope.brainId,
          targetWorkspaceId: target.workspaceId,
          audience: target.audience,
        },
        { signal },
      );
    },
    enabled: target !== null,
    networkMode: 'offlineFirst',
    staleTime: 0,
    retry: retryTransientOnceWhileOnline,
  });
}

export function brainSitePagesReadOptions(
  clients: AccountClients,
  scope: SettingsLayerScope<'project'>,
) {
  return queryOptions({
    queryKey: settingsKeys(scope.accountId).brainSitePages(scope.brainId),
    queryFn: ({ signal }) =>
      readAllPages(
        paginate((input) => clients.accountApi.brains.site.pages.list(input, { signal }), {
          brainId: scope.brainId,
          limit: PAGE_LIMIT_MAX,
        }),
      ),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export type LargestFileKind = 'documents' | 'assets';

export const LARGEST_FILES_LIMIT = 50;

const LISTED_KIND = {
  documents: 'document',
  assets: 'asset',
} as const satisfies Readonly<Record<LargestFileKind, FileKind>>;

export interface LargestFile {
  readonly id: string;
  readonly path: string;
  readonly size: number;
  readonly historyBytes: number;
}

export interface LargestFiles {
  readonly items: readonly LargestFile[];
  readonly complete: boolean;
}

export function largestFilesKey(scope: SettingsLayerScope<'project'>) {
  return [...settingsScopeKey(scope), 'ok-largest-files'] as const;
}

export function largestFilesOfKindKey(
  scope: SettingsLayerScope<'project'>,
  kind: LargestFileKind,
): QueryKey {
  return [...largestFilesKey(scope), kind];
}

const LISTING_RESTARTS = 3;

export async function readLargestFiles(
  clients: Pick<SettingsWriteClients, 'brainApi'>,
  scope: SettingsLayerScope<'project'>,
  kind: LargestFileKind,
  signal?: AbortSignal,
): Promise<LargestFiles> {
  const page = async (cursor: string | undefined) => {
    const answer = await clients.brainApi(scope).brains.files.list(
      {
        params: { brainId: scope.brainId },
        query: {
          kind: [LISTED_KIND[kind]],
          recursive: true,
          sortBy: 'sizeWithHistory',
          sortOrder: 'desc',
          limit: LARGEST_FILES_LIMIT,
          ...(cursor === undefined ? {} : { cursor }),
        },
        headers: {},
      },
      { signal },
    );
    if (answer.status !== 200)
      throw new Error('The file list answered a read that sent no ETag with 304.');
    return {
      items: answer.body.items.flatMap((item): LargestFile[] =>
        item.kind === 'document' || (item.kind === 'asset' && item.status === 'complete')
          ? [{ id: item.id, path: item.path, size: item.size, historyBytes: item.historyBytes }]
          : [],
      ),
      nextCursor: answer.body.nextCursor,
    };
  };
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { items, truncated } = await readListPages(page, LARGEST_FILES_LIMIT);
      return { items, complete: !truncated };
    } catch (error) {
      if (attempt >= LISTING_RESTARTS || !isListingCursorRefused(error)) throw error;
    }
  }
}

export function largestFilesOptions(
  clients: Pick<SettingsWriteClients, 'brainApi'>,
  scope: SettingsLayerScope<'project'>,
  kind: LargestFileKind,
) {
  return queryOptions({
    queryKey: largestFilesOfKindKey(scope, kind),
    queryFn: ({ signal }) => readLargestFiles(clients, scope, kind, signal),
    networkMode: 'offlineFirst',
    staleTime: 0,
    retry: retryTransientOnceWhileOnline,
  });
}

export function accountSessionsReadOptions(clients: AccountClients, accountId: string) {
  return queryOptions({
    queryKey: settingsKeys(accountId).sessions(),
    queryFn: async ({ signal }) => {
      const walk = await walkEveryPage(
        (request) => clients.accountApi.me.sessions.list(request, { signal }),
        signal,
      );
      const items = walk.pages.flatMap((page) => page.items);
      if (!walk.complete) throw new SessionListIncomplete(knownRows(items), { cause: walk.cause });
      return { items, nextCursor: null };
    },
    networkMode: 'offlineFirst',
    retry: retryIncompleteOnceWhileOnline,
  });
}
