import { folderSyncPauseAdvice } from '@inkeep/openknowledge-core';
import type { AgentWriteSettle, FailedWriteKind, HeldPathKind } from './agent-write-disk.ts';
import { type HeldSave, holdOfHostWrite } from './agent-write-outcome.ts';
import type { HeldSaveReason } from './held-save-reason.ts';

const HELD_SAVE_RULES: Readonly<
  Record<HeldSaveReason, { readonly sentence: string; readonly reRead: boolean }>
> = {
  'pending-conflict': {
    sentence:
      'OpenKnowledge holds its save while the file on disk conflicts with it; tell the user which file it is.',
    reRead: false,
  },
  'pending-not-utf8': {
    sentence:
      'OpenKnowledge does not write over it, and no save runs until someone saves the file as text again. Tell the user which file it is.',
    reRead: false,
  },
  'pending-held-path': {
    sentence: 'OpenKnowledge saves it to the file only once that is done.',
    reRead: false,
  },
  'pending-write-error': {
    sentence: 'OpenKnowledge saves it to the file once that error clears.',
    reRead: true,
  },
  'pending-branch-pause': {
    sentence:
      "It is saved in the brain, not in the folder's file, and OpenKnowledge writes it to the file once folder sync resumes. File reads, such as exec, show the folder's checked-out branch, not this edit, so do not read the file to check it.",
    reRead: false,
  },
};

const TELL_WHICH_IS_HELD: Readonly<Record<HeldPathKind, string>> = {
  file: 'Tell the user which file it is.',
  folder: 'Tell the user which folder it is.',
  folders: 'Tell the user which folders they are.',
};

const TELL_IF_THE_ERROR_STAYS: Readonly<Record<FailedWriteKind, string>> = {
  file: 'If later writes come back with the same error, tell the user which file it is and the error.',
  folder:
    'If later writes come back with the same error, tell the user which folder it is and the error.',
};

function namedHold(held: HeldSave): string | undefined {
  switch (held.reason) {
    case 'pending-held-path':
      return TELL_WHICH_IS_HELD[held.heldKind];
    case 'pending-write-error':
      return TELL_IF_THE_ERROR_STAYS[held.heldKind];
    case 'pending-branch-pause':
      return `${folderSyncPauseAdvice(held.pause).wayOut}.`;
    default:
      return undefined;
  }
}

export type HeldChange = 'write' | 'undo';

function keptChangeDetail(
  sentence: string | undefined,
  reRead: boolean,
  change: HeldChange = 'write',
): string {
  return [
    change === 'write' ? 'The edit is kept in the document.' : 'The undo is kept in the document.',
    ...(sentence === undefined ? [] : [sentence]),
    reRead
      ? `Do not repeat this ${change}: re-read the document before editing it further.`
      : `Do not repeat this ${change}.`,
  ].join(' ');
}

export const UNNAMED_HOLD_DETAIL = keptChangeDetail(undefined, true);

export function heldSaveDetail(
  cause: string | undefined,
  held: HeldSave,
  change: HeldChange = 'write',
): string {
  const lead = cause === undefined ? '' : `${cause}. `;
  const { sentence, reRead } = HELD_SAVE_RULES[held.reason];
  const named = namedHold(held);
  const told = named === undefined ? sentence : `${sentence} ${named}`;
  return `${lead}${keptChangeDetail(told, reRead, change)}`;
}

export function hostWriteHoldDetail(
  settle: AgentWriteSettle,
  change: HeldChange,
): string | undefined {
  const hold = holdOfHostWrite(settle);
  return hold?.cause === undefined ? undefined : heldSaveDetail(hold.cause, hold, change);
}
