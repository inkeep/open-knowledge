import { MessageType } from '@hocuspocus/provider';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import {
  createEncoder,
  toUint8Array,
  writeVarInt,
  writeVarString,
  writeVarUint,
} from 'lib0/encoding';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { writeSyncStep1, writeSyncStep2 } from 'y-protocols/sync';
import * as Y from 'yjs';
import { createNamespaceListingSource } from '@/components/file-tree-listing-sources';
import {
  bindPendingBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { getCollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { createPageRequest } from '@/lib/create-page-request';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { fetchDocumentListShared } from '@/lib/documents-fetch';
import { fakeCollabSockets } from '@/lib/fake-collab-socket.test-helper';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import { presentedPendingBrain, presentPendingBrain } from '@/lib/pending-brain-presentation';
import {
  markPendingBrainReady,
  pendingBrainRoute,
  readPendingBrains,
  recordAcceptedBrain,
} from '@/lib/pending-brain-record';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import {
  documentItem,
  filePageAnswer,
  isFileListRequest,
} from '@/test-utils/file-items.test-helper';
import { createBrainProviderPool } from './brain-provider-pool';
import { canEditDocument } from './document-access';
import { mountCollabEditor } from './editor-rig.test-helper';
import type { ProviderPool } from './provider-pool';
import { readServerSyncUpdate } from './server-sync-update';
import { __resetSyncPromiseCache, syncPromise } from './sync-promise';
import { seedFragmentParagraph } from './y-fragment-seed.test-helper';

vi.mock('@/lib/cloud-connection-copy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection-copy')>()),
  isCloudBrain: () => true,
}));

let throughPublicApi = false;

const ACCOUNT = 'creator';
const owned: { pool: ProviderPool; session: CollaborationSession }[] = [];

function newBrain(): string {
  const brainId = crypto.randomUUID();
  enterAsCreator(brainId);
  recordAcceptedBrain(ACCOUNT, {
    brainId,
    workspaceId: 'workspace',
    workspaceAlias: 'team',
    alias: brainId,
    name: 'Roadmap',
    description: '',
    createdAt: Date.now(),
    audience: 'team',
  });
  return brainId;
}

function openInAnotherTab(brainId: string): void {
  switchBrainScope(getBrainScope());
  enterAsCreator(brainId);
}

function enterAsCreator(brainId: string): void {
  setBrowserBrainId(brainId);
  bindPendingBrainPrincipal({
    id: ACCOUNT,
    displayName: 'Creator',
    displayEmail: '',
    display_name: 'Creator',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-14T00:00:00.000Z',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  const cloudBrainId = parseCloudBrainId(brainId);
  if (cloudBrainId === undefined) throw new Error('the fixture brain id was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: pageCloudServer(), accountId: ACCOUNT },
      workspaceId: 'workspace',
      brainId: cloudBrainId,
    },
    name: 'Roadmap',
  });
}

function pendingPool(): ProviderPool {
  const session = new CollaborationSession('ws://127.0.0.1:1/collab', getCollaborationLifecycle());
  session.withdrawIdentity();
  const pool = createBrainProviderPool(session);
  owned.push({ pool, session });
  return pool;
}

function recordOf(brainId: string) {
  return readPendingBrains(ACCOUNT).find((record) => record.brainId === brainId);
}

let leaveCloudWebPage: () => void = () => {};

beforeEach(() => {
  throughPublicApi = false;
  leaveCloudWebPage = enterCloudWebPage();
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
  switchBrainScope({ brainPath: '/team/roadmap' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  presentPendingBrain(null);
  __resetSyncPromiseCache();
  for (const { pool, session } of owned.splice(0)) {
    pool.dispose();
    session.dispose();
  }
  switchBrainScope({ brainPath: null });
  localStorage.clear();
  leaveCloudWebPage();
});

test('a page of a Brain this account is setting up opens without the server, and writing in it is noted on the record', async () => {
  const brainId = newBrain();
  const pool = pendingPool();
  const entry = pool.open('untitled.md');
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');

  await expect(syncPromise('untitled.md', entry.provider)).resolves.toBeUndefined();
  expect(recordOf(brainId)?.wroteAt).toBeNull();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText('Written before setup finished')]);
  entry.provider.document.getXmlFragment('default').insert(0, [paragraph]);

  await vi.waitFor(() => expect(recordOf(brainId)?.wroteAt).toEqual(expect.any(Number)));
  expect(recordOf(brainId)?.phase).toBe('accepted');
});

test('a never-synced page opens from this device while its desktop Brain is being set up', async () => {
  vi.stubGlobal('okDesktop', { config: { cloudServer: pageCloudServer() } });
  const brainId = newBrain();
  expect(recordOf(brainId)?.phase).toBe('accepted');

  const entry = pendingPool().open('untitled.md');
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');

  await expect(syncPromise('untitled.md', entry.provider)).resolves.toBeUndefined();
});

test('a never-synced page opens its saved draft for typing after its desktop Brain is ready', async ({
  onTestFinished,
}) => {
  vi.stubGlobal('okDesktop', { config: { cloudServer: pageCloudServer() } });
  const brainId = newBrain();
  presentPendingBrain(brainId);
  const draftPath = 'saved-draft.md';
  const savedText = 'Written on this device';
  expect(await createPageRequest({ path: draftPath })).toEqual({ ok: true, path: draftPath });

  const wire = fakeCollabSockets();
  const session = new CollaborationSession('ws://127.0.0.1:1/collab', getCollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: wire.Socket },
  });
  session.withdrawIdentity();
  const pool = createBrainProviderPool(session);
  owned.push({ pool, session });
  const draft = pool.open(draftPath);
  if (draft?.kind !== 'active' || draft.persistence === null)
    throw new Error('expected a draft with local persistence');
  await syncPromise(draftPath, draft.provider);
  seedFragmentParagraph(draft.provider.document, savedText);
  await draft.persistence.flushFullState();
  expect(pool.hasUnsavedWork()).toBe(true);
  pool.close(draftPath);

  pendingBrainRoute(
    ACCOUNT,
    { workspaceAlias: 'team', alias: brainId },
    { kind: 'served', brainId, ready: true },
  );
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  presentPendingBrain(null);
  session.restoreIdentity();
  expect(presentedPendingBrain()).toBeNull();
  expect(recordOf(brainId)?.phase).toBe('ready');

  pool.setVisiblePaths(new Set([draftPath]));
  const reopened = pool.open(draftPath);
  if (reopened?.kind !== 'active') throw new Error('expected an active draft');
  expect(reopened).not.toBe(draft);
  expect(reopened.hasSynced).toBe(false);
  await vi.waitFor(() => expect(wire.sockets.length).toBeGreaterThan(0));
  wire.latest().closeFromServer(1006, '');
  await expect(syncPromise(draftPath, reopened.provider)).resolves.toBeUndefined();

  const editor = mountCollabEditor(reopened.provider.document, []);
  const surface = editor.view.dom;
  const host = surface.parentElement;
  onTestFinished(() => {
    editor.destroy();
    host?.remove();
  });
  editor.setEditable(canEditDocument(reopened.provider));
  const editable = page.elementLocator(surface);
  await expect.element(editable).toHaveTextContent(savedText);
  await editable.click();
  await userEvent.keyboard('{End} and still editable');
  await expect.element(editable).toHaveTextContent(`${savedText} and still editable`);
  expect(reopened.hasSynced).toBe(false);
  expect(recordOf(brainId)?.phase).toBe('ready');
});

test('a ready Brain with no writing left to sync drops its pending record', async () => {
  const brainId = newBrain();
  markPendingBrainReady(ACCOUNT, brainId);

  pendingPool();

  await vi.waitFor(() => expect(recordOf(brainId)).toBeUndefined());
});

test('a page opened by its address and first written while the Brain is set up is added to the page list', async () => {
  const brainId = newBrain();
  presentPendingBrain(brainId);
  const pool = pendingPool();
  const entry = pool.open('idea.md');
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');
  await syncPromise('idea.md', entry.provider);
  const changed = vi.fn();
  const unsubscribe = subscribeToDocumentsChanged(changed);
  try {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Written at an address')]);
    entry.provider.document.getXmlFragment('default').insert(0, [paragraph]);

    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(['files'], undefined));
  } finally {
    unsubscribe();
  }
});

test('once the writing of a ready Brain has synced, the pages made during setup are created on the server', async () => {
  const brainId = newBrain();
  presentPendingBrain(brainId);
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: true,
    path: 'untitled.md',
  });
  presentPendingBrain(null);
  markPendingBrainReady(ACCOUNT, brainId);
  const asked: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push({
        url: String(input instanceof Request ? input.url : input),
        body: typeof init?.body === 'string' ? sentFileChange(init.body) : null,
      });
      return Response.json({ documentPath: 'untitled.md' });
    }),
  );

  pendingPool();

  await vi.waitFor(() =>
    expect(asked.filter(({ url }) => url.endsWith('brain:createPage'))).toEqual([
      { url: 'brain:createPage', body: { path: 'untitled.md' } },
    ]),
  );
  await vi.waitFor(() => expect(recordOf(brainId)).toBeUndefined());
});

test('keeps a ready Brain pending until edits made during setup page creation are acknowledged', async ({
  onTestFinished,
}) => {
  vi.stubGlobal('okDesktop', { config: { cloudServer: pageCloudServer() } });
  throughPublicApi = true;
  const brainId = newBrain();
  presentPendingBrain(brainId);
  const draftPath = 'ready-draft.md';
  expect(await createPageRequest({ path: draftPath })).toEqual({ ok: true, path: draftPath });

  const wire = fakeCollabSockets();
  const session = new CollaborationSession('ws://127.0.0.1:1/collab', getCollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: wire.Socket },
  });
  session.withdrawIdentity();
  const pool = createBrainProviderPool(session);
  owned.push({ pool, session });
  pool.setVisiblePaths(new Set([draftPath]));

  const entry = pool.open(draftPath);
  if (entry?.kind !== 'active' || entry.persistence === null)
    throw new Error('expected a locally saved draft');
  await expect(syncPromise(draftPath, entry.provider)).resolves.toBeUndefined();
  expect(pool.hasUnsavedWork()).toBe(false);

  const finishCreate = Promise.withResolvers<void>();
  onTestFinished(() => finishCreate.resolve());
  const createRequests: unknown[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method !== 'POST' || path !== `/brains/${brainId}/v1/brains/${brainId}/documents`)
      throw new Error(`Unexpected request ${request.method} ${path}`);
    createRequests.push(sentFileChange(await request.text()));
    await finishCreate.promise;
    return Response.json(
      {
        document: documentItem(draftPath, { brainId }),
        etag: '"sha256-0"',
        summary: null,
        warnings: [],
        brokenLinks: [],
        brokenLinkSuppression: null,
        hints: [],
      },
      { status: 201 },
    );
  });

  pendingBrainRoute(
    ACCOUNT,
    { workspaceAlias: 'team', alias: brainId },
    { kind: 'served', brainId, ready: true },
  );
  presentPendingBrain(null);
  session.restoreIdentity();
  pool.setExpectedServerInstanceId('cloud-server');
  await vi.waitFor(() => expect(createRequests).toEqual([{ path: draftPath, content: '' }]));
  await vi.waitFor(() => expect(wire.sockets.length).toBeGreaterThan(0));
  expect(recordOf(brainId)).toMatchObject({ phase: 'ready', wroteAt: null });

  const writing = 'Written while setup page creation is in flight';
  seedFragmentParagraph(entry.provider.document, writing);
  expect(recordOf(brainId)).toMatchObject({ phase: 'ready', wroteAt: expect.any(Number) });
  expect(pool.hasUnsavedWork()).toBe(true);
  expect(entry.hasSynced).toBe(false);

  let remoteListChanged = false;
  onTestFinished(
    subscribeToDocumentsChanged((channels) => {
      if (channels.includes('graph')) remoteListChanged = true;
    }),
  );
  finishCreate.resolve();
  await vi.waitFor(() => expect(remoteListChanged).toBe(true));
  expect(pool.hasUnsavedWork()).toBe(true);
  expect(entry.hasSynced).toBe(false);
  expect(recordOf(brainId)?.phase).toBe('ready');

  const peer = new Y.Doc();
  onTestFinished(() => peer.destroy());
  peer.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'first-lineage');
  const socket = wire.latest();
  const receive = (
    type: MessageType,
    write: (encoder: ReturnType<typeof createEncoder>) => void,
  ) => {
    const encoder = createEncoder();
    writeVarString(encoder, entry.provider.effectiveName);
    writeVarUint(encoder, type);
    write(encoder);
    socket.receive(toUint8Array(encoder).buffer);
  };
  socket.open();
  await vi.waitFor(() => expect(socket.sentKinds()).toContain(String(MessageType.Sync)));

  receive(MessageType.Sync, (encoder) => writeSyncStep2(encoder, peer));
  receive(MessageType.Sync, (encoder) => writeSyncStep1(encoder, peer));
  const reply = socket.sent
    .filter((frame): frame is Uint8Array => frame instanceof Uint8Array)
    .map(readServerSyncUpdate)
    .find((frame) => frame?.kind === 'snapshot');
  if (reply == null) throw new Error('expected the draft in the first sync reply');
  Y.applyUpdate(peer, reply.update);
  expect(peer.getXmlFragment('default').toString()).toBe(`<paragraph>${writing}</paragraph>`);
  expect(recordOf(brainId)?.phase).toBe('ready');

  receive(MessageType.SyncStatus, (encoder) => writeVarInt(encoder, 1));
  await vi.waitFor(() => expect(recordOf(brainId)).toBeUndefined());
  expect(pool.hasUnsavedWork()).toBe(false);
  expect(createRequests).toEqual([{ path: draftPath, content: '' }]);
});

test('a page made during setup stays in the file tree of the tab that made it while the server is still creating it', async () => {
  const brainId = newBrain();
  presentPendingBrain(brainId);
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: true,
    path: 'untitled.md',
  });
  presentPendingBrain(null);
  markPendingBrainReady(ACCOUNT, brainId);
  const createAnswered = Promise.withResolvers<void>();
  let createAsked = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input instanceof Request ? input.url : input).endsWith('brain:createPage')) {
        createAsked = true;
        await createAnswered.promise;
      }
      return Response.json({ documentPath: 'untitled.md' });
    }),
  );
  const serverListsNothing = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://project.example',
    fetch: async () =>
      Response.json({
        items: [],
        nextCursor: null,
        folderRevision: '7',
      }),
  });
  const tree = createNamespaceListingSource(
    async () => serverListsNothing,
    () => brainId,
  );

  try {
    pendingPool();
    await vi.waitFor(() => expect(createAsked).toBe(true));
    const listed = await tree.listPage({
      path: '',
      sort: { order: 'default', lexicographic: 'default', reverse: false },
      limit: 50,
      signal: new AbortController().signal,
      messages: { fallbackErrorTitle: 'Could not load files' },
    });

    expect(
      listed.kind === 'page'
        ? listed.page.entries.map((entry) => (entry.kind === 'document' ? entry.documentPath : ''))
        : listed,
    ).toEqual(['untitled.md']);
  } finally {
    createAnswered.resolve();
  }
  await vi.waitFor(() => expect(recordOf(brainId)).toBeUndefined());
});

test('a page made during setup stays in the file tree of the tab that made it when a listing asked before the server created it is answered after', async () => {
  const brainId = newBrain();
  presentPendingBrain(brainId);
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: true,
    path: 'untitled.md',
  });
  presentPendingBrain(null);
  markPendingBrainReady(ACCOUNT, brainId);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ documentPath: 'untitled.md' })),
  );
  const listingAnswered = Promise.withResolvers<void>();
  let listingAsked = false;
  const serverBeforeTheCreate = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://project.example',
    fetch: async () => {
      listingAsked = true;
      await listingAnswered.promise;
      return Response.json({
        items: [],
        nextCursor: null,
        folderRevision: '7',
      });
    },
  });
  const tree = createNamespaceListingSource(
    async () => serverBeforeTheCreate,
    () => brainId,
  );

  const listing = tree.listPage({
    path: '',
    sort: { order: 'default', lexicographic: 'default', reverse: false },
    limit: 50,
    signal: new AbortController().signal,
    messages: { fallbackErrorTitle: 'Could not load files' },
  });
  try {
    await vi.waitFor(() => expect(listingAsked).toBe(true));
    pendingPool();
    await vi.waitFor(() => expect(recordOf(brainId)).toBeUndefined());
  } finally {
    listingAnswered.resolve();
  }
  const listed = await listing;

  expect(
    listed.kind === 'page'
      ? listed.page.entries.map((entry) => (entry.kind === 'document' ? entry.documentPath : ''))
      : listed,
  ).toEqual(['untitled.md']);
});

test('a page made during setup stays in the page list of the tab that made it when a listing asked before the server created it is answered after', async () => {
  const brainId = newBrain();
  presentPendingBrain(brainId);
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: true,
    path: 'untitled.md',
  });
  presentPendingBrain(null);
  markPendingBrainReady(ACCOUNT, brainId);
  const listingAnswered = Promise.withResolvers<void>();
  let listingAsked = false;
  const created: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input), location.href);
      if (isFileListRequest(url)) {
        listingAsked = true;
        await listingAnswered.promise;
        return filePageAnswer([], { etag: '"7"' });
      }
      if (url.pathname.endsWith('createPage') && typeof init?.body === 'string')
        created.push(sentFileChange<{ path: string }>(init.body).path);
      return Response.json({ documentPath: 'untitled.md' });
    }),
  );

  const listing = fetchDocumentListShared({ fresh: true });
  try {
    await vi.waitFor(() => expect(listingAsked).toBe(true));
    pendingPool();
    await vi.waitFor(() => expect(recordOf(brainId)).toBeUndefined());
    expect(created).toEqual(['untitled.md']);
  } finally {
    listingAnswered.resolve();
  }
  const { entries } = await listing;

  expect(entries.map((entry) => (entry.kind === 'document' ? entry.documentPath : ''))).toEqual([
    'untitled.md',
  ]);
});

test('a tab that made no pages during setup creates the pages another tab made before it drops the pending record', async () => {
  const brainId = newBrain();
  presentPendingBrain(brainId);
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: true,
    path: 'untitled.md',
  });
  presentPendingBrain(null);
  openInAnotherTab(brainId);
  markPendingBrainReady(ACCOUNT, brainId);
  const createAnswered = Promise.withResolvers<void>();
  const created: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith('brain:createPage')) {
        created.push(typeof init?.body === 'string' ? sentFileChange(init.body) : null);
        await createAnswered.promise;
      }
      return Response.json({ documentPath: 'untitled.md' });
    }),
  );

  try {
    pendingPool();
    await vi.waitFor(() => expect(created).toEqual([{ path: 'untitled.md' }]));
    expect(recordOf(brainId)?.phase).toBe('ready');
  } finally {
    createAnswered.resolve();
  }
  await vi.waitFor(() => expect(recordOf(brainId)).toBeUndefined());
});

test('a tab that still shows setup when the brain turns ready creates the pages made during setup once setup is no longer shown', async () => {
  const brainId = newBrain();
  presentPendingBrain(brainId);
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: true,
    path: 'untitled.md',
  });
  const created: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith('brain:createPage'))
        created.push(typeof init?.body === 'string' ? sentFileChange(init.body) : null);
      return Response.json({ documentPath: 'untitled.md' });
    }),
  );
  pendingPool();
  markPendingBrainReady(ACCOUNT, brainId);
  presentPendingBrain(null);

  await vi.waitFor(() => expect(created).toEqual([{ path: 'untitled.md' }]));
  await vi.waitFor(() => expect(recordOf(brainId)).toBeUndefined());
});

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-api-fetch')>();
  const { callBrainFilesByFetch } = await import('@/test-utils/brain-api-fetch.test-helper');
  const { sendWithinScope } = await import('@/lib/public-api-client');
  return {
    ...actual,
    callBrainFiles: (
      operation: Parameters<typeof actual.callBrainFiles>[0],
      request: Parameters<typeof actual.callBrainFiles>[1],
    ) => {
      if (throughPublicApi) return actual.callBrainFiles(operation, request);
      return request.scope === undefined
        ? callBrainFilesByFetch(operation, request)
        : sendWithinScope(request.scope, request.signal, (signal) =>
            callBrainFilesByFetch(operation, { ...request, signal }),
          );
    },
  };
});
