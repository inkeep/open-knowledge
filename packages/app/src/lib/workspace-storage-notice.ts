import {
  type MeasureRecord,
  type MeasureUsage,
  mapMeasures,
  STORAGE_MEASURE_IDS,
  type StorageMeasureId,
  type WorkspaceUsage,
} from '@inkeep/openknowledge-core/public-api';
import { useEffect, useSyncExternalStore } from 'react';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { workspaceStorageScope } from '@/lib/storage-scope';

const DISMISSED_BASE = 'workspace-storage-notice-dismissed-v1';

export const STORAGE_WARNING_FRACTION = 0.9;

export interface StorageLimitUse {
  readonly limit: StorageMeasureId;
  readonly usedBytes: number;
  readonly limitBytes: number;
}

export type StorageLimitUses = readonly [StorageLimitUse, ...StorageLimitUse[]];

type StorageLimits = MeasureRecord<StorageMeasureId, number | null>;

interface ReadingIdentity {
  readonly accountId: string;
  readonly workspaceId: string;
}

export type WorkspaceStorageReading = ReadingIdentity &
  (
    | { readonly status: 'within' }
    | { readonly status: 'near'; readonly near: StorageLimitUses; readonly limits: StorageLimits }
    | { readonly status: 'over'; readonly over: StorageLimitUses; readonly limits: StorageLimits }
  );

export type WorkspaceStorageOver = Extract<WorkspaceStorageReading, { status: 'over' }>;

export type WorkspaceStorageNotice = Extract<WorkspaceStorageReading, { status: 'near' | 'over' }>;

export interface StorageAmount {
  readonly usedBytes: number;
  readonly limitBytes: number | null;
}

type StorageAnswer = {
  readonly workspaceId: string;
  readonly status: string;
} & Partial<MeasureRecord<StorageMeasureId, StorageAmount>>;

interface UsageCarrier {
  readonly id: string;
  readonly usage?: WorkspaceUsage;
}

function usageAmount(usage: MeasureUsage | undefined): StorageAmount | undefined {
  return usage === undefined ? undefined : { usedBytes: usage.used, limitBytes: usage.limit };
}

export function workspaceUsageAnswer({ id: workspaceId, usage }: UsageCarrier) {
  const over = STORAGE_MEASURE_IDS.some((id) => usage?.[id].status === 'over');
  return {
    workspaceId,
    status: over ? 'over' : 'within',
    ...mapMeasures(STORAGE_MEASURE_IDS, (id) => usageAmount(usage?.[id])),
  } satisfies StorageAnswer;
}

function limitUse(
  limit: StorageMeasureId,
  amount: StorageAmount | undefined,
): StorageLimitUse | null {
  if (amount === undefined || amount.limitBytes === null) return null;
  return { limit, usedBytes: amount.usedBytes, limitBytes: amount.limitBytes };
}

function isOver(use: StorageLimitUse): boolean {
  return use.usedBytes > use.limitBytes;
}

function isNear(use: StorageLimitUse): boolean {
  return !isOver(use) && use.usedBytes >= use.limitBytes * STORAGE_WARNING_FRACTION;
}

function usesWhere(
  answer: StorageAnswer,
  holds: (use: StorageLimitUse) => boolean,
): StorageLimitUses | null {
  const [first, ...rest] = STORAGE_MEASURE_IDS.flatMap((limit) => {
    const use = limitUse(limit, answer[limit]);
    return use !== null && holds(use) ? [use] : [];
  });
  return first === undefined ? null : [first, ...rest];
}

export function workspaceStorageReading(
  accountId: string,
  answer: StorageAnswer,
): WorkspaceStorageReading {
  const identity = { accountId, workspaceId: answer.workspaceId };
  const limits: StorageLimits = mapMeasures(
    STORAGE_MEASURE_IDS,
    (limit) => answer[limit]?.limitBytes ?? null,
  );
  const over = answer.status === 'over' ? usesWhere(answer, isOver) : null;
  if (over !== null) return { ...identity, status: 'over', over, limits };
  const near = usesWhere(answer, isNear);
  if (near !== null) return { ...identity, status: 'near', near, limits };
  return { ...identity, status: 'within' };
}

const dismissedThisSession = new Map<string, string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

// precedent #scoped-storage-names: scoped to the account and the workspace rather than one project, so a dismissal holds across every project of that workspace this origin serves.
function dismissalItem({ accountId, workspaceId }: ReadingIdentity): StoredItem | undefined {
  return localItem(DISMISSED_BASE, workspaceStorageScope(accountId, workspaceId));
}

function dismissalKey({ accountId, workspaceId }: ReadingIdentity): string {
  return JSON.stringify([accountId, workspaceId]);
}

function dismissalSignature(reading: WorkspaceStorageNotice): string {
  return reading.status === 'over'
    ? JSON.stringify({ over: reading.over.map(({ limit }) => limit), limits: reading.limits })
    : JSON.stringify({ near: reading.near.map(({ limit }) => limit), limits: reading.limits });
}

function storedDismissal(identity: ReadingIdentity): string | null {
  const dismissed = dismissedThisSession.get(dismissalKey(identity));
  if (dismissed !== undefined) return dismissed;
  return dismissalItem(identity)?.read() ?? null;
}

function forgetDismissal(identity: ReadingIdentity, keeping: string | null = null): void {
  const stored = storedDismissal(identity);
  if (stored === null || stored === keeping) return;
  dismissedThisSession.delete(dismissalKey(identity));
  dismissalItem(identity)?.remove();
  notify();
}

export function dismissWorkspaceStorageNotice(reading: WorkspaceStorageNotice): void {
  const signature = dismissalSignature(reading);
  dismissedThisSession.set(dismissalKey(reading), signature);
  dismissalItem(reading)?.write(signature);
  notify();
}

function subscribeDismissal(identity: ReadingIdentity | null, listener: () => void): () => void {
  listeners.add(listener);
  const stopWatching =
    identity === null
      ? undefined
      : dismissalItem(identity)?.watch((value) => {
          if (value === null) dismissedThisSession.delete(dismissalKey(identity));
          else dismissedThisSession.set(dismissalKey(identity), value);
          listener();
        });
  return () => {
    listeners.delete(listener);
    stopWatching?.();
  };
}

export function useUndismissedWorkspaceStorageNotice(
  reading: WorkspaceStorageReading | null,
): WorkspaceStorageNotice | null {
  const underLimit = reading !== null && reading.status !== 'over' ? reading : null;
  const underAccount = underLimit?.accountId ?? null;
  const underWorkspace = underLimit?.workspaceId ?? null;
  const keeping = underLimit?.status === 'near' ? dismissalSignature(underLimit) : null;
  useEffect(() => {
    if (underAccount !== null && underWorkspace !== null)
      forgetDismissal({ accountId: underAccount, workspaceId: underWorkspace }, keeping);
  }, [underAccount, underWorkspace, keeping]);
  const notice = reading === null || reading.status === 'within' ? null : reading;
  const dismissed = useSyncExternalStore(
    (listener) => subscribeDismissal(notice, listener),
    () => (notice === null ? null : storedDismissal(notice)),
    () => null,
  );
  if (notice === null || dismissed === dismissalSignature(notice)) return null;
  return notice;
}

export function resetWorkspaceStorageNoticeForTests(): void {
  dismissedThisSession.clear();
  notify();
}
