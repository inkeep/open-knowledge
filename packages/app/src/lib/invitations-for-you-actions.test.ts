import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { PendingActionReadError } from '@/lib/data/pending-action-inputs';
import { settingsKeys } from '@/lib/data/settings-keys';
import { pendingWorkspaceJoins } from '@/lib/invitations-for-you-actions';

const ACCOUNT = 'user_joining';

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://app.test' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('a pending join ends on the workspace list, which the join reads again after it is joined and after an unknown answer', () => {
  const workspaces = settingsKeys(ACCOUNT).workspaces();
  expect(pendingWorkspaceJoins(ACCOUNT, workspaces).readKey).toEqual(workspaces);
});

test('a pending join is refused against a list the join does not read again', () => {
  expect(() => pendingWorkspaceJoins(ACCOUNT, settingsKeys(ACCOUNT).invitationsForYou())).toThrow(
    PendingActionReadError,
  );
});
