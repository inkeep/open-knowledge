import { describe, expect, test } from 'vitest';
import type { GuestWorkspaceAnswer } from './shared-files';
import type { ListedShellWorkspace } from './shell-lists';
import {
  classifyWorkspaceRelation,
  type WorkspaceListState,
  type WorkspaceRelation,
} from './workspace-relation-state';

const LISTED = { shell: { alias: 'acme' }, entry: { alias: 'acme' } } as ListedShellWorkspace;
const GUEST = { workspaceId: 'ws_review', alias: 'review', name: 'Review', files: [] };
const retry = () => undefined;
const failure = new Error('list failed');

const LISTS: readonly WorkspaceListState[] = [
  { kind: 'settled' },
  { kind: 'reading' },
  { kind: 'failed', error: failure },
];
const GUESTS: readonly GuestWorkspaceAnswer[] = [
  { kind: 'none' },
  { kind: 'pending' },
  { kind: 'failed', retry },
  { kind: 'guest', workspace: GUEST },
];

function expected(
  listed: boolean,
  list: WorkspaceListState,
  guest: GuestWorkspaceAnswer,
  seen: boolean,
): WorkspaceRelation {
  if (listed) return { kind: 'member', listed: LISTED };
  if (list.kind === 'failed') return { kind: 'list-failed', error: failure };
  if (list.kind === 'reading' || guest.kind === 'pending') return { kind: 'pending' };
  if (guest.kind === 'guest') return { kind: 'guest', workspace: GUEST };
  if (guest.kind === 'failed') return { kind: 'guest-failed', retry };
  return seen ? { kind: 'lost-access' } : { kind: 'not-available' };
}

describe('classifyWorkspaceRelation', () => {
  const cases = [true, false].flatMap((listed) =>
    LISTS.flatMap((list) =>
      GUESTS.flatMap((guest) => [true, false].map((seen) => ({ listed, list, guest, seen }))),
    ),
  );

  test.each(cases)(
    'listed $listed, list $list.kind, guest $guest.kind, seen $seen',
    ({ listed, list, guest, seen }) => {
      expect(
        classifyWorkspaceRelation({ listed: listed ? LISTED : null, list, guest, seen }),
      ).toEqual(expected(listed, list, guest, seen));
    },
  );

  test('a listed workspace is yours whatever else is still loading', () => {
    expect(
      classifyWorkspaceRelation({
        listed: LISTED,
        list: { kind: 'reading' },
        guest: { kind: 'pending' },
        seen: false,
      }),
    ).toEqual({ kind: 'member', listed: LISTED });
  });

  test('only a workspace seen earlier in the session gets the lost-access advice', () => {
    const settled = { kind: 'settled' } as const;
    const none = { kind: 'none' } as const;
    expect(
      classifyWorkspaceRelation({ listed: null, list: settled, guest: none, seen: true }),
    ).toEqual({
      kind: 'lost-access',
    });
    expect(
      classifyWorkspaceRelation({ listed: null, list: settled, guest: none, seen: false }),
    ).toEqual({ kind: 'not-available' });
  });
});
