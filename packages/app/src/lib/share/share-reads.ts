import {
  type BrainAudience,
  BrainCapabilitiesSchema,
  type BrainCapabilityList,
  type CloudBrain,
  classifyPublicApiError,
  createPublicApiClient,
  DocumentAccessManagementRefusalSchema,
  type DocumentGeneralAccess,
  onlyCloudBrain,
  type PublicApiClient,
  type PublicApiOutputs,
  paginate,
  type UnknownVariant,
  workspaceIdentity,
} from '@inkeep/openknowledge-core/public-api';
import type { QueryKey } from '@tanstack/react-query';
import { connectBrainApi } from '@/lib/brain-api-support';
import { getBrowserBrainPrincipal, publicApiBrainId } from '@/lib/brain-capabilities';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { type QueryAnswer, recentQueryAnswer } from '@/lib/data/query-client';
import { OLDEST_WORKSPACES_FIRST, settingsKeys } from '@/lib/data/settings-keys';
import { readAllPages, type readWorkspaces } from '@/lib/data/settings-reads';
import { retryAfterOf, v1Failure } from '@/lib/data/sources';
import { pageAccountId } from '@/lib/page-account';
import { connectPublicApi } from '@/lib/public-api-client';
import { warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { defineResource, loadResource, type ResourceFetchContext, seconds } from '../data/resource';
import { ResourceError } from '../data/resource-error';

type DocumentAccessRead = PublicApiOutputs['brains']['documents']['access']['list'];
export type DocumentAccessPerson = Exclude<DocumentAccessRead['items'][number], UnknownVariant>;
type ListedInvitation = PublicApiOutputs['workspaces']['invitations']['list']['items'][number];
export type PendingFileInvitation = Extract<ListedInvitation, { readonly kind: 'document' }>;
export type ShareBrainRead = Omit<CloudBrain, 'capabilities'> & {
  readonly capabilities: BrainCapabilityList | null;
};
export type DirectoryMember =
  PublicApiOutputs['workspaces']['members']['list']['items'][number]['user'];

export type GeneralAccess = DocumentGeneralAccess;

export interface DocumentAccess {
  readonly audience: BrainAudience;
  readonly generalAccess: GeneralAccess | 'unrecognized';
  readonly generalAccessEtag: string;
  readonly people: readonly DocumentAccessPerson[];
  readonly otherGrants?: readonly UnknownVariant[];
}

const PAGE_LIMIT = 100;
const SHARE_WORKSPACES_FRESH_MS = seconds(300);
const CURSOR_RESTARTS = 5;

async function accountRead<T>(
  context: ResourceFetchContext,
  procedure: string,
  read: (api: PublicApiClient, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  let retryAfter: number | undefined;
  const api = await connectPublicApi({
    validation: 'except-outputs',
    observe: (response) => {
      retryAfter = retryAfterOf(response);
    },
  });
  if (api === undefined)
    throw new ResourceError('No public API client is available in this window', {
      status: null,
      source: 'client',
    });
  try {
    return await read(api, context.signal);
  } catch (error) {
    if (context.signal.aborted) throw error;
    throw v1Failure(procedure, error, retryAfter);
  }
}

function pageAccountAnswer<T>(
  keyOf: (accountId: string) => QueryKey,
  maxAgeMs: number,
): QueryAnswer<T> | undefined {
  const accountId = pageAccountId();
  if (accountId === null || getBrowserBrainPrincipal()?.id !== accountId) return undefined;
  return recentQueryAnswer<T>(keyOf(accountId), maxAgeMs);
}

function currentBrainId(): string {
  const brainId = publicApiBrainId();
  if (brainId === null)
    throw new ResourceError('No Cloud brain is open', { status: null, source: 'client' });
  return brainId;
}

function restartsFromFirstPage(error: unknown): boolean {
  const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
  const classification = classifyPublicApiError(cause);
  if (classification.kind !== 'conflict' || !classification.defined) return false;
  const refusal = DocumentAccessManagementRefusalSchema.safeParse(classification.data).data;
  return refusal?.reason === 'cursor_stale';
}

const ACCESS_LIST_PROCEDURE = 'brains.documents.access.list';

function knownAudience(audience: string): BrainAudience | null {
  return audience === 'team' || audience === 'restricted' ? audience : null;
}

function knownGeneralAccess(generalAccess: string): DocumentAccess['generalAccess'] {
  return generalAccess === 'restricted' || generalAccess === 'workspace'
    ? generalAccess
    : 'unrecognized';
}

async function readAllAccess(
  context: ResourceFetchContext,
  documentId: string,
): Promise<DocumentAccess> {
  let retryAfter: number | undefined;
  const { brainId, api } = await connectBrainApi('except-outputs', {
    observe: (response) => {
      retryAfter = retryAfterOf(response);
    },
  }).catch((error: unknown) => {
    throw v1Failure(ACCESS_LIST_PROCEDURE, error, undefined);
  });
  try {
    const people: DocumentAccessPerson[] = [];
    const otherGrants: UnknownVariant[] = [];
    let first: DocumentAccessRead | null = null;
    let cursor: string | null = null;
    do {
      const page: DocumentAccessRead = await api.brains.documents.access.list(
        {
          brainId,
          documentId,
          limit: PAGE_LIMIT,
          ...(cursor === null ? {} : { cursor }),
        },
        { signal: context.signal },
      );
      if (first === null) first = page;
      for (const entry of page.items) {
        if (entry.kind === 'unknown') otherGrants.push(entry);
        else people.push(entry);
      }
      cursor = page.nextCursor;
    } while (cursor !== null);
    const generalAccess = knownGeneralAccess(first.generalAccess);
    return {
      audience:
        knownAudience(first.brain.audience) ??
        (generalAccess === 'workspace' ? 'team' : 'restricted'),
      generalAccess,
      generalAccessEtag: first.etag,
      people,
      ...(otherGrants.length > 0 ? { otherGrants } : {}),
    };
  } catch (error) {
    if (context.signal.aborted) throw error;
    throw v1Failure(ACCESS_LIST_PROCEDURE, error, retryAfter);
  }
}

async function currentAccess(
  context: ResourceFetchContext,
  documentId: string,
): Promise<DocumentAccess> {
  for (let restart = 0; ; restart += 1) {
    try {
      return await readAllAccess(context, documentId);
    } catch (error) {
      if (restart === CURSOR_RESTARTS || !restartsFromFirstPage(error) || context.signal.aborted)
        throw error;
    }
  }
}

export const documentAccess = defineResource({
  name: 'document-access',
  version: 1,
  scope: 'project',
  fresh: seconds(30),
  channels: ['project-authorization'],
  fetch: (context, documentId: string) => currentAccess(context, documentId),
});

export const documentInvitations = defineResource({
  name: 'document-invitations',
  version: 1,
  scope: 'project',
  fresh: seconds(30),
  channels: ['project-authorization'],
  fetch: async (context, documentId: string): Promise<readonly PendingFileInvitation[]> => {
    const brainId = currentBrainId();
    const brain = await loadResource(shareBrain, {});
    if (brain === undefined)
      throw new ResourceError('No Cloud brain is open', { status: null, source: 'client' });
    return accountRead(context, 'workspaces.invitations.list', async (api, signal) => {
      const { items } = await readAllPages(
        paginate((input) => api.workspaces.invitations.list(input, { signal }), {
          workspaceId: brain.workspaceId,
          brainId,
          kind: 'document' as const,
          status: 'pending' as const,
          documentId,
          limit: PAGE_LIMIT,
        }),
      );
      return items.filter((item): item is PendingFileInvitation => item.kind === 'document');
    });
  },
});

export const shareBrain = defineResource({
  name: 'share-project',
  version: 1,
  scope: 'project',
  fresh: seconds(60),
  channels: ['project-authorization'],
  fetch: (context): Promise<ShareBrainRead> => {
    const brainId = currentBrainId();
    return accountRead(context, 'brains.get', (api, signal) =>
      api.brains
        .get({ brainId }, { signal })
        .then((brain) => decodedShareBrain(onlyCloudBrain(brain))),
    );
  },
});

function decodedShareBrain(brain: CloudBrain): ShareBrainRead {
  const capabilities = BrainCapabilitiesSchema.safeParse(brain.capabilities);
  if (capabilities.success) return { ...brain, capabilities: capabilities.data };
  warnUnreadablePublicApiResponse(
    'share',
    'brains.get',
    200,
    capabilities.error.issues.map(({ path }) => ['capabilities', ...path].join('.')),
  );
  return { ...brain, capabilities: null };
}

type WorkspaceEntry = NonNullable<ReturnType<typeof workspaceIdentity>>;

function shareWorkspaceEntries(
  rows: readonly PublicApiOutputs['workspaces']['list']['items'][number][],
) {
  return rows.map(workspaceIdentity).filter((row) => row !== undefined);
}

export async function loadCloudBrainShareAddress(
  brain: CloudBrainRef,
): Promise<{ readonly brain: CloudBrain; readonly workspaces: readonly WorkspaceEntry[] }> {
  const brainApi = createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation: 'except-outputs',
    ...configuredClients().cloudBrain(brain).transport,
  });
  const accountApi = createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation: 'except-outputs',
    ...configuredClients().account(brain.account).transport,
  });
  const [brainRead, workspaces] = await Promise.all([
    brainApi.brains.get({ brainId: brain.brainId }).then((read) => onlyCloudBrain(read)),
    readAllPages(
      paginate((input) => accountApi.workspaces.list(input), {
        limit: PAGE_LIMIT,
        ...OLDEST_WORKSPACES_FIRST,
      }),
    ),
  ]);
  return { brain: brainRead, workspaces: shareWorkspaceEntries(workspaces.items) };
}

export const shareWorkspaces = defineResource({
  name: 'share-workspaces',
  version: 1,
  scope: 'account',
  fresh: SHARE_WORKSPACES_FRESH_MS,
  initial: () => {
    const answer = pageAccountAnswer<Awaited<ReturnType<typeof readWorkspaces>>>(
      (accountId) => settingsKeys(accountId).workspaces(),
      SHARE_WORKSPACES_FRESH_MS,
    );
    if (answer === undefined) return undefined;
    const { items, otherWorkspaces = [] } = answer.data;
    return {
      data: shareWorkspaceEntries([...items, ...otherWorkspaces]),
      answeredAt: answer.answeredAt,
    };
  },
  fetch: (context): Promise<readonly WorkspaceEntry[]> =>
    accountRead(context, 'workspaces.list', async (api, signal) => {
      const { items } = await readAllPages(
        paginate((input) => api.workspaces.list(input, { signal }), {
          limit: PAGE_LIMIT,
          ...OLDEST_WORKSPACES_FIRST,
        }),
      );
      return shareWorkspaceEntries(items);
    }),
});

export async function shareAccountClients(): Promise<{ readonly accountApi: PublicApiClient }> {
  const accountApi = await connectPublicApi({ validation: 'except-outputs' });
  if (accountApi === undefined)
    throw new ResourceError('No public API client is available in this window', {
      status: null,
      source: 'client',
    });
  return { accountApi };
}
