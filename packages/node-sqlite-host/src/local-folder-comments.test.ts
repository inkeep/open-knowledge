import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { CC1DerivedViewPayloadSchema, SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const POLL = { timeout: 20_000, interval: 50 };

let root: string;
let folder: string;
let host: LocalFolderHost | undefined;
const listeners: (() => void)[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-comments-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge/config.yml'), '');
});

afterEach(async () => {
  for (const close of listeners.splice(0)) close();
  await host?.close();
  host = undefined;
  await rm(root, { recursive: true, force: true });
});

async function boot(): Promise<LocalFolderHost> {
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    brainDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  return host;
}

async function restart(): Promise<LocalFolderHost> {
  await host?.close();
  host = undefined;
  return boot();
}

function comments() {
  if (!host) throw new Error('host not booted');
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  }).brains.comments;
}

async function listenForComments(url: string): Promise<number[]> {
  const seqs: number[] = [];
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `${url.replace('http:', 'ws:')}/collab`,
    name: SYSTEM_DOC_NAME,
    document,
    onStateless: ({ payload }) => {
      const signal = CC1DerivedViewPayloadSchema.safeParse(JSON.parse(payload));
      if (signal.success && signal.data.ch === 'comments') seqs.push(signal.data.seq);
    },
  });
  listeners.push(() => {
    provider.destroy();
    document.destroy();
  });
  await expect.poll(() => provider.isSynced, POLL).toBe(true);
  return seqs;
}

function docIdFor(name: DocumentPath): string {
  const id = host?.localBrain.storage.docRegistry.idForPath(name);
  if (id === undefined) throw new Error(`no document named ${name}`);
  return id;
}

test('a comment on a local page is stored in the brain database and survives a rename and a restart', async () => {
  await writeFile(join(folder, 'alpha.md'), '# Alpha\n\nThe quick brown fox.\n');
  const booted = await boot();
  const docId = docIdFor(storedDocumentPath('alpha.md'));
  const created = await comments().create({
    brainId: 'local',
    idempotencyKey: crypto.randomUUID(),
    documentId: docId,
    target: { kind: 'text', quote: 'quick brown fox' },
    visibility: 'shared',
    body: 'Is this still accurate?',
  });

  const renamed = await fetch(
    `${booted.url}/v1/brains/local/documents/${encodeURIComponent(docId)}/move`,
    {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'alpha-renamed.md' }),
    },
  );
  expect(renamed.status, await renamed.clone().text()).toBe(200);
  await booted.localBrain.files.reconcile();

  await restart();
  const page = await comments().list({ brainId: 'local', documentId: docId });
  expect(page.items.map((thread) => [thread.id, thread.path])).toEqual([
    [created.id, 'alpha-renamed.md'],
  ]);
  expect(page.items[0]?.messages.map((message) => message.body)).toEqual([
    'Is this still accurate?',
  ]);
}, 60_000);

test('a comment stays with a page renamed outside the app, live and after a restart', async () => {
  await writeFile(join(folder, 'alpha.md'), '# Alpha\n\nThe quick brown fox.\n');
  const booted = await boot();
  const docId = docIdFor(storedDocumentPath('alpha.md'));
  const signals = await listenForComments(booted.url);
  const created = await comments().create({
    brainId: 'local',
    idempotencyKey: crypto.randomUUID(),
    documentId: docId,
    target: { kind: 'text', quote: 'quick brown fox' },
    visibility: 'shared',
    body: 'Is this still accurate?',
  });
  await expect.poll(() => signals.length, POLL).toBeGreaterThan(0);
  const beforeRename = Math.max(...signals);

  await rename(join(folder, 'alpha.md'), join(folder, 'alpha-renamed.md'));
  await expect
    .poll(
      () => booted.localBrain.storage.docRegistry.idForPath(storedDocumentPath('alpha-renamed.md')),
      POLL,
    )
    .toBe(docId);
  await expect.poll(() => signals.some((seq) => seq > beforeRename), POLL).toBe(true);
  const threadsOf = async () =>
    (await comments().list({ brainId: 'local', documentId: docId })).items.map((thread) => [
      thread.id,
      thread.path,
    ]);
  const expected = [[created.id, 'alpha-renamed.md']];
  expect(await threadsOf()).toEqual(expected);

  await restart();
  expect(docIdFor(storedDocumentPath('alpha-renamed.md'))).toBe(docId);
  expect(await threadsOf()).toEqual(expected);
}, 60_000);

test('a brain with comment files from an older version opens without reading or changing them', async () => {
  await writeFile(join(folder, 'alpha.md'), '# Alpha\n\nThe quick brown fox.\n');
  const legacyDir = join(folder, '.openknowledge/local/comments');
  await mkdir(legacyDir, { recursive: true });
  const legacyFile = join(legacyDir, 'thread-old.meta.json');
  const legacyBytes = `${JSON.stringify({
    threadId: 'thread-old',
    documentPath: 'alpha',
    target: { kind: 'text' },
    anchor: null,
    state: 'orphaned',
    queued: false,
    latestComment: 'Written before the upgrade',
    createdBy: 'local-legacy',
    createdAt: 1,
  })}\n`;
  await writeFile(legacyFile, legacyBytes);
  const before = await stat(legacyFile);

  const booted = await boot();
  expect((await comments().list({ brainId: 'local' })).items).toEqual([]);
  await booted.close();
  host = undefined;

  expect(await readFile(legacyFile, 'utf8')).toBe(legacyBytes);
  expect((await stat(legacyFile)).mtimeMs).toBe(before.mtimeMs);
}, 60_000);

test('a local comment reports the passage it discusses as the saved page reads now', async () => {
  await writeFile(join(folder, 'alpha.md'), '# Alpha\n\nThe quick brown fox.\n');
  await boot();
  const created = await comments().create({
    brainId: 'local',
    idempotencyKey: crypto.randomUUID(),
    documentId: docIdFor(storedDocumentPath('alpha.md')),
    target: { kind: 'text', quote: 'quick brown fox' },
    visibility: 'shared',
    body: 'Which fox?',
  });

  expect((await comments().get({ brainId: 'local', threadId: created.id })).passage).toEqual({
    kind: 'current',
    text: 'quick brown fox',
  });
}, 60_000);
