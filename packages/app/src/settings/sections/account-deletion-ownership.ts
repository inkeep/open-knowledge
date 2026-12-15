import type {
  AccountDeletionBrainHandover,
  AccountDeletionPreview,
  AccountDeletionWorkspaceChoice,
  AccountDeletionWorkspaceDeletionBlocker,
} from '@inkeep/openknowledge-core/cloud-account-deletion';
import { WORKSPACE_DELETION_BRAIN_LIMIT } from '@inkeep/openknowledge-core/public-api-values';
import type { OwnershipPicks, WorkspacePick } from './account-deletion-state';

type Member = AccountDeletionPreview['workspaceMembers'][number]['members'][number];
type Brain = AccountDeletionPreview['deletedBrains'][number];
type BrainRole = Brain['people'][number]['role'];

export interface OwnedWorkspaceRow {
  readonly workspaceId: string;
  readonly name: string;
  readonly members: readonly Member[];
  readonly deletionBlocker: AccountDeletionWorkspaceDeletionBlocker | null;
  readonly pick: WorkspacePick | null;
}

export interface BrainCandidate {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  readonly workspaceRole: Member['role'];
  readonly brainRole: BrainRole | null;
}

export interface OwnedBrainRow {
  readonly brainId: string;
  readonly name: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly people: number;
  readonly candidates: readonly BrainCandidate[];
  readonly newOwnerId: string | null;
  readonly dropped: boolean;
}

export interface Ownership {
  readonly workspaces: readonly OwnedWorkspaceRow[];
  readonly brains: readonly OwnedBrainRow[];
  readonly deletedWorkspaceIds: ReadonlySet<string>;
  readonly overBrainLimit: readonly { readonly workspaceId: string; readonly name: string }[];
  readonly overWorkspaceDeletionLimit: boolean;
  readonly complete: boolean;
  readonly handsOver: boolean;
  readonly request: {
    readonly workspaces: readonly AccountDeletionWorkspaceChoice[];
    readonly brains: readonly AccountDeletionBrainHandover[];
  };
}

const ROLE_ORDER: Readonly<Record<BrainRole, number>> = { owner: 0, editor: 1, viewer: 2 };

function validPick(
  pick: WorkspacePick | undefined,
  members: readonly Member[],
  deletable: boolean,
): WorkspacePick | null {
  if (pick === undefined) return null;
  if (pick.kind === 'delete') return deletable ? pick : null;
  return members.some((member) => member.userId === pick.newOwnerId) ? pick : null;
}

export function awaitsBlocker(row: OwnedWorkspaceRow): boolean {
  return row.pick === null && row.members.length === 0 && row.deletionBlocker !== null;
}

export function ownershipOf(preview: AccountDeletionPreview, picks: OwnershipPicks): Ownership {
  const membersOf = (workspaceId: string) =>
    preview.workspaceMembers.find((entry) => entry.workspaceId === workspaceId)?.members ?? [];
  const workspaces = preview.soleOwnedWorkspaces.map((workspace) => {
    const members = membersOf(workspace.workspaceId);
    return {
      workspaceId: workspace.workspaceId,
      name: workspace.name,
      members,
      deletionBlocker: workspace.deletionBlocker,
      pick: validPick(
        picks.workspaces.get(workspace.workspaceId),
        members,
        workspace.deletionBlocker === null,
      ),
    };
  });
  const deletedWorkspaceIds = new Set(
    workspaces.flatMap((row) => (row.pick?.kind === 'delete' ? [row.workspaceId] : [])),
  );
  const brains = preview.deletedBrains
    .filter((brain) => !deletedWorkspaceIds.has(brain.workspaceId))
    .map((brain) => {
      const roleOf = new Map(brain.people.map((person) => [person.userId, person.role]));
      const candidates = membersOf(brain.workspaceId)
        .map((member) => ({
          userId: member.userId,
          name: member.name,
          email: member.email,
          image: member.image,
          workspaceRole: member.role,
          brainRole: roleOf.get(member.userId) ?? null,
        }))
        .sort(
          (left, right) =>
            (left.brainRole === null ? 3 : ROLE_ORDER[left.brainRole]) -
            (right.brainRole === null ? 3 : ROLE_ORDER[right.brainRole]),
        );
      const picked = picks.brains.get(brain.brainId);
      const stillCandidate =
        picked !== undefined && candidates.some((candidate) => candidate.userId === picked);
      return {
        brainId: brain.brainId,
        name: brain.name,
        workspaceId: brain.workspaceId,
        workspaceName: brain.workspaceName,
        people: brain.people.length,
        candidates,
        newOwnerId: stillCandidate ? picked : null,
        dropped: picked !== undefined && !stillCandidate,
      };
    });
  const workspaceChoices = workspaces.flatMap((row): AccountDeletionWorkspaceChoice[] =>
    row.pick === null
      ? []
      : row.pick.kind === 'delete'
        ? [{ workspaceId: row.workspaceId, action: 'delete' }]
        : [{ workspaceId: row.workspaceId, action: 'hand_over', newOwnerId: row.pick.newOwnerId }],
  );
  const brainChoices = brains.flatMap((row) =>
    row.newOwnerId === null ? [] : [{ brainId: row.brainId, newOwnerId: row.newOwnerId }],
  );
  const deletedPerWorkspace = new Map<string, { name: string; brains: number }>();
  for (const row of brains)
    if (row.newOwnerId === null)
      deletedPerWorkspace.set(row.workspaceId, {
        name: row.workspaceName,
        brains: (deletedPerWorkspace.get(row.workspaceId)?.brains ?? 0) + 1,
      });
  const overBrainLimit = [...deletedPerWorkspace].flatMap(([workspaceId, { name, brains }]) =>
    brains > WORKSPACE_DELETION_BRAIN_LIMIT ? [{ workspaceId, name }] : [],
  );
  const overWorkspaceDeletionLimit =
    preview.soleOwnedWorkspaces
      .filter((workspace) => deletedWorkspaceIds.has(workspace.workspaceId))
      .reduce((total, workspace) => total + workspace.brainCount, 0) >
    WORKSPACE_DELETION_BRAIN_LIMIT;
  return {
    workspaces,
    brains,
    deletedWorkspaceIds,
    overBrainLimit,
    overWorkspaceDeletionLimit,
    complete:
      workspaces.every((row) => row.pick !== null) &&
      brains.every((row) => !row.dropped) &&
      overBrainLimit.length === 0 &&
      !overWorkspaceDeletionLimit,
    handsOver:
      brainChoices.length > 0 || workspaceChoices.some((choice) => choice.action === 'hand_over'),
    request: { workspaces: workspaceChoices, brains: brainChoices },
  };
}
