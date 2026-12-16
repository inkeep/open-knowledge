import { loneFileDigest } from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  readBrainCapabilities,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { installShellClients, showSignedInAccount } from '@/cloud-web/shell-data';
import {
  bindBrowserBrainPrincipal,
  getBrowserBrainAccess,
  getBrowserBrainPrincipal,
  getBrowserBrainPrincipalReply,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from './brain-capabilities';
import {
  readCloudBrainPrincipal,
  readLocalBrainPrincipal,
  refreshBrowserBrainAccess,
} from './brain-principal';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
} from './brain-role-principal.test-helper';
import { enterLoneFile, getBrainScope, switchBrainScope } from './brain-scope';
import { queryClient } from './data/query-client';
import { resetPageAccountForTests } from './page-account';

const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_BRAIN_ID = '22222222-3333-4444-8555-666666666666';
const BRAIN_PATH = '/acme/notes';
const PERSON = 'principal-reader';
const EDITABLE = { canEdit: true, canComment: true };
const VIEW_ONLY = { canEdit: false, canComment: false };

function brainReadReplies() {
  const pending: Array<(access: Principal) => void> = [];
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const brainId = /^\/v1\/brains\/([^/]+)$/.exec(url.pathname)?.[1];
    if (brainId === undefined) throw new Error(`Unexpected request to ${url}`);
    asked.push(url.href);
    const { promise, resolve } = Promise.withResolvers<Principal>();
    pending.push(resolve);
    return Response.json(brainAnswerFor(brainId, await promise));
  });
  return {
    asked,
    async answer(index: number, access: Principal) {
      await vi.waitFor(() => expect(pending[index]).toBeDefined());
      pending[index]?.(access);
    },
  };
}

let pageBefore = '';

beforeEach(() => {
  pageBefore = window.location.href;
  window.history.replaceState(null, '', `${BRAIN_PATH}/`);
  switchBrainScope({ brainPath: BRAIN_PATH });
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', PERSON));
  setBrowserBrainEntryAccess(EDITABLE);
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  queryClient.clear();
  resetPageAccountForTests();
  window.history.replaceState(null, '', pageBefore);
});

test('on the web, an edit-access refresh reads the brain at the account root, so an editor whose workspace went read-only is view-only while the control plane still allows editing', async () => {
  const replies = brainReadReplies();
  expect(getBrowserBrainAccess()).toEqual(EDITABLE);

  const refreshed = refreshBrowserBrainAccess();
  await replies.answer(0, brainPrincipalInReadOnlyWorkspace('editor', PERSON));

  expect(await refreshed).toEqual(VIEW_ONLY);
  expect(replies.asked).toEqual([`${window.location.origin}/v1/brains/${BRAIN_ID}`]);
  expect(getBrowserBrainAccess()).toEqual(VIEW_ONLY);
  expect(getBrowserBrainPrincipal()?.id).toBe(PERSON);
  expect(
    whyNot(readBrainCapabilities(getBrowserBrainPrincipalReply()?.capabilities ?? {}), 'edit'),
  ).toEqual(['workspace_read_only']);
});

test('the newest refresh decides when an older read answers last, and both callers get its answer', async () => {
  const replies = brainReadReplies();

  const older = refreshBrowserBrainAccess();
  const newer = refreshBrowserBrainAccess();
  await replies.answer(1, brainPrincipalFor('editor', PERSON));
  expect(await newer).toEqual(EDITABLE);
  await replies.answer(0, brainPrincipalInReadOnlyWorkspace('editor', PERSON));

  expect(await older).toEqual(EDITABLE);
  expect(getBrowserBrainAccess()).toEqual(EDITABLE);
});

test('a read that answers after a switch to another brain leaves the new brain without that answer', async () => {
  const replies = brainReadReplies();

  const refreshed = refreshBrowserBrainAccess();
  await vi.waitFor(() => expect(replies.asked).toHaveLength(1));
  switchBrainScope({ ...getBrainScope() });
  setBrowserBrainId(OTHER_BRAIN_ID);
  await replies.answer(0, brainPrincipalInReadOnlyWorkspace('editor', PERSON));
  await refreshed;

  expect(getBrowserBrainPrincipal()).toBeNull();
});

function brainAndAccountReplies(person: Principal) {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    asked.push(url.pathname);
    if (url.pathname === '/v1/me') return Response.json(accountAnswerFor(person));
    const brainId = /^\/v1\/brains\/([^/]+)$/.exec(url.pathname)?.[1];
    if (brainId === undefined) throw new Error(`Unexpected request to ${url}`);
    return Response.json(brainAnswerFor(brainId, person));
  });
  return asked;
}

function openBrainWithNothingBound(): void {
  switchBrainScope({ brainPath: BRAIN_PATH });
  setBrowserBrainId(BRAIN_ID);
}

test('opening a brain takes who you are from the account the shell already holds and reads only the brain', async () => {
  const held = brainPrincipalFor('editor', 'held-account');
  const asked = brainAndAccountReplies(held);
  openBrainWithNothingBound();
  installShellClients();
  showSignedInAccount(accountAnswerFor(held));

  const principal = await readCloudBrainPrincipal();

  expect(asked).toEqual([`/v1/brains/${BRAIN_ID}`]);
  expect(principal).toMatchObject({
    id: 'held-account',
    displayName: held.displayName,
    source: 'authenticated',
    capabilities: held.capabilities,
  });
});

test('opening a brain with no account held reads the account beside the brain', async () => {
  const person = brainPrincipalFor('viewer', 'unheld-account');
  const asked = brainAndAccountReplies(person);
  openBrainWithNothingBound();

  const principal = await readCloudBrainPrincipal();

  expect(asked.toSorted()).toEqual(['/v1/brains/' + BRAIN_ID, '/v1/me'].toSorted());
  expect(principal).toMatchObject({ id: 'unheld-account', capabilities: person.capabilities });
});

type BrainReply = ReturnType<typeof brainAnswerFor>;
type Access = typeof EDITABLE;

const READS: ReadonlyArray<{
  readonly name: string;
  readonly reply: Partial<BrainReply>;
  readonly role: 'editor' | 'viewer' | null;
  readonly access: Access | 'kept';
}> = [
  {
    name: 'a ready Editor',
    reply: brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
    role: 'editor',
    access: EDITABLE,
  },
  {
    name: 'a ready Viewer who can take no action',
    reply: brainCapabilities({ kind: 'role', role: 'viewer', workspaceReadOnly: false }),
    role: 'viewer',
    access: VIEW_ONLY,
  },
  {
    name: 'a ready Editor in a read-only workspace',
    reply: brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: true }),
    role: 'editor',
    access: VIEW_ONLY,
  },
  {
    name: 'a brain still being set up',
    reply: { status: 'pending', ...brainCapabilities({ kind: 'setting_up' }) },
    role: null,
    access: 'kept',
  },
  {
    name: 'a reopening brain',
    reply: { status: 'reopening', ...brainCapabilities({ kind: 'reopening' }) },
    role: null,
    access: 'kept',
  },
  {
    name: 'a failed creation',
    reply: { status: 'failed', ...brainCapabilities({ kind: 'creation_failed' }) },
    role: null,
    access: 'kept',
  },
  {
    name: 'a suspended brain',
    reply: {
      status: 'suspended',
      ...brainCapabilities({ kind: 'role', role: 'viewer', workspaceReadOnly: false }),
    },
    role: null,
    access: 'kept',
  },
];

const WITH_AND_WITHOUT_ROLE = READS.flatMap((read) => [
  { ...read, sent: 'with' as const },
  { ...read, sent: 'without' as const },
]);

function replyOf(brainId: string, read: (typeof WITH_AND_WITHOUT_ROLE)[number]) {
  const reply = { ...brainAnswerFor(brainId, brainPrincipalFor('editor', PERSON)), ...read.reply };
  return read.sent === 'with' ? { ...reply, role: read.role } : reply;
}

function answerBrainReads(read: (typeof WITH_AND_WITHOUT_ROLE)[number], account: Principal) {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/v1/me') return Response.json(accountAnswerFor(account));
    const brainId = /^\/v1\/brains\/([^/]+)$/.exec(url.pathname)?.[1];
    if (brainId === undefined) throw new Error(`Unexpected request to ${url}`);
    return Response.json(replyOf(brainId, read));
  });
}

test.each(WITH_AND_WITHOUT_ROLE)(
  'opening $name gives the same answer $sent your role in the reply',
  async (read) => {
    answerBrainReads(read, brainPrincipalFor('editor', 'opening-account'));
    openBrainWithNothingBound();

    const principal = await readCloudBrainPrincipal();

    if (read.access === 'kept') {
      expect(principal).toBeNull();
      return;
    }
    expect(principal).toMatchObject({
      id: 'opening-account',
      capabilities: replyOf(BRAIN_ID, read).capabilities,
    });
    expect(principal).not.toHaveProperty('role');
  },
);

test.each(WITH_AND_WITHOUT_ROLE)(
  'a refresh that reads $name $sent your role in the reply keeps or replaces the bound access the same way',
  async (read) => {
    answerBrainReads(read, brainPrincipalFor('editor', PERSON));
    expect(getBrowserBrainAccess()).toEqual(EDITABLE);

    const access = await refreshBrowserBrainAccess();

    expect(access).toEqual(read.access === 'kept' ? EDITABLE : read.access);
    expect(getBrowserBrainPrincipal()).not.toHaveProperty('role');
  },
);

test('a desktop file reads identity from its own server without account cookies', async () => {
  vi.stubGlobal('okDesktop', { config: {} });
  const server = 'http://127.0.0.1:45123';
  const path = '/fixture/note.md';
  enterLoneFile(
    { origin: server, documentName: 'note', fileName: 'note.md', path },
    await loneFileDigest(path),
  );
  const requested: { url: string; credentials: RequestCredentials | undefined }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href).href;
    requested.push({ url, credentials: init?.credentials });
    return Response.json({
      localIdentity: {
        id: 'file-person',
        displayName: 'File person',
        displayEmail: '',
        source: 'synthesized',
      },
    });
  });
  expect(await readLocalBrainPrincipal()).toMatchObject({ id: 'file-person' });
  expect(requested).toEqual([{ url: `${server}/v1/brains/local/bootstrap`, credentials: 'omit' }]);
});
