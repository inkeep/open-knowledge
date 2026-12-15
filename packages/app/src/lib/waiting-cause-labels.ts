import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { CloudConvertWaitingCause } from '@/lib/desktop-bridge-types';

export const WAITING_CAUSE_LABELS: Record<CloudConvertWaitingCause, MessageDescriptor> = {
  'file-changed': msg`Files that changed while OpenKnowledge was writing them`,
  'outside-file': msg`Files OpenKnowledge didn't write, at a new page's path or where a page is being renamed to`,
  'left-at-old-name': msg`Files left at a page's old name when the page was renamed`,
  'disk-change-not-applied': msg`Deletes or renames on disk that OpenKnowledge can't apply`,
  'not-utf8': msg`Files that aren't valid UTF-8`,
  'refused-name': msg`Names OpenKnowledge refuses, such as two names that differ only by letter case`,
  'not-a-file': msg`Something that isn't a file where a page's file should be, or isn't a folder where its folder should be`,
  symlink: msg`Symbolic links at a page's file or folder`,
  'hard-link': msg`Files with a second hard link`,
  'unportable-name': msg`Names this computer can't keep, such as one with a backslash`,
  'file-unavailable': msg`Files OpenKnowledge can't read or write, such as one in use or in a folder it isn't allowed to change`,
  'write-interrupted': msg`Files OpenKnowledge stopped writing partway through`,
  unrecognized: msg`Pages waiting for a reason OpenKnowledge can't name`,
};
