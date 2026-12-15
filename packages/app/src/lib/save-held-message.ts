import type { DocNoticeListed, DocNoticeWire } from '@inkeep/openknowledge-core/schemas/api';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';

type SaveHeldCause = Extract<DocNoticeListed, { kind: 'save_held' }>['cause'];
type KnownSaveHeldCause = Extract<DocNoticeWire, { kind: 'save_held' }>['cause'];

const KNOWN_CAUSE_MESSAGES = {
  no_history_or_backup: msg({
    message:
      '{file} was not saved. It changed outside OpenKnowledge, and that version could not be kept in the backup folder, so the file was not written over. Your edits stay here, and saving is tried again.',
  }),
  keeps_changing: msg({
    message:
      '{file} was not saved because it kept changing outside OpenKnowledge. Your edits stay here, and saving is tried again.',
  }),
  not_utf8: msg({
    message:
      '{file} was not saved because it changed outside OpenKnowledge to content that is not UTF-8 text, so the file was not written over. Your edits stay here, and saving is tried again when the file changes.',
  }),
  unreadable: msg({
    message:
      '{file} was not saved because it could not be read to compare it with outside changes, so the file was not written over. Your edits stay here, and saving is tried again.',
  }),
} satisfies Record<KnownSaveHeldCause, MessageDescriptor>;

const UNKNOWN_CAUSE_MESSAGE = msg({
  message: '{file} was not saved. Your edits stay here.',
});

function isKnownSaveHeldCause(cause: SaveHeldCause): cause is KnownSaveHeldCause {
  return Object.hasOwn(KNOWN_CAUSE_MESSAGES, cause);
}

export function saveHeldMessage(cause: SaveHeldCause): MessageDescriptor {
  return isKnownSaveHeldCause(cause) ? KNOWN_CAUSE_MESSAGES[cause] : UNKNOWN_CAUSE_MESSAGE;
}
