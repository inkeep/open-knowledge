import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { isDesktopPage } from '@/lib/brain-capabilities';

const UPDATE_THE_APP = msg`This version of OpenKnowledge can't read who can open this brain. Update OpenKnowledge to continue.`;
const RELOAD_THE_PAGE = msg`This version of OpenKnowledge can't read who can open this brain. Reload the page to get the latest version.`;

export function unreadableBrainAccess(): MessageDescriptor {
  return isDesktopPage() ? UPDATE_THE_APP : RELOAD_THE_PAGE;
}

const UNRECOGNIZED_UPDATE_THE_APP = msg`This version of OpenKnowledge doesn't recognize this brain's Workspace access. Update OpenKnowledge to see it, or transfer now to replace it with the Workspace access after the transfer.`;
const UNRECOGNIZED_RELOAD_THE_PAGE = msg`This version of OpenKnowledge doesn't recognize this brain's Workspace access. Reload the page to get the latest version, or transfer now to replace it with the Workspace access after the transfer.`;

export function unrecognizedBrainAudience(): MessageDescriptor {
  return isDesktopPage() ? UNRECOGNIZED_UPDATE_THE_APP : UNRECOGNIZED_RELOAD_THE_PAGE;
}
