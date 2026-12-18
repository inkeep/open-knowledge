import { ZodToJsonSchemaConverter } from '@orpc/zod';
import { expect, it } from 'vitest';
import * as z from 'zod';
import { publicApiContract } from './contract.ts';
import { getPublicApiMeta } from './define.ts';
import { causeOf } from './errors/causes/index.ts';
import {
  FileInvitationPreviewSchema,
  InvitationCreationSchema,
  SentInvitationSchema,
  SentWorkspaceInvitationSchema,
  UnifiedInvitationCreationInputSchema,
} from './schemas.ts';

const InvitationUpdateInputSchema =
  publicApiContract.workspaces.invitations.update['~orpc'].inputSchemas[0];

const invitationId = '00000000-0000-4000-8000-000000000001';
const BRAIN_ID = '00000000-0000-4000-8000-000000000002';
const documentId = '00000000-0000-4000-8000-000000000003';
const file = {
  kind: 'document',
  id: invitationId,
  workspaceId: 'workspace',
  brainId: BRAIN_ID,
  documentId,
  email: 'ada@example.com',
  role: 'viewer',
  status: 'pending',
  createdAt: '2026-10-01T00:00:00.000Z',
  expiresAt: '2026-10-15T00:00:00.000Z',
};

it('preserves workspace creation defaults and rejects cross-kind offers', () => {
  expect(
    UnifiedInvitationCreationInputSchema.safeParse({
      workspaceId: 'workspace',
      email: 'Ada@Example.com',
    }).success,
  ).toBe(false);
  expect(
    UnifiedInvitationCreationInputSchema.parse({
      workspaceId: 'workspace',
      kind: 'workspace',
      email: 'Ada@Example.com',
    }),
  ).toEqual({
    workspaceId: 'workspace',
    kind: 'workspace',
    email: 'ada@example.com',
    role: 'member',
    brains: [],
  });
  const input = {
    workspaceId: 'workspace',
    kind: 'document',
    brainId: BRAIN_ID,
    documentId,
    email: 'ada@example.com',
    role: 'viewer',
  };
  expect(UnifiedInvitationCreationInputSchema.safeParse(input).success).toBe(true);
  expect(UnifiedInvitationCreationInputSchema.safeParse({ ...input, role: 'editor' }).success).toBe(
    false,
  );
  expect(
    UnifiedInvitationCreationInputSchema.safeParse({
      workspaceId: 'workspace',
      kind: 'workspace',
      email: 'ada@example.com',
      brains: [{ brainId: BRAIN_ID, role: 'editor' }],
    }).success,
  ).toBe(true);
  for (const extra of [{ workspaceRole: 'admin' }, { brains: [] }, { role: 'owner' }])
    expect(UnifiedInvitationCreationInputSchema.safeParse({ ...input, ...extra }).success).toBe(
      false,
    );
  expect(
    UnifiedInvitationCreationInputSchema.safeParse({
      workspaceId: 'workspace',
      kind: 'workspace',
      email: 'ada@example.com',
      documentId,
    }).success,
  ).toBe(false);
});

it('updates only offered access and requires a nonempty workspace patch', () => {
  const target = { workspaceId: 'workspace', invitationId };
  expect(
    InvitationUpdateInputSchema.safeParse({ ...target, kind: 'workspace', brains: [] }).success,
  ).toBe(true);
  expect(
    InvitationUpdateInputSchema.safeParse({ ...target, kind: 'workspace', role: 'admin' }).success,
  ).toBe(true);
  expect(InvitationUpdateInputSchema.safeParse({ ...target, kind: 'workspace' }).success).toBe(
    false,
  );
  const input = { ...target, kind: 'document', role: 'viewer' };
  expect(InvitationUpdateInputSchema.safeParse(input).success).toBe(true);
  expect(InvitationUpdateInputSchema.safeParse({ ...input, role: 'editor' }).success).toBe(false);
  for (const extra of [
    { documentId },
    { brainId: BRAIN_ID },
    { email: 'other@example.com' },
    { brains: [] },
  ])
    expect(InvitationUpdateInputSchema.safeParse({ ...input, ...extra }).success).toBe(false);
});

it('selects sender edits by kind and accepts exactly one form of brain changes', () => {
  const patch = publicApiContract.workspaces.invitations.update['~orpc'].inputSchemas[0];
  const target = { workspaceId: 'workspace', invitationId };
  const workspace = { ...target, kind: 'workspace' };
  const document = { ...target, kind: 'document' };
  const brainChanges = { remove: [BRAIN_ID] };
  for (const change of [{ role: 'admin' }, { brains: [] }, { brainChanges }])
    expect(patch.safeParse({ ...workspace, ...change }).success).toBe(true);
  for (const change of [
    {},
    { workspaceRole: 'admin' },
    { role: 'viewer' },
    { brains: [], brainChanges },
  ])
    expect(patch.safeParse({ ...workspace, ...change }).success).toBe(false);
  expect(patch.safeParse({ ...document, role: 'viewer' }).success).toBe(true);
  expect(patch.safeParse({ ...document, role: 'editor' }).success).toBe(false);
});

it('changes named offered brains with set and remove, each brain once', () => {
  const other = '00000000-0000-4000-8000-000000000004';
  const issues = (fields: object) =>
    InvitationUpdateInputSchema.safeParse({
      workspaceId: 'workspace',
      invitationId,
      kind: 'workspace',
      ...fields,
    }).error?.issues.map(({ path, message }) => ({ path, message })) ?? [];
  for (const changes of [
    { set: [{ brainId: BRAIN_ID, role: 'editor' }] },
    { remove: [BRAIN_ID] },
    { set: [{ brainId: BRAIN_ID, role: 'viewer' }], remove: [other] },
  ])
    expect(issues({ brainChanges: changes }), JSON.stringify(changes)).toEqual([]);
  expect(issues({ role: 'admin', brainChanges: { remove: [BRAIN_ID] } })).toEqual([]);
  expect(issues({ brainChanges: {} })).toEqual([
    { path: ['brainChanges'], message: 'Name at least one brain to set or remove' },
  ]);
  expect(issues({ brainChanges: { set: [], remove: [] } })).toEqual([
    { path: ['brainChanges'], message: 'Name at least one brain to set or remove' },
  ]);
  expect(
    issues({
      brainChanges: {
        set: [
          { brainId: BRAIN_ID, role: 'viewer' },
          { brainId: BRAIN_ID, role: 'viewer' },
        ],
      },
    }),
  ).toEqual([{ path: ['brainChanges', 'set'], message: 'Each brain can appear once in set' }]);
  expect(issues({ brainChanges: { remove: [BRAIN_ID, BRAIN_ID] } })).toEqual([
    { path: ['brainChanges', 'remove'], message: 'Each brain can appear once in remove' },
  ]);
  expect(
    issues({
      brainChanges: { set: [{ brainId: BRAIN_ID, role: 'editor' }], remove: [BRAIN_ID] },
    }),
  ).toEqual([{ path: ['brainChanges'], message: 'A brain cannot be in both set and remove' }]);
  expect(issues({ brains: [], brainChanges: { remove: [BRAIN_ID] } })).toEqual([
    { path: ['brainChanges'], message: 'Send brains or brainChanges, not both' },
  ]);
  expect(issues({ brainChanges: { set: [{ brainId: BRAIN_ID, role: 'owner' }] } })).not.toEqual([]);
  expect(
    InvitationUpdateInputSchema.safeParse({
      workspaceId: 'workspace',
      invitationId,
      kind: 'document',
      role: 'viewer',
      brainChanges: { remove: [BRAIN_ID] },
    }).success,
  ).toBe(false);
});

it('returns the sender view with delivery details only when issuing a link', () => {
  const sent = {
    ...file,
    updatedAt: file.createdAt,
    invitedBy: { id: 'ada', name: 'Ada', email: 'ada@example.test', image: null },
  };
  expect(SentInvitationSchema.parse(sent)).toEqual(sent);
  const issued = {
    ...sent,
    invitationUrl: 'https://example.com/invitations/opaque',
    emailDelivery: 'off',
  };
  expect(InvitationCreationSchema.parse(issued)).toEqual(issued);
  expect(SentInvitationSchema.safeParse(issued).success).toBe(false);
  expect(InvitationCreationSchema.safeParse({ ...issued, emailSent: false }).success).toBe(false);
  expect(SentInvitationSchema.safeParse({ ...sent, kind: 'workspace' }).success).toBe(false);
});

it('requires a workspace for sender reads, resends and cancellations and accepts the email token only on the public read', () => {
  const { get, resend, delete: cancel } = publicApiContract.workspaces.invitations;
  for (const action of [get, resend, cancel]) {
    const input = action['~orpc'].inputSchemas[0];
    expect(input.safeParse({ invitationId }).success).toBe(false);
    expect(input.safeParse({ invitationId, workspaceId: 'workspace' }).success).toBe(true);
    expect(
      input.safeParse({ invitationId, workspaceId: 'workspace', kind: 'workspace' }).success,
    ).toBe(false);
  }
  const read = publicApiContract.invitations.get;
  const input = read['~orpc'].inputSchemas[0];
  expect(getPublicApiMeta(read)?.credentials).toBe('none');
  expect(input.safeParse({ invitationId }).success).toBe(true);
  expect(input.safeParse({ invitationId, token: 'short' }).success).toBe(false);
  expect(input.safeParse({ invitationId, token: 'x'.repeat(32) }).success).toBe(true);
});

it('takes only an invitation ID for each signed-in recipient action', () => {
  const { get, accept, decline } = publicApiContract.me.invitations;
  for (const operation of [get, accept, decline]) {
    const input = operation['~orpc'].inputSchemas[0];
    expect(input.parse({ invitationId })).toEqual({ invitationId });
    expect(input.safeParse({ invitationId, token: 'x'.repeat(32) }).success).toBe(false);
  }
  for (const operation of [get, decline]) {
    expect(getPublicApiMeta(operation)?.permission.requires).toEqual({
      kind: 'invitation-recipient',
      email: 'verified-match',
    });
  }
  expect(getPublicApiMeta(accept)?.permission.requires).toMatchObject({
    kind: 'invitation-acceptance',
    recipient: 'verified-email-match',
    document: { token: 'none' },
  });
});

it('distinguishes an unsupported document decline from an ended invitation', () => {
  const code = 'DOCUMENT_INVITATION_DECLINE_UNSUPPORTED';
  expect(causeOf(code)).toMatchObject({ status: 409, retryable: false, data: undefined });
  expect(publicApiContract.me.invitations.decline['~orpc'].errorMap).toMatchObject({
    [code]: {},
    INVITATION_UNUSABLE: {},
  });
});

it('declares kind-aware invitation authority rather than workspace discovery alone', () => {
  const documentInvitation = {
    workspace: { object: 'workspace', relation: 'can_discover' },
    document: { object: 'document', relation: 'can_share' },
  };
  const brains = { eachSelectedBrain: { object: 'brain', relation: 'can_share' } };
  const action = (name: string, relation: string) => ({
    kind: 'action',
    resource: 'workspace',
    action: name,
    permission: { object: 'workspace', relation },
  });
  const stored = { workspaceFrom: 'invitation.workspaceId' };
  const management = { ...action('manageMembers', 'can_manage_members'), ...stored, ...brains };
  const cases = [
    [
      publicApiContract.workspaces.invitations.create,
      {
        kind: 'action-by-input',
        resource: 'workspace',
        input: 'role',
        byValue: {
          member: { ...action('inviteMembers', 'can_invite_members'), ...brains },
          admin: { ...action('manageMembers', 'can_manage_members'), ...brains },
        },
      },
    ],
    [
      publicApiContract.workspaces.invitations.delete,
      {
        ...action('manageMembers', 'can_manage_members'),
        ...stored,
        sender: {
          admitted: true,
          permission: { object: 'workspace', relation: 'can_discover' },
          identity: 'invitation.inviterId',
          because: expect.any(String),
        },
      },
    ],
    [publicApiContract.workspaces.invitations.resend, management],
    [publicApiContract.workspaces.invitations.update, management],
  ] as const;
  for (const [operation, workspace] of cases)
    expect(getPublicApiMeta(operation)?.permission.requires).toEqual({
      kind: 'invitation-kinds',
      workspace,
      document: documentInvitation,
    });
  expect(getPublicApiMeta(publicApiContract.me.invitations.accept)?.permission.requires).toEqual({
    kind: 'invitation-acceptance',
    recipient: 'verified-email-match',
    workspace: {
      inviterWhenPending: { object: 'workspace', relation: 'can_manage_members' },
      memberInvitationInviterWhenPending: { object: 'workspace', relation: 'can_invite_members' },
      eachSelectedBrain: { object: 'brain', relation: 'can_share' },
    },
    document: {
      token: 'none',
      inviterWhenPending: { object: 'document', relation: 'can_share' },
    },
  });
});

it('declares the workspace invitation list permission by sender, admitting a brain sharer by brainId', () => {
  const permission = getPublicApiMeta(publicApiContract.workspaces.invitations.list)?.permission;
  expect(permission?.requires).toEqual({
    kind: 'action-by-input',
    resource: 'workspace',
    input: 'sender',
    byValue: {
      me: {
        kind: 'workspace-relation',
        requirement: { object: 'workspace', relation: 'can_discover' },
      },
    },
    whenAbsent: {
      kind: 'workspace-relation',
      requirement: { object: 'workspace', relation: 'can_manage_members' },
    },
    brainSharer: {
      admitted: true,
      input: 'brainId',
      brain: { object: 'brain', relation: 'can_share' },
      because: expect.any(String),
    },
  });
});

it('rejects document filters whose effective invitation kind cannot contain files', async () => {
  const workspace = publicApiContract.workspaces.invitations.list['~orpc'].inputSchemas[0];
  for (const kind of [undefined, 'workspace']) {
    expect(
      (
        await workspace['~standard'].validate({
          workspaceId: 'workspace',
          documentId,
          ...(kind === undefined ? {} : { kind }),
        })
      ).issues,
    ).toBeDefined();
  }
  for (const kind of ['document', 'all']) {
    expect(
      (await workspace['~standard'].validate({ workspaceId: 'workspace', documentId, kind }))
        .issues,
    ).toBeUndefined();
  }
  expect(
    (await workspace['~standard'].validate({ workspaceId: 'workspace' })).issues,
  ).toBeUndefined();
});

it('publishes the same invitation statuses through Zod and oRPC', () => {
  const converter = new ZodToJsonSchemaConverter();
  for (const [field, statuses] of [
    [
      SentWorkspaceInvitationSchema.shape.status,
      ['pending', 'accepted', 'declined', 'canceled', 'expired'],
    ],
    [FileInvitationPreviewSchema.shape.status, ['pending', 'accepted', 'canceled', 'expired']],
  ] as const) {
    const expected = { type: 'string', 'x-extensible-enum': statuses, examples: statuses };
    expect(z.toJSONSchema(field, { io: 'output' })).toMatchObject(expected);
    expect(converter.convert(field, 'output')[0]).toMatchObject(expected);
  }
});

it('declares DocumentInvitationPreview.viewer as an open response enum with snake_case values', () => {
  const base = {
    kind: 'document' as const,
    id: invitationId,
    email: 'ada@example.com',
    status: 'pending',
    expiresAt: '2026-10-15T00:00:00.000Z',
    inviterName: 'Grace',
    documentTitle: 'Plan',
  };
  for (const viewer of ['signed_out', 'recipient', 'other_account', 'future_viewer'])
    expect(FileInvitationPreviewSchema.parse({ ...base, viewer }).viewer).toBe(viewer);
  expect(FileInvitationPreviewSchema.safeParse({ ...base, viewer: 42 }).success).toBe(false);
  const [schema] = new ZodToJsonSchemaConverter().convert(
    FileInvitationPreviewSchema.shape.viewer,
    'output',
  );
  expect(schema).toMatchObject({
    type: 'string',
    'x-extensible-enum': ['signed_out', 'recipient', 'other_account'],
    examples: ['signed_out', 'recipient', 'other_account'],
  });
});
