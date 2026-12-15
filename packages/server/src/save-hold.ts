import type { DocNoticeWire } from '@inkeep/openknowledge-core';
import type { FileObservation } from './file-observation.ts';

export type VisibleHoldCause = Extract<DocNoticeWire, { kind: 'save_held' }>['cause'];

export type SaveHold =
  | {
      readonly kind: 'held';
      readonly cause: 'unreadable' | 'edits-changing' | 'no-history-or-backup' | 'keeps-changing';
    }
  | {
      readonly kind: 'held';
      readonly cause: 'not-utf8';
      readonly path: string;
      readonly observation: FileObservation;
    };

export function heldFor(cause: Exclude<SaveHold['cause'], 'not-utf8'>): SaveHold {
  return { kind: 'held', cause };
}

export function heldNotUtf8(path: string, observation: FileObservation): SaveHold {
  return { kind: 'held', cause: 'not-utf8', path, observation };
}
