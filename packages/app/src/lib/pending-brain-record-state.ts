import type { BrainAudience } from '@inkeep/openknowledge-core/public-api';
import { IdempotencyKeySchema } from '@inkeep/openknowledge-core/resource-ids';
import { z } from 'zod';
import { CLOUD_CREATION_SETTLES_WITHIN_MS } from './cloud-creation-window';

const pendingBrainIdentityShape = {
  brainId: z.string().min(1),
  operationId: z.string().min(1).optional(),
  workspaceId: z.string().min(1),
  workspaceAlias: z.string().min(1),
  alias: z.string().min(1),
  name: z.string(),
  description: z.string().default(''),
  createdAt: z.number(),
  audience: z.enum(['team', 'restricted'] as const satisfies readonly BrainAudience[]),
};

export const PENDING_BRAIN_FAILURES = ['setup-failed', 'brain-replaced'] as const;

const carriedToSchema = z.object({
  brainId: pendingBrainIdentityShape.brainId,
  workspaceAlias: pendingBrainIdentityShape.workspaceAlias,
  alias: pendingBrainIdentityShape.alias,
  name: pendingBrainIdentityShape.name,
  deliveredCopies: z.array(z.string().min(1)).optional(),
  renamedCopies: z.record(z.string(), z.string().min(1)).optional(),
});

const pendingWriteSchema = z.object({
  idempotencyKey: IdempotencyKeySchema,
  firstSentAt: z.number(),
  refused: z.literal(true).optional(),
  unconfirmedSends: z.number().int().positive().optional(),
  documentId: z.string().min(1).optional(),
  verifyPath: z.string().min(1).optional(),
});
export type PendingBrainWrite = z.infer<typeof pendingWriteSchema>;
const pendingWrites = z.record(z.string(), pendingWriteSchema).optional();

export const pendingBrainRecordSchema = z.discriminatedUnion('phase', [
  z.object({
    ...pendingBrainIdentityShape,
    phase: z.literal('accepted'),
    wroteAt: z.number().nullable(),
    pages: z.array(z.string().min(1)).optional(),
    writes: pendingWrites,
  }),
  z.object({
    ...pendingBrainIdentityShape,
    phase: z.literal('ready'),
    wroteAt: z.number().nullable(),
    pages: z.array(z.string().min(1)).optional(),
    writes: pendingWrites,
  }),
  z.object({
    ...pendingBrainIdentityShape,
    phase: z.literal('failed'),
    wroteAt: z.number(),
    failure: z.enum(PENDING_BRAIN_FAILURES),
    carriedTo: carriedToSchema.optional(),
    writes: pendingWrites,
  }),
]);

export type PendingBrainRecord = z.infer<typeof pendingBrainRecordSchema>;
export type PendingBrainFailure = (typeof PENDING_BRAIN_FAILURES)[number];
export type PendingBrainIdentity = Omit<
  Extract<PendingBrainRecord, { phase: 'accepted' }>,
  'phase' | 'wroteAt' | 'pages' | 'operationId' | 'writes'
>;
type SettingUpPendingBrain = Extract<PendingBrainRecord, { phase: 'accepted' | 'ready' }>;
export type FailedPendingBrain = Extract<PendingBrainRecord, { phase: 'failed' }>;
export type WritingCarryTarget = Omit<
  z.infer<typeof carriedToSchema>,
  'deliveredCopies' | 'renamedCopies'
>;

export function pendingWritingCopyKey(copy: {
  readonly branch: string;
  readonly documentPath: string;
}): string {
  return JSON.stringify([copy.branch, copy.documentPath]);
}

export type PendingBrainEvent =
  | { readonly kind: 'accepted'; readonly brain: PendingBrainIdentity }
  | { readonly kind: 'wrote'; readonly brainId: string; readonly at: number }
  | { readonly kind: 'ready'; readonly brainId: string }
  | {
      readonly kind: 'write-started';
      readonly brainId: string;
      readonly request: string;
      readonly attempt: PendingBrainWrite;
    }
  | {
      readonly kind: 'write-confirmed';
      readonly brainId: string;
      readonly request: string;
      readonly idempotencyKey: string;
      readonly receipt: { readonly documentId: string } | { readonly verifyPath: string };
    }
  | {
      readonly kind: 'write-unapplied';
      readonly retry: 'reuse-key' | 'new-key';
      readonly brainId: string;
      readonly request: string;
      readonly idempotencyKey: string;
    }
  | { readonly kind: 'failed'; readonly brainId: string; readonly failure: PendingBrainFailure }
  | { readonly kind: 'page-made'; readonly brainId: string; readonly documentPath: string }
  | {
      readonly kind: 'page-changed';
      readonly brainId: string;
      readonly fromDocumentPath: string;
      readonly toDocumentPath: string | null;
    }
  | { readonly kind: 'synced'; readonly brainId: string; readonly settledPages: readonly string[] }
  | {
      readonly kind: 'carry-failed';
      readonly brainId: string;
      readonly carriedTo: WritingCarryTarget;
    }
  | {
      readonly kind: 'copy-delivered';
      readonly brainId: string;
      readonly toBrainId: string;
      readonly copyKey: string;
      readonly renamedTo: string | undefined;
    }
  | { readonly kind: 'discarded'; readonly brainId: string };

export interface PendingBrainPath {
  readonly workspaceAlias: string;
  readonly alias: string;
}

export type PendingBrainServerAnswer =
  | { readonly kind: 'served'; readonly brainId: string; readonly ready: boolean }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unknown' };

export type PendingBrainRoute =
  | { readonly kind: 'server'; readonly displaced: FailedPendingBrain | null }
  | { readonly kind: 'pending'; readonly record: SettingUpPendingBrain }
  | { readonly kind: 'failed'; readonly record: FailedPendingBrain };

export const NO_PENDING_BRAINS: readonly PendingBrainRecord[] = [];

function settingUp(record: PendingBrainRecord): record is SettingUpPendingBrain {
  return record.phase === 'accepted' || record.phase === 'ready';
}

function changedPages(
  pages: readonly string[],
  fromDocumentPath: string,
  toDocumentPath: string | null,
): string[] {
  const kept = pages.filter((name) => name !== fromDocumentPath);
  return toDocumentPath === null || kept.includes(toDocumentPath)
    ? kept
    : [...kept, toDocumentPath];
}

function replaceRecord(
  records: readonly PendingBrainRecord[],
  brainId: string,
  next: (record: PendingBrainRecord) => PendingBrainRecord | null,
): readonly PendingBrainRecord[] {
  let changed = false;
  const kept: PendingBrainRecord[] = [];
  for (const record of records) {
    if (record.brainId !== brainId) {
      kept.push(record);
      continue;
    }
    const replacement = next(record);
    if (replacement !== record) changed = true;
    if (replacement !== null) kept.push(replacement);
  }
  if (!changed) return records;
  return kept.length === 0 ? NO_PENDING_BRAINS : kept;
}

export function transitionPendingBrains(
  records: readonly PendingBrainRecord[],
  event: PendingBrainEvent,
): readonly PendingBrainRecord[] {
  switch (event.kind) {
    case 'accepted':
      return records.some((record) => record.brainId === event.brain.brainId)
        ? records
        : [
            ...records,
            { ...event.brain, operationId: event.brain.brainId, phase: 'accepted', wroteAt: null },
          ];
    case 'wrote':
      return replaceRecord(records, event.brainId, (record) =>
        settingUp(record) && record.wroteAt === null ? { ...record, wroteAt: event.at } : record,
      );
    case 'ready':
      return replaceRecord(records, event.brainId, (record) =>
        record.phase === 'accepted' ? { ...record, phase: 'ready' } : record,
      );
    case 'write-started':
      return replaceRecord(records, event.brainId, (record) => {
        const previous = record.writes?.[event.request];
        const attempt =
          previous && !previous.refused
            ? { ...previous, unconfirmedSends: (previous.unconfirmedSends ?? 1) + 1 }
            : event.attempt;
        return { ...record, writes: { ...record.writes, [event.request]: attempt } };
      });
    case 'write-confirmed':
      return replaceRecord(records, event.brainId, (record) => {
        const previous = record.writes?.[event.request];
        if (previous?.idempotencyKey !== event.idempotencyKey) return record;
        const attempt = { ...previous, ...event.receipt };
        return { ...record, writes: { ...record.writes, [event.request]: attempt } };
      });
    case 'write-unapplied':
      return replaceRecord(records, event.brainId, (record) => {
        const previous = record.writes?.[event.request];
        if (previous?.idempotencyKey !== event.idempotencyKey || previous.refused) return record;
        const writes = { ...record.writes };
        const remaining = (previous.unconfirmedSends ?? 1) - 1;
        if (remaining > 0) writes[event.request] = { ...previous, unconfirmedSends: remaining };
        else if (event.retry === 'reuse-key') {
          writes[event.request] = {
            idempotencyKey: previous.idempotencyKey,
            firstSentAt: previous.firstSentAt,
            refused: true,
          };
        } else delete writes[event.request];
        return { ...record, writes };
      });
    case 'failed':
      return replaceRecord(records, event.brainId, (record) => {
        if (!settingUp(record)) return record;
        if (record.wroteAt === null) return null;
        const { pages: _pages, writes: _writes, ...identity } = record;
        return { ...identity, phase: 'failed', wroteAt: record.wroteAt, failure: event.failure };
      });
    case 'page-made':
      return replaceRecord(records, event.brainId, (record) =>
        settingUp(record) && !(record.pages ?? []).includes(event.documentPath)
          ? { ...record, pages: [...(record.pages ?? []), event.documentPath] }
          : record,
      );
    case 'page-changed':
      return replaceRecord(records, event.brainId, (record) =>
        settingUp(record) && (record.pages ?? []).includes(event.fromDocumentPath)
          ? {
              ...record,
              pages: changedPages(record.pages ?? [], event.fromDocumentPath, event.toDocumentPath),
            }
          : record,
      );
    case 'synced':
      return replaceRecord(records, event.brainId, (record) => {
        if (record.phase !== 'ready') return record;
        const pages = record.pages ?? [];
        const owed = pages.filter((name) => !event.settledPages.includes(name));
        if (owed.length === 0) return null;
        return owed.length === pages.length ? record : { ...record, pages: owed };
      });
    case 'carry-failed':
      return replaceRecord(records, event.brainId, (record) =>
        record.phase === 'failed' ? { ...record, carriedTo: event.carriedTo } : record,
      );
    case 'copy-delivered':
      return replaceRecord(records, event.brainId, (record) => {
        if (record.phase !== 'failed' || record.carriedTo?.brainId !== event.toBrainId)
          return record;
        const delivered = record.carriedTo.deliveredCopies ?? [];
        if (delivered.includes(event.copyKey)) return record;
        return {
          ...record,
          carriedTo: {
            ...record.carriedTo,
            deliveredCopies: [...delivered, event.copyKey],
            ...(event.renamedTo === undefined
              ? {}
              : {
                  renamedCopies: {
                    ...record.carriedTo.renamedCopies,
                    [event.copyKey]: event.renamedTo,
                  },
                }),
          },
        };
      });
    case 'discarded':
      return replaceRecord(records, event.brainId, () => null);
  }
}

export function pagesMadeDuringPendingSetup(
  records: readonly PendingBrainRecord[],
  brainId: string,
): readonly string[] {
  const record = records.find((candidate) => candidate.brainId === brainId);
  return record !== undefined && settingUp(record) ? (record.pages ?? []) : [];
}

export function pendingBrainHoldsCopy(
  records: readonly PendingBrainRecord[],
  brainId: string,
): boolean {
  return records.some((record) => record.brainId === brainId);
}

export function holdsUnacknowledgedWriting(records: readonly PendingBrainRecord[]): boolean {
  return unacknowledgedWritingNames(records).length > 0;
}

export function unacknowledgedWritingNames(
  records: readonly PendingBrainRecord[],
): readonly string[] {
  return records
    .filter((record) => settingUp(record) && record.wroteAt !== null)
    .map((record) => record.name);
}

export function pendingBrainRecordAt(
  records: readonly PendingBrainRecord[],
  { workspaceAlias, alias }: PendingBrainPath,
): PendingBrainRecord | undefined {
  const atPath = records.filter(
    (record) => record.workspaceAlias === workspaceAlias && record.alias === alias,
  );
  return atPath.findLast(settingUp) ?? atPath.at(-1);
}

function routeEvent(
  record: PendingBrainRecord,
  answer: PendingBrainServerAnswer,
  now: number,
): PendingBrainEvent | null {
  if (record.phase === 'failed') return null;
  const { brainId } = record;
  if (answer.kind === 'unknown') return null;
  if (answer.kind === 'absent')
    return now - record.createdAt > CLOUD_CREATION_SETTLES_WITHIN_MS
      ? { kind: 'failed', brainId, failure: 'setup-failed' }
      : null;
  if (answer.brainId !== brainId) return { kind: 'failed', brainId, failure: 'brain-replaced' };
  return answer.ready && record.phase === 'accepted' ? { kind: 'ready', brainId } : null;
}

export function routePendingBrain(
  records: readonly PendingBrainRecord[],
  path: PendingBrainPath,
  answer: PendingBrainServerAnswer,
  now: number,
): { readonly route: PendingBrainRoute; readonly event: PendingBrainEvent | null } {
  const atPath = pendingBrainRecordAt(records, path);
  if (atPath === undefined) return { route: { kind: 'server', displaced: null }, event: null };
  const event = routeEvent(atPath, answer, now);
  const record =
    event === null
      ? atPath
      : transitionPendingBrains(records, event).find((next) => next.brainId === atPath.brainId);
  const failed = record?.phase === 'failed' ? record : null;
  if (answer.kind === 'served' && answer.brainId !== atPath.brainId)
    return { route: { kind: 'server', displaced: failed }, event };
  if (record === undefined) return { route: { kind: 'server', displaced: null }, event };
  if (record.phase === 'failed') return { route: { kind: 'failed', record }, event };
  return { route: { kind: 'pending', record }, event };
}
