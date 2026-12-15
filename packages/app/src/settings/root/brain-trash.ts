import { brainKey } from '@inkeep/openknowledge-core/names';
import {
  type BrainActionOperation,
  can,
  type OperationAction,
  operationAction,
  PAGE_LIMIT_MAX,
  type PublicApiOutputs,
  paginate,
  ReadableTrashEntrySchema,
  readBrainCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import { type QueryKey, queryOptions } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import type { z } from 'zod';
import { getBrowserBrainEditAccess, subscribeBrowserBrain } from '@/lib/brain-capabilities';
import { patchCachedReads } from '@/lib/data/cached-reads';
import { channelReadPolicy } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { readKey } from '@/lib/data/settings-keys';
import { warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import type { BrainActionDefinition } from './brain-action';
import {
  type BrainConnection,
  type BrainSettingsPlace,
  connectSettingsPlace,
  useKnownSettingsPlace,
} from './settings-root';

export type BrainTrashEntry = z.infer<typeof ReadableTrashEntrySchema>;
export type BrainTrashRestoreAnswer =
  PublicApiOutputs<'except-outputs'>['brains']['trash']['restore'];
export type BrainTrashDeleteAnswer =
  PublicApiOutputs<'except-outputs'>['brains']['trash']['delete'];
export type BrainTrashEmptyAnswer = PublicApiOutputs<'except-outputs'>['brains']['trash']['empty'];

export interface UnreadableTrashEntry {
  readonly kind: 'unreadable';
  readonly position: number;
}

export interface BrainTrash {
  readonly items: readonly (BrainTrashEntry | UnreadableTrashEntry)[];
  readonly retentionDays: number;
}

type EditOperation = {
  [Operation in BrainActionOperation]: OperationAction<Operation> extends 'edit'
    ? Operation
    : never;
}[BrainActionOperation];

export type BrainTrashChange = Extract<
  EditOperation,
  'brains.trash.restore' | 'brains.trash.delete' | 'brains.trash.empty'
>;

function windowEdits(): boolean {
  return getBrowserBrainEditAccess().kind === 'editable';
}

export function useBrainTrashChanges(): (change: BrainTrashChange) => boolean {
  const place = useKnownSettingsPlace();
  const edits = useSyncExternalStore(subscribeBrowserBrain, windowEdits, windowEdits);
  const capabilities = place?.capabilities;
  return (change) =>
    capabilities === undefined
      ? edits
      : can(readBrainCapabilities(capabilities), operationAction(change));
}

export function brainTrashKey(place: BrainSettingsPlace): QueryKey {
  return place.accountId === undefined
    ? [DEVICE_ROOT, 'ok-brain-trash', brainKey(place.brain)]
    : readKey(place.accountId, ['brains', 'trash', 'list'], { brainId: place.brain.brainId });
}

async function readBrainTrash(
  connection: BrainConnection,
  signal?: AbortSignal,
): Promise<BrainTrash> {
  const lifetime = { retentionDays: 0 };
  const items: (BrainTrashEntry | UnreadableTrashEntry)[] = [];
  const pages = paginate(
    async (input) => {
      const page = await connection.api.brains.trash.list(input, { signal });
      lifetime.retentionDays = page.retentionDays;
      return page;
    },
    { brainId: connection.brainId, limit: PAGE_LIMIT_MAX },
  );
  for await (const item of pages) {
    const entry = ReadableTrashEntrySchema.safeParse(item);
    if (entry.success) {
      items.push(entry.data);
      continue;
    }
    warnUnreadablePublicApiResponse(
      'trash',
      'brains.trash.list',
      200,
      entry.error.issues.map(({ path }) => ['items', items.length, ...path].join('.')),
    );
    items.push({ kind: 'unreadable', position: items.length });
  }
  return { items, retentionDays: lifetime.retentionDays };
}

export function brainTrashReadOptions(place: BrainSettingsPlace | null) {
  return queryOptions({
    queryKey: place === null ? ['ok-brain-trash'] : brainTrashKey(place),
    queryFn: async ({ signal }) => readBrainTrash(await connectSettingsPlace(place), signal),
    ...channelReadPolicy(['files']),
    staleTime: 0,
  });
}

export interface BrainTrashEntryInput {
  readonly entryId: string;
}

export interface BrainTrashEmptyInput {
  readonly listedEntryIds: readonly string[];
}

function entriesGone(trash: BrainTrash, entryIds: readonly string[]): boolean | 'unknown' {
  const ids = new Set(entryIds);
  let complete = true;
  for (const entry of trash.items) {
    if (entry.kind === 'unreadable') complete = false;
    else if (ids.has(entry.id)) return false;
  }
  return complete ? true : 'unknown';
}

function trashReads(place: BrainSettingsPlace): readonly QueryKey[] {
  return [brainTrashKey(place)];
}

function withoutEntries(trash: BrainTrash, leaving: (entryId: string) => boolean): BrainTrash {
  return {
    ...trash,
    items: trash.items.filter((entry) => entry.kind === 'unreadable' || !leaving(entry.id)),
  };
}

export function withoutTrashEntry(trash: BrainTrash, entryId: string): BrainTrash {
  return withoutEntries(trash, (candidate) => candidate === entryId);
}

export const restoreBrainTrashEntry: BrainActionDefinition<
  BrainTrashEntryInput,
  BrainTrashRestoreAnswer,
  BrainTrash
> = {
  action: 'trash-restore',
  send: (connection, { entryId }) =>
    connection.api.brains.trash.restore({ brainId: connection.brainId, entryId }),
  read: readBrainTrash,
  landed: (trash, { entryId }) => entriesGone(trash, [entryId]),
  notFoundMayNameInput: true,
  staleReads: trashReads,
};

export const deleteBrainTrashEntry: BrainActionDefinition<
  BrainTrashEntryInput,
  BrainTrashDeleteAnswer,
  BrainTrash
> = {
  action: 'trash-delete',
  send: (connection, { entryId }) =>
    connection.api.brains.trash.delete({ brainId: connection.brainId, entryId }),
  read: readBrainTrash,
  landed: (trash, { entryId }) => entriesGone(trash, [entryId]),
  notFoundMayNameInput: true,
  staleReads: trashReads,
  storeLanded: (client, place, { entryId }) =>
    patchCachedReads<BrainTrash>(client, brainTrashKey(place), (trash) =>
      withoutTrashEntry(trash, entryId),
    ),
};

export const emptyBrainTrash: BrainActionDefinition<
  BrainTrashEmptyInput,
  BrainTrashEmptyAnswer,
  BrainTrash
> = {
  action: 'trash-empty',
  send: (connection) => connection.api.brains.trash.empty({ brainId: connection.brainId }),
  read: readBrainTrash,
  landed: (trash, { listedEntryIds }) => entriesGone(trash, listedEntryIds),
  notFoundMayNameInput: false,
  staleReads: trashReads,
  storeLanded: async (client, place, { listedEntryIds }, answer) => {
    if (answer !== undefined && answer.failed > 0) return;
    await patchCachedReads<BrainTrash>(client, brainTrashKey(place), (trash) =>
      withoutEntries(trash, (entryId) => listedEntryIds.includes(entryId)),
    );
  },
};
