import { type BrainRole, brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { linkAudienceOf, type PageAudienceInputs, pageAudience } from './page-audience';
import type { DocumentAccessPerson, PendingFileInvitation } from './share-reads';

const inherited: DocumentAccessPerson = {
  kind: 'member',
  user: { userId: 'usr_sarah', name: 'Sarah', image: null, email: 'sarah@example.test' },
  role: 'owner',
  inheritedFrom: 'brain',
  direct: null,
};
const added: DocumentAccessPerson = {
  kind: 'guest',
  user: { userId: 'usr_jamie', name: 'Jamie', image: null, email: 'jamie@acme.co' },
  role: 'viewer',
  inheritedFrom: 'document',
  direct: { role: 'viewer', grantVersion: 'grant_1' },
};
const invite: PendingFileInvitation = {
  kind: 'document',
  id: 'inv_lee',
  workspaceId: 'ws_inkeep',
  brainId: '0195ca00-0000-7000-8000-000000000001',
  documentId: '5d0c2f53-9a54-4d5e-8f0e-6b7a2c1d9e88',
  email: 'lee@northwind.com',
  role: 'viewer',
  status: 'pending',
  createdAt: '2026-10-30T00:00:00.000Z',
  expiresAt: '2026-11-13T00:00:00.000Z',
};

const restricted = {
  audience: 'restricted',
  generalAccess: 'restricted',
  people: [inherited],
} as const satisfies PageAudienceInputs['access'];

const known: PageAudienceInputs = {
  workspaceKind: 'team',
  workspacesPending: false,
  brainAudience: 'restricted',
  brainCapabilities: undefined,
  access: restricted,
  invitations: [],
};

describe('who the Share button says can open the page', () => {
  test.each<[string, Partial<PageAudienceInputs>, ReturnType<typeof pageAudience>['audience']]>([
    ['a Team brain', { access: { ...restricted, audience: 'team' } }, 'workspace'],
    [
      'a file opened to the workspace',
      { access: { ...restricted, generalAccess: 'workspace' } },
      'workspace',
    ],
    ['a file only brain people can open', {}, 'project'],
    [
      'a file shared with someone',
      { access: { ...restricted, people: [inherited, added] } },
      'people',
    ],
    ['a file with a pending invite', { invitations: [invite] }, 'people'],
    [
      'a personal workspace forces restricted',
      {
        workspaceKind: 'personal',
        access: { ...restricted, audience: 'team', generalAccess: 'workspace' },
      },
      'project',
    ],
    [
      'before access loads, a Team brain',
      { access: undefined, brainAudience: 'team' },
      'workspace',
    ],
    [
      'before access loads, a Team brain in a personal workspace',
      { access: undefined, brainAudience: 'team', workspaceKind: 'personal' },
      'project',
    ],
    ['before access loads, a Private brain', { access: undefined }, null],
    ['before invitations load, a Private brain', { invitations: undefined }, null],
    [
      'before invitations load, a Team brain whose general access this version does not recognize',
      {
        brainAudience: 'team',
        access: { ...restricted, audience: 'team', generalAccess: 'unrecognized' },
        invitations: undefined,
      },
      null,
    ],
    [
      'before invitations load, a Team brain in a personal workspace whose general access this version does not recognize',
      {
        workspaceKind: 'personal',
        brainAudience: 'team',
        access: { ...restricted, audience: 'team', generalAccess: 'unrecognized' },
        invitations: undefined,
      },
      'project',
    ],
  ])('%s', (_name, inputs, audience) => {
    expect(pageAudience({ ...known, ...inputs }).audience).toBe(audience);
  });
});

describe('General access', () => {
  test.each<[string, Partial<PageAudienceInputs>, ReturnType<typeof pageAudience>]>([
    [
      'a file in a team workspace',
      {},
      {
        audience: 'project',
        teamBrain: false,
        teamCanEdit: true,
        generalAccess: 'restricted',
        generalAccessState: 'visible',
      },
    ],
    [
      'while the workspace list loads',
      { workspaceKind: null, workspacesPending: true },
      {
        audience: 'project',
        teamBrain: false,
        teamCanEdit: true,
        generalAccess: 'restricted',
        generalAccessState: 'loading',
      },
    ],
    [
      'a personal workspace',
      { workspaceKind: 'personal', access: { ...restricted, generalAccess: 'workspace' } },
      {
        audience: 'project',
        teamBrain: false,
        teamCanEdit: true,
        generalAccess: 'restricted',
        generalAccessState: 'personal',
      },
    ],
    [
      'a Team brain known only from the brain read',
      { access: undefined, brainAudience: 'team' },
      {
        audience: 'workspace',
        teamBrain: true,
        teamCanEdit: true,
        generalAccess: null,
        generalAccessState: 'visible',
      },
    ],
    [
      'a brain audience this version does not know, before file access loads',
      { access: undefined, brainAudience: 'organization' },
      {
        audience: null,
        teamBrain: false,
        teamCanEdit: true,
        generalAccess: null,
        generalAccessState: 'visible',
      },
    ],
    [
      'the file access read wins over the brain read',
      { brainAudience: 'team' },
      {
        audience: 'project',
        teamBrain: false,
        teamCanEdit: true,
        generalAccess: 'restricted',
        generalAccessState: 'visible',
      },
    ],
  ])('%s', (_name, inputs, page) => {
    expect(pageAudience({ ...known, ...inputs })).toEqual(page);
  });
});

describe('what everyone in the workspace can do on a Team brain', () => {
  const capabilitiesFor = (role: BrainRole, workspaceReadOnly: boolean) =>
    brainCapabilities({ kind: 'role', role, workspaceReadOnly }).capabilities;
  const unknownEditReason = {
    ...capabilitiesFor('owner', false),
    edit: { allowed: false, reasons: ['plan_paused'] },
  };
  test.each<[string, PageAudienceInputs['brainCapabilities'], boolean]>([
    ['an owner in a workspace in good standing', capabilitiesFor('owner', false), true],
    ['a viewer in a workspace in good standing', capabilitiesFor('viewer', false), true],
    ['an owner in a read-only workspace', capabilitiesFor('owner', true), false],
    ['a viewer in a read-only workspace', capabilitiesFor('viewer', true), false],
    ['a reason this client does not know', unknownEditReason, true],
    ['no brain read yet', undefined, true],
  ])('%s', (_name, brainCapabilities, teamCanEdit) => {
    expect(
      pageAudience({ ...known, brainAudience: 'team', brainCapabilities, access: undefined })
        .teamCanEdit,
    ).toBe(teamCanEdit);
  });
});

describe('the line beside Copy link', () => {
  test.each<
    [string, Partial<PageAudienceInputs>, boolean | null, ReturnType<typeof linkAudienceOf>]
  >([
    ['nothing until the list and you are known', {}, null, null],
    [
      'nothing while the workspace list loads',
      { workspacesPending: true, workspaceKind: null },
      true,
      null,
    ],
    ['a personal workspace with only you', { workspaceKind: 'personal' }, false, 'only-you'],
    ['a personal workspace with others', { workspaceKind: 'personal' }, true, 'people-invited'],
    ['a Team brain', { access: { ...restricted, audience: 'team' } }, true, 'workspace'],
    [
      'a file opened to the workspace',
      { access: { ...restricted, generalAccess: 'workspace' } },
      false,
      'workspace',
    ],
    ['a restricted file with only you', {}, false, 'only-you'],
    ['a restricted file with others', {}, true, 'people-with-access'],
    ['a file whose general access is not known yet', { access: undefined }, true, null],
  ])('%s', (_name, inputs, others, line) => {
    expect(linkAudienceOf(pageAudience({ ...known, ...inputs }), others)).toBe(line);
  });
});
