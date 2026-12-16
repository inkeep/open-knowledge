import { describe, expect, test } from 'vitest';
import {
  chooseTypedRecipients,
  directoryImage,
  shareAudienceOf,
  shareRows,
  shareSuggestions,
} from './share-people';
import type { DocumentAccess, DocumentAccessPerson, PendingFileInvitation } from './share-reads';

type PersonOverrides = Partial<Pick<DocumentAccessPerson, 'role' | 'inheritedFrom' | 'direct'>> & {
  readonly kind?: DocumentAccessPerson['kind'];
  readonly email?: string | null;
};

function person(userId: string, overrides: PersonOverrides = {}): DocumentAccessPerson {
  const { kind = 'member', email, ...rest } = overrides;
  const fields = {
    role: 'viewer',
    inheritedFrom: 'document',
    direct: { role: 'viewer', grantVersion: 'grant_1' },
    ...rest,
  } as const;
  const user = { userId, name: userId, image: null };
  return kind === 'guest'
    ? {
        kind,
        user: { ...user, email: email === undefined ? `${userId}@example.test` : email },
        ...fields,
      }
    : { kind: 'member', user: { ...user, email: email ?? `${userId}@example.test` }, ...fields };
}

function access(
  audience: DocumentAccess['audience'],
  people: readonly DocumentAccessPerson[],
  generalAccess: DocumentAccess['generalAccess'] = audience === 'team' ? 'workspace' : 'restricted',
): DocumentAccess {
  return { audience, generalAccess, generalAccessVersion: 'setting_1', people };
}

function invitation(email: string): PendingFileInvitation {
  return {
    kind: 'document',
    id: `inv-${email}`,
    workspaceId: 'ws',
    brainId: 'proj',
    documentId: 'doc',
    email,
    role: 'viewer',
    status: 'pending',
    createdAt: '2026-10-30T00:00:00.000Z',
    expiresAt: '2026-11-13T00:00:00.000Z',
  } as PendingFileInvitation;
}

describe('shareAudienceOf', () => {
  test('a Team brain is visible to everyone at the workspace, even with people added', () => {
    expect(shareAudienceOf(access('team', [person('lee')]), [invitation('a@b.co')])).toBe(
      'workspace',
    );
  });

  test('a Private brain doc with an added person or a pending invite is shared with people', () => {
    expect(shareAudienceOf(access('restricted', [person('lee')]), [])).toBe('people');
    expect(shareAudienceOf(access('restricted', []), [invitation('a@b.co')])).toBe('people');
  });

  test('a Private brain doc open to the workspace is visible to everyone, even with people added', () => {
    expect(
      shareAudienceOf(access('restricted', [person('lee')], 'workspace'), [invitation('a@b.co')]),
    ).toBe('workspace');
  });

  test('a Private brain doc with only brain people stays with the brain', () => {
    const owner = person('sarah', { inheritedFrom: 'brain', role: 'owner', direct: null });
    expect(shareAudienceOf(access('restricted', [owner]), [])).toBe('project');
  });
});

describe('shareRows', () => {
  test('orders owners, then brain people, then added people, then pending invites, and hides the workspace audience', () => {
    const rows = shareRows(
      access('team', [
        person('zed', { inheritedFrom: 'document', kind: 'guest', email: null }),
        person('maya', { inheritedFrom: 'brain', role: 'editor', direct: null }),
        person('tom', { inheritedFrom: 'workspace', role: 'editor', direct: null }),
        person('sarah', { inheritedFrom: 'brain', role: 'owner', direct: null }),
        person('ana', { inheritedFrom: 'document' }),
      ]),
      [invitation('lee@northwind.com')],
    );
    expect(
      rows.map((row) =>
        row.kind === 'invited' ? `invited:${row.email}` : `${row.kind}:${row.userId}`,
      ),
    ).toEqual([
      'inherited:sarah',
      'inherited:maya',
      'added:ana',
      'added:zed',
      'invited:lee@northwind.com',
    ]);
    expect(rows.find((row) => row.kind === 'added' && row.userId === 'zed')).toMatchObject({
      recipient: 'guest',
    });
  });

  test('in a brain open to everyone, keeps brain people and direct shares the workspace reaches, and marks access the workspace raises', () => {
    const rows = shareRows(
      access('team', [
        person('sarah', { inheritedFrom: 'brain', role: 'owner', direct: null }),
        person('maya', { inheritedFrom: 'workspace', role: 'editor', direct: null }),
        person('dana', { inheritedFrom: 'workspace', role: 'editor', direct: null }),
        person('cy', { inheritedFrom: 'workspace', role: 'editor' }),
        person('tom', { inheritedFrom: 'workspace', role: 'editor', direct: null }),
        person('zed', { inheritedFrom: 'document', kind: 'guest', email: null }),
      ]),
      [],
      new Map([
        ['maya', 'editor'],
        ['dana', 'viewer'],
      ]),
      true,
    );
    expect(
      rows.map((row) =>
        row.kind === 'invited' ? row.email : `${row.kind}:${row.userId}:${row.raised}`,
      ),
    ).toEqual([
      'inherited:sarah:false',
      'inherited:maya:false',
      'inherited:dana:true',
      'added:cy:true',
      'added:zed:false',
    ]);
  });

  test('lists a project person whose brain role this version does not know after the viewers, with that role', () => {
    const rows = shareRows(
      access('team', [
        person('abe', { inheritedFrom: 'workspace', role: 'editor', direct: null }),
        person('dana', { inheritedFrom: 'workspace', role: 'editor', direct: null }),
      ]),
      [],
      new Map([
        ['abe', 'commenter'],
        ['dana', 'viewer'],
      ]),
      true,
    );
    expect(rows).toEqual([
      {
        kind: 'inherited',
        userId: 'dana',
        name: 'dana',
        email: 'dana@example.test',
        role: 'viewer',
        raised: true,
      },
      {
        kind: 'inherited',
        userId: 'abe',
        name: 'abe',
        email: 'abe@example.test',
        role: 'commenter',
        raised: false,
      },
    ]);
  });

  test('lists a person whose access source or role this version does not know with the people from the brain, after the known roles', () => {
    const rows = shareRows(
      access('restricted', [
        person('kai', { inheritedFrom: 'service', role: 'commenter', direct: null }),
        person('maya', { inheritedFrom: 'brain', role: 'viewer', direct: null }),
        person('ines', { inheritedFrom: 'service', role: 'editor', direct: null }),
      ]),
      [],
      null,
      true,
    );
    expect(rows).toEqual([
      {
        kind: 'inherited',
        userId: 'ines',
        name: 'ines',
        email: 'ines@example.test',
        role: 'editor',
        raised: false,
      },
      {
        kind: 'inherited',
        userId: 'maya',
        name: 'maya',
        email: 'maya@example.test',
        role: 'viewer',
        raised: true,
      },
      {
        kind: 'inherited',
        userId: 'kai',
        name: 'kai',
        email: 'kai@example.test',
        role: 'commenter',
        raised: false,
      },
    ]);
  });

  test('keeps a direct share removable when its access source is unknown, and claims no grant role this version does not know', () => {
    const rows = shareRows(
      access('restricted', [
        person('kai', { inheritedFrom: 'service', kind: 'guest', role: 'viewer' }),
        person('noa', {
          inheritedFrom: 'document',
          direct: { role: 'commenter', grantVersion: 'grant_1' },
        }),
        person('rio', { inheritedFrom: 'service', role: 'editor' }),
      ]),
      [{ ...invitation('lee@northwind.com'), role: 'commenter' }, invitation('ana@acme.co')],
    );
    expect(rows).toEqual([
      {
        kind: 'added',
        grantVersion: 'grant_1',
        userId: 'kai',
        name: 'kai',
        email: 'kai@example.test',
        recipient: 'guest',
        role: 'viewer',
        raised: false,
        sourceUnrecognized: true,
      },
      {
        kind: 'added',
        grantVersion: 'grant_1',
        userId: 'noa',
        name: 'noa',
        email: 'noa@example.test',
        recipient: 'member',
        role: null,
        raised: false,
        sourceUnrecognized: false,
      },
      {
        kind: 'added',
        grantVersion: 'grant_1',
        userId: 'rio',
        name: 'rio',
        email: 'rio@example.test',
        recipient: 'member',
        role: null,
        raised: false,
        sourceUnrecognized: true,
      },
      { kind: 'invited', invitationId: 'inv-ana@acme.co', email: 'ana@acme.co', role: 'viewer' },
      {
        kind: 'invited',
        invitationId: 'inv-lee@northwind.com',
        email: 'lee@northwind.com',
        role: null,
      },
    ]);
  });

  test('marks nothing when everyone in the workspace cannot edit, as in a read-only workspace', () => {
    const rows = shareRows(
      access('team', [
        person('dana', { inheritedFrom: 'workspace', role: 'viewer', direct: null }),
        person('cy', { inheritedFrom: 'workspace', role: 'viewer' }),
      ]),
      [],
      new Map([['dana', 'viewer']]),
      false,
    );
    expect(rows.map((row) => (row.kind === 'invited' ? null : row.raised))).toEqual([false, false]);
  });
});

describe('shareSuggestions', () => {
  const base = {
    invitations: [] as PendingFileInvitation[],
    members: [],
    chosen: [],
    selfId: 'sarah',
  };
  const dana = {
    userId: 'dana',
    name: 'Dana Kim',
    email: 'dana@example.test',
    role: 'member',
    status: 'active',
    removedAt: null,
  } as const;

  test('a person who already has access is offered but marked as having access', () => {
    const suggestions = shareSuggestions({
      ...base,
      query: 'ma',
      access: access('restricted', [person('maya', { inheritedFrom: 'brain', role: 'editor' })]),
    });
    expect(suggestions).toEqual([
      expect.objectContaining({ kind: 'account', userId: 'maya', access: 'has' }),
    ]);
  });

  test('a workspace member without access can be picked by name', () => {
    const suggestions = shareSuggestions({
      ...base,
      query: 'dana',
      access: access('restricted', []),
      members: [dana],
    });
    expect(suggestions).toEqual([
      expect.objectContaining({ kind: 'account', userId: 'dana', access: null }),
    ]);
  });

  test('a full email nobody in the workspace has is offered as a guest invite', () => {
    const suggestions = shareSuggestions({
      ...base,
      query: 'Lee@Northwind.com',
      access: access('restricted', []),
    });
    expect(suggestions).toEqual([
      { kind: 'email', email: 'lee@northwind.com', access: null, guest: true },
    ]);
  });

  test('a typed email is not called a Guest when the workspace members cannot be listed', () => {
    const suggestions = shareSuggestions({
      ...base,
      members: null,
      query: 'lee@northwind.com',
      access: access('restricted', []),
    });
    expect(suggestions).toEqual([
      { kind: 'email', email: 'lee@northwind.com', access: null, guest: false },
    ]);
  });

  test("typing a Guest's email who already has access marks it as having access", () => {
    const suggestions = shareSuggestions({
      ...base,
      query: 'jamie@acme.co',
      access: access('restricted', [
        person('jamie', { kind: 'guest', email: 'jamie@acme.co', inheritedFrom: 'document' }),
      ]),
    });
    expect(suggestions).toEqual([expect.objectContaining({ kind: 'email', access: 'has' })]);
  });

  test('an address the invitation API would refuse is not offered', () => {
    expect(
      shareSuggestions({ ...base, query: 'a@b..cc', access: access('restricted', []) }),
    ).toEqual([]);
  });

  test('an email with a pending invite is marked as invited', () => {
    const suggestions = shareSuggestions({
      ...base,
      query: 'lee@northwind.com',
      access: access('restricted', []),
      invitations: [invitation('lee@northwind.com')],
    });
    expect(suggestions).toEqual([
      expect.objectContaining({ kind: 'email', email: 'lee@northwind.com', access: 'invited' }),
    ]);
  });

  test('a partial email offers nothing to invite, and you are never suggested', () => {
    expect(
      shareSuggestions({
        ...base,
        query: 'lee@north',
        access: access('restricted', [person('sarah', { inheritedFrom: 'brain', role: 'owner' })]),
      }),
    ).toEqual([]);
    expect(
      shareSuggestions({
        ...base,
        query: 'sarah',
        access: access('restricted', [person('sarah', { inheritedFrom: 'brain', role: 'owner' })]),
      }),
    ).toEqual([]);
  });

  test('someone already picked is not suggested again', () => {
    expect(
      shareSuggestions({
        ...base,
        query: 'lee@northwind.com',
        access: access('restricted', []),
        chosen: [{ kind: 'email', email: 'lee@northwind.com' }],
      }),
    ).toEqual([]);
  });
});

describe('chooseTypedRecipients', () => {
  const dana = {
    userId: 'dana',
    name: 'Dana Kim',
    email: 'dana@example.test',
    role: 'member',
    status: 'active',
    removedAt: null,
  } as const;
  const sarah = { ...dana, userId: 'sarah', name: 'Sarah Lin', email: 'sarah@example.test' };
  const base = {
    access: access('restricted', [person('maya', { inheritedFrom: 'brain', role: 'editor' })]),
    invitations: [invitation('pat@northwind.com')],
    members: [dana, sarah],
    chosen: [],
    selfId: 'sarah',
  };

  test('a pasted list picks each member by account and each new address as a guest invite', () => {
    expect(
      chooseTypedRecipients({ ...base, text: 'Dana@Example.test, Lee Park <lee@northwind.com>' }),
    ).toEqual({
      added: [
        expect.objectContaining({ kind: 'account', userId: 'dana', access: null }),
        { kind: 'email', email: 'lee@northwind.com', access: null, guest: true },
      ],
      left: '',
    });
  });

  test('addresses that cannot be added stay typed: has access, already invited, you, or invalid', () => {
    expect(
      chooseTypedRecipients({
        ...base,
        text: 'maya@example.test; pat@northwind.com; sarah@example.test; a@b..cc',
      }),
    ).toBeNull();
    expect(
      chooseTypedRecipients({ ...base, text: 'lee@northwind.com, maya@example.test a@b..cc' }),
    ).toEqual({
      added: [{ kind: 'email', email: 'lee@northwind.com', access: null, guest: true }],
      left: 'maya@example.test a@b..cc',
    });
  });

  test('each bracketed address in a pasted line is picked, even with no comma between them', () => {
    expect(
      chooseTypedRecipients({
        ...base,
        text: 'Lee Park <lee@northwind.com> Kai <kai@northwind.com>',
      }),
    ).toEqual({
      added: [
        { kind: 'email', email: 'lee@northwind.com', access: null, guest: true },
        { kind: 'email', email: 'kai@northwind.com', access: null, guest: true },
      ],
      left: '',
    });
  });

  test('an address typed twice, or already picked, is added once and leaves nothing typed', () => {
    const chosen = [
      {
        kind: 'account',
        userId: 'dana',
        name: 'Dana Kim',
        email: 'dana@example.test',
        access: null,
      },
    ] as const;
    expect(
      chooseTypedRecipients({
        ...base,
        text: 'lee@northwind.com LEE@northwind.com, dana@example.test',
        chosen,
      }),
    ).toEqual({
      added: [{ kind: 'email', email: 'lee@northwind.com', access: null, guest: true }],
      left: '',
    });
    expect(chooseTypedRecipients({ ...base, text: 'Dana@Example.test', chosen })).toEqual({
      added: [],
      left: '',
    });
  });
});

describe('directoryImage', () => {
  const members = [
    { userId: 'dana', name: 'Dana Kim', email: 'dana@example.test', image: null, role: 'member' },
    {
      userId: 'sarah',
      name: 'Sarah Lin',
      email: 'sarah@example.test',
      image: 'https://images.example.test/sarah.png',
      role: 'member',
    },
  ] as const;

  test('a person row takes the picture the workspace directory lists for that person', () => {
    expect(directoryImage(members, 'sarah')).toBe('https://images.example.test/sarah.png');
    expect(directoryImage(members, 'dana')).toBeNull();
  });

  test('a guest, who is not in the directory, and a directory not loaded yet give no picture', () => {
    expect(directoryImage(members, 'guest-lee')).toBeNull();
    expect(directoryImage(null, 'sarah')).toBeNull();
  });
});
