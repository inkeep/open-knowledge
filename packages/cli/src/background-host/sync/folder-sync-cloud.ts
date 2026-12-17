import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import {
  type BrainAudience,
  ClientOutdatedRefusalSchema,
  can,
  classifyPublicApiError,
  createPublicApiClient,
  decodeRefusal,
  knownBrainAudience,
  onlyCloudBrain,
  paginate,
  publicApiCallMayHaveApplied,
  publicApiChangeMayHaveApplied,
  readWorkspaceCapabilities,
  scopeNotFoundResource,
  workspaceIdentity,
} from '@inkeep/openknowledge-core/public-api';
import {
  knownWorkspaceKind,
  type WorkspaceKind,
} from '@inkeep/openknowledge-core/public-api-values';
import type { FolderSyncRefusalCode } from '@inkeep/openknowledge-core/server';
import { cloudAppVersionHeaders } from '../../brain/app-version.ts';
import { brainCliUpdateAdvice } from '../../brain/running-product.ts';

export interface CloudWorkspace {
  readonly id: string;
  readonly alias: string;
  readonly name: string;
  readonly kind: WorkspaceKind | null;
  readonly canCreateBrains: boolean;
}

export interface CloudBrain {
  readonly id: string;
  readonly name: string;
  readonly alias: string;
  readonly workspaceId: string;
  readonly audience: BrainAudience | null;
  readonly url: string | null;
  readonly projectUrl: string | null;
  readonly creationFailed: boolean;
}

export type CloudCall<T> =
  | { readonly kind: 'answered'; readonly value: T }
  | {
      readonly kind: 'refused';
      readonly code: FolderSyncRefusalCode;
      readonly message: string;
      readonly sent: 'not-applied' | 'unknown';
      readonly retryable: boolean;
    };

export type BrainCreation = {
  readonly status: 'pending' | 'succeeded' | 'failed';
};

export interface FolderSyncCloud {
  readonly origin: string;
  workspaces(): Promise<CloudCall<readonly CloudWorkspace[]>>;
  workspaceAlias(workspaceId: string): Promise<CloudCall<string | null>>;
  previewAlias(workspaceId: string, name: string): Promise<CloudCall<string>>;
  createBrain(input: {
    readonly workspaceId: string;
    readonly name: string;
    readonly alias: string;
    readonly idempotencyKey: string;
  }): Promise<CloudCall<{ readonly brainId: string; readonly failed?: true }>>;
  creation(brainId: string): Promise<CloudCall<BrainCreation>>;
  brain(brainId: string): Promise<CloudCall<CloudBrain>>;
}

const TRANSIENT_KINDS: ReadonlySet<string> = new Set([
  'rate-limited',
  'timeout',
  'aborted',
  'unavailable',
  'internal',
]);

function refusalOf(
  error: unknown,
  signInCode: FolderSyncRefusalCode,
  otherCode: FolderSyncRefusalCode,
  change: boolean,
): CloudCall<never> {
  const failure = classifyPublicApiError(error);
  if (failure.source === 'unknown') throw error;
  const message = error instanceof Error ? error.message : String(error);
  const mayHaveApplied = change
    ? publicApiChangeMayHaveApplied(failure)
    : publicApiCallMayHaveApplied(failure);
  const sent = mayHaveApplied ? 'unknown' : 'not-applied';
  const refused = (code: FolderSyncRefusalCode, retryable: boolean): CloudCall<never> => ({
    kind: 'refused',
    code,
    message,
    sent,
    retryable,
  });
  if (failure.source === 'response') return refused('cloud-unavailable', false);
  if (failure.source === 'transport' || failure.source === 'gateway')
    return refused('cloud-unavailable', true);
  if (failure.source === 'client')
    return failure.kind === 'invalid-request'
      ? refused('invalid-arguments', false)
      : refused('cloud-unavailable', true);
  if (TRANSIENT_KINDS.has(failure.kind)) return refused('cloud-unavailable', true);
  const outdated =
    failure.kind === 'client-outdated'
      ? ClientOutdatedRefusalSchema.safeParse(failure.data).data
      : undefined;
  if (outdated !== undefined)
    return {
      kind: 'refused',
      code: 'client-outdated',
      message: `This OpenKnowledge app (${outdated.appVersion}) is older than OpenKnowledge Cloud supports (${outdated.minAppVersion} or newer), so nothing ran. ${brainCliUpdateAdvice()}, then try again.`,
      sent,
      retryable: false,
    };
  if (failure.code === 'UNAUTHORIZED') return refused(signInCode, false);
  if (failure.code === 'FORBIDDEN') return refused('brain-action-permission', false);
  if (scopeNotFoundResource(error) === 'workspace')
    return {
      kind: 'refused',
      code: 'workspace-required',
      message: 'The workspace this brain was going to is no longer available to this account.',
      sent,
      retryable: false,
    };
  if (failure.code === 'NOT_FOUND') return refused('cloud-brain-required', false);
  if (
    failure.code === 'CONFLICT' &&
    failure.defined &&
    decodeRefusal(failure.data).reason === 'alias_taken'
  )
    return refused('alias-taken', false);
  return refused(otherCode, false);
}

export function folderSyncCloud(options: {
  readonly origin: string;
  readonly token: string;
  readonly signInCode: FolderSyncRefusalCode;
  readonly fetch?: typeof fetch;
}): FolderSyncCloud {
  const send = options.fetch ?? fetch;
  const api = createPublicApiClient({
    connection: { connectionType: 'folder_sync' },
    validation: 'except-outputs',
    origin: options.origin,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${options.token}`,
      ...cloudAppVersionHeaders(),
    },
    fetch: (url, init) => send(String(url), { ...init, cache: 'no-store' }),
  });
  const call = async <T>(
    work: () => Promise<T>,
    otherCode: FolderSyncRefusalCode = 'cloud-unavailable',
    change = false,
  ): Promise<CloudCall<T>> => {
    try {
      return { kind: 'answered', value: await work() };
    } catch (error) {
      return refusalOf(error, options.signInCode, otherCode, change);
    }
  };
  return {
    origin: options.origin,
    workspaces: () =>
      call(async () => {
        const workspaces: CloudWorkspace[] = [];
        for await (const item of paginate(api.workspaces.list, { limit: 100 })) {
          if (item.kind === 'unknown') {
            const identity = workspaceIdentity(item);
            if (identity) workspaces.push({ ...identity, kind: null, canCreateBrains: false });
            continue;
          }
          workspaces.push({
            id: item.id,
            alias: item.alias,
            name: item.name,
            kind: knownWorkspaceKind(item.kind) ?? null,
            canCreateBrains: can(readWorkspaceCapabilities(item.capabilities), 'createBrains'),
          });
        }
        return workspaces;
      }),
    workspaceAlias: (workspaceId) =>
      call(async () => {
        for await (const item of paginate(api.workspaces.list, { limit: 100 })) {
          const workspace = workspaceIdentity(item);
          if (workspace?.id === workspaceId) return workspace.alias;
        }
        return null;
      }),
    previewAlias: (workspaceId, name) =>
      call(async () => (await api.workspaces.brainAliases.preview({ workspaceId, name })).alias),
    createBrain: (input) =>
      call(
        async () => {
          const created = await api.brains.create(input);
          return created.status === 'failed'
            ? { brainId: created.id, failed: true }
            : { brainId: created.id };
        },
        'brain-create-failed',
        true,
      ),
    creation: (brainId) =>
      call(async () => {
        const brain = onlyCloudBrain(await api.brains.get({ brainId }));
        if (brain.status === 'failed') return { status: 'failed' };
        return {
          status:
            brain.status === 'ready' || brain.status === 'suspended' ? 'succeeded' : 'pending',
        };
      }),
    brain: (brainId) =>
      call(async () => {
        const brain = onlyCloudBrain(await api.brains.get({ brainId }));
        return {
          id: brain.id,
          name: brain.name,
          alias: brain.alias,
          workspaceId: brain.workspaceId,
          audience:
            brain.audience === undefined ? null : (knownBrainAudience(brain.audience) ?? null),
          url: brain.url ?? null,
          projectUrl:
            brain.origin === null ? null : (parseCloudBrainUrl(brain.origin)?.projectUrl ?? null),
          creationFailed: brain.status === 'failed',
        };
      }),
  };
}
