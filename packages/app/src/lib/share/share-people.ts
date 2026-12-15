import type { OpenEnum } from '@inkeep/openknowledge-core/public-api';
import {
  type BrainRole,
  knownBrainRole,
} from '@inkeep/openknowledge-core/public-api/brain-permissions';
import { isRaisedRole } from '@/lib/data/raised-access';
import { splitEmailList } from '@/lib/email-list';
import { isValidContactEmail } from '@/lib/validate-email';
import type {
  DirectoryMember,
  DocumentAccess,
  DocumentAccessPerson,
  PendingFileInvitation,
} from './share-reads';

type ShareBrainRole = OpenEnum<BrainRole>;

export type ShareRow =
  | {
      readonly kind: 'inherited';
      readonly userId: string;
      readonly name: string;
      readonly email: string | null;
      readonly role: ShareBrainRole;
      readonly raised: boolean;
    }
  | {
      readonly kind: 'added';
      readonly grantVersion: string;
      readonly userId: string;
      readonly name: string;
      readonly email: string | null;
      readonly recipient: 'member' | 'guest' | null;
      readonly role: 'viewer' | null;
      readonly raised: boolean;
      readonly sourceUnrecognized: boolean;
    }
  | {
      readonly kind: 'invited';
      readonly invitationId: string;
      readonly email: string;
      readonly role: 'viewer' | null;
    };

export type ShareAudience = 'workspace' | 'people' | 'project';

interface ShareCandidate {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
}

export type ShareRecipient =
  | {
      readonly kind: 'account';
      readonly userId: string;
      readonly name: string;
      readonly email: string;
    }
  | { readonly kind: 'email'; readonly email: string };

type ShareSuggestionAccess = 'has' | 'invited' | null;

export type ShareSuggestion =
  | (Extract<ShareRecipient, { readonly kind: 'account' }> & {
      readonly access: ShareSuggestionAccess;
    })
  | (Extract<ShareRecipient, { readonly kind: 'email' }> & {
      readonly access: ShareSuggestionAccess;
      readonly guest: boolean;
    });

const ROLE_ORDER = { owner: 0, editor: 1, viewer: 2 } as const;

function knownRecipient(kind: string): 'member' | 'guest' | null {
  return kind === 'member' || kind === 'guest' ? kind : null;
}

function knownDirectRole(role: string | undefined): 'viewer' | null {
  return role === 'viewer' ? role : null;
}

function roleRank(role: ShareBrainRole): number {
  const known = knownBrainRole(role);
  return known === undefined ? 3 : ROLE_ORDER[known];
}

function byName(left: { readonly name: string }, right: { readonly name: string }): number {
  return left.name.localeCompare(right.name);
}

export function shareRows(
  access: DocumentAccess,
  invitations: readonly PendingFileInvitation[],
  brainRoles: ReadonlyMap<string, ShareBrainRole> | null = null,
  workspaceEdits = false,
): ShareRow[] {
  const inherited: Extract<ShareRow, { kind: 'inherited' }>[] = [];
  const added: Extract<ShareRow, { kind: 'added' }>[] = [];
  const pushInherited = (person: DocumentAccessPerson, name: string, role: ShareBrainRole) =>
    inherited.push({
      kind: 'inherited',
      userId: person.userId,
      name,
      email: person.email,
      role,
      raised: isRaisedRole(role, workspaceEdits),
    });
  const pushAdded = (
    person: DocumentAccessPerson,
    name: string,
    raised: boolean,
    sourceUnrecognized = false,
  ) => {
    if (person.direct === null) return;
    added.push({
      kind: 'added',
      grantVersion: person.direct.grantVersion,
      userId: person.userId,
      name,
      email: person.email,
      recipient: knownRecipient(person.kind),
      role:
        sourceUnrecognized && person.role !== 'viewer' ? null : knownDirectRole(person.direct.role),
      raised,
      sourceUnrecognized,
    });
  };
  for (const person of access.people) {
    switch (person.inheritedFrom) {
      case 'brain':
        pushInherited(person, person.name, person.role);
        break;
      case 'document':
        pushAdded(person, person.name, false);
        break;
      case 'workspace': {
        const brainRole = brainRoles?.get(person.userId);
        if (brainRole !== undefined) pushInherited(person, person.name, brainRole);
        else pushAdded(person, person.name, workspaceEdits);
        break;
      }
      default:
        if (person.direct !== null) pushAdded(person, person.name, false, true);
        else pushInherited(person, person.name, person.role);
    }
  }
  inherited.sort(
    (left, right) => roleRank(left.role) - roleRank(right.role) || byName(left, right),
  );
  added.sort(byName);
  const invited = invitations
    .map(
      (invitation): Extract<ShareRow, { kind: 'invited' }> => ({
        kind: 'invited',
        invitationId: invitation.id,
        email: invitation.email,
        role: knownDirectRole(invitation.role),
      }),
    )
    .sort((left, right) => left.email.localeCompare(right.email));
  return [...inherited, ...added, ...invited];
}

export function shareAudienceOf(
  access: Pick<DocumentAccess, 'audience' | 'generalAccess' | 'people'>,
  invitations: readonly PendingFileInvitation[],
): ShareAudience | null {
  if (access.generalAccess === 'unrecognized') return null;
  if (access.audience === 'team' || access.generalAccess === 'workspace') return 'workspace';
  const added = access.people.some((person) => person.inheritedFrom === 'document');
  return added || invitations.length > 0 ? 'people' : 'project';
}

function candidatesOf(
  people: readonly DocumentAccessPerson[],
  members: readonly DirectoryMember[] | null,
): ShareCandidate[] {
  const byId = new Map<string, ShareCandidate>();
  for (const member of members ?? [])
    byId.set(member.userId, { userId: member.userId, name: member.name, email: member.email });
  for (const person of people)
    if (person.email !== null && person.kind === 'member' && !byId.has(person.userId))
      byId.set(person.userId, {
        userId: person.userId,
        name: person.name,
        email: person.email,
      });
  return [...byId.values()];
}

export function directoryImage(
  members: readonly DirectoryMember[] | null,
  userId: string,
): string | null {
  return members?.find((member) => member.userId === userId)?.image ?? null;
}

export function recipientKey(recipient: ShareRecipient): string {
  return recipient.kind === 'account' ? `account:${recipient.userId}` : `email:${recipient.email}`;
}

export function shareSuggestions(input: {
  readonly query: string;
  readonly access: DocumentAccess;
  readonly invitations: readonly PendingFileInvitation[];
  readonly members: readonly DirectoryMember[] | null;
  readonly chosen: readonly ShareRecipient[];
  readonly selfId: string | null;
}): ShareSuggestion[] {
  const needle = input.query.trim().toLowerCase();
  if (needle === '') return [];
  const chosen = new Set(input.chosen.map(recipientKey));
  const withAccess = new Set(input.access.people.map((person) => person.userId));
  const invitedEmails = new Set(
    input.invitations.map((invitation) => invitation.email.toLowerCase()),
  );
  const candidates = candidatesOf(input.access.people, input.members);
  const suggestions: ShareSuggestion[] = candidates
    .filter(
      (candidate) =>
        candidate.userId !== input.selfId &&
        !chosen.has(`account:${candidate.userId}`) &&
        (candidate.name.toLowerCase().includes(needle) ||
          candidate.email.toLowerCase().includes(needle)),
    )
    .sort(byName)
    .map((candidate) => ({
      kind: 'account',
      ...candidate,
      access: withAccess.has(candidate.userId) ? 'has' : null,
    }));
  const typedIsKnown = candidates.some((candidate) => candidate.email.toLowerCase() === needle);
  const guestHasAccess = input.access.people.some(
    (person) => person.email !== null && person.email.toLowerCase() === needle,
  );
  if (isValidContactEmail(needle) && !typedIsKnown && !chosen.has(`email:${needle}`))
    suggestions.push({
      kind: 'email',
      email: needle,
      access: guestHasAccess ? 'has' : invitedEmails.has(needle) ? 'invited' : null,
      guest: input.members !== null,
    });
  return suggestions;
}

type ShareContext = Omit<Parameters<typeof shareSuggestions>[0], 'query'>;

export function chooseTypedRecipients(
  input: ShareContext & { readonly text: string },
): { readonly added: readonly ShareSuggestion[]; readonly left: string } | null {
  const entries = splitEmailList(input.text);
  const added: ShareSuggestion[] = [];
  const left: string[] = [];
  for (const entry of entries) {
    const email = entry.toLowerCase();
    const picked = [...input.chosen, ...added];
    if (picked.some((recipient) => recipient.email.toLowerCase() === email)) continue;
    const match = shareSuggestions({ ...input, query: entry, chosen: picked }).find(
      (suggestion) => suggestion.access === null && suggestion.email.toLowerCase() === email,
    );
    if (match === undefined) left.push(entry);
    else added.push(match);
  }
  if (left.length === entries.length) return null;
  return { added, left: left.join(' ') };
}

export interface ShareDelivery {
  readonly direct: readonly {
    readonly recipient: ShareSuggestion;
    readonly userId: string;
    readonly name: string;
  }[];
  readonly invited: readonly Extract<ShareSuggestion, { readonly kind: 'email' }>[];
}

export function shareDeliveryOf(
  chosen: readonly ShareSuggestion[],
  members: readonly DirectoryMember[] | null,
): ShareDelivery {
  const memberByEmail = new Map(
    (members ?? []).map((member) => [member.email.toLowerCase(), member]),
  );
  const direct: ShareDelivery['direct'][number][] = [];
  const invited: ShareDelivery['invited'][number][] = [];
  for (const recipient of chosen) {
    if (recipient.kind === 'account') {
      direct.push({ recipient, userId: recipient.userId, name: recipient.name });
      continue;
    }
    const member = memberByEmail.get(recipient.email.toLowerCase());
    if (member === undefined) invited.push(recipient);
    else direct.push({ recipient, userId: member.userId, name: member.name });
  }
  return { direct, invited };
}
