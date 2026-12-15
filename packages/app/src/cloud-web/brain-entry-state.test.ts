import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, it } from 'vitest';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { type BrainAccessClassification, pendingBrainAccess } from './brain-access';
import {
  type AccessChangeNotice,
  accessChangeNotice,
  accessIdentity,
  accessPresentation,
  accessSubject,
  afterEntryInterrupted,
  brainEntryView,
  type EntryInterruption,
  enterBrain,
  forgetBrainEntry,
  NO_BRAIN_ENTRY_ANSWERS,
  refusesSavedBrain,
  shownAccessAfter,
} from './brain-entry-state';
import { signedInPrincipal } from './signed-in-principal';

const brainId = '11111111-2222-4333-8444-555555555555';
const MEMBER_WORKSPACE_ID = '33333333-2222-4333-8444-555555555555';

const member: BrainAccessClassification = {
  kind: 'member',
  principalId: 'reader',
  brain: {
    id: brainId,
    workspaceId: '33333333-2222-4333-8444-555555555555',
    name: 'Roadmap',
    alias: 'roadmap',
    description: '',
    audience: 'team',
    status: 'ready',
    origin: null,
    url: null,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  },
};
const settingUp: BrainAccessClassification = {
  kind: 'setting-up',
  principalId: 'reader',
  brain: {
    id: brainId,
    workspaceId: '33333333-2222-4333-8444-555555555555',
    name: 'Roadmap',
    alias: 'roadmap',
    description: '',
    audience: 'team',
    status: 'pending',
    origin: null,
    url: null,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    ...brainCapabilities({ kind: 'setting_up' }),
  },
};
const file: BrainAccessClassification = {
  kind: 'file',
  principalId: 'reader',
  workspaceId: 'acme',
  brainId,
  documentId: '22222222-2222-4333-8444-555555555555',
  docName: 'shared',
  docExt: '.md',
  path: storedDocumentPath('shared.md'),
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};
const pending: BrainAccessClassification = pendingBrainAccess(
  {
    brainId,
    workspaceId: '33333333-2222-4333-8444-555555555555',
    workspaceAlias: 'acme',
    alias: 'roadmap',
    name: 'Roadmap',
    createdAt: Date.UTC(2026, 10, 14),
    phase: 'accepted',
    wroteAt: null,
  },
  { userId: 'reader', name: 'Reader', email: 'reader@example.test', image: null },
  'skipped',
);
const savedBrainId = parseCloudBrainId(brainId);
const cloudServer = parseCloudServer('https://cloud.example.test');
if (savedBrainId === undefined || cloudServer === undefined)
  throw new Error('the saved brain fixture is not a Cloud brain');
const saved: BrainAccessClassification = {
  kind: 'saved',
  brain: {
    host: 'cloud',
    account: { server: cloudServer, accountId: 'reader' },
    workspaceId: MEMBER_WORKSPACE_ID,
    brainId: savedBrainId,
  },
  name: 'Roadmap',
  config: { projectId: brainId, projectName: 'Roadmap' },
  principal: {
    ...signedInPrincipal(
      { userId: 'reader', name: 'Reader', email: 'reader@example.test', image: null },
      '2026-11-14T00:00:00.000Z',
    ),
    ...brainCapabilities({ kind: 'role', role: 'viewer', workspaceReadOnly: false }),
  },
};
const none: BrainAccessClassification = { kind: 'none' };
const signedOut: BrainAccessClassification = { kind: 'signed-out' };
const unavailable: BrainAccessClassification = { kind: 'unavailable' };
const offline: BrainAccessClassification = { kind: 'offline' };

describe('what each entry answer means', () => {
  it.each([
    { access: member, answer: 'definitive', admits: true, view: { kind: 'brain' } },
    { access: pending, answer: 'definitive', admits: false, view: { kind: 'brain' } },
    { access: saved, answer: 'provisional', admits: false, view: { kind: 'brain' } },
    {
      access: settingUp,
      answer: 'definitive',
      admits: false,
      view: { kind: 'setting-up', access: settingUp },
    },
    { access: file, answer: 'definitive', admits: true, view: { kind: 'file', access: file } },
    {
      access: none,
      answer: 'definitive',
      admits: false,
      view: { kind: 'unavailable', reason: 'refused' },
    },
    { access: signedOut, answer: 'definitive', admits: false, view: { kind: 'signing-in' } },
    {
      access: unavailable,
      answer: 'provisional',
      admits: false,
      view: { kind: 'unavailable', reason: 'could-not-connect' },
    },
    { access: offline, answer: 'provisional', admits: true, view: { kind: 'brain' } },
  ])('$access.kind is a $answer answer that admits collaboration: $admits', (row) => {
    expect(accessPresentation(row.access)).toMatchObject({
      answer: row.answer,
      admitsCollaboration: row.admits,
    });
    expect(brainEntryView(row.access)).toEqual(row.view);
  });
});

describe('who and which brain an answer is about', () => {
  it.each([
    {
      access: member,
      subject: { principalId: 'reader', workspaceId: MEMBER_WORKSPACE_ID, brainId },
    },
    { access: file, subject: { principalId: 'reader', workspaceId: 'acme', brainId } },
    {
      access: pending,
      subject: { principalId: 'reader', workspaceId: MEMBER_WORKSPACE_ID, brainId },
    },
    {
      access: saved,
      subject: { principalId: 'reader', workspaceId: MEMBER_WORKSPACE_ID, brainId },
    },
    { access: settingUp, subject: null },
    { access: none, subject: null },
    { access: signedOut, subject: null },
    { access: unavailable, subject: null },
    { access: offline, subject: null },
  ])('$access.kind names $subject', ({ access, subject }) => {
    expect(accessSubject(access)).toEqual(subject);
  });

  it('names a brain still being set up and the same brain once ready as one presentation', () => {
    expect(accessIdentity(pending)).toBe(accessIdentity(member));
  });

  it('names a brain drawn from saved data and the same brain once its member answer arrives as one presentation', () => {
    expect(accessIdentity(saved)).toBe(accessIdentity(member));
  });

  it('tells a member and a file reader of the same brain apart', () => {
    expect(accessIdentity(member)).toBe(`reader/member/${brainId}`);
    expect(accessIdentity(file)).toBe(`reader/file/${brainId}`);
    expect(accessIdentity(offline)).toBe('offline');
  });
});

describe('the answer the page keeps showing', () => {
  it.each([
    { shown: null, answered: unavailable, kept: unavailable },
    { shown: member, answered: unavailable, kept: member },
    { shown: member, answered: offline, kept: member },
    { shown: file, answered: unavailable, kept: file },
    { shown: none, answered: unavailable, kept: unavailable },
    { shown: offline, answered: unavailable, kept: unavailable },
    { shown: member, answered: none, kept: none },
    { shown: settingUp, answered: unavailable, kept: unavailable },
    { shown: settingUp, answered: member, kept: member },
    { shown: member, answered: file, kept: file },
    { shown: file, answered: signedOut, kept: signedOut },
    { shown: saved, answered: unavailable, kept: saved },
    { shown: saved, answered: offline, kept: saved },
    { shown: saved, answered: member, kept: member },
    { shown: saved, answered: none, kept: none },
  ])(
    'shows $kept.kind when $answered.kind answers over $shown.kind',
    ({ shown, answered, kept }) => {
      expect(shownAccessAfter(shown, answered)).toBe(kept);
    },
  );
});

describe('a saved brain the check refuses', () => {
  it.each([
    { shown: saved, answered: none, refused: true },
    { shown: saved, answered: file, refused: true },
    { shown: saved, answered: member, refused: false },
    { shown: saved, answered: signedOut, refused: false },
    { shown: saved, answered: unavailable, refused: false },
    { shown: member, answered: none, refused: false },
    { shown: pending, answered: none, refused: false },
  ])(
    'keeps text typed into $shown.kind as refused when $answered.kind answers: $refused',
    ({ shown, answered, refused }) => {
      expect(refusesSavedBrain(shown, answered)).toBe(refused);
    },
  );
});

describe('entry answers', () => {
  it('reuses answers only when the same brain is entered again', () => {
    const first = enterBrain(NO_BRAIN_ENTRY_ANSWERS, '/acme/roadmap');
    expect(first.reuse).toBe(false);
    const again = enterBrain(first.answers, '/acme/roadmap');
    expect(again.reuse).toBe(true);
    expect(again.answers).toBe(first.answers);
    const other = enterBrain(again.answers, '/acme/handbook');
    expect(other.reuse).toBe(false);
    expect(enterBrain(other.answers, '/acme/roadmap').reuse).toBe(false);
  });

  it('a recheck moves to a new generation and keeps the brain last entered', () => {
    const entered = enterBrain(NO_BRAIN_ENTRY_ANSWERS, '/acme/roadmap').answers;
    const forgotten = forgetBrainEntry(entered);
    expect(forgotten).toEqual({ lastEntered: '/acme/roadmap', generation: 1 });
    expect(enterBrain(forgotten, '/acme/roadmap').reuse).toBe(true);
    expect(forgetBrainEntry(forgotten).generation).toBe(2);
  });
});

describe('an entry check interrupted before it answered', () => {
  it.each<{
    interruption: EntryInterruption;
    sessionEnded: boolean;
    stillWanted: boolean;
    outcome: ReturnType<typeof afterEntryInterrupted>;
  }>([
    {
      interruption: 'session-changed',
      sessionEnded: false,
      stillWanted: true,
      outcome: 'check-again',
    },
    {
      interruption: 'session-changed',
      sessionEnded: false,
      stillWanted: false,
      outcome: 'unavailable',
    },
    {
      interruption: 'session-changed',
      sessionEnded: true,
      stillWanted: true,
      outcome: 'unavailable',
    },
    {
      interruption: 'page-account-changed',
      sessionEnded: false,
      stillWanted: true,
      outcome: 'unavailable',
    },
    {
      interruption: 'page-bound-to-another-account',
      sessionEnded: false,
      stillWanted: true,
      outcome: 'unavailable',
    },
  ])(
    'after $interruption, with the session ended $sessionEnded and the brain still wanted $stillWanted, is $outcome',
    ({ interruption, sessionEnded, stillWanted, outcome }) => {
      expect(afterEntryInterrupted(interruption, { sessionEnded, stillWanted })).toBe(outcome);
    },
  );
});

describe('the notice that your brain access changed', () => {
  const asMember = (
    role: 'editor' | 'viewer',
    workspaceReadOnly: boolean,
  ): BrainAccessClassification =>
    member.kind === 'member'
      ? {
          ...member,
          brain: {
            ...member.brain,
            ...brainCapabilities({ kind: 'role', role, workspaceReadOnly }),
          },
        }
      : member;
  const viewer = asMember('viewer', false);
  const readOnlyEditor = asMember('editor', true);
  const otherBrain: BrainAccessClassification =
    viewer.kind === 'member'
      ? {
          ...viewer,
          brain: { ...viewer.brain, id: '44444444-2222-4333-8444-555555555555' },
        }
      : viewer;
  const otherPerson: BrainAccessClassification =
    viewer.kind === 'member' ? { ...viewer, principalId: 'someone-else' } : viewer;

  function walk(steps: readonly BrainAccessClassification[]): AccessChangeNotice[] {
    let notice: AccessChangeNotice = null;
    let previous: BrainAccessClassification | null = null;
    const shown: AccessChangeNotice[] = [];
    for (const presented of steps) {
      notice = accessChangeNotice(notice, previous, presented);
      shown.push(notice);
      previous = presented;
    }
    return shown;
  }

  it('appears when an editor becomes a viewer, stays while they remain one, and clears when they edit again', () => {
    expect(walk([member, viewer, viewer, member])).toEqual([null, 'viewer', 'viewer', null]);
  });

  it('appears when the workspace turns read-only for an editor who keeps the Editor role, and clears when it is writable again', () => {
    expect(walk([member, readOnlyEditor, member])).toEqual([null, 'viewer', null]);
  });

  it('names the shared file when brain access ends but the file stays shared, and stays while the file is shown', () => {
    expect(walk([member, file, file])).toEqual([null, 'file', 'file']);
  });

  it('says you can view the brain when a shared-file guest becomes a viewer, and clears when they become an editor', () => {
    expect(walk([file, viewer])).toEqual([null, 'viewer']);
    expect(walk([file, member])).toEqual([null, null]);
  });

  function savedAs(principal: Principal): BrainAccessClassification {
    return saved.kind === 'saved' ? { ...saved, principal } : saved;
  }

  it('appears when a brain drawn from saved data whose saved decision could edit is confirmed view only', () => {
    expect(walk([savedAs(brainPrincipalFor('editor', 'reader')), viewer, viewer])).toEqual([
      null,
      'viewer',
      'viewer',
    ]);
  });

  it('does not appear when a brain drawn from saved data whose saved decision could not edit is confirmed view only', () => {
    expect(walk([saved, viewer, viewer])).toEqual([null, null, null]);
  });

  it('names the shared file when a brain drawn from saved data is answered by a file grant', () => {
    expect(walk([saved, file])).toEqual([null, 'file']);
  });

  it('does not appear when a brain drawn from saved data is confirmed with the access it had', () => {
    expect(walk([saved, member])).toEqual([null, null]);
    expect(walk([savedAs(brainPrincipalFor('viewer', 'reader')), viewer])).toEqual([null, null]);
  });

  it('does not appear for a viewer who was never an editor here', () => {
    expect(walk([viewer, viewer])).toEqual([null, null]);
    expect(walk([file, file])).toEqual([null, null]);
  });

  it.each([
    { case: 'another brain', next: otherBrain },
    { case: 'another person', next: otherPerson },
    { case: 'a brain being set up', next: pending },
    { case: 'a refusal', next: none },
    { case: 'an offline answer', next: offline },
  ])('clears on $case', ({ next }) => {
    expect(walk([member, viewer, next])).toEqual([null, 'viewer', null]);
  });
});
