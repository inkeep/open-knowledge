import { describe, expect, test } from 'vitest';
import type { AccountDeletionPreview } from '@/lib/data/account-deletion';
import { ownershipOf } from './account-deletion-ownership';
import { NO_PICKS, type OwnershipPicks, type WorkspacePick } from './account-deletion-state';

const PREVIEW: AccountDeletionPreview = {
  digest: 'digest',
  email: 'jane@example.com',
  deleteAfter: '2026-12-14T12:00:00.000Z',
  blockers: [],
  personalWorkspaces: [],
  soleOwnedWorkspaces: [
    {
      workspaceId: 'ws_labs',
      name: 'Labs',
      subscription: null,
      brainCount: 1,
      deletionBlocker: null,
    },
    {
      workspaceId: 'ws_big',
      name: 'Big',
      subscription: null,
      brainCount: 0,
      deletionBlocker: { reason: 'workspace_deletion_limit', maximum: 32 },
    },
  ],
  workspaceMembers: [
    {
      workspaceId: 'ws_labs',
      members: [
        {
          userId: 'user_priya',
          name: 'Priya',
          email: 'p@example.com',
          image: 'https://images.example.com/priya.png',
          role: 'admin',
        },
      ],
    },
    {
      workspaceId: 'ws_big',
      members: [
        { userId: 'user_sam', name: 'Sam', email: 's@example.com', image: null, role: 'member' },
      ],
    },
  ],
  deletedBrains: [
    {
      brainId: 'prj_roadmap',
      name: 'Roadmap',
      workspaceId: 'ws_labs',
      workspaceName: 'Labs',
      people: [{ userId: 'user_priya', role: 'editor' }],
    },
    {
      brainId: 'prj_plans',
      name: 'Plans',
      workspaceId: 'ws_big',
      workspaceName: 'Big',
      people: [],
    },
  ],
  leavingWorkspaces: [],
  billingContactWorkspaces: [],
};

const picks = (
  workspaces: OwnershipPicks['workspaces'],
  brains: OwnershipPicks['brains'] = new Map(),
): OwnershipPicks => ({ workspaces, brains });

describe('who takes over what only you own', () => {
  test('is incomplete until every workspace has a choice, and sends only valid choices', () => {
    expect(ownershipOf(PREVIEW, NO_PICKS)).toMatchObject({
      complete: false,
      handsOver: false,
      request: { workspaces: [], brains: [] },
    });

    const chosen = ownershipOf(
      PREVIEW,
      picks(
        new Map([
          ['ws_labs', { kind: 'hand-over', newOwnerId: 'user_priya' }],
          ['ws_big', { kind: 'hand-over', newOwnerId: 'user_sam' }],
        ]),
        new Map([['prj_plans', 'user_sam']]),
      ),
    );

    expect(chosen.complete).toBe(true);
    expect(chosen.handsOver).toBe(true);
    expect(chosen.request).toEqual({
      workspaces: [
        { workspaceId: 'ws_labs', action: 'hand_over', newOwnerId: 'user_priya' },
        { workspaceId: 'ws_big', action: 'hand_over', newOwnerId: 'user_sam' },
      ],
      brains: [{ brainId: 'prj_plans', newOwnerId: 'user_sam' }],
    });
  });

  test('drops a pick whose person is no longer listed, and a delete the workspace does not allow', () => {
    const stale = ownershipOf(
      PREVIEW,
      picks(
        new Map([
          ['ws_labs', { kind: 'hand-over', newOwnerId: 'user_gone' }],
          ['ws_big', { kind: 'delete' }],
        ]),
        new Map([['prj_roadmap', 'user_gone']]),
      ),
    );

    expect(stale.workspaces.map((row) => row.pick)).toEqual([null, null]);
    expect(stale.brains.find((row) => row.brainId === 'prj_roadmap')?.newOwnerId).toBeNull();
    expect(stale.complete).toBe(false);
    expect(stale.request).toEqual({ workspaces: [], brains: [] });
  });

  test('holds Continue on a brain whose picked new Owner is no longer listed until it is picked again', () => {
    const workspaces = new Map<string, WorkspacePick>([
      ['ws_labs', { kind: 'hand-over', newOwnerId: 'user_priya' }],
      ['ws_big', { kind: 'hand-over', newOwnerId: 'user_sam' }],
    ]);

    const stale = ownershipOf(PREVIEW, picks(workspaces, new Map([['prj_plans', 'user_gone']])));
    const deleted = ownershipOf(PREVIEW, picks(workspaces, new Map()));

    expect(stale.brains.find((row) => row.brainId === 'prj_plans')).toMatchObject({
      newOwnerId: null,
      dropped: true,
    });
    expect(stale.complete).toBe(false);
    expect(deleted.brains.every((row) => !row.dropped)).toBe(true);
    expect(deleted.complete).toBe(true);
  });

  test('leaves the brains of a workspace deleted with the account out of the brain list and the request', () => {
    const deleted = ownershipOf(
      PREVIEW,
      picks(new Map([['ws_labs', { kind: 'delete' }]]), new Map([['prj_roadmap', 'user_priya']])),
    );

    expect(deleted.brains.map((row) => row.brainId)).toEqual(['prj_plans']);
    expect(deleted.request.brains).toEqual([]);
    expect([...deleted.deletedWorkspaceIds]).toEqual(['ws_labs']);
  });

  test('offers a brain to the people of its workspace, those with a role on it first', () => {
    const [roadmap] = ownershipOf(PREVIEW, NO_PICKS).brains;

    expect(roadmap?.candidates).toEqual([
      {
        userId: 'user_priya',
        name: 'Priya',
        email: 'p@example.com',
        image: 'https://images.example.com/priya.png',
        workspaceRole: 'admin',
        brainRole: 'editor',
      },
    ]);
    expect(roadmap?.people).toBe(1);
  });
  test('counts the brains deleted with the account per workspace, after the handovers picked', () => {
    const many = Array.from({ length: 33 }, (_, index) => ({
      brainId: `prj_${index}`,
      name: `Brain ${index}`,
      workspaceId: 'ws_labs',
      workspaceName: 'Labs',
      people: [],
    }));
    const preview: AccountDeletionPreview = {
      ...PREVIEW,
      soleOwnedWorkspaces: [],
      deletedBrains: [
        ...many,
        { ...many[0], brainId: 'prj_other', workspaceId: 'ws_big', workspaceName: 'Big' },
      ],
    };

    expect(ownershipOf(preview, NO_PICKS)).toMatchObject({
      complete: false,
      overBrainLimit: [{ workspaceId: 'ws_labs', name: 'Labs' }],
    });
    expect(
      ownershipOf(preview, picks(new Map(), new Map([['prj_0', 'user_priya']]))),
    ).toMatchObject({ complete: true, overBrainLimit: [] });
  });
  test('counts the brains of every workspace deleted with the account together against one deletion', () => {
    const preview: AccountDeletionPreview = {
      ...PREVIEW,
      soleOwnedWorkspaces: [
        {
          workspaceId: 'ws_labs',
          name: 'Labs',
          subscription: null,
          brainCount: 20,
          deletionBlocker: null,
        },
        {
          workspaceId: 'ws_more',
          name: 'More',
          subscription: null,
          brainCount: 13,
          deletionBlocker: null,
        },
      ],
      workspaceMembers: [
        ...PREVIEW.workspaceMembers,
        {
          workspaceId: 'ws_more',
          members: [
            {
              userId: 'user_sam',
              name: 'Sam',
              email: 's@example.com',
              image: null,
              role: 'member',
            },
          ],
        },
      ],
      deletedBrains: [],
    };
    const both = picks(
      new Map<string, WorkspacePick>([
        ['ws_labs', { kind: 'delete' }],
        ['ws_more', { kind: 'delete' }],
      ]),
    );
    const one = picks(
      new Map<string, WorkspacePick>([
        ['ws_labs', { kind: 'delete' }],
        ['ws_more', { kind: 'hand-over', newOwnerId: 'user_sam' }],
      ]),
    );

    expect(ownershipOf(preview, both)).toMatchObject({
      complete: false,
      overWorkspaceDeletionLimit: true,
    });
    expect(ownershipOf(preview, one)).toMatchObject({
      complete: true,
      overWorkspaceDeletionLimit: false,
    });
  });
});
