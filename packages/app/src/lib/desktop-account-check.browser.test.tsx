import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { refreshedOutboxPosts } from '@/comments/comment-outbox-refresh.test-helper';
import { drainIndexedDbAfterEachTest } from '@/comments/comment-outbox-teardown.test-helper';
import 'fake-indexeddb/auto';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: '', brainKey: '', principalId: '', branch: 'main' },
}));
vi.mock('@/comments/use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('@/comments/v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: null, docId }),
  getLoadedCommentsScopes: (workspaceId: string | null) => [{ workspaceId, docId: 'doc' }],
  subscribeToLoadedCommentsScopes: () => () => {},
  refreshCommentThreads: () => refreshedOutboxPosts(fixture.scope),
}));
vi.mock('@/comments/v1-lifecycle', () => ({
  attachPendingCommentAnchor: vi.fn(),
  releasePendingCommentAnchor: vi.fn(),
}));

import { CommentOutboxCoordinator } from '@/comments/CommentOutboxCoordinator';
import {
  enqueueCommentOperation,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
} from '@/comments/comment-draft-repository';
import { setCommentsAvailable } from '@/comments/provider';
import { replyToCommentThread } from '@/comments/v1-client';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { enterBrain, switchBrainScope } from './brain-scope';
import {
  brainAccountChangePending,
  getBrainSessionRevision,
  reportBrainAccountChanged,
  reportBrainSessionRestored,
} from './brain-session-ended';
import { installClientFetchWrapper } from './client-fetch';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import { createLocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';

drainIndexedDbAfterEachTest();

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://cloud.example'));
const RAW_BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
const BRAIN_ID = issued(parseCloudBrainId(RAW_BRAIN_ID));
const BRAIN_API = `/v1/brains/${RAW_BRAIN_ID}`;

const desktop = { account: 'account-a' };

function desktopSwitchesTo(account: string): void {
  desktop.account = account;
}

interface Received {
  readonly path: string;
  readonly expected: string | null;
  readonly account: string | null;
}

const worker = {
  received: [] as Received[],
  applied: [] as Array<{ path: string; account: string }>,
};

function principalMismatch(): Response {
  return Response.json(
    {
      defined: false,
      code: 'CONFLICT',
      message: 'This request was made for a different account.',
      data: { reason: 'principal_mismatch' },
    },
    {
      status: 409,
      headers: { 'cache-control': 'no-store', 'openknowledge-auth-error': 'principal_mismatch' },
    },
  );
}

function reply(threadId: string, account: string) {
  return {
    id: 'message',
    threadId,
    createdBy: { userId: account, name: '', image: null, email: '' },
    actor: null,
    body: 'hello',
    createdAt: 1,
  };
}

function answerLikeTheCloudThroughTheEndpoint(request: Request): Response {
  const path = new URL(request.url).pathname;
  const expected = request.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId);
  const account = desktop.account;
  worker.received.push({ path, expected, account });
  if (expected !== null && expected !== account) return principalMismatch();
  worker.applied.push({ path, account });
  return Response.json(reply('thread', account));
}

beforeAll(() => {
  Object.assign(window, { okDesktop: { config: {} } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ok: true })),
  );
  installClientFetchWrapper({
    onBrainAccountChanged: reportBrainAccountChanged,
    onBrainAuthorized: reportBrainSessionRestored,
    getBrainSessionRevision,
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: 'account-a' },
      workspaceId: 'w',
      brainId: BRAIN_ID,
    },
    name: 'Cloud brain',
  });
  setBrowserBrainId(RAW_BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: 'account-a',
    display_name: 'A',
    display_email: '',
    source: 'synthesized',
    createdAt: '2026-09-21T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  setCommentsAvailable(true);
});

beforeEach(() => {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerCloud('brains.comments.messages.create', answerLikeTheCloudThroughTheEndpoint);
});

async function desktopSignsBackInToTheWindowAccount(): Promise<void> {
  desktopSwitchesTo('account-a');
  await window.fetch('/api/skills');
  expect(brainAccountChangePending()).toBe(false);
}

afterEach(async () => {
  cleanup();
  await desktopSignsBackInToTheWindowAccount();
  worker.received = [];
  worker.applied = [];
});

afterAll(() => {
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  Reflect.deleteProperty(window, 'okDesktop');
});

test('a reply written in a Desktop cloud window after Desktop switched accounts names the window account, and the refusal opens the account question', async () => {
  desktopSwitchesTo('account-b');

  const result = await replyToCommentThread('thread', { body: 'hello' });

  expect(worker.received).toEqual([
    {
      path: `${BRAIN_API}/comments/thread/messages`,
      expected: 'account-a',
      account: 'account-b',
    },
  ]);
  expect(worker.applied).toEqual([]);
  expect(result).toMatchObject({ ok: false, status: 409, source: 'api' });
  expect(brainAccountChangePending()).toBe(true);
});

test('a queued comment replayed by a Desktop cloud window after Desktop switched accounts is held for the account it was queued under', async () => {
  fixture.scope = {
    backendId: crypto.randomUUID(),
    brainKey: crypto.randomUUID(),
    principalId: 'account-a',
    branch: 'main',
  };
  const session = await openCommentDraftSession(fixture.scope);
  const draft = await saveCommentDraft(
    session,
    {
      id: 'reply',
      kind: 'reply',
      docId: 'doc',
      threadId: 'thread',
      value: { body: 'queued', mentions: [] },
    },
    null,
  );
  await enqueueCommentOperation(session, 'reply', draft.record.revision, {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: 'queued' },
  });
  desktopSwitchesTo('account-b');

  render(<CommentOutboxCoordinator />);

  await waitFor(async () =>
    expect((await listCommentOutbox(session))[0]).toMatchObject({
      status: 'blocked',
      lastStatus: 409,
    }),
  );
  expect(worker.received).toEqual([
    {
      path: `${BRAIN_API}/comments/thread/messages`,
      expected: 'account-a',
      account: 'account-b',
    },
  ]);
  expect(worker.applied).toEqual([]);
  expect(brainAccountChangePending()).toBe(true);

  await desktopSignsBackInToTheWindowAccount();

  await waitFor(async () => expect(await listCommentOutbox(session)).toEqual([]));
  expect(worker.applied).toEqual([
    { path: `${BRAIN_API}/comments/thread/messages`, account: 'account-a' },
  ]);
});
