import { placeKey } from '@inkeep/openknowledge-core/names';
import {
  blockedOnlyBy,
  type EntitlementLimitName,
  readBrainCapabilities,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import type {
  PrincipalSuccess as Principal,
  ProblemType,
} from '@inkeep/openknowledge-core/schemas/api';
import { msg, t } from '@lingui/core/macro';
import { readShellQuery, shellQueries } from '@/cloud-web/shell-data';
import { workspaceSettingsUrl } from './account-links';
import {
  type BrainAccess,
  getBrowserBrainId,
  getBrowserBrainPrincipal,
  getBrowserBrainPrincipalReply,
  getControlPlane,
  isCloudHost,
  isDesktopPage,
} from './brain-capabilities';
import { refreshBrowserBrainAccess } from './brain-principal';
import { getBrainScopeSignal, getShownBrain, registerBrainScopeReset } from './brain-scope';
import type { CloudBrainRef } from './data/clients/clients';
import { queryClient } from './data/query-client';
import { warnPublicApiFailure } from './public-api-failure';
import { REASON_COPY } from './reason-copy';
import { renderLocalizedMessage } from './render-localized-message';
import { toast, toastId } from './toast';

export type StorageRefusedLimit = EntitlementLimitName;

const STORAGE_LIMIT_REACHED = 'urn:openknowledge:error:storage-limit-reached' satisfies ProblemType;

export function isWorkspaceStorageRefusal(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false;
  return (body as { readonly type?: unknown }).type === STORAGE_LIMIT_REACHED;
}

export function workspaceStorageRefusalMessage(limit: StorageRefusedLimit): string {
  return t(REASON_COPY.storage_limit_reached(limit));
}

const WORKSPACE_STORAGE_REFUSAL_TOAST_ID = toastId('workspace-storage-refusal');

function refusalDescription(limit: StorageRefusedLimit) {
  switch (limit) {
    case 'assetStorage':
      return msg`New assets can't be uploaded until there's room for them. Delete assets you no longer need, or upgrade the workspace plan.`;
    case 'documentStorage':
      return msg`New documents can't be added until there's room for them. Delete documents you no longer need, or upgrade the workspace plan.`;
    default:
      return limit satisfies never;
  }
}

function storageSettingsUrl(): string | null {
  const controlPlane = getControlPlane();
  return controlPlane.kind === 'cloud' && controlPlane.links !== null
    ? workspaceSettingsUrl(controlPlane.links, 'storage')
    : null;
}

export type StorageLimitedAction = 'createDocuments' | 'upload';

const LIMIT_OF_ACTION = {
  createDocuments: 'documentStorage',
  upload: 'assetStorage',
} as const satisfies Record<StorageLimitedAction, StorageRefusedLimit>;

const ACTION_OF_LIMIT = {
  documentStorage: 'createDocuments',
  assetStorage: 'upload',
} as const satisfies Record<StorageRefusedLimit, StorageLimitedAction>;

function refusedOnlyForStorage(principal: Principal, action: StorageLimitedAction): boolean {
  const reasons = whyNot(readBrainCapabilities(principal.capabilities), action);
  return blockedOnlyBy(reasons, 'storage_limit_reached');
}

export function storageLimitRefusing(action: StorageLimitedAction): StorageRefusedLimit | null {
  const principal = getBrowserBrainPrincipalReply();
  if (principal === null) return null;
  return refusedOnlyForStorage(principal, action) ? LIMIT_OF_ACTION[action] : null;
}

interface StorageNotice {
  readonly limit: StorageRefusedLimit;
  readonly brain: CloudBrainRef | null;
}

let shownNotice: StorageNotice | null = null;
interface Recheck {
  readonly completion: Promise<void>;
  wanted: boolean;
  confirmingRoom: boolean;
}

let runningRecheck: Recheck | null = null;

function dismissRefusal(): void {
  shownNotice = null;
  toast.clear(WORKSPACE_STORAGE_REFUSAL_TOAST_ID);
}

function currentCloudBrain(): CloudBrainRef | null {
  const shown = getShownBrain();
  return shown?.kind === 'cloud' &&
    shown.brain.brainId === getBrowserBrainId() &&
    shown.brain.account.accountId === getBrowserBrainPrincipal()?.id
    ? shown.brain
    : null;
}

function sameNoticeBrain(brain: CloudBrainRef): boolean {
  const current = currentCloudBrain();
  return (
    current !== null && current.brainId === brain.brainId && placeKey(current) === placeKey(brain)
  );
}

async function hasWorkspaceRoom(
  brain: CloudBrainRef,
  limit: StorageRefusedLimit,
): Promise<boolean> {
  const signal = getBrainScopeSignal();
  const usageRead = shellQueries(brain.account.accountId).workspaceUsage(brain.workspaceId);
  try {
    void queryClient.cancelQueries(
      { queryKey: usageRead.queryKey, exact: true },
      { silent: true, revert: false },
    );
    const measuredBefore = queryClient.getQueryState(usageRead.queryKey)?.dataUpdateCount ?? 0;
    const workspace = await readShellQuery({ ...usageRead, staleTime: 0 });
    const measuredSince = queryClient.getQueryState(usageRead.queryKey)?.dataUpdateCount ?? 0;
    if (measuredSince <= measuredBefore) return false;
    const measure = workspace.usage?.[limit];
    return workspace.id === brain.workspaceId && measure !== undefined && measure.status !== 'over';
  } catch (error) {
    if (!signal.aborted)
      warnPublicApiFailure('workspace-storage-read-failed', error, { read: 'workspaces' });
    return false;
  }
}

async function reconsiderNotice(
  check: Recheck,
  notice: StorageNotice,
  cached: ReturnType<typeof getBrowserBrainPrincipalReply>,
): Promise<void> {
  let reply = getBrowserBrainPrincipalReply();
  while (runningRecheck === check && shownNotice === notice && reply !== null && reply !== cached) {
    const action = ACTION_OF_LIMIT[notice.limit];
    const reasons = whyNot(readBrainCapabilities(reply.capabilities), action);
    if (blockedOnlyBy(reasons, 'storage_limit_reached')) return;
    if (isDesktopPage() || !isCloudHost()) {
      dismissRefusal();
      return;
    }
    const brain = notice.brain;
    if (brain === null || !sameNoticeBrain(brain)) return;
    if (reasons.length > 0) {
      dismissRefusal();
      return;
    }
    check.confirmingRoom = true;
    const room = await hasWorkspaceRoom(brain, notice.limit);
    check.confirmingRoom = false;
    if (shownNotice !== notice || !sameNoticeBrain(brain)) return;
    const current = getBrowserBrainPrincipalReply();
    if (room) {
      if (current === null || !refusedOnlyForStorage(current, action)) dismissRefusal();
      return;
    }
    if (runningRecheck !== check || current === reply) return;
    reply = current;
  }
}

async function runRecheck(check: Recheck, returnRead?: Promise<BrainAccess>): Promise<void> {
  try {
    while (runningRecheck === check && check.wanted) {
      check.wanted = false;
      const notice = shownNotice;
      const cached = getBrowserBrainPrincipalReply();
      await (returnRead ?? refreshBrowserBrainAccess());
      returnRead = undefined;
      if (notice !== null) await reconsiderNotice(check, notice, cached);
    }
  } finally {
    if (runningRecheck === check) runningRecheck = null;
  }
}

function startRecheck(returnRead?: Promise<BrainAccess>): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const check = { completion: promise, wanted: true, confirmingRoom: false };
  runningRecheck = check;
  if (returnRead === undefined) queueMicrotask(() => resolve(runRecheck(check)));
  else resolve(runRecheck(check, returnRead));
  return promise;
}

export function recheckStorageNoticeOnReturn(principalRead?: Promise<BrainAccess>): Promise<void> {
  if (shownNotice === null || getBrowserBrainPrincipal() === null) return Promise.resolve();
  return startRecheck(principalRead ?? refreshBrowserBrainAccess());
}

export function recheckStorageLimit(): Promise<void> {
  if (getBrowserBrainPrincipalReply() === null) return Promise.resolve();
  if (runningRecheck !== null && !runningRecheck.confirmingRoom) {
    runningRecheck.wanted = true;
    return runningRecheck.completion;
  }
  return startRecheck();
}

export function showWorkspaceStorageRefusal(limit: StorageRefusedLimit): Promise<void> {
  const storageUrl = storageSettingsUrl();
  const notice = { limit, brain: currentCloudBrain() };
  shownNotice = notice;
  const release = () => {
    if (shownNotice === notice) shownNotice = null;
  };
  const completion = recheckStorageLimit();
  toast.show({
    id: WORKSPACE_STORAGE_REFUSAL_TOAST_ID,
    title: renderLocalizedMessage(msg`This workspace is out of storage`),
    tone: 'error',
    description: renderLocalizedMessage(refusalDescription(limit)),
    lifetime: { kind: 'until-closed' },
    onDismiss: release,
    actions:
      storageUrl === null
        ? undefined
        : {
            main: {
              kind: 'external',
              label: msg`See storage`,
              href: storageUrl,
              onActivate: release,
            },
          },
  });
  return completion;
}

registerBrainScopeReset(() => {
  runningRecheck = null;
  if (shownNotice !== null) dismissRefusal();
});
