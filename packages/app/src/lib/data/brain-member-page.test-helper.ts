import {
  type BrainRole,
  brainMemberCapabilities,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';

type BrainMemberPage = PublicApiOutputs['brains']['members']['list'];

export interface ListedPerson {
  readonly userId: string;
  readonly displayName: string;
  readonly email?: string | null;
  readonly role?: 'owner' | 'editor' | 'viewer';
}

export function brainMemberPage(people: readonly ListedPerson[]): BrainMemberPage {
  return {
    items: people.map(({ userId, displayName, email, role = 'editor' }) => ({
      user: {
        id: userId,
        name: displayName,
        email: email ?? `${userId}@example.com`,
        image: null,
      },
      role,
      accessFrom: 'workspace',
      etag: null,
      createdAt: null,
      updatedAt: null,
      capabilities: {
        changeRole: { allowed: false, reasons: ['no_named_role'], assignableRoles: [] },
        remove: { allowed: false, reasons: ['no_named_role'] },
      },
    })),
    nextCursor: null,
  };
}

export interface DirectBrainMemberSeed {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly role: BrainRole;
}

export function directBrainMembers(
  callerRole: BrainRole,
  roster: readonly DirectBrainMemberSeed[],
) {
  return roster.map((member) => ({
    user: { id: member.userId, name: member.name, email: member.email, image: null },
    role: member.role,
    accessFrom: 'brain' as const,
    etag: '"role-1"',
    createdAt: null,
    updatedAt: null,
    ...brainMemberCapabilities({ callerRole, roster, member }),
  }));
}
