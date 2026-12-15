import type { StoredUploadState, UploadEndReason } from '@inkeep/openknowledge-core/uploads';
import type { UploadRecordEndCause } from '../../db/schema.ts';

export const UPLOAD_EVENT_KINDS = [
  'part',
  'door-refused',
  'content-mismatch',
  'digest-mismatch',
  'expire',
  'agent-hold-expire',
  'abandon',
  'discard',
  'replace-target-gone',
  'folder-sync-release',
  'skill-scope-lost',
  'page-import',
  'member-delete',
  'folder-delete',
  'takeover',
  'complete',
] as const;

export type UploadEventKind = (typeof UPLOAD_EVENT_KINDS)[number];

export type UploadRefusal = 'ended' | 'complete' | 'uploading' | 'not-an-entry';

export type UploadStep =
  | {
      readonly kind: 'move';
      readonly to: Exclude<StoredUploadState, 'discarded'>;
      readonly reason?: Exclude<UploadEndReason, 'discarded'>;
      readonly cause?: never;
    }
  | {
      readonly kind: 'move';
      readonly to: 'discarded';
      readonly reason: 'discarded';
      readonly cause: UploadRecordEndCause;
    }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: UploadRefusal };

const stay: UploadStep = { kind: 'stay' };
const refuse = (refusal: UploadRefusal): UploadStep => ({ kind: 'refuse', refusal });
const unfinished = (reason: Exclude<UploadEndReason, 'discarded'>): UploadStep => ({
  kind: 'move',
  to: 'unfinished',
  reason,
});
const discardedBy = (cause: UploadRecordEndCause): UploadStep => ({
  kind: 'move',
  to: 'discarded',
  reason: 'discarded',
  cause,
});
const discardRow = (
  cause: UploadRecordEndCause,
): Readonly<Record<StoredUploadState, UploadStep>> => ({
  uploading: discardedBy(cause),
  unfinished: discardedBy(cause),
  complete: refuse('complete'),
  discarded: stay,
});

export const UPLOAD_TRANSITIONS: Readonly<
  Record<UploadEventKind, Readonly<Record<StoredUploadState, UploadStep>>>
> = {
  part: {
    uploading: stay,
    unfinished: refuse('ended'),
    complete: refuse('complete'),
    discarded: refuse('ended'),
  },
  'door-refused': discardRow('door-refused'),
  'content-mismatch': {
    uploading: unfinished('failed'),
    unfinished: refuse('ended'),
    complete: refuse('complete'),
    discarded: refuse('ended'),
  },
  'digest-mismatch': {
    uploading: discardedBy('digest-mismatch'),
    unfinished: refuse('ended'),
    complete: refuse('complete'),
    discarded: refuse('ended'),
  },
  expire: {
    uploading: unfinished('expired'),
    unfinished: stay,
    complete: stay,
    discarded: stay,
  },
  'agent-hold-expire': {
    uploading: discardedBy('agent-hold-expired'),
    unfinished: stay,
    complete: stay,
    discarded: stay,
  },
  abandon: {
    uploading: unfinished('abandoned'),
    unfinished: stay,
    complete: refuse('complete'),
    discarded: stay,
  },
  discard: discardRow('uploader-discard'),
  'replace-target-gone': discardRow('replace-target-gone'),
  'folder-sync-release': discardRow('folder-sync-release'),
  'skill-scope-lost': discardRow('skill-scope-lost'),
  'page-import': {
    uploading: discardedBy('page-import'),
    unfinished: refuse('ended'),
    complete: refuse('complete'),
    discarded: refuse('ended'),
  },
  'member-delete': {
    uploading: refuse('uploading'),
    unfinished: discardedBy('member-delete'),
    complete: refuse('not-an-entry'),
    discarded: refuse('not-an-entry'),
  },
  'folder-delete': {
    uploading: discardedBy('folder-delete'),
    unfinished: discardedBy('folder-delete'),
    complete: stay,
    discarded: stay,
  },
  takeover: {
    uploading: refuse('uploading'),
    unfinished: { kind: 'move', to: 'uploading' },
    complete: refuse('not-an-entry'),
    discarded: refuse('not-an-entry'),
  },
  complete: {
    uploading: { kind: 'move', to: 'complete' },
    unfinished: refuse('ended'),
    complete: stay,
    discarded: refuse('ended'),
  },
};

export function decideUploadEvent(state: StoredUploadState, event: UploadEventKind): UploadStep {
  return UPLOAD_TRANSITIONS[event][state];
}

export type UploadListingEffect = 'none' | 'entry-changed' | 'entry-removed' | 'entry-completed';

export interface UploadEffects {
  readonly abortParts: boolean;
  readonly release: boolean;
  readonly reserve: boolean;
  readonly commit: boolean;
  readonly listing: UploadListingEffect;
}

const NO_EFFECTS: UploadEffects = {
  abortParts: false,
  release: false,
  reserve: false,
  commit: false,
  listing: 'none',
};

const EFFECTS_BY_MOVE: Readonly<
  Record<StoredUploadState, Partial<Record<StoredUploadState, UploadEffects>>>
> = {
  uploading: {
    unfinished: { ...NO_EFFECTS, abortParts: true, release: true, listing: 'entry-changed' },
    discarded: { ...NO_EFFECTS, abortParts: true, release: true, listing: 'entry-removed' },
    complete: { ...NO_EFFECTS, commit: true, listing: 'entry-completed' },
  },
  unfinished: {
    uploading: { ...NO_EFFECTS, reserve: true, listing: 'entry-changed' },
    discarded: { ...NO_EFFECTS, listing: 'entry-removed' },
  },
  complete: {},
  discarded: {},
};

export function uploadEffects(from: StoredUploadState, step: UploadStep): UploadEffects {
  if (step.kind !== 'move') return NO_EFFECTS;
  const effects = EFFECTS_BY_MOVE[from][step.to];
  if (effects === undefined)
    throw new Error(`upload transition ${from} -> ${step.to} has no declared effects`);
  return effects;
}
