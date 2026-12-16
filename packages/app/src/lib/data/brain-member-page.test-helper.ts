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
        userId,
        name: displayName,
        email: email ?? `${userId}@example.com`,
        image: null,
      },
      role,
      inheritedFrom: 'workspace',
      roleVersion: null,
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

export type DirectBrainMemberSeed = Pick<
  BrainMemberPage['items'][number]['user'],
  'userId' | 'name' | 'email'
> & { readonly role: BrainRole };

export function directBrainMembers(
  callerRole: BrainRole,
  roster: readonly DirectBrainMemberSeed[],
) {
  return roster.map((member) => ({
    user: { userId: member.userId, name: member.name, email: member.email, image: null },
    role: member.role,
    inheritedFrom: 'brain' as const,
    roleVersion: '1',
    createdAt: null,
    updatedAt: null,
    ...brainMemberCapabilities({ callerRole, roster, member }),
  }));
}
