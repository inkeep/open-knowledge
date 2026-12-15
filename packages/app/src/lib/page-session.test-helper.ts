import { expect } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  brainAccountChangePending,
  brainSessionCollaborationAllowed,
  hasAccountSessionEnded,
} from '@/lib/brain-session-ended';
import { queryClient } from '@/lib/data/query-client';
import {
  endPageAccountChange,
  pageAccountChangeNoted,
  pageAccountId,
  resetPageAccountForTests,
} from '@/lib/page-account';

export function startPageSessionAfresh(): void {
  queryClient.clear();
  resetPageAccountForTests();
  endPageAccountChange();
  switchBrainScope({ brainPath: null });
  expect({
    pageAccount: pageAccountId(),
    pageAccountChanged: pageAccountChangeNoted(),
    accountQuestionOpen: brainAccountChangePending(),
    collaborationAllowed: brainSessionCollaborationAllowed(),
    accountSessionEnded: hasAccountSessionEnded(),
  }).toEqual({
    pageAccount: null,
    pageAccountChanged: false,
    accountQuestionOpen: false,
    collaborationAllowed: true,
    accountSessionEnded: false,
  });
}
