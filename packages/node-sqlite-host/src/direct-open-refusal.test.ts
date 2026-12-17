import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCAL_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { SESSION_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { DocumentAdmissionRefusedError } from '../../server/src/document-admission.ts';
import { newestVersion } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { deleteItemThroughV1, moveItemThroughV1 } from './versioned-file-actions.test-helper';

type Collaboration = LocalFolderHost['runtime']['hocuspocus'];
type Extension = Collaboration['configuration']['extensions'][number];

const RESTORED = 'The paragraph only the saved version holds.';
const cleanups: Array<() => Promise<unknown> | unknown> = [];
const releases: Array<() => void> = [];

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'a direct-open refusal rig failed');
});

async function startHost(files: Readonly<Record<string, string>>): Promise<LocalFolderHost> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-direct-open-refusal-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    port: 0,
  });
  cleanups.push(() => host.close());
  return host;
}

function addExtension(host: LocalFolderHost, extension: Extension): void {
  const extensions = host.runtime.hocuspocus.configuration.extensions;
  extensions.push(extension);
  cleanups.push(() => {
    const index = extensions.indexOf(extension);
    if (index !== -1) extensions.splice(index, 1);
  });
}

function holdFirstLoad(host: LocalFolderHost, documentPath: string) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let loads = 0;
  addExtension(host, {
    async onLoadDocument({ documentName }) {
      if (documentName !== documentPath) return;
      loads += 1;
      if (loads > 1) return;
      reached.resolve();
      await release.promise;
    },
  });
  releases.push(() => release.resolve());
  return {
    reached: reached.promise,
    release: () => release.resolve(),
    loads: () => loads,
  };
}

function countUnloads(host: LocalFolderHost, documentPath: string): () => number {
  let unloads = 0;
  addExtension(host, {
    async afterUnloadDocument({ documentName }) {
      if (documentName === documentPath) unloads += 1;
    },
  });
  return () => unloads;
}

function nthCall<Args extends readonly unknown[]>(matches: (...args: Args) => boolean, n: number) {
  const reached = Promise.withResolvers<void>();
  let calls = 0;
  return {
    reached: reached.promise,
    record(...args: Args) {
      if (matches(...args) && ++calls === n) reached.resolve();
    },
  };
}

function observeDocumentLoads(host: LocalFolderHost, documentPath: string, n: number) {
  const { hocuspocus } = host.runtime;
  const createDocument = hocuspocus.createDocument;
  const call = nthCall((name: string) => name === documentPath, n);
  hocuspocus.createDocument = function (this: Collaboration, ...args) {
    call.record(args[0]);
    return createDocument.apply(this, args);
  };
  cleanups.push(() => {
    hocuspocus.createDocument = createDocument;
  });
  return call.reached;
}

function observeSessionRequests(host: LocalFolderHost, agentId: string, n: number) {
  const { sessionManager } = host.runtime.application;
  const getSession = sessionManager.getSession;
  const call = nthCall((_documentPath: string, requested?: string) => requested === agentId, n);
  sessionManager.getSession = function (this: typeof sessionManager, ...args) {
    call.record(args[0], args[1]);
    return getSession.apply(this, args);
  };
  cleanups.push(() => {
    sessionManager.getSession = getSession;
  });
  return call.reached;
}

function ownedResponse(request: Promise<Response>) {
  const answered = request.then(async (response) => ({
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    body: (await response.json()) as Record<string, unknown>,
  }));
  cleanups.push(() => answered.catch(() => undefined));
  return answered;
}

function createPage(host: LocalFolderHost, body: { path: string }) {
  return ownedResponse(
    fetch(`${host.url}/v1/brains/local/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ ...body, content: '' }),
    }),
  );
}

function restore(host: LocalFolderHost, documentId: string, version: string) {
  return ownedResponse(
    fetch(
      `${host.url}/v1/brains/local/documents/${documentId}/versions/${encodeURIComponent(version)}/restore`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: '{}',
      },
    ),
  );
}

function notesId(host: LocalFolderHost): string {
  const id = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('notes.md'));
  if (id === undefined) throw new Error('notes has no ID');
  return id;
}

function nameSettles(
  host: LocalFolderHost,
  name: DocumentPath,
  settled: (id: string | undefined) => boolean,
): Promise<string | undefined> {
  const registry = host.localBrain.storage.docRegistry;
  const witnessed = Promise.withResolvers<string | undefined>();
  const check = () => {
    const id = registry.idForPath(name);
    if (settled(id)) witnessed.resolve(id);
  };
  const unsubscribe = registry.onChange(check);
  cleanups.push(unsubscribe);
  check();
  return witnessed.promise.finally(unsubscribe);
}

async function openDirectly(host: LocalFolderHost, documentPath: string) {
  const connection = await host.runtime.hocuspocus.openDirectConnection(documentPath);
  cleanups.push(() => connection.disconnect());
  return connection;
}

function agentWrite(host: LocalFolderHost, agentId: string, markdown: string) {
  return host.runtime.application.editDocument({
    kind: 'agent-write-md',
    documentPath: 'notes.md',
    body: { documentPath: 'notes.md', markdown, position: 'append' },
    agent: {
      rawAgentId: agentId,
      suppliedWriterId: undefined,
      displayName: 'Direct open refusal test',
      clientName: undefined,
      clientVersion: undefined,
      label: undefined,
      colorSeed: undefined,
    },
    actor: `agent-${agentId}`,
    summary: { kind: 'value', value: 'Probe write' },
    attribution: {
      actor: `agent-${agentId}`,
      session: `direct-open-refusal-${agentId}`,
      summary: 'Probe write',
    },
  });
}

async function writeByIdOrCreate(
  host: LocalFolderHost,
  agentId: string,
  documentPath: string,
  content: string,
): Promise<Response> {
  const brain = `${host.url}/v1/brains/local`;
  const headers = { 'content-type': 'application/json', [SESSION_ID_HEADER]: agentId };
  const lookup = await fetch(
    `${brain}/documents/lookup?${new URLSearchParams({ path: documentPath })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  let id: string;
  if (lookup.status === 404) {
    const created = await fetch(`${brain}/documents`, {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', ...headers },
      body: JSON.stringify({ path: documentPath, content: '' }),
    });
    if (created.status !== 201) return created;
    id = ((await created.json()) as { document: { id: string } }).document.id;
  } else {
    expect(lookup.status, await lookup.clone().text()).toBe(200);
    id = ((await lookup.json()) as { id: string }).id;
  }
  return fetch(`${brain}/documents/${encodeURIComponent(id)}/content/write`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', ...headers },
    body: JSON.stringify({ content, mode: 'replace' }),
  });
}

function writeOverV1(
  host: LocalFolderHost,
  agentId: string,
  documentPath: string,
  content: string,
) {
  const answered = writeByIdOrCreate(host, agentId, documentPath, content).then(
    async (response) => ({
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      body: (await response.json()) as {
        readonly code?: string;
        readonly message?: string;
        readonly data?: Record<string, unknown>;
      },
    }),
  );
  cleanups.push(() => answered.catch(() => undefined));
  return answered;
}

async function settledSource(host: LocalFolderHost, documentPath: DocumentPath) {
  const persistence = host.localBrain.storage.collaborationPersistence;
  await persistence.drain?.(5_000, { stop: false });
  const head = await persistence.readStoredHead(documentPath);
  return head.ok ? head.content : undefined;
}

async function endInStore(host: LocalFolderHost, documentPath: DocumentPath) {
  const docId = host.localBrain.storage.docRegistry.idForPath(documentPath);
  if (docId === undefined) throw new Error(`${documentPath} is not registered`);
  await host.localBrain.storage.transactCanonical((tx) => {
    const deletedAt = Date.now();
    tx.query('UPDATE docs SET deleted_at = ?, restorable_until = ? WHERE doc_id = ?', [
      deletedAt,
      deletedAt + LOCAL_TRASH_LIFETIME_MS,
      docId,
    ]);
  });
}

function refuseNextLoadAdmission(host: LocalFolderHost, documentPath: DocumentPath) {
  const { admission } = host.runtime;
  const admit = admission.admit;
  const keys = new Set(admission.keysForName(documentPath));
  let refusals = 0;
  admission.admit = function (this: typeof admission, requested, purpose) {
    const targets = [...requested];
    if (refusals === 0 && purpose === 'load' && targets.some((key) => keys.has(key))) {
      refusals += 1;
      return Promise.reject(new DocumentAdmissionRefusedError('busy'));
    }
    return admit.call(this, targets, purpose);
  };
  cleanups.push(() => {
    admission.admit = admit;
  });
  return () => refusals;
}

function refuseInsideFirstLoad(host: LocalFolderHost, documentPath: string, refusal: () => Error) {
  let thrown = 0;
  addExtension(host, {
    async onLoadDocument({ documentName }) {
      if (documentName !== documentPath || thrown > 0) return;
      thrown += 1;
      throw refusal();
    },
  });
  return () => thrown;
}

const settling = {
  status: 429,
  retryAfter: '1',
  body: expect.objectContaining({
    code: 'BRAIN_BUSY',
    message: expect.stringContaining('settling an earlier change'),
  }),
};

function outcomeOf(pending: Promise<unknown>): Promise<unknown> {
  const outcome = pending.then(
    () => 'written',
    (error: unknown) => error,
  );
  cleanups.push(() => outcome);
  return outcome;
}

const closing = {
  status: 429,
  retryAfter: '1',
  body: expect.objectContaining({
    code: 'BRAIN_BUSY',
    message: expect.stringContaining('being renamed or deleted'),
  }),
};

test('a restore whose transient load outlives the deletion of its page is refused as closing and leaves nothing loaded', async () => {
  const host = await startHost({ 'notes.md': `# Notes\n\n${RESTORED}\n` });
  const { hocuspocus } = host.runtime;
  const registry = host.localBrain.storage.docRegistry;
  const version = await newestVersion(host, 'notes.md');
  const documentId = notesId(host);
  expect(hocuspocus.documents.has('notes.md')).toBe(false);
  const load = holdFirstLoad(host, 'notes.md');
  const unloads = countUnloads(host, 'notes.md');

  const rolling = restore(host, documentId, version);
  await load.reached;
  expect(
    await ownedResponse(deleteItemThroughV1(host.url, { kind: 'file', path: 'notes.md' })),
  ).toMatchObject({
    status: 200,
  });
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toBeUndefined();
  load.release();

  expect(await rolling).toEqual(closing);
  expect(hocuspocus.documents.has('notes.md')).toBe(false);
  expect(hocuspocus.loadingDocuments.has('notes.md')).toBe(false);
  expect(hocuspocus.unloadingDocuments.has('notes.md')).toBe(false);
  expect(unloads()).toBe(1);
  expect(load.loads()).toBe(1);
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toBeUndefined();
});

test('a restore whose transient load outlives its page being deleted and recreated is refused as closing and never reaches the new page', async () => {
  const host = await startHost({ 'notes.md': `# Notes\n\n${RESTORED}\n` });
  const { hocuspocus } = host.runtime;
  const registry = host.localBrain.storage.docRegistry;
  const deleted = registry.idForPath(storedDocumentPath('notes.md'));
  const version = await newestVersion(host, 'notes.md');
  const documentId = notesId(host);
  const load = holdFirstLoad(host, 'notes.md');
  const unloads = countUnloads(host, 'notes.md');

  const rolling = restore(host, documentId, version);
  await load.reached;
  expect(
    await ownedResponse(deleteItemThroughV1(host.url, { kind: 'file', path: 'notes.md' })),
  ).toMatchObject({
    status: 200,
  });
  const recreated = nameSettles(
    host,
    storedDocumentPath('notes.md'),
    (id) => id !== undefined && id !== deleted,
  );
  expect((await createPage(host, { path: 'notes.md' })).status).toBeLessThan(300);
  const replacement = await recreated;
  load.release();

  expect(await rolling).toEqual(closing);
  expect(hocuspocus.documents.has('notes.md')).toBe(false);
  expect(unloads()).toBe(1);
  const reader = await openDirectly(host, 'notes.md');
  expect(load.loads()).toBe(2);
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toBe(replacement);
  expect(reader.document?.getText('source').toString()).not.toContain(RESTORED);
});

test('agent writes joined on a load that outlives the deletion of their page are all refused as closing, with one unload and no session', async () => {
  const host = await startHost({ 'notes.md': '# Notes\n' });
  const { hocuspocus } = host.runtime;
  const { sessionManager } = host.runtime.application;
  const registry = host.localBrain.storage.docRegistry;
  const load = holdFirstLoad(host, 'notes.md');
  const unloads = countUnloads(host, 'notes.md');
  const firstAgentJoined = observeSessionRequests(host, 'agent-first', 2);
  const secondAgentJoined = observeDocumentLoads(host, 'notes.md', 2);

  const first = outcomeOf(agentWrite(host, 'first', 'From the first write.\n'));
  await load.reached;
  const repeated = outcomeOf(agentWrite(host, 'first', 'From the repeated write.\n'));
  await firstAgentJoined;
  const second = outcomeOf(agentWrite(host, 'second', 'From the second agent.\n'));
  await secondAgentJoined;
  expect(
    await ownedResponse(deleteItemThroughV1(host.url, { kind: 'file', path: 'notes.md' })),
  ).toMatchObject({
    status: 200,
  });
  load.release();

  const [firstRefusal, repeatedRefusal, secondRefusal] = await Promise.all([
    first,
    repeated,
    second,
  ]);
  expect(firstRefusal).toMatchObject({ name: 'DocumentClosingError', documentPath: 'notes.md' });
  expect(repeatedRefusal).toBe(firstRefusal);
  expect(secondRefusal).toMatchObject({ name: 'DocumentClosingError', documentPath: 'notes.md' });
  expect(secondRefusal).not.toBe(firstRefusal);
  expect(unloads()).toBe(1);
  expect(load.loads()).toBe(1);
  expect(sessionManager.hasSession('notes.md', 'agent-first')).toBe(false);
  expect(sessionManager.hasSession('notes.md', 'agent-second')).toBe(false);
  expect(hocuspocus.documents.has('notes.md')).toBe(false);
  expect(hocuspocus.loadingDocuments.has('notes.md')).toBe(false);
  expect(hocuspocus.unloadingDocuments.has('notes.md')).toBe(false);
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toBeUndefined();
});

test('a restore of a page nobody has open restores it through a transient direct open', async () => {
  const host = await startHost({ 'notes.md': `# Notes\n\n${RESTORED}\n` });
  const { hocuspocus } = host.runtime;
  const version = await newestVersion(host, 'notes.md');
  const documentId = notesId(host);
  await agentWrite(host, 'editor', 'A later paragraph.\n');
  await host.runtime.application.sessionManager.closeAllForDoc('notes.md');
  expect(hocuspocus.documents.has('notes.md')).toBe(false);

  expect(await restore(host, documentId, version)).toMatchObject({
    status: 200,
  });

  const reader = await openDirectly(host, 'notes.md');
  expect(reader.document?.getText('source').toString()).toContain(RESTORED);
  expect(reader.document?.getText('source').toString()).not.toContain('A later paragraph.');
});

test('an agent write to a page nobody has open opens a session on its current lifetime and lands', async () => {
  const host = await startHost({ 'notes.md': '# Notes\n' });
  const { hocuspocus } = host.runtime;
  expect(hocuspocus.documents.has('notes.md')).toBe(false);

  await agentWrite(host, 'writer', 'Written by an agent.\n');

  expect(host.runtime.application.sessionManager.hasSession('notes.md', 'agent-writer')).toBe(true);
  expect(hocuspocus.documents.get('notes.md')?.getText('source').toString()).toContain(
    'Written by an agent.',
  );
});

test('writes and a restore on a page whose lifetime ended in the store before the registry caught up are refused before writing on every transport', async () => {
  const host = await startHost({ 'notes.md': `# Notes\n\n${RESTORED}\n` });
  const version = await newestVersion(host, 'notes.md');
  const documentId = notesId(host);
  expect((await writeOverV1(host, 'writer', 'notes.md', 'The live words.\n')).status).toBe(200);
  const live = await settledSource(host, storedDocumentPath('notes.md'));
  await endInStore(host, storedDocumentPath('notes.md'));

  const legacy = await outcomeOf(
    agentWrite(host, 'writer', 'Never written over the legacy handler.\n'),
  );
  const v1 = await writeOverV1(host, 'writer', 'notes.md', 'Never written over V1.\n');
  const rolledBack = await restore(host, documentId, version);

  expect(legacy).toEqual(
    expect.objectContaining({ name: 'DocumentClosingError', documentPath: 'notes.md' }),
  );
  expect(v1, JSON.stringify(v1.body)).toMatchObject({
    status: 429,
    retryAfter: '1',
    body: {
      code: 'BRAIN_BUSY',
      message: expect.stringContaining('being renamed or deleted'),
    },
  });
  expect(rolledBack).toEqual(closing);
  expect(host.runtime.hocuspocus.documents.get('notes.md')?.getText('source').toString()).toBe(
    live,
  );
  expect(live).toContain('The live words.');
});

test('a write whose fresh load is refused admission before its loader runs answers settling without a commit claim, loads nothing, and lands on retry', async () => {
  const host = await startHost({ 'notes.md': '# Notes\n' });
  const { hocuspocus } = host.runtime;
  const refusals = refuseNextLoadAdmission(host, storedDocumentPath('notes.md'));

  const refused = await writeOverV1(host, 'writer', 'notes.md', 'Written after the refusal.\n');

  expect(refusals()).toBe(1);
  expect(refused, JSON.stringify(refused.body)).toMatchObject(settling);
  expect(refused.body.data ?? {}).not.toHaveProperty('committed');
  expect(hocuspocus.documents.has('notes.md')).toBe(false);
  expect(hocuspocus.loadingDocuments.has('notes.md')).toBe(false);
  expect(await settledSource(host, storedDocumentPath('notes.md'))).toBe('# Notes\n');

  const retried = await writeOverV1(host, 'writer', 'notes.md', 'Written after the refusal.\n');
  expect(retried.status, JSON.stringify(retried.body)).toBe(200);
  expect(await settledSource(host, storedDocumentPath('notes.md'))).toBe(
    'Written after the refusal.\n',
  );
});

test('an admission refusal or a fault raised once the loader is running is not answered as settling', async () => {
  const host = await startHost({ 'notes.md': '# Notes\n', 'other.md': '# Other\n' });
  const insideLoad = refuseInsideFirstLoad(
    host,
    'notes.md',
    () => new DocumentAdmissionRefusedError('busy'),
  );
  const loaderFault = refuseInsideFirstLoad(host, 'other.md', () => new Error('the loader broke'));

  const [refusedInside, faulted] = await Promise.all([
    writeOverV1(host, 'writer', 'notes.md', 'Never written.\n'),
    writeOverV1(host, 'writer', 'other.md', 'Never written.\n'),
  ]);

  expect(insideLoad()).toBe(1);
  expect(loaderFault()).toBe(1);
  for (const answer of [refusedInside, faulted]) {
    expect(answer.status, JSON.stringify(answer.body)).not.toBe(200);
    expect(answer.body.message ?? '').not.toContain('settling an earlier change');
  }
  expect(await settledSource(host, storedDocumentPath('notes.md'))).toBe('# Notes\n');
  expect(await settledSource(host, storedDocumentPath('other.md'))).toBe('# Other\n');
});

test('a write to a page registered under the name of a renamed page still loading is refused as not committed, and its retry lands only in the new page', async () => {
  const replacedSource = '# A\n\nThe page that moved away.\n';
  const replacementSource = '# B\n\nThe page that took its name.\n';
  const host = await startHost({ 'notes.md': replacedSource, 'archive/keep.md': '# Keep\n' });
  const { hocuspocus } = host.runtime;
  const registry = host.localBrain.storage.docRegistry;
  const replayed = registry.idForPath(storedDocumentPath('notes.md'));
  expect(replayed).toEqual(expect.any(String));
  expect(hocuspocus.documents.has('notes.md')).toBe(false);
  const load = holdFirstLoad(host, 'notes.md');
  const writerJoined = observeDocumentLoads(host, 'notes.md', 2);

  const opening = outcomeOf(openDirectly(host, 'notes.md'));
  await load.reached;
  expect(
    await ownedResponse(
      moveItemThroughV1(host.url, {
        kind: 'file',
        fromPath: 'notes.md',
        toPath: 'archive/notes.md',
      }),
    ),
  ).toMatchObject({ status: 200 });
  expect(registry.idForPath(storedDocumentPath('archive/notes.md'))).toBe(replayed);
  const registered = nameSettles(
    host,
    storedDocumentPath('notes.md'),
    (id) => id !== undefined && id !== replayed,
  );
  const writing = writeOverV1(host, 'writer-b', 'notes.md', replacementSource);
  const replacement = await registered;
  await writerJoined;
  load.release();

  const refused = await writing;
  expect(refused, JSON.stringify(refused.body)).toMatchObject({
    status: 429,
    retryAfter: '1',
    body: {
      code: 'BRAIN_BUSY',
      message: expect.stringContaining('being renamed or deleted'),
    },
  });
  expect(refused.body.data).toBeUndefined();
  expect(await opening).toMatchObject({ name: 'DocumentClosingError', documentPath: 'notes.md' });
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toBe(replacement);
  expect(await settledSource(host, storedDocumentPath('notes.md'))).toBe('');
  expect(await settledSource(host, storedDocumentPath('archive/notes.md'))).toBe(replacedSource);

  const retried = await writeOverV1(host, 'writer-b', 'notes.md', replacementSource);
  expect(retried.status, JSON.stringify(retried.body)).toBe(200);
  expect(await settledSource(host, storedDocumentPath('notes.md'))).toBe(replacementSource);
  expect(await settledSource(host, storedDocumentPath('archive/notes.md'))).toBe(replacedSource);
  expect(registry.idForPath(storedDocumentPath('archive/notes.md'))).toBe(replayed);
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toBe(replacement);
});
