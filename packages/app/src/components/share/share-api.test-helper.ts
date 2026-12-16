import {
  brainCapabilities,
  brainMemberCapabilities,
  type CloudBrain,
  type PublicApiOutputs,
  type WorkspacePermission,
  workspaceCapabilities,
  workspaceCapabilityInputs,
  workspaceMemberCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';

export const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const WORKSPACE_ID = 'ws_inkeep';
export const DOCUMENT_ID = '5d0c2f53-9a54-4d5e-8f0e-6b7a2c1d9e88';
export const OTHER_DOCUMENT_ID = '7b1e4a90-2c3d-4e5f-9a6b-1c2d3e4f5a6b';
export const BRAIN_PATH = '/local-workspace/product-specs';

export type FakeRole = 'owner' | 'editor' | 'viewer' | 'guest';

interface FakePerson {
  readonly userId: string;
  readonly name: string;
  readonly email: string | null;
  readonly kind: 'member' | 'guest';
}

interface FakeAccessEntry extends FakePerson {
  readonly role: 'owner' | 'editor' | 'viewer';
  readonly inheritedFrom: 'workspace' | 'brain' | 'document' | (string & {});
  readonly direct?: boolean;
  readonly directRole?: string;
}

interface FakeBrainMember {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly role: 'owner' | 'editor' | 'viewer';
}

interface FakeInvitation {
  readonly invitationId: string;
  readonly email: string;
  readonly documentId?: string;
  readonly status?: 'pending' | 'accepted';
  readonly role?: string;
}

type FakeRead = 'project' | 'access' | 'directory' | 'members' | 'workspaces';

export interface FakeShareApi {
  readonly fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly access: FakeAccessEntry[];
  readonly invitations: FakeInvitation[];
  readonly requests: string[];
  readonly generalAccess: () => string;
  refuseNextWrite: (response: Response) => void;
  holdNextWrite: () => () => void;
  failNextRead: (read: FakeRead, response: Response, times?: number) => void;
  holdMembersRead: () => () => void;
  staleNextAccessCursor: () => void;
  changeGeneralAccessElsewhere: () => void;
  setRole: (next: FakeRole) => void;
}

export const SARAH: FakePerson = {
  userId: 'usr_sarah',
  name: 'Sarah',
  email: 'sarah@example.test',
  kind: 'member',
};
export const MAYA: FakePerson = {
  userId: 'usr_maya',
  name: 'Maya Chen',
  email: 'maya@example.test',
  kind: 'member',
};
export const DANA: FakePerson = {
  userId: 'usr_dana',
  name: 'Dana Kim',
  email: 'dana@example.test',
  kind: 'member',
};
export const JAMIE: FakePerson = {
  userId: 'usr_jamie',
  name: 'Jamie',
  email: 'jamie@acme.co',
  kind: 'guest',
};

export function sharingConflict(): Response {
  return publicApiError(409, 'SHARING_CONFLICT', 'Sharing conflict');
}

export function brainAccessBlocked(ids: { brainId: string } | null): Response {
  return publicApiError(409, 'BRAIN_ACCESS_BLOCKED', "This brain's access can't change", {
    ...ids,
  });
}

export function clientOutdated(): Response {
  return publicApiError(409, 'CONFLICT', 'Update required', {
    reason: 'client-outdated',
    minAppVersion: '9.0.0',
    appVersion: '1.0.0',
  });
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

const WORKSPACE_GRANTS: Record<'owner' | 'admin' | 'member', WorkspacePermission[]> = {
  owner: [
    'can_invite_members',
    'can_manage_members',
    'can_manage_billing',
    'can_update',
    'can_delete',
    'can_create_brains',
  ],
  admin: ['can_invite_members', 'can_manage_members', 'can_update', 'can_create_brains'],
  member: ['can_invite_members', 'can_create_brains'],
};

function answeredWorkspace(kind: 'personal' | 'team', role: 'owner' | 'admin' | 'member') {
  const capabilities = workspaceCapabilities(
    workspaceCapabilityInputs({
      workspaceKind: kind,
      callerEmailDomainApproved: true,
      permissions: { membership: 'applied', granted: new Set(WORKSPACE_GRANTS[role]) },
    }),
  ).capabilities;
  return { capabilities };
}

export function fakeShareApi({
  role,
  audience,
  access,
  invitations = [],
  workspaceRole = 'member',
  workspaceKind = 'team',
  workspaceName = 'Inkeep',
  members = [],
  callerId = SARAH.userId,
  accessPageSize,
  generalAccess = 'restricted',
  brainMembers = [],
  invitationEmailSent = true,
}: {
  role: FakeRole;
  audience: 'team' | 'restricted';
  generalAccess?: string;
  access: FakeAccessEntry[];
  invitations?: FakeInvitation[];
  workspaceRole?: 'owner' | 'admin' | 'member';
  workspaceKind?: 'personal' | 'team';
  workspaceName?: string;
  members?: readonly FakePerson[];
  callerId?: string;
  accessPageSize?: number;
  brainMembers?: readonly FakeBrainMember[];
  invitationEmailSent?: boolean | ((email: string) => boolean);
}): FakeShareApi {
  let generalAccessVersion = 1;
  let nextGrant = 1;
  const grantVersions = new Map<string, string>();
  const grantVersion = (userId: string) => {
    const current = grantVersions.get(userId);
    if (current !== undefined) return current;
    const issued = String(nextGrant++);
    grantVersions.set(userId, issued);
    return issued;
  };
  let currentRole = role;
  let fileGeneralAccess = generalAccess;
  let refusal: Response | null = null;
  let held: Promise<void> | null = null;
  let membersHeld: Promise<void> | null = null;
  let staleCursor = false;
  let invitationsCreated = 0;
  const readFailures = new Map<FakeRead, { response: Response; remaining: number }>();
  const failedRead = (read: FakeRead): Response | null => {
    const pending = readFailures.get(read);
    if (pending === undefined) return null;
    if (pending.remaining <= 1) readFailures.delete(read);
    else readFailures.set(read, { ...pending, remaining: pending.remaining - 1 });
    return pending.response.clone();
  };
  const state: FakeShareApi = {
    access,
    invitations,
    requests: [],
    generalAccess: () => fileGeneralAccess,
    refuseNextWrite: (response) => {
      refusal = response;
    },
    holdNextWrite: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      held = promise;
      return resolve;
    },
    failNextRead: (read, response, times = 1) => {
      readFailures.set(read, { response, remaining: times });
    },
    holdMembersRead: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      membersHeld = promise;
      return resolve;
    },
    staleNextAccessCursor: () => {
      staleCursor = true;
    },
    changeGeneralAccessElsewhere: () => {
      generalAccessVersion += 1;
    },
    setRole: (next) => {
      currentRole = next;
    },
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url, 'http://localhost');
      const brainServed = url.pathname.startsWith(`${BRAIN_PATH}/`);
      const path = brainServed ? url.pathname.slice(BRAIN_PATH.length) : url.pathname;
      const method = request.method.toUpperCase();
      state.requests.push(`${method} ${path}`);
      const accessRoute = path.includes(`/documents/${DOCUMENT_ID}/access`);
      if (accessRoute !== brainServed) return publicApiError(404, 'NOT_FOUND', 'Not found');
      if (method !== 'GET' && held !== null) {
        const waiting = held;
        held = null;
        await waiting;
      }
      if (method !== 'GET' && refusal !== null) {
        const refused = refusal;
        refusal = null;
        return refused;
      }
      if (path === `/v1/brains/${BRAIN_ID}` && method === 'GET') {
        const failure = failedRead('project');
        if (failure !== null) return failure;
        if (currentRole === 'guest') return publicApiError(404, 'NOT_FOUND', 'Not found');
        return json({
          id: BRAIN_ID,
          kind: 'cloud',
          workspaceId: WORKSPACE_ID,
          name: 'product-specs',
          alias: 'product-specs',
          description: '',
          status: 'ready',
          origin: null,
          url: null,
          collabUrl: null,
          audience,
          createdAt: '2026-09-01T09:00:00.000Z',
          updatedAt: '2026-10-02T10:30:00.000Z',
          ...brainCapabilities({ kind: 'role', role: currentRole, workspaceReadOnly: false }),
          lastOpenedAt: null,
          owners: [],
        } satisfies CloudBrain);
      }
      if (path === `/v1/brains/${BRAIN_ID}/members` && method === 'GET') {
        if (membersHeld !== null) {
          await membersHeld;
          membersHeld = null;
        }
        const failure = failedRead('members');
        if (failure !== null) return failure;
        if (currentRole === 'guest') return publicApiError(403, 'FORBIDDEN', 'Forbidden');
        const callerRole = currentRole;
        return json({
          items: brainMembers.map((member) => ({
            ...member,
            inheritedFrom: 'brain',
            roleVersion: 'role_1',
            image: null,
            createdAt: null,
            updatedAt: null,
            ...brainMemberCapabilities({ callerRole, roster: brainMembers, member }),
          })),
          nextCursor: null,
        });
      }
      if (path === `/v1/brains/${BRAIN_ID}/site/pages` && method === 'GET')
        return json({ items: [], nextCursor: null });
      const accessBase = `/v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/access`;
      if (path === accessBase && method === 'GET') {
        const failure = failedRead('access');
        if (failure !== null) return failure;
        const cursor = url.searchParams.get('cursor');
        if (cursor !== null && staleCursor) {
          staleCursor = false;
          return publicApiError(409, 'CURSOR_STALE', 'Cursor stale');
        }
        const start = cursor === null ? 0 : Number(cursor);
        const size = accessPageSize ?? Number(url.searchParams.get('limit') ?? state.access.length);
        const end = start + size;
        return json({
          documentId: DOCUMENT_ID,
          generalAccessVersion: String(generalAccessVersion),
          generalAccess:
            audience === 'team' && fileGeneralAccess === 'restricted'
              ? 'workspace'
              : fileGeneralAccess,
          brain: { audience, inheritedCount: 0 },
          items: state.access.slice(start, end).map((entry) => ({
            userId: entry.userId,
            name: entry.name,
            email: entry.email,
            kind: entry.kind,
            role: entry.role,
            inheritedFrom: entry.inheritedFrom,
            direct:
              (entry.direct ?? entry.inheritedFrom === 'document')
                ? {
                    role: entry.directRole ?? 'viewer',
                    grantVersion: grantVersion(entry.userId),
                  }
                : null,
          })),
          nextCursor: end < state.access.length ? String(end) : null,
        } satisfies PublicApiOutputs['brains']['documents']['access']['list']);
      }
      if (path === accessBase && method === 'POST') {
        const body = (await request.json()) as {
          grants: { userId: string }[];
        };
        for (const grant of body.grants) {
          const known = [SARAH, MAYA, DANA, ...members].find(
            (person) => person.userId === grant.userId,
          );
          if (known === undefined) continue;
          state.access.push({ ...known, role: 'viewer', inheritedFrom: 'document' });
        }
        return json({
          brainId: BRAIN_ID,
          remainingAccess: body.grants.map((grant) => ({ userId: grant.userId, access: null })),
        } satisfies PublicApiOutputs['brains']['documents']['access']['add']);
      }
      if (path === accessBase && method === 'PATCH') {
        const body = (await request.json()) as {
          generalAccessVersion: string;
          generalAccess: 'restricted' | 'workspace';
        };
        if (body.generalAccessVersion !== String(generalAccessVersion))
          return publicApiError(412, 'PRECONDITION_FAILED', 'Stale setting');
        if (audience === 'team' && body.generalAccess === 'workspace') return sharingConflict();
        fileGeneralAccess = body.generalAccess;
        generalAccessVersion += 1;
        return json({
          brainId: BRAIN_ID,
          generalAccess: audience === 'team' ? 'workspace' : fileGeneralAccess,
        } satisfies PublicApiOutputs['brains']['documents']['access']['update']);
      }
      if (path.startsWith(`${accessBase}/`) && method === 'DELETE') {
        const userId = decodeURIComponent(path.slice(accessBase.length + 1));
        const sent = url.searchParams.get('grantVersion');
        if (sent !== grantVersions.get(userId))
          return publicApiError(412, 'PRECONDITION_FAILED', 'Stale grant');
        const index = state.access.findIndex((entry) => entry.userId === userId);
        if (index >= 0) state.access.splice(index, 1);
        grantVersions.delete(userId);
        return json({
          brainId: BRAIN_ID,
          remainingAccess: [{ userId, access: null }],
        } satisfies PublicApiOutputs['brains']['documents']['access']['remove']);
      }
      if (
        path === `/v1/workspaces/${WORKSPACE_ID}/invitations` &&
        method === 'GET' &&
        url.searchParams.get('brainId') === BRAIN_ID
      ) {
        const kind = url.searchParams.get('kind');
        const status = url.searchParams.get('status');
        const documentId = url.searchParams.get('documentId');
        return json({
          items: state.invitations
            .filter(
              (invitation) =>
                (kind === null || kind === 'document') &&
                (status === null || status === (invitation.status ?? 'pending')) &&
                (documentId === null || documentId === (invitation.documentId ?? DOCUMENT_ID)),
            )
            .map((invitation) => ({
              kind: 'document' as const,
              id: invitation.invitationId,
              workspaceId: WORKSPACE_ID,
              brainId: BRAIN_ID,
              documentId: invitation.documentId ?? DOCUMENT_ID,
              email: invitation.email,
              role: invitation.role ?? 'viewer',
              status: invitation.status ?? 'pending',
              invitedBy: {
                userId: SARAH.userId,
                name: SARAH.name,
                email: 'sarah@example.test',
                image: null,
              },
              updatedAt: '2026-10-30T00:00:00.000Z',
              createdAt: '2026-10-30T00:00:00.000Z',
              expiresAt: '2026-11-13T00:00:00.000Z',
            })),
          nextCursor: null,
        } satisfies PublicApiOutputs['workspaces']['invitations']['list']);
      }
      if (path === `/v1/workspaces/${WORKSPACE_ID}/invitations` && method === 'POST') {
        const body = (await request.json()) as { email: string };
        invitationsCreated += 1;
        const invitationId = `inv_${invitationsCreated}`;
        state.invitations.push({ invitationId, email: body.email });
        return json(
          {
            kind: 'document',
            id: invitationId,
            workspaceId: WORKSPACE_ID,
            brainId: BRAIN_ID,
            documentId: DOCUMENT_ID,
            email: body.email,
            role: 'viewer',
            status: 'pending',
            createdAt: '2026-10-30T00:00:00.000Z',
            expiresAt: '2026-11-13T00:00:00.000Z',
            invitationUrl: 'https://example.com/invite',
            emailSent:
              typeof invitationEmailSent === 'function'
                ? invitationEmailSent(body.email)
                : invitationEmailSent,
          } satisfies PublicApiOutputs['workspaces']['invitations']['create'],
          201,
        );
      }
      const revokePrefix = `/v1/workspaces/${WORKSPACE_ID}/invitations/`;
      if (path.startsWith(revokePrefix) && method === 'DELETE') {
        const invitationId = decodeURIComponent(path.slice(revokePrefix.length));
        const index = state.invitations.findIndex(
          (invitation) => invitation.invitationId === invitationId,
        );
        if (index === -1) return publicApiError(404, 'NOT_FOUND', 'Invitation not found');
        const [revoked] = state.invitations.splice(index, 1);
        return json({
          kind: 'document',
          id: invitationId,
          workspaceId: WORKSPACE_ID,
          brainId: BRAIN_ID,
          documentId: revoked.documentId ?? DOCUMENT_ID,
          email: revoked.email,
          role: 'viewer',
          status: 'canceled',
          invitedBy: {
            userId: SARAH.userId,
            name: SARAH.name,
            email: 'sarah@example.test',
            image: null,
          },
          updatedAt: '2026-10-31T00:00:00.000Z',
          createdAt: '2026-10-30T00:00:00.000Z',
          expiresAt: '2026-11-13T00:00:00.000Z',
        } satisfies PublicApiOutputs['workspaces']['invitations']['delete']);
      }
      if (path === '/v1/workspaces' && method === 'GET' && readFailures.has('workspaces'))
        return failedRead('workspaces') ?? json({});
      if (path === '/v1/workspaces' && method === 'GET')
        return json({
          items: [
            {
              id: WORKSPACE_ID,
              name: workspaceName,
              alias: 'inkeep',
              description: '',
              role: workspaceRole,
              kind: workspaceKind,
              createdAt: '2026-11-01T00:00:00.000Z',
              updatedAt: '2026-11-01T00:00:00.000Z',
              plan: TEAMS_PRO_PLAN,
              trial: null,
              billing: null,
              basePlanId: null,
              capabilities: {
                ...answeredWorkspace(workspaceKind, workspaceRole).capabilities,
                leave: {
                  allowed: workspaceRole !== 'owner',
                  reasons: workspaceRole === 'owner' ? ['last_owner'] : [],
                },
              },
            },
          ],
          nextCursor: null,
        } satisfies PublicApiOutputs['workspaces']['list']);
      if (path === `/v1/workspaces/${WORKSPACE_ID}/members` && method === 'GET') {
        const unread = failedRead('directory');
        if (unread !== null) return unread;
        const roster = [
          { userId: callerId, role: workspaceRole },
          ...members
            .filter((member) => member.userId !== callerId)
            .map((member) => ({ userId: member.userId, role: 'member' as const })),
        ];
        const authority = {
          canManageMembers: workspaceRole !== 'member',
          canRemoveOwners: workspaceRole === 'owner',
        };
        return json({
          items: members.map((member) => {
            const decided = workspaceMemberCapabilities({
              roster,
              actorUserId: callerId,
              userId: member.userId,
              authority,
              recordedRoles: [],
              seated: true,
              membershipChangeUnsettled: false,
            });
            return {
              userId: member.userId,
              name: member.name,
              email: member.email ?? '',
              image: null,
              role: 'member' as const,
              status: 'active' as const,
              removedAt: null,
              createdAt: '2026-11-01T00:00:00.000Z',
              updatedAt: '2026-11-01T00:00:00.000Z',
              ...decided,
            };
          }),
          nextCursor: null,
        } satisfies PublicApiOutputs['workspaces']['members']['list']);
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
  };
  return state;
}
