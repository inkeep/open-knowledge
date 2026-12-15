import {
  can,
  type PublicApiOutputs,
  paginate,
  readWorkspaceCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import type { MessageDescriptor } from '@lingui/core';
import type { QueryState } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { queryReadInFlight, recentQueryAnswer } from '@/lib/data/query-client';
import { settingsKeys } from '@/lib/data/settings-keys';
import { pageAccountId } from '@/lib/page-account';
import { connectPublicApi } from '@/lib/public-api-client';
import { warnPublicApiFailure } from '@/lib/public-api-failure';
import { REASON_COPY } from '@/lib/reason-copy';
import { subscribeToReturn } from '@/lib/return-refresh';
import { toDate } from '@/lib/time';
import { type WorkspaceAccess, workspaceAccessOf } from '@/settings/sections/billing-view';

export interface WorkspaceAccessReading {
  readonly access: WorkspaceAccess;
  readonly canManageBilling: boolean;
}

export function workspaceAccessNotice({
  access,
  canManageBilling,
}: WorkspaceAccessReading): MessageDescriptor | null {
  if (access.state !== 'read_only') return null;
  return REASON_COPY.workspace_read_only(canManageBilling ? 'subscribe-to-edit' : 'ask-owner');
}

const LONGEST_TIMER_MS = 2 ** 31 - 1;
const AFTER_READ_ONLY_MS = 1000;
const SHELL_WORKSPACE_LIST_REUSE_MS = 10_000;

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];
type WorkspaceList = { readonly items: readonly WorkspaceEntry[] };

function accessOf(item: WorkspaceEntry): WorkspaceAccessReading {
  return {
    access: workspaceAccessOf(item),
    canManageBilling: can(readWorkspaceCapabilities(item.capabilities), 'manageBilling'),
  };
}

async function shellWorkspaceAccess(
  workspaceId: string,
): Promise<WorkspaceAccessReading | null | undefined> {
  const accountId = pageAccountId();
  if (accountId === null) return undefined;
  const queryKey = settingsKeys(accountId).workspaces();
  const answer =
    recentQueryAnswer<WorkspaceList>(queryKey, SHELL_WORKSPACE_LIST_REUSE_MS)?.data ??
    (await queryReadInFlight<WorkspaceList>(queryKey)?.catch(() => undefined));
  if (answer === undefined) return undefined;
  const item = answer.items.find((entry) => entry.id === workspaceId);
  return item === undefined ? null : accessOf(item);
}

async function readWorkspaceAccess(
  workspaceId: string,
  signal: AbortSignal,
): Promise<WorkspaceAccessReading | null> {
  const api = await connectPublicApi({ validation: 'full', cache: 'no-store' });
  if (api === undefined) return null;
  for await (const item of paginate((input) => api.workspaces.list(input, { signal }), {}))
    if (item.id === workspaceId) return accessOf(item);
  return null;
}

interface LoadedReading {
  readonly workspaceId: string;
  readonly reading: WorkspaceAccessReading | null;
}

function fullAccessUntil(access: WorkspaceAccess | undefined): number | undefined {
  if (access?.state !== 'full' || access.readOnlyAt === null) return undefined;
  return toDate(access.readOnlyAt)?.getTime();
}

function rereadAt(readOnlyAt: number): number {
  return readOnlyAt + AFTER_READ_ONLY_MS;
}

function timerDelayUntil(at: number): number | undefined {
  const delay = at - Date.now();
  return delay > LONGEST_TIMER_MS ? undefined : delay;
}

function untilReadOnly(access: WorkspaceAccess | undefined): number | undefined {
  const readOnlyAtMs = fullAccessUntil(access);
  if (readOnlyAtMs === undefined || readOnlyAtMs <= Date.now()) return undefined;
  return timerDelayUntil(rereadAt(readOnlyAtMs));
}

export function rereadDelay(
  access: WorkspaceAccess | undefined,
  read: Pick<QueryState<unknown, unknown>, 'fetchStatus' | 'dataUpdatedAt' | 'errorUpdatedAt'>,
): number | undefined {
  const readOnlyAtMs = fullAccessUntil(access);
  if (readOnlyAtMs === undefined || read.fetchStatus !== 'idle') return undefined;
  if (Math.max(read.dataUpdatedAt, read.errorUpdatedAt) >= rereadAt(readOnlyAtMs)) return undefined;
  const delay = timerDelayUntil(rereadAt(readOnlyAtMs));
  return delay === undefined ? undefined : Math.max(delay, 1);
}

export function readOnlyDatePassed(access: WorkspaceAccess | undefined): boolean {
  const readOnlyAtMs = fullAccessUntil(access);
  return readOnlyAtMs !== undefined && readOnlyAtMs <= Date.now();
}

export function useWorkspaceAccess(workspaceId: string | null): WorkspaceAccessReading | null {
  const [loaded, setLoaded] = useState<LoadedReading | null>(null);
  useEffect(() => {
    if (workspaceId === null) return;
    let disposed = false;
    let controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (reading: WorkspaceAccessReading | null) => {
      setLoaded({ workspaceId, reading });
      clearTimeout(timer);
      const delay = untilReadOnly(reading?.access);
      if (delay !== undefined) timer = setTimeout(read, delay);
    };
    const read = () => {
      controller.abort();
      controller = new AbortController();
      const { signal } = controller;
      readWorkspaceAccess(workspaceId, signal).then(
        (reading) => {
          if (!signal.aborted) show(reading);
        },
        (error: unknown) => {
          if (!signal.aborted)
            warnPublicApiFailure('workspace-access-read-failed', error, { read: 'workspaces' });
        },
      );
    };
    void shellWorkspaceAccess(workspaceId).then((known) => {
      if (disposed) return;
      if (known === undefined || readOnlyDatePassed(known?.access)) read();
      else show(known);
    });
    const unsubscribe = subscribeToReturn(read);
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(timer);
      unsubscribe();
    };
  }, [workspaceId]);
  return loaded !== null && loaded.workspaceId === workspaceId ? loaded.reading : null;
}
