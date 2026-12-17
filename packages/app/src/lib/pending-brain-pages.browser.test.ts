import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { createElement, Fragment, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { createNamespaceListingSource } from '@/components/file-tree-listing-sources';
import { fixtureId } from '@/components/file-tree-namespace.test-helper';
import { SyncStatusIndicator } from '@/components/SyncStatusDot';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  clientPersistenceDbName,
  createClientPersistence,
  UNKNOWN_BRANCH_SENTINEL,
} from '@/editor/client-persistence';
import { createPagesMadeDuringSetup } from '@/editor/pages-made-during-setup';
import { cloudBrainScope } from '@/editor/stored-names.test-helper';
import { idempotencyKeyOf, sentFileChange } from '@/lib/keyed-file-change.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  bindPendingBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from './brain-capabilities';
import { enterBrain, getBrainScope, switchBrainScope } from './brain-scope';
import type { DerivedViewChannel } from './cc1';
import { createPageRequest } from './create-page-request';
import { sharedDocument } from './data/brain-document-shares.test-helper';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import { subscribeToDocumentsChanged } from './documents-events';
import {
  __resetDocumentListInflightForTests,
  fetchDocumentListShared,
  savedDocumentListing,
} from './documents-fetch';
import { writeOfflineListing } from './offline-listing-store';
import { bindPageAccount, resetPageAccountForTests } from './page-account';
import {
  pageCreateRefusals,
  retryPageCreate,
  subscribePageCreateRefusals,
} from './page-create-refusals';
import { followPagesMadeDuringSetup, withPagesCarriedFromSetup } from './pending-brain-pages';
import { presentPendingBrain } from './pending-brain-presentation';
import {
  markPendingBrainFailed,
  markPendingBrainReady,
  markPendingBrainSynced,
  notePageMadeDuringSetup,
  readPendingBrains,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
} from './pending-brain-record';
import { proactiveCardsStore } from './proactive-cards-store';
import { takeBrainRequestScope } from './public-api-client';

const accountId = 'creator';
const brainId = '11111111-2222-4333-8444-555555555555';
const copies: string[] = [];
const documentId = fixtureId('document', 'untitled.md');
const receipt = { documentPath: 'untitled.md', documentId };

function storedCopyName(documentPath: string, brain: string): string {
  return (
    clientPersistenceDbName({
      accountId,
      storageScope: cloudBrainScope(accountId, brain, location.origin),
      branch: UNKNOWN_BRANCH_SENTINEL,
      serverInstanceId: '',
      documentPath,
    }) ?? expect.unreachable('a Cloud brain names its copies')
  );
}

async function storeCopy(documentPath: string, brain = brainId): Promise<void> {
  const name = storedCopyName(documentPath, brain);
  copies.push(name);
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
}

function settlementWithNothingUnsent() {
  return { triedPages: new Set<string>(), canFinish: () => true };
}

async function listedNames() {
  const { entries } = await fetchDocumentListShared({ fresh: true });
  return entries.map((entry) => (entry.kind === 'document' ? entry.documentPath : entry.kind));
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: parseCloudServer(location.origin) ?? expect.unreachable('the server parses'),
      onSignedIn: () => {},
    }),
  );
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
  switchBrainScope({ brainPath: '/team/roadmap' });
  __resetDocumentListInflightForTests();
  setBrowserBrainId(brainId);
  bindCreator();
  recordAcceptedBrain(accountId, {
    brainId,
    workspaceId: 'workspace',
    workspaceAlias: 'team',
    alias: 'roadmap',
    name: 'Roadmap',
    description: '',
    createdAt: Date.now(),
    audience: 'team',
  });
  presentPendingBrain(brainId);
});

function openInAnotherPage(): void {
  switchBrainScope(getBrainScope());
  __resetDocumentListInflightForTests();
  setBrowserBrainId(brainId);
  bindCreator();
  presentPendingBrain(brainId);
}

function recordCreates(
  answer: () => Response | Promise<Response> = () => Response.json(receipt),
  keys?: unknown[],
  readDocument = () => Response.json(sharedDocument(brainId, documentId, 'untitled')),
): unknown[] {
  const created: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith(`/documents/${documentId}`)) return readDocument();
      if (!url.endsWith('brain:createPage')) return new Response(null, { status: 404 });
      created.push(typeof init?.body === 'string' ? sentFileChange(init.body) : null);
      keys?.push(idempotencyKeyOf(init?.body));
      return answer();
    }),
  );
  return created;
}

function owedPages(): unknown {
  return readPendingBrains(accountId).map((record) => ({
    phase: record.phase,
    pages: 'pages' in record ? record.pages : undefined,
  }));
}

function bindCreator(): void {
  bindPendingBrainPrincipal({
    id: accountId,
    displayName: 'Creator',
    displayEmail: 'creator@example.test',
    display_name: 'Creator',
    display_email: 'creator@example.test',
    source: 'authenticated',
    createdAt: '2026-11-14T00:00:00.000Z',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
}

afterEach(async () => {
  document.head.querySelector(`meta[name="${LAUNCHER_SHELL_META_NAME}"]`)?.remove();
  localStorage.clear();
  presentPendingBrain(null);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  await Promise.all(
    copies.splice(0).map(
      (name) =>
        new Promise<void>((resolve) => {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = () => resolve();
          request.onerror = () => resolve();
        }),
    ),
  );
});

test('a new page is created on this device while the Brain is set up, and the page list shows it', async () => {
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: true,
    path: 'untitled.md',
  });

  expect(await listedNames()).toEqual(['untitled.md']);
});

test('keeps one draft per name', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: false,
    error: { kind: 'http', status: 409, title: 'Something with that name already exists.' },
  });
});

test('creating anything but a page at the top level waits for setup to finish', async () => {
  for (const path of ['notes/plan.md', 'board.excalidraw', 'notes'])
    expect(await createPageRequest({ path })).toEqual({
      ok: false,
      error: { kind: 'http', status: 501, title: 'Available when setup finishes.' },
    });
});

async function expectNamedRefusal(path: string, status: number, title: string) {
  const result = await createPageRequest({ path });
  if (result.ok || result.error.kind !== 'http') throw new Error('expected a named refusal');
  const { noticeTitle, ...error } = result.error;
  expect(error).toEqual({ kind: 'http', status, title });
  expect(renderedMessageText(noticeTitle)).toBe(title);
}

test('names the server refuses to create are refused on this device too, and only kept pages are listed', async () => {
  for (const path of ['__skill__/global/x.md', '.openknowledge/notes.md', '__file__/x.md'])
    expect(await createPageRequest({ path })).toEqual({
      ok: false,
      error: { kind: 'http', status: 400, title: 'That name is reserved. Choose another.' },
    });
  await expectNamedRefusal('aux.md', 400, "aux.md can't be used as a file name.");
  await expectNamedRefusal('../escape.md', 400, "../escape.md can't be used as a file name.");
  for (const path of ['.env.md', 'id_rsa.md'])
    await expectNamedRefusal(
      path,
      400,
      `${path} looks like a credentials file, which a brain doesn't store. Choose another name.`,
    );
  await storeCopy('__system__');
  await storeCopy('.env.md');
  await storeCopy('notes/visited.md');
  await storeCopy('written before reload.md');

  expect(await listedNames()).toEqual(['written before reload.md']);
});

test('a legacy draft remains visible even when the same name cannot be created', async () => {
  await storeCopy('old?.md');
  expect(await listedNames()).toEqual(['old?.md']);
});

test('a name that differs only by letter case from a page on this device is refused', async () => {
  await storeCopy('Plan.md');
  await createPageRequest({ path: 'notes.md' });

  await expectNamedRefusal(
    'Notes.md',
    409,
    'Notes.md clashes with notes.md, whose name differs only by letter case or accents.',
  );
  await expectNamedRefusal(
    'plan.md',
    409,
    'plan.md clashes with Plan.md, whose name differs only by letter case or accents.',
  );
  expect(await listedNames()).toEqual(['Plan.md', 'notes.md']);
});

test('on a browser that cannot list what it keeps, a create makes no page', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  Object.defineProperty(indexedDB, 'databases', { value: undefined, configurable: true });
  try {
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 409, title: 'Failed to create page' },
    });
  } finally {
    Reflect.deleteProperty(indexedDB, 'databases');
    warn.mockRestore();
  }
});

test('a name that differs only in how an accented letter is composed is refused, as the server refuses it', async () => {
  await createPageRequest({ path: '\u0131\u0301.md' });

  await expectNamedRefusal(
    '\u00ed.md',
    409,
    '\u00ed.md clashes with \u0131\u0301.md, whose name differs only by letter case or accents.',
  );
});

test('two creates of one name at once make one page', async () => {
  const results = await Promise.all([
    createPageRequest({ path: 'untitled.md' }),
    createPageRequest({ path: 'untitled.md' }),
  ]);

  expect(results.filter((result) => result.ok)).toEqual([{ ok: true, path: 'untitled.md' }]);
  expect(await listedNames()).toEqual(['untitled.md']);
});

test('a create still running when the brain is reset makes no page, in this Brain or the next, and says so', async () => {
  const creating = createPageRequest({ path: 'untitled.md' });
  switchBrainScope(getBrainScope());
  setBrowserBrainId(brainId);
  bindCreator();
  presentPendingBrain(brainId);

  expect(await creating).toEqual({
    ok: false,
    error: { kind: 'http', status: 409, title: 'Failed to create page' },
  });
  expect(await listedNames()).toEqual([]);
});

test('a create still running when setup finishes is made on the server instead', async () => {
  const asked: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      asked.push(String(input instanceof Request ? input.url : input));
      return Response.json({ documentPath: 'untitled.md' });
    }),
  );
  try {
    const creating = createPageRequest({ path: 'untitled.md' });
    presentPendingBrain(null);

    expect(await creating).toEqual({ ok: true, path: 'untitled.md' });
    expect(asked.filter((url) => url.endsWith('brain:createPage'))).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('when the pages on this device cannot be listed, a create makes no page and the page list fails rather than looking empty', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const databases = vi
    .spyOn(indexedDB, 'databases')
    .mockRejectedValue(new DOMException('The storage is unavailable.', 'UnknownError'));
  try {
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 409, title: 'Failed to create page' },
    });
    await expect(listedNames()).rejects.toThrow('The storage is unavailable.');
  } finally {
    databases.mockRestore();
    warn.mockRestore();
  }
});

test('the file tree shows the same pages at the top level without asking the server, and asks it once setup finishes', async () => {
  await storeCopy('written before reload.md');
  await createPageRequest({ path: 'untitled.md' });
  const connect = vi.fn(async () => undefined);
  const tree = createNamespaceListingSource(connect, () => brainId);
  const request = (path: string) => ({
    path,
    sort: { order: 'default', lexicographic: 'default', reverse: false } as const,
    limit: 50,
    signal: new AbortController().signal,
    messages: { fallbackErrorTitle: 'Could not load files' },
  });

  const top = await tree.listPage(request(''));
  expect(
    top.kind === 'page'
      ? top.page.entries.map((entry) =>
          entry.kind === 'document' ? entry.documentPath : entry.kind,
        )
      : top,
  ).toEqual(['untitled.md', 'written before reload.md']);
  const nested = await tree.listPage(request('notes'));
  expect(nested.kind === 'page' ? nested.page.entries : nested).toEqual([]);
  expect(await tree.readRevisions(['untitled.md'], new AbortController().signal)).toEqual({
    kind: 'unsupported',
  });
  expect(connect).not.toHaveBeenCalled();

  presentPendingBrain(null);
  await tree.listPage(request(''));
  expect(connect).toHaveBeenCalled();
});

test('after a reload, the page list shows the pages kept on this device for this Brain only', async () => {
  await storeCopy('written before reload.md');
  await storeCopy('elsewhere.md', '99999999-8888-4777-8666-555555555555');

  expect(await listedNames()).toEqual(['written before reload.md']);
});

test('the page list saved on this device keeps the pages written during setup that the server has not listed yet', async () => {
  await storeCopy('written before reload.md');
  presentPendingBrain(null);
  markPendingBrainReady(accountId, brainId);
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: parseCloudServer(location.origin) ?? expect.unreachable('the server parses'),
        accountId,
      },
      workspaceId: 'workspace',
      brainId: parseCloudBrainId(brainId) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Roadmap',
  });
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [
      {
        kind: 'document',
        documentPath: 'from the server.md',
        path: 'from the server.md',
        docExt: '.md',
      },
    ],
    truncated: false,
    revision: 'r1',
  });

  const saved = await savedDocumentListing();

  expect(saved?.map((entry) => [entry.documentPath, entry.path])).toEqual([
    ['from the server.md', 'from the server.md'],
    ['written before reload.md', 'written before reload.md'],
  ]);
});

test('when setup finishes, the file tree keeps the pages written during setup until the server lists them', async () => {
  recordAcceptedBrain(accountId, {
    brainId,
    workspaceId: 'workspace',
    workspaceAlias: 'team',
    alias: 'roadmap',
    name: 'Roadmap',
    description: '',
    createdAt: Date.now(),
    audience: 'team',
  });
  await storeCopy('written before reload.md');
  await createPageRequest({ path: 'untitled.md' });
  const serverItems: string[] = [];
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://project.example',
    fetch: async () =>
      Response.json({
        items: serverItems.map((path) => ({
          kind: 'document',
          id: fixtureId('document', path),
          brainId,
          path,
          createdAt: '2026-11-15T00:00:00.000Z',
          updatedAt: '2026-11-15T00:00:00.000Z',
          title: path,
          documentType: 'markdown',
          size: 0,
          historyBytes: 0,
          version: 'e.1',
          executable: false,
        })),
        nextCursor: null,
        folderRevision: '7',
      }),
  });
  const tree = createNamespaceListingSource(
    async () => client,
    () => brainId,
  );
  const listedInTree = async () => {
    const page = await tree.listPage({
      path: '',
      sort: { order: 'default', lexicographic: 'default', reverse: false },
      limit: 50,
      signal: new AbortController().signal,
      messages: { fallbackErrorTitle: 'Could not load files' },
    });
    if (page.kind !== 'page') throw new Error(`expected a page, got ${page.kind}`);
    return {
      names: page.page.entries.map((entry) =>
        entry.kind === 'document' ? entry.documentPath : '',
      ),
      revision: page.page.revision,
    };
  };

  presentPendingBrain(null);
  markPendingBrainReady(accountId, brainId);
  serverItems.push('untitled.md');

  expect(await listedInTree()).toEqual({
    names: ['untitled.md', 'written before reload.md'],
    revision: '7',
  });

  markPendingBrainSynced(accountId, brainId, ['untitled.md']);

  expect(await listedInTree()).toEqual({ names: ['untitled.md'], revision: '7' });
});

test('once the writing has reached the brain, a page made during setup and left empty is created there, and a written one is left to its writing', async () => {
  const counted = vi.spyOn(proactiveCardsStore, 'noteFileCreated');
  await createPageRequest({ path: 'untitled.md' });
  await createPageRequest({ path: 'written.md' });
  copies.push(storedCopyName('written.md', brainId));
  const doc = new Y.Doc();
  doc.getText('source').insert(0, 'Written while the brain was set up\n');
  const persistence = createClientPersistence({
    accountId,
    storageScope: cloudBrainScope(accountId, brainId, location.origin),
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: '',
    documentPath: 'written.md',
    doc,
  });
  await persistence.whenSynced;
  await persistence.flushFullState();
  await persistence.destroy();
  doc.destroy();
  presentPendingBrain(null);
  const created: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith('brain:createPage'))
        created.push(typeof init?.body === 'string' ? sentFileChange(init.body) : null);
      return Response.json({ documentPath: 'untitled.md' });
    }),
  );
  try {
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );

    expect(created).toEqual([{ path: 'untitled.md' }]);
    expect(counted).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    counted.mockRestore();
  }
});

test('a page made during setup and left empty is still listed after the page reloads', async () => {
  await createPageRequest({ path: 'untitled.md' });

  openInAnotherPage();

  expect(await listedNames()).toEqual(['untitled.md']);
});

test('a page made during setup in one tab is created on the server by another tab that finishes setup', async () => {
  await createPageRequest({ path: 'untitled.md' });
  openInAnotherPage();
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const created = recordCreates();
  try {
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );

    expect(created).toEqual([{ path: 'untitled.md' }]);
    expect(readPendingBrains(accountId)).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a page another tab makes while setup is being finished here is created too before setup counts as finished', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const created: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith('brain:createPage')) {
        created.push(typeof init?.body === 'string' ? sentFileChange(init.body) : null);
        if (created.length === 1) notePageMadeDuringSetup(accountId, brainId, 'second.md');
      }
      return Response.json({ documentPath: 'untitled.md' });
    }),
  );
  try {
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );

    expect(created).toEqual([{ path: 'untitled.md' }, { path: 'second.md' }]);
    expect(readPendingBrains(accountId)).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a page still pending after the tab closes reuses its original request when setup resumes', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const keys: unknown[] = [];
  const first = takeBrainRequestScope();
  const created = recordCreates(() => {
    if (keys.length === 1) openInAnotherPage();
    return Response.json(receipt);
  }, keys);
  try {
    await createPagesMadeDuringSetup(accountId, brainId, first, settlementWithNothingUnsent());
    resetPendingBrainsForTests();
    presentPendingBrain(null);
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
    expect(created).toEqual([{ path: 'untitled.md' }, { path: 'untitled.md' }]);
    expect(keys).toEqual([expect.any(String), keys[0]]);
    expect(readPendingBrains(accountId)).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('switching brains before dispatch keeps the setup page sendable after the key expires', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const created = recordCreates();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const write = Storage.prototype.setItem;
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(function (
    this: Storage,
    key,
    value,
  ) {
    write.call(this, key, value);
    switchBrainScope({ brainPath: '/team/other' });
  });
  try {
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
    expect(save).toHaveBeenCalled();
    expect(created).toEqual([]);
    expect(pageCreateRefusals()).toEqual([]);
    resetPendingBrainsForTests();
    switchBrainScope({ brainPath: '/team/roadmap' });
    openInAnotherPage();
    presentPendingBrain(null);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    onTestFinished(() => clock.mockRestore());
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
    expect(created).toEqual([{ path: 'untitled.md' }]);
    expect(readPendingBrains(accountId)).toEqual([]);
  } finally {
    warn.mockRestore();
    save.mockRestore();
    vi.unstubAllGlobals();
  }
});

test.each([
  [403, 504, 'unknown'],
  [504, 403, 'unknown'],
  [429, 429, 'retryable'],
  [503, 503, 'retryable'],
  [403, 403, 'refused'],
] as const)(
  'overlapping setup replies %i and %i leave the write %s',
  async (late, early, outcome) => {
    await createPageRequest({ path: 'untitled.md' });
    markPendingBrainReady(accountId, brainId);
    presentPendingBrain(null);
    const finish = () =>
      createPagesMadeDuringSetup(
        accountId,
        brainId,
        takeBrainRequestScope(),
        settlementWithNothingUnsent(),
      );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const keys: unknown[] = [];
    const delayed = Promise.withResolvers<Response>();
    const sent = Promise.withResolvers<void>();
    try {
      recordCreates(() => {
        sent.resolve();
        return delayed.promise;
      }, keys);
      const first = finish();
      await sent.promise;
      recordCreates(() => Response.json({ committed: false }, { status: early }), keys);
      await finish();
      delayed.resolve(Response.json({ committed: false }, { status: late }));
      await first;
      expect(keys).toEqual([expect.any(String), keys[0]]);
      resetPendingBrainsForTests();
      openInAnotherPage();
      presentPendingBrain(null);
      if (outcome !== 'unknown') {
        const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
        onTestFinished(() => now.mockRestore());
      }
      recordCreates(() => Response.json(receipt), keys);
      await finish();
      expect(keys).toEqual([expect.any(String), keys[0], expect.any(String)]);
      if (outcome === 'refused') expect(keys[2]).not.toBe(keys[0]);
      else expect(keys[2]).toBe(keys[0]);
      expect(readPendingBrains(accountId)).toEqual([]);
    } finally {
      delayed.resolve(Response.json({}, { status: late }));
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);

test('a second setup pass sends nothing when storage cannot record it alongside the first', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const finish = () =>
    createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const delayed = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  const keys: unknown[] = [];
  try {
    recordCreates(() => {
      sent.resolve();
      return delayed.promise;
    }, keys);
    const first = finish();
    await sent.promise;
    const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage is full', 'QuotaExceededError');
    });
    const second = recordCreates(() => Response.json(receipt), keys);
    try {
      await finish();
      expect(save).toHaveBeenCalled();
    } finally {
      save.mockRestore();
    }
    delayed.resolve(Response.json({}, { status: 504 }));
    await first;
    expect(second).toEqual([]);
    expect(owedPages()).toEqual([{ phase: 'ready', pages: ['untitled.md'] }]);
    expect(await retryPageCreate('untitled.md')).toBe(true);
    expect(keys).toEqual([expect.any(String), keys[0]]);
    expect(readPendingBrains(accountId)).toEqual([]);
  } finally {
    delayed.resolve(Response.json({}, { status: 504 }));
    warn.mockRestore();
    vi.unstubAllGlobals();
  }
});

test.each([408, 502, 504])(
  'after a %s the receipt must match a live document before the pending page is cleared',
  async (status) => {
    await createPageRequest({ path: 'untitled.md' });
    markPendingBrainReady(accountId, brainId);
    presentPendingBrain(null);
    const keys: unknown[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      recordCreates(() => Response.json({}, { status }), keys);
      await createPagesMadeDuringSetup(
        accountId,
        brainId,
        takeBrainRequestScope(),
        settlementWithNothingUnsent(),
      );
      const read = vi
        .fn<() => Response>()
        .mockReturnValueOnce(
          Response.json(
            {
              code: 'NOT_FOUND',
              message: 'Missing',
              data: { resource: 'document' },
            },
            { status: 404 },
          ),
        )
        .mockReturnValueOnce(Response.json(sharedDocument(brainId, documentId, 'renamed')));
      recordCreates(() => Response.json(receipt), keys, read);
      expect(await retryPageCreate('untitled.md')).toBe(false);
      expect(keys).toEqual([expect.any(String), keys[0]]);
      expect(read).toHaveBeenCalledTimes(1);
      expect(owedPages()).toEqual([{ phase: 'ready', pages: ['untitled.md'] }]);
      if (status === 502) {
        resetPendingBrainsForTests();
        openInAnotherPage();
        presentPendingBrain(null);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
        onTestFinished(() => clock.mockRestore());
        await createPagesMadeDuringSetup(
          accountId,
          brainId,
          takeBrainRequestScope(),
          settlementWithNothingUnsent(),
        );
      } else {
        await retryPageCreate('untitled.md');
      }
      expect(read).toHaveBeenCalledTimes(2);
      expect(keys).toHaveLength(2);
      expect(readPendingBrains(accountId)).toEqual([]);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);

test('a setup page stays pending until its key can be saved and the server confirms it', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const failedSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage is full', 'QuotaExceededError');
  });
  const keys: unknown[] = [];
  const created = recordCreates(() => Response.json({}), keys);
  try {
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
    expect(created).toEqual([]);
    expect(owedPages()).toEqual([{ phase: 'ready', pages: ['untitled.md'] }]);
    failedSave.mockRestore();
    expect(await retryPageCreate('untitled.md')).toBe(false);
    expect(created).toEqual([{ path: 'untitled.md' }]);
    expect(owedPages()).toEqual([{ phase: 'ready', pages: ['untitled.md'] }]);
    resetPendingBrainsForTests();
    openInAnotherPage();
    presentPendingBrain(null);
    recordCreates(() => Response.json(receipt), keys);
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
    expect(keys).toEqual([expect.any(String), keys[0]]);
    expect(readPendingBrains(accountId)).toEqual([]);
  } finally {
    failedSave.mockRestore();
    warn.mockRestore();
    vi.unstubAllGlobals();
  }
});

test.each(['refused', 'expired'])(
  'when a setup page request is %s, only a confirmed refusal permits a new create',
  async (reason) => {
    await createPageRequest({ path: 'untitled.md' });
    markPendingBrainReady(accountId, brainId);
    presentPendingBrain(null);
    const keys: unknown[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let lookups = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('brain:createPage')) {
        keys.push(idempotencyKeyOf(init?.body));
        if (keys.length > 1) return Response.json({ documentPath: 'untitled.md' });
        if (reason === 'refused')
          return Response.json(
            { type: 'urn:openknowledge:error:document-already-exists', title: 'Already exists' },
            { status: 409 },
          );
        return Response.json({});
      }
      if (url.includes('/documents/lookup')) lookups++;
      return Response.json(
        { code: 'NOT_FOUND', message: 'Missing', data: { resource: 'document' } },
        { status: 404 },
      );
    });
    const now = vi.spyOn(Date, 'now');
    try {
      await createPagesMadeDuringSetup(
        accountId,
        brainId,
        takeBrainRequestScope(),
        settlementWithNothingUnsent(),
      );
      if (reason === 'expired') {
        now.mockReturnValue(Date.now() + 600_000);
        expect(await retryPageCreate('untitled.md')).toBe(false);
        expect(keys).toEqual([expect.any(String)]);
        expect(owedPages()).toEqual([{ phase: 'ready', pages: ['untitled.md'] }]);
      } else {
        expect(await retryPageCreate('untitled.md')).toBe(true);
        expect(keys).toEqual([expect.any(String), expect.any(String)]);
        expect(keys[0]).not.toBe(keys[1]);
        expect(readPendingBrains(accountId)).toEqual([]);
      }
      expect(lookups).toBe(1);
    } finally {
      now.mockRestore();
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);

test.each([503, 429])(
  'a %s as setup finishes keeps the page and its key for a retry after reload',
  async (status) => {
    await createPageRequest({ path: 'untitled.md' });
    markPendingBrainReady(accountId, brainId);
    presentPendingBrain(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const keys: unknown[] = [];
      const refused = recordCreates(
        () => Response.json({ title: 'Unavailable' }, { status }),
        keys,
      );
      await createPagesMadeDuringSetup(
        accountId,
        brainId,
        takeBrainRequestScope(),
        settlementWithNothingUnsent(),
      );

      expect(refused).toEqual([{ path: 'untitled.md' }]);
      expect(owedPages()).toEqual([{ phase: 'ready', pages: ['untitled.md'] }]);
      expect(warn).toHaveBeenCalledWith(
        '[pending-brain] a page made during setup was not created on the server',
        expect.objectContaining({ brainId, path: 'untitled.md' }),
      );
      expect(pageCreateRefusals()).toEqual([
        { documentPath: 'untitled.md', detail: null, attempt: 'refused', keptIn: 'device' },
      ]);
      resetPendingBrainsForTests();
      openInAnotherPage();
      presentPendingBrain(null);
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
      onTestFinished(() => now.mockRestore());
      recordCreates(() => Response.json(receipt), keys);
      await createPagesMadeDuringSetup(
        accountId,
        brainId,
        takeBrainRequestScope(),
        settlementWithNothingUnsent(),
      );
      expect(keys).toEqual([expect.any(String), keys[0]]);
      expect(readPendingBrains(accountId)).toEqual([]);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);

function SetupSyncIndicator() {
  const refusals = useSyncExternalStore(subscribePageCreateRefusals, pageCreateRefusals);
  return createElement(SyncStatusIndicator, {
    brain: 'cloud',
    issues: refusals.map((refusal) => ({ ...refusal, kind: 'create-failed' as const })),
  });
}

test('retrying a refused page made during setup sends one create while the same notice shows progress', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const answer = Promise.withResolvers<Response>();
  onTestFinished(() => answer.resolve(Response.json({ documentPath: 'untitled.md' })));
  try {
    const keys: unknown[] = [];
    const refused = recordCreates(
      () => Response.json({ title: 'Unavailable' }, { status: 503 }),
      keys,
    );
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
    expect(refused).toEqual([{ path: 'untitled.md' }]);
    expect(pageCreateRefusals()).toEqual([
      { documentPath: 'untitled.md', detail: null, attempt: 'refused', keptIn: 'device' },
    ]);

    const created = recordCreates(() => answer.promise, keys);
    const host = renderWithI18n(
      createElement(Fragment, null, createElement(BaseToaster), createElement(SetupSyncIndicator)),
    );
    onTestFinished(() => host.unmount());
    const title = "Couldn't create untitled";
    const detail = 'It exists only on this device so far.';
    const tray = page.getByRole('region', { name: 'Notifications', exact: true });
    const notice = tray.getByRole('dialog', { name: title, exact: true });
    await expect.element(notice.getByText(detail)).toBeVisible();
    const card = notice.element();
    await page.getByRole('button', { name: title, exact: true }).click();
    const issue = page.getByRole('region', { name: title, exact: true });
    await expect.element(issue.getByText(detail)).toBeVisible();
    await expect.element(issue.getByRole('button', { name: 'Try again' })).toBeEnabled();

    await notice.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => created).toEqual([{ path: 'untitled.md' }]);
    expect(card).toHaveAccessibleName(title);
    const busy = notice.getByRole('button', { name: 'Trying again', exact: true });
    await expect.element(busy).toBeDisabled();
    expect(notice.element()).toBe(card);
    await expect.element(issue.getByRole('button', { name: 'Trying again' })).toBeDisabled();
    await expect.element(busy).toHaveFocus();
    await userEvent.keyboard('{Enter}{Space}');

    answer.resolve(Response.json({ title: 'Unavailable' }, { status: 503 }));
    const stillRefused = tray.getByRole('dialog', { name: "Still couldn't create untitled" });
    await expect.element(stillRefused.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(created).toEqual([{ path: 'untitled.md' }]);
    const finalAnswer = Promise.withResolvers<Response>();
    onTestFinished(() => finalAnswer.resolve(Response.json({ documentPath: 'untitled.md' })));
    const finalCreates = recordCreates(() => finalAnswer.promise, keys);
    await stillRefused.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => finalCreates).toEqual([{ path: 'untitled.md' }]);
    expect(card).toHaveAccessibleName("Still couldn't create untitled");
    await expect.element(stillRefused.getByRole('button', { name: 'Trying again' })).toBeDisabled();
    finalAnswer.resolve(Response.json({ documentPath: 'untitled.md' }));
    await expect.element(stillRefused).not.toBeInTheDocument();
    expect(keys).toEqual([expect.any(String), keys[0], keys[0]]);
    expect(pageCreateRefusals()).toEqual([]);
  } finally {
    warn.mockRestore();
    vi.unstubAllGlobals();
  }
});

test('a tab that still shows setup does not take its own refusal of a page made during setup for the server having it', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  const created = recordCreates();
  try {
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );

    expect(created).toEqual([]);
    expect(owedPages()).toEqual([{ phase: 'ready', pages: ['untitled.md'] }]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a tab shown as setting up again while the pages made during setup are being read sends none of them, and they stay owed', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const created = recordCreates();
  try {
    const finishing = createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
    presentPendingBrain(brainId);
    await finishing;

    expect(created).toEqual([]);
    expect(owedPages()).toEqual([{ phase: 'ready', pages: ['untitled.md'] }]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('after the first local read fails, Try again sends only the selected setup page', async () => {
  await createPageRequest({ path: 'untitled.md' });
  await createPageRequest({ path: 'another.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const databases = vi
    .spyOn(indexedDB, 'databases')
    .mockRejectedValueOnce(new DOMException('Storage unavailable', 'UnknownError'));
  const created = recordCreates();
  try {
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
    expect(created).toEqual([]);
    expect(pageCreateRefusals().map(({ documentPath }) => documentPath)).toEqual([
      'untitled.md',
      'another.md',
    ]);
    expect(await retryPageCreate('untitled.md')).toBe(true);
    expect(created).toEqual([{ path: 'untitled.md' }]);
    expect(owedPages()).toEqual([{ phase: 'ready', pages: ['another.md'] }]);
  } finally {
    databases.mockRestore();
    warn.mockRestore();
    vi.unstubAllGlobals();
  }
});

test('a retry after a failed local read does not announce an existing page as newly created', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const databases = vi
    .spyOn(indexedDB, 'databases')
    .mockRejectedValueOnce(new DOMException('Storage unavailable', 'UnknownError'));
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('brain:createPage'))
      return Response.json(
        { type: 'urn:openknowledge:error:document-already-exists', title: 'Already exists' },
        { status: 409 },
      );
    if (url.includes('/documents/lookup'))
      return Response.json(sharedDocument(brainId, documentId, 'untitled'));
    return new Response(null, { status: 404 });
  });
  try {
    await createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
    expect(pageCreateRefusals()).toHaveLength(1);
    expect(await retryPageCreate('untitled.md')).toBe(false);
    expect(readPendingBrains(accountId)).toEqual([]);
    expect(pageCreateRefusals()).toEqual([]);
  } finally {
    databases.mockRestore();
    warn.mockRestore();
    vi.unstubAllGlobals();
  }
});

test('a failed local read ends this setup pass without discarding the pending page or its key', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const finishSetup = () =>
    createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const keys: unknown[] = [];
  try {
    recordCreates(() => Response.json({}, { status: 504 }), keys);
    await finishSetup();
    const created = recordCreates(() => Response.json(receipt), keys);
    const databases = vi
      .spyOn(indexedDB, 'databases')
      .mockRejectedValueOnce(new DOMException('The storage is unavailable.', 'UnknownError'));
    onTestFinished(() => databases.mockRestore());
    expect(await finishSetup()).toBe(true);
    expect(created).toEqual([]);
    expect(owedPages()).toEqual([{ phase: 'ready', pages: ['untitled.md'] }]);

    const refused = pageCreateRefusals();
    expect(refused).toMatchObject([{ documentPath: 'untitled.md', attempt: 'refused' }]);
    databases.mockRejectedValueOnce(new DOMException('Still unavailable', 'UnknownError'));
    expect(await retryPageCreate('untitled.md')).toBe(false);
    expect(created).toEqual([]);
    expect(await retryPageCreate('untitled.md')).toBe(true);
    expect(keys).toEqual([expect.any(String), keys[0]]);
    expect(readPendingBrains(accountId)).toEqual([]);
    expect(pageCreateRefusals()).toEqual([]);
  } finally {
    warn.mockRestore();
    vi.unstubAllGlobals();
  }
});

test('showing another brain while the pages made during setup are being created sends none of them, and they stay owed', async () => {
  await createPageRequest({ path: 'untitled.md' });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
  const created = recordCreates();
  try {
    const finishing = createPagesMadeDuringSetup(
      accountId,
      brainId,
      takeBrainRequestScope(),
      settlementWithNothingUnsent(),
    );
    switchBrainScope({ brainPath: '/team/other' });
    await finishing;

    expect(created).toEqual([]);
    expect(owedPages()).toEqual([{ phase: 'ready', pages: ['untitled.md'] }]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a page is not made once setup has failed in another tab and dropped the pending record', async () => {
  markPendingBrainFailed(accountId, brainId, 'setup-failed');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());

  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: false,
    error: { kind: 'http', status: 409, title: 'Failed to create page' },
  });
  expect(await listedNames()).toEqual([]);
});

test('a page another tab makes during setup is listed in this tab without a reload', async () => {
  bindPageAccount(accountId);
  onTestFinished(() => resetPageAccountForTests());
  const frame = document.createElement('iframe');
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const anotherTab = frame.contentWindow ?? expect.unreachable('the other tab opens');
  const key =
    Object.keys(localStorage).find((name) =>
      name.endsWith(`:${ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.pendingBrains}`),
    ) ?? expect.unreachable('the pending record is stored');
  const changed: DerivedViewChannel[][] = [];
  onTestFinished(subscribeToDocumentsChanged((channels) => changed.push(channels)));
  onTestFinished(followPagesMadeDuringSetup());
  const records: readonly Record<string, unknown>[] = JSON.parse(localStorage.getItem(key) ?? '[]');

  anotherTab.localStorage.setItem(
    key,
    JSON.stringify(records.map((record) => ({ ...record, pages: ['from another tab.md'] }))),
  );

  await vi.waitFor(() => expect(changed).toContainEqual(['files']));
  expect(await listedNames()).toEqual(['from another tab.md']);
});

test('a tab that starts following the pages made during setup before its account is bound refreshes its list when another tab removes the last one', async () => {
  await createPageRequest({ path: 'untitled.md' });
  bindPageAccount(accountId);
  onTestFinished(() => resetPageAccountForTests());
  const frame = document.createElement('iframe');
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const anotherTab = frame.contentWindow ?? expect.unreachable('the other tab opens');
  const key =
    Object.keys(localStorage).find((name) =>
      name.endsWith(`:${ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.pendingBrains}`),
    ) ?? expect.unreachable('the pending record is stored');
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
  onTestFinished(followPagesMadeDuringSetup());
  bindCreator();
  expect(await listedNames()).toEqual(['untitled.md']);
  const changed: DerivedViewChannel[][] = [];
  onTestFinished(subscribeToDocumentsChanged((channels) => changed.push(channels)));
  const records: readonly Record<string, unknown>[] = JSON.parse(localStorage.getItem(key) ?? '[]');

  anotherTab.localStorage.setItem(
    key,
    JSON.stringify(records.map((record) => ({ ...record, pages: [] }))),
  );

  await vi.waitFor(() => expect(changed).toContainEqual(['files']));
  expect(await listedNames()).toEqual([]);
});

test('pages carried from setup sit beside nested pages the server lists, and a page the server lists under another letter case is not carried twice', () => {
  const page = (documentPath: string) => ({ kind: 'document', documentPath });
  const listed = [page('notes/Café résumé.md'), page('Untitled.md')];

  expect(
    withPagesCarriedFromSetup(
      listed,
      [page('untitled.md'), page('written.md')],
      (entry) => entry.documentPath,
    ),
  ).toEqual([page('notes/Café résumé.md'), page('Untitled.md'), page('written.md')]);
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
      return request.scope === undefined
        ? callBrainFilesByFetch(operation, request)
        : sendWithinScope(request.scope, request.signal, (signal) =>
            callBrainFilesByFetch(operation, { ...request, signal }),
          );
    },
  };
});
