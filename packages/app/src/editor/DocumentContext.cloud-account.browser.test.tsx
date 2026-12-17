import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  parseCloudBrainId,
  parseCloudServer,
  storageNameBase,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { lastOpenDocumentPath } from '@/cloud-web/brain-preview';
import { broadcastAccountSignOut, broadcastAccountSignOutSettled } from '@/lib/account-sign-out';
import { fetchApiConfig } from '@/lib/api-config';
import { brainAdmissionAllowed } from '@/lib/brain-admission';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
} from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  beginBrainSessionSignOut,
  brainSessionSigningOut,
  cancelBrainSessionSignOut,
  keepPageWhenAccountSessionEnds,
} from '@/lib/brain-session-ended';
import { CollaborationSession } from '@/lib/collaboration-session';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { docTabId } from './editor-tabs';

let collabUrl: string | null = null;

vi.doMock('@/lib/use-collab-url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-collab-url')>();
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl,
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');

const RAW_BRAIN_ID = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer(location.origin));
const BRAIN_ID = issued(parseCloudBrainId(RAW_BRAIN_ID));

beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
});

const testerLocation = `${location.pathname}${location.search}${location.hash}`;

let openDocument: ((documentPath: string) => void) | null = null;

function Harness() {
  const context = useDocumentContext();
  openDocument = context.openDocument;
  return (
    <>
      <output data-testid="tabs">{context.openTabs.join('|')}</output>
      <output data-testid="restored">{String(context.tabSessionLoaded)}</output>
    </>
  );
}

async function openCloudBrainAs(accountId: string) {
  window.history.replaceState(null, '', `/projects/${RAW_BRAIN_ID}/`);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: `/projects/${RAW_BRAIN_ID}` });
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) =>
      /\/v1\/brains\/[^/]+\/bootstrap$/.test(new URL(input, location.href).pathname)
        ? Promise.resolve(
            Response.json({
              projectId: RAW_BRAIN_ID,
              runtimeProfile: 'store-backed',
              collabUrl: 'ws://localhost:1/collab',
            }),
          )
        : new URL(input, location.href).pathname === '/v1/me'
          ? Promise.resolve(Response.json(accountAnswerFor(brainPrincipalFor('editor', accountId))))
          : new URL(input, location.href).pathname === `/v1/brains/${RAW_BRAIN_ID}`
            ? Promise.resolve(
                Response.json(brainAnswerFor(RAW_BRAIN_ID, brainPrincipalFor('editor', accountId))),
              )
            : new Promise<Response>(() => {}),
    ),
  );
  expect((await fetchApiConfig()).status).toBe('ok');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'acme',
      brainId: BRAIN_ID,
    },
    name: 'Shared',
  });
  collabUrl = 'ws://localhost:1/collab';
  render(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('restored').textContent).toBe('true'));
}

function savedTabSessions(): string[] {
  return Object.keys(window.localStorage)
    .filter((key) => storageNameBase(key) === 'editor-tabs-v3')
    .map((key) => window.localStorage.getItem(key) ?? '');
}

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.localStorage.clear();
  window.history.replaceState(null, '', testerLocation);
  collabUrl = null;
  openDocument = null;
});

test('account B reopens none of the tabs account A had open in the same Cloud brain', async () => {
  await openCloudBrainAs('account-a');
  act(() => openDocument?.('Plan.mdx'));
  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx')));
  await waitFor(() =>
    expect(savedTabSessions().some((value) => value.includes(docTabId('Plan.mdx')))).toBe(true),
  );
  cleanup();

  await openCloudBrainAs('account-b');
  expect(screen.getByTestId('tabs').textContent).toBe('');
  cleanup();

  await openCloudBrainAs('account-a');
  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx')));
});

test("the shell's brain card previews the page each account last had open, at its listed path, and no other account's", async () => {
  await openCloudBrainAs('account-a');
  act(() => openDocument?.('Plan.mdx'));
  await waitFor(() =>
    expect(savedTabSessions().some((value) => value.includes(docTabId('Plan.mdx')))).toBe(true),
  );
  expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBeNull();
  act(() => publishListedDocuments(['Plan.mdx']));
  await waitFor(() => expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx'));

  expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-b')).toBeNull();
});

test("reopening a brain before its listing arrives keeps the brain card's last open page path", async () => {
  await openCloudBrainAs('account-a');
  act(() => openDocument?.('Plan.mdx'));
  act(() => publishListedDocuments(['Plan.mdx']));
  await waitFor(() => expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx'));
  cleanup();

  act(() => publishListedDocuments([], { authoritative: false }));
  const savedBeforeReopen = savedTabSessions();
  await openCloudBrainAs('account-a');
  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx')));
  await waitFor(() => expect(savedTabSessions()).not.toEqual(savedBeforeReopen));
  expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx');

  act(() => publishListedDocuments(['Plan.mdx']));
  await waitFor(() => expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx'));
});

test("a failed listing refresh does not bring back a last open page path the brain's listing already dropped", async () => {
  await openCloudBrainAs('account-a');
  act(() => openDocument?.('Plan.mdx'));
  act(() => publishListedDocuments(['Plan.mdx']));
  await waitFor(() => expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx'));
  cleanup();

  act(() => publishListedDocuments([], { authoritative: false }));
  await openCloudBrainAs('account-a');
  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx')));
  expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx');

  act(() => publishListedDocuments([]));
  await waitFor(() => expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBeNull());
  expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx'));

  act(() => publishListedDocuments([], { authoritative: false }));
  expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx'));
  expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBeNull();
});

test('a refusal after a session restore still holds the real document session', async () => {
  let session: CollaborationSession | undefined;
  const restore = CollaborationSession.prototype.restoreIdentity;
  const spy = vi
    .spyOn(CollaborationSession.prototype, 'restoreIdentity')
    .mockImplementation(function (this: CollaborationSession) {
      session = this;
      return restore.call(this);
    });
  try {
    await openCloudBrainAs('restored-account');
    act(() => {
      beginBrainSessionSignOut();
      cancelBrainSessionSignOut();
    });
    expect(session).toBeDefined();
    act(() =>
      session?.websocket.emit('close', {
        event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authorizationChanged },
      }),
    );
    await waitFor(() => expect(brainAdmissionAllowed()).toBe(false));
    expect(session?.websocket.shouldConnect).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

test('a file-only tab stops its document connection as soon as another tab starts signing out', async () => {
  let session: CollaborationSession | undefined;
  const create = CollaborationSession.prototype.createProvider;
  const spy = vi
    .spyOn(CollaborationSession.prototype, 'createProvider')
    .mockImplementation(function (this: CollaborationSession, configuration) {
      session = this;
      return create.call(this, configuration);
    });
  switchBrainScope({ brainPath: '/acme/shared' });
  setBrowserBrainId(RAW_BRAIN_ID);
  keepPageWhenAccountSessionEnds(async () => 'alive');
  try {
    render(
      <DocumentProvider
        readOnlyDocument={{
          documentPath: 'Shared plan',
          docExt: '.md',
          collaborationUrl: `ws://localhost:1/v1/brains/${RAW_BRAIN_ID}/collab?documentId=shared`,
          principal: {
            id: 'file-reader',
            display_name: 'Reader',
            display_email: '',
            source: 'authenticated',
            createdAt: '2026-11-05T00:00:00.000Z',
            displayName: 'Reader',
            displayEmail: '',
          },
          onRejected: () => {},
          onRenameRedirect: () => {},
          onDisconnected: () => {},
        }}
      >
        <Harness />
      </DocumentProvider>,
    );
    await waitFor(() => expect(session).toBeDefined());
    expect(session?.websocket.shouldConnect).toBe(true);
    broadcastAccountSignOut();
    await waitFor(() => expect(session?.websocket.shouldConnect).toBe(false));
    expect(brainSessionSigningOut()).toBe(true);
  } finally {
    broadcastAccountSignOutSettled();
    await waitFor(() => expect(brainSessionSigningOut()).toBe(false));
    spy.mockRestore();
  }
});
