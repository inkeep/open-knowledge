import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, test } from 'vitest';
import { readBrainListing } from '../brain-listing.test-helper';
import {
  agentWriteMd,
  cliFetch,
  createRestartableServer,
  createTestClient,
  documentIdOf,
  fetchDocumentVersionById,
  fetchDocumentVersions,
  fetchDocumentVersionsById,
  fileActionsAt,
  HARNESS_BOOT_TIMEOUT_MS,
  linkReadsAnswer,
  pollUntil,
  type RestartableServer,
  restoreVersionRequest,
  testTimeoutForPhases,
  wait,
} from './test-harness';

interface TimelineResponse {
  items: Array<{
    version: string;
    rename: { from: string; to: string } | null;
    contributors: Array<{ createdBy: { id: string } | null; actor: { name: string } | null }>;
    summaries: string[];
  }>;
  nextCursor: string | null;
}

interface RenameResponse {
  moved?: Array<{ fromPath: string; file: { kind: string; path: string } }>;
}

const LARGE_FOLDER_DOCS = 1000;
const FOLDER_INDEX_WAIT_MS = 120_000;
const LARGE_FOLDER_RENAME_BUDGET_MS = 90_000;
const RENAMED_FILES_WAIT_MS = 120_000;
const LARGE_FOLDER_RENAME_TEST_TIMEOUT_MS = testTimeoutForPhases(
  HARNESS_BOOT_TIMEOUT_MS,
  FOLDER_INDEX_WAIT_MS,
  LARGE_FOLDER_RENAME_BUDGET_MS,
  RENAMED_FILES_WAIT_MS,
);

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function bootServer(): Promise<RestartableServer> {
  const server = await createRestartableServer({});
  cleanups.push(() => server.shutdown());
  return server;
}

async function getHistory(
  port: number,
  documentPath: string,
  opts?: { limit?: number },
): Promise<TimelineResponse> {
  const res = await fetchDocumentVersions(port, documentPath, opts);
  return (await res.json()) as TimelineResponse;
}

async function getHistoryVersion(
  port: number,
  documentId: string,
  version: string,
): Promise<{ status: number; body: { version?: string; content?: string } }> {
  const res = await fetchDocumentVersionById(port, documentId, version);
  return {
    status: res.status,
    body: (await res.json()) as { version?: string; content?: string },
  };
}

async function renamePath(
  port: number,
  body: {
    kind: 'file' | 'folder';
    fromPath: string;
    toPath: string;
    agentId?: string;
    agentName?: string;
    summary?: string;
  },
): Promise<{ status: number; body: RenameResponse }> {
  const headers =
    body.agentId === undefined
      ? {}
      : {
          [SESSION_ID_HEADER]: body.agentId,
          [SESSION_NAME_HEADER]: body.agentName ?? body.agentId,
        };
  const answer = await fileActionsAt(port, { headers }).move({
    kind: body.kind,
    fromPath: body.fromPath,
    toPath: body.toPath,
    summary: body.summary,
    includeMoved: body.kind === 'folder',
  });
  return { status: answer.status, body: answer.body };
}

async function deletePath(
  port: number,
  body: { kind: 'file' | 'folder'; path: string; agentId?: string; agentName?: string },
): Promise<{ status: number }> {
  const headers =
    body.agentId === undefined
      ? {}
      : {
          [SESSION_ID_HEADER]: body.agentId,
          [SESSION_NAME_HEADER]: body.agentName ?? body.agentId,
        };
  const answer = await fileActionsAt(port, { headers }).delete({
    kind: body.kind,
    path: body.path,
  });
  return { status: answer.status };
}

async function emptyTrash(port: number): Promise<void> {
  const res = await cliFetch(`http://127.0.0.1:${port}/v1/brains/local/trash`, {
    method: 'DELETE',
    headers: { [CONNECTION_TYPE_HEADER]: 'cli', 'Content-Type': 'application/json' },
    body: '{}',
  });
  expect(res.status).toBe(200);
}

async function getVersions(server: RestartableServer, documentPath: string): Promise<Set<string>> {
  return getVersionsById(server, await documentIdOf(server.port, documentPath));
}

async function getVersionsById(
  server: RestartableServer,
  documentId: string,
): Promise<Set<string>> {
  const res = await fetchDocumentVersionsById(server.port, documentId);
  expect(res.status).toBe(200);
  const history = (await res.json()) as TimelineResponse;
  return new Set(history.items.map((e) => e.version));
}

async function documentIdIfLive(
  server: RestartableServer,
  documentPath: string,
): Promise<string | undefined> {
  return documentIdOf(server.port, documentPath).catch(() => undefined);
}

async function getWipShas(server: RestartableServer, documentPath: string): Promise<Set<string>> {
  const documentId = await documentIdIfLive(server, documentPath);
  if (documentId === undefined) return new Set();
  const res = await fetchDocumentVersionsById(server.port, documentId);
  const history = (await res.json()) as TimelineResponse;
  return new Set(history.items.filter((e) => e.rename === null).map((e) => e.version));
}

async function awaitWipCommit(
  server: RestartableServer,
  documentPath: string,
  beforeShas: Set<string>,
  timeoutMs = 20_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const intervals = [100, 250, 500, 1000];
  let attempt = 0;
  while (Date.now() < deadline) {
    if ((await documentIdIfLive(server, documentPath)) === undefined) {
      await wait(intervals[Math.min(attempt++, intervals.length - 1)]);
      continue;
    }
    const h = await getHistory(server.port, documentPath);
    const newWip = h.items.find((e) => e.rename === null && !beforeShas.has(e.version));
    if (newWip !== undefined) return newWip.version;
    await wait(intervals[Math.min(attempt++, intervals.length - 1)]);
  }
  throw new Error(`awaitWipCommit: no NEW WIP commit for ${documentPath} within ${timeoutMs}ms`);
}

async function agentWriteMdAndAwaitWip(
  server: RestartableServer,
  markdown: string,
  opts: NonNullable<Parameters<typeof agentWriteMd>[2]> & { documentPath: string },
): Promise<string> {
  const beforeShas = await getWipShas(server, opts.documentPath);
  await agentWriteMd(server.port, markdown, opts);
  return await awaitWipCommit(server, opts.documentPath, beforeShas);
}

function renameEntries(history: TimelineResponse): TimelineResponse['items'] {
  return history.items.filter((entry) => entry.rename !== null);
}

async function awaitRenameEntries(
  server: RestartableServer,
  documentPath: string,
  count: number,
): Promise<TimelineResponse['items']> {
  await pollUntil(
    async () => renameEntries(await getHistory(server.port, documentPath)).length >= count,
    20_000,
    50,
    `${documentPath} to list ${count} rename entries`,
  );
  return renameEntries(await getHistory(server.port, documentPath));
}

function renameSubjects(entries: TimelineResponse['items']): Array<{ from: string; to: string }> {
  return entries.flatMap((entry) => (entry.rename === null ? [] : [entry.rename]));
}

async function bootServerWithFolderOfDocs(
  folder: string,
  count: number,
): Promise<RestartableServer> {
  const contentDir = mkdtempSync(join(tmpdir(), 'ok-rename-history-'));
  cleanups.push(() => rmSync(contentDir, { recursive: true, force: true }));
  mkdirSync(join(contentDir, folder), { recursive: true });
  for (let i = 0; i < count; i++) {
    writeFileSync(join(contentDir, folder, `doc-${i}.md`), `# doc-${i}\n`, 'utf-8');
  }
  const server = await createRestartableServer({ contentDir });
  cleanups.push(() => server.shutdown());
  await pollUntil(
    async () =>
      (await readBrainListing(server.port, {})).items.filter(
        (d) => d.kind === 'document' && d.documentPath?.startsWith(`${folder}/doc-`) === true,
      ).length === count && (await linkReadsAnswer(server.port, `${folder}/doc-0.md`)),
    FOLDER_INDEX_WAIT_MS,
    250,
    `${count} '${folder}/doc-' docs to be listed and their links to be readable`,
  );
  return server;
}

function docInodes(server: RestartableServer, folder: string, count: number): number[] {
  return Array.from({ length: count }, (_, i) => {
    try {
      return statSync(join(server.contentDir, folder, `doc-${i}.md`)).ino;
    } catch {
      return -1;
    }
  });
}

async function crossSecondBoundary(): Promise<void> {
  await wait(1100);
}

const AGENT = { agentId: 'claude-1', agentName: 'Claude' };

function creditKey({
  createdBy,
  actor,
}: TimelineResponse['items'][number]['contributors'][number]) {
  return `${createdBy?.id ?? ''}|${actor?.name ?? ''}`;
}

describe('Timeline rename-history mitigation — integration', () => {
  test('file rename round-trip: history spans rename and stays under the document ID; rollback to pre-rename SHA keeps the new name', async () => {
    const server = await bootServer();
    const aDoc = 'rename-roundtrip-a.md';
    const bDoc = 'rename-roundtrip-b.md';

    await agentWriteMdAndAwaitWip(server, '# A v1\n\nfirst body\n', {
      documentPath: aDoc,
      position: 'replace',
      ...AGENT,
    });

    const preRenameSha = await agentWriteMdAndAwaitWip(server, '\nmore body line\n', {
      documentPath: aDoc,
      position: 'append',
      ...AGENT,
    });
    const documentId = await documentIdOf(server.port, aDoc);
    await crossSecondBoundary();

    const renameRes = await renamePath(server.port, {
      kind: 'file',
      fromPath: aDoc,
      toPath: bDoc,
      ...AGENT,
    });
    expect(renameRes.status).toBe(200);

    await agentWriteMdAndAwaitWip(server, '\npost-rename body\n', {
      documentPath: bDoc,
      position: 'append',
      ...AGENT,
    });

    expect(renameSubjects(await awaitRenameEntries(server, bDoc, 1))).toEqual([
      { from: aDoc, to: bDoc },
    ]);
    expect(await documentIdOf(server.port, bDoc)).toBe(documentId);
    expect([...(await getVersions(server, bDoc))]).toContain(preRenameSha);
    const preRenameRead = await getHistoryVersion(server.port, documentId, preRenameSha);
    expect(preRenameRead.status).toBe(200);
    expect(preRenameRead.body.content).toContain('more body line');

    const rb = await restoreVersionRequest(server.port, {
      documentPath: bDoc,
      version: preRenameSha,
      ...AGENT,
    });
    expect(rb.status).toBe(200);

    await pollUntil(() => existsSync(join(server.contentDir, bDoc)), 5_000, 25);

    expect(existsSync(join(server.contentDir, bDoc))).toBe(true);
    expect(existsSync(join(server.contentDir, aDoc))).toBe(false);
  }, 180_000);

  test('folder rename: every moved doc keeps its document ID and its history under its new path', async () => {
    const server = await bootServer();
    mkdirSync(join(server.contentDir, 'chapters'), { recursive: true });
    const leaves = ['intro', 'outro'];
    for (const leaf of leaves)
      await agentWriteMdAndAwaitWip(server, `# ${leaf}\n`, {
        documentPath: `chapters/${leaf}.md`,
        position: 'replace',
        ...AGENT,
      });
    const listed = new Map<string, { version: string; documentId: string }>();
    for (const leaf of leaves) {
      const wip = (await getHistory(server.port, `chapters/${leaf}.md`)).items.find(
        (e) => e.rename === null,
      )?.version;
      if (wip === undefined) throw new Error(`no version listed for chapters/${leaf}`);
      listed.set(leaf, {
        version: wip,
        documentId: await documentIdOf(server.port, `chapters/${leaf}.md`),
      });
    }
    await crossSecondBoundary();

    const renameRes = await renamePath(server.port, {
      kind: 'folder',
      fromPath: 'chapters',
      toPath: 'parts',
      ...AGENT,
    });
    expect(renameRes.status).toBe(200);

    for (const [leaf, { version, documentId }] of listed) {
      await pollUntil(
        async () => (await getVersions(server, `parts/${leaf}.md`)).has(version),
        20_000,
        50,
        `parts/${leaf} to list its version from before the rename`,
      );
      expect(await documentIdOf(server.port, `parts/${leaf}.md`)).toBe(documentId);
    }
  }, 90_000);

  test('chained A→B→C: timeline of `c` spans all three name epochs under the ID `a` had', async () => {
    const server = await bootServer();

    await agentWriteMdAndAwaitWip(server, '# A\n', {
      documentPath: 'a.md',
      position: 'replace',
      ...AGENT,
    });
    const aHistory = await getHistory(server.port, 'a.md');
    const aWipSha = aHistory.items.find((e) => e.rename === null)?.version;
    expect(aWipSha).toBeDefined();
    if (!aWipSha) throw new Error('aWipSha unset');
    const documentId = await documentIdOf(server.port, 'a.md');
    await crossSecondBoundary();

    expect(
      (await renamePath(server.port, { kind: 'file', fromPath: 'a.md', toPath: 'b.md', ...AGENT }))
        .status,
    ).toBe(200);
    await agentWriteMdAndAwaitWip(server, '\nmore at b\n', {
      documentPath: 'b.md',
      position: 'append',
      ...AGENT,
    });
    await crossSecondBoundary();

    expect(
      (await renamePath(server.port, { kind: 'file', fromPath: 'b.md', toPath: 'c.md', ...AGENT }))
        .status,
    ).toBe(200);
    await agentWriteMdAndAwaitWip(server, '\nmore at c\n', {
      documentPath: 'c.md',
      position: 'append',
      ...AGENT,
    });

    expect(renameSubjects(await awaitRenameEntries(server, 'c.md', 2))).toEqual([
      { from: 'b.md', to: 'c.md' },
      { from: 'a.md', to: 'b.md' },
    ]);

    expect(await documentIdOf(server.port, 'c.md')).toBe(documentId);
    expect([...(await getVersionsById(server, documentId))]).toContain(aWipSha);
  }, 90_000);

  test('name-reuse contamination: a later same-name draft gets its own ID and none of the earlier history', async () => {
    const server = await bootServer();

    const oldVersion = await agentWriteMdAndAwaitWip(server, '# A old\n', {
      documentPath: 'a.md',
      position: 'replace',
      ...AGENT,
    });
    const oldDocumentId = await documentIdOf(server.port, 'a.md');
    await crossSecondBoundary();

    expect(
      (await renamePath(server.port, { kind: 'file', fromPath: 'a.md', toPath: 'b.md', ...AGENT }))
        .status,
    ).toBe(200);
    await agentWriteMdAndAwaitWip(server, '\nB body\n', {
      documentPath: 'b.md',
      position: 'append',
      ...AGENT,
    });

    expect((await deletePath(server.port, { kind: 'file', path: 'b.md', ...AGENT })).status).toBe(
      200,
    );
    await crossSecondBoundary();

    await agentWriteMdAndAwaitWip(server, '# A NEW (unrelated)\n', {
      documentPath: 'a.md',
      position: 'replace',
      ...AGENT,
    });

    const newAHistory = await getHistory(server.port, 'a.md');
    const newAWipSha = newAHistory.items.find((e) => e.rename === null)?.version;
    expect(newAWipSha).toBeDefined();

    expect(await documentIdOf(server.port, 'a.md')).not.toBe(oldDocumentId);
    expect(newAHistory.items.map((e) => e.version)).not.toContain(oldVersion);
    expect(newAHistory.items.filter((e) => e.rename !== null)).toEqual([]);
  }, 90_000);

  test('a deleted document still answers its history by its ID after a rename, until its trash entry ends', async () => {
    const server = await bootServer();
    const written = await agentWriteMdAndAwaitWip(server, '# Gone v1\n', {
      documentPath: 'gone-a.md',
      position: 'replace',
      ...AGENT,
    });
    const documentId = await documentIdOf(server.port, 'gone-a.md');
    await crossSecondBoundary();
    expect(
      (
        await renamePath(server.port, {
          kind: 'file',
          fromPath: 'gone-a.md',
          toPath: 'gone-b.md',
          ...AGENT,
        })
      ).status,
    ).toBe(200);
    expect(
      (await deletePath(server.port, { kind: 'file', path: 'gone-b.md', ...AGENT })).status,
    ).toBe(200);

    expect([...(await getVersionsById(server, documentId))]).toContain(written);
    const read = await getHistoryVersion(server.port, documentId, written);
    expect(read.status).toBe(200);
    expect(read.body.content).toContain('Gone v1');

    await emptyTrash(server.port);
    const listed = await fetchDocumentVersionsById(server.port, documentId);
    expect(listed.status).toBe(404);
    expect(await listed.json()).toMatchObject({ data: { resource: 'document' } });
    const gone = await getHistoryVersion(server.port, documentId, written);
    expect(gone.status).toBe(404);
    expect(gone.body).toMatchObject({ data: { resource: 'document' } });
  }, 60_000);

  test('documents deleted with their folder still answer their history by their IDs', async () => {
    const server = await bootServer();
    mkdirSync(join(server.contentDir, 'retired'), { recursive: true });
    const written = await agentWriteMdAndAwaitWip(server, '# Retired one\n', {
      documentPath: 'retired/one.md',
      position: 'replace',
      ...AGENT,
    });
    const documentId = await documentIdOf(server.port, 'retired/one.md');
    await crossSecondBoundary();
    expect(
      (await deletePath(server.port, { kind: 'folder', path: 'retired', ...AGENT })).status,
    ).toBe(200);

    expect([...(await getVersionsById(server, documentId))]).toContain(written);
    const read = await getHistoryVersion(server.port, documentId, written);
    expect(read.status).toBe(200);
    expect(read.body.content).toContain('Retired one');
  }, 60_000);

  test('rename → full chain visible on the first listDocumentVersions read after the rename', async () => {
    const server = await bootServer();

    await agentWriteMdAndAwaitWip(server, '# A v1\n', {
      documentPath: 'a.md',
      position: 'replace',
      ...AGENT,
    });
    const preRename = await getHistory(server.port, 'a.md');
    const preWipSha = preRename.items.find((e) => e.rename === null)?.version;
    expect(preWipSha).toBeDefined();
    await crossSecondBoundary();

    expect(
      (await renamePath(server.port, { kind: 'file', fromPath: 'a.md', toPath: 'b.md', ...AGENT }))
        .status,
    ).toBe(200);

    const fullQuery = await getHistory(server.port, 'b.md');
    expect(fullQuery.items.map((e) => e.version)).toContain(preWipSha);
  }, 60_000);

  test('timeline filters out backlink-rewrite topological noise from sibling renames', async () => {
    const server = await bootServer();
    mkdirSync(join(server.contentDir, 'parent'), { recursive: true });
    await agentWriteMdAndAwaitWip(server, '# overview\n\nbody\n', {
      documentPath: 'parent/overview.md',
      position: 'replace',
      ...AGENT,
    });
    await agentWriteMdAndAwaitWip(server, '# faq\n\nbody\n', {
      documentPath: 'parent/faq.md',
      position: 'replace',
      ...AGENT,
    });
    await agentWriteMdAndAwaitWip(
      server,
      '# getting-started\n\nSee [[parent/overview]] and [[parent/faq]].\n',
      {
        documentPath: 'parent/getting-started.md',
        position: 'replace',
        ...AGENT,
      },
    );

    await renamePath(server.port, {
      kind: 'file',
      fromPath: 'parent/faq.md',
      toPath: 'parent/faq-renamed.md',
      ...AGENT,
    });
    await renamePath(server.port, {
      kind: 'file',
      fromPath: 'parent/overview.md',
      toPath: 'parent/overview-renamed.md',
      ...AGENT,
    });
    await renamePath(server.port, {
      kind: 'file',
      fromPath: 'parent/getting-started.md',
      toPath: 'parent/getting-started-renamed.md',
      ...AGENT,
    });

    const renames = await awaitRenameEntries(server, 'parent/getting-started-renamed.md', 1);
    expect(renameSubjects(renames)).toEqual([
      { from: 'parent/getting-started.md', to: 'parent/getting-started-renamed.md' },
    ]);
    expect(
      renameSubjects((await getHistory(server.port, 'parent/getting-started-renamed.md')).items),
    ).toEqual([{ from: 'parent/getting-started.md', to: 'parent/getting-started-renamed.md' }]);
  }, 60_000);

  test('timeline filters out multi-writer-fan-out topological noise', async () => {
    const server = await bootServer();
    mkdirSync(join(server.contentDir, 'multi'), { recursive: true });
    await agentWriteMdAndAwaitWip(server, '# alpha\n', {
      documentPath: 'multi/alpha.md',
      position: 'replace',
      ...AGENT,
    });

    await renamePath(server.port, {
      kind: 'file',
      fromPath: 'multi/alpha.md',
      toPath: 'multi/alpha-renamed.md',
      ...AGENT,
    });

    const OTHER_AGENT = { agentId: 'claude-other', agentName: 'Other' };
    await agentWriteMdAndAwaitWip(server, '# beta\n', {
      documentPath: 'multi/beta.md',
      position: 'replace',
      ...OTHER_AGENT,
    });

    const betaWriters = new Set(
      (await getHistory(server.port, 'multi/beta.md')).items.flatMap((entry) =>
        entry.contributors.map(creditKey),
      ),
    );
    expect(betaWriters.size).toBeGreaterThan(0);

    const hist = await getHistory(server.port, 'multi/alpha-renamed.md');
    const writerIds = new Set<string>();
    for (const entry of hist.items) {
      for (const c of entry.contributors) writerIds.add(creditKey(c));
    }
    expect(writerIds.size).toBeGreaterThan(0);
    for (const id of writerIds) expect(betaWriters.has(id)).toBe(false);
  }, 60_000);

  test('folder rename: every moved doc lists one rename entry carrying the user-supplied summary once', async () => {
    const server = await bootServer();
    mkdirSync(join(server.contentDir, 'from-folder'), { recursive: true });
    for (const name of ['a', 'b', 'c'])
      await agentWriteMdAndAwaitWip(server, `# ${name}\n`, {
        documentPath: `from-folder/${name}.md`,
        position: 'replace',
        ...AGENT,
      });

    const renameRes = await renamePath(server.port, {
      kind: 'folder',
      fromPath: 'from-folder',
      toPath: 'to-folder',
      summary: 'Renamed from-folder → to-folder',
      ...AGENT,
    });
    expect(renameRes.status).toBe(200);
    expect(renameRes.body.moved?.filter(({ file }) => file.kind === 'document')).toHaveLength(3);

    for (const name of ['a', 'b', 'c']) {
      const [renamed, ...others] = await awaitRenameEntries(server, `to-folder/${name}.md`, 1);
      expect(others).toEqual([]);
      expect(renamed?.rename).toEqual({
        from: `from-folder/${name}.md`,
        to: `to-folder/${name}.md`,
      });
      expect(renamed?.summaries).toEqual(['Renamed from-folder → to-folder']);
    }
  }, 60_000);

  test('a rename summary stays on its rename entry and does not leak into later edits', async () => {
    const server = await bootServer();
    await agentWriteMdAndAwaitWip(server, '# A\n', {
      documentPath: 'leak-a.md',
      position: 'replace',
      ...AGENT,
    });
    const renameRes = await renamePath(server.port, {
      kind: 'file',
      fromPath: 'leak-a.md',
      toPath: 'leak-b.md',
      summary: 'Renamed leak-a → leak-b',
      ...AGENT,
    });
    expect(renameRes.status).toBe(200);
    const [renameEntry] = await awaitRenameEntries(server, 'leak-b.md', 1);
    expect(renameEntry?.rename).toEqual({ from: 'leak-a.md', to: 'leak-b.md' });
    expect(renameEntry?.summaries).toEqual(['Renamed leak-a → leak-b']);

    await agentWriteMdAndAwaitWip(server, '\nlater edit\n', {
      documentPath: 'leak-b.md',
      position: 'append',
      ...AGENT,
    });
    await agentWriteMdAndAwaitWip(server, '# Unrelated\n', {
      documentPath: 'leak-unrelated.md',
      position: 'replace',
      ...AGENT,
    });
    const carriesSummary = (entry: TimelineResponse['items'][number]) =>
      entry.summaries.includes('Renamed leak-a → leak-b');
    const renamed = await getHistory(server.port, 'leak-b.md');
    expect(renamed.items.filter(carriesSummary).map((e) => e.rename)).toEqual([
      { from: 'leak-a.md', to: 'leak-b.md' },
    ]);
    expect(
      (await getHistory(server.port, 'leak-unrelated.md')).items.filter(carriesSummary),
    ).toEqual([]);
  }, 60_000);

  test('getDocumentVersion for a pre-rename commit returns historical content under the document ID the new name resolves to', async () => {
    const server = await bootServer();
    await agentWriteMdAndAwaitWip(server, '# Haiku v1\n\noriginal body\n', {
      documentPath: 'haiku.md',
      position: 'replace',
      ...AGENT,
    });
    const preRename = await getHistory(server.port, 'haiku.md');
    const wipAtHaiku = preRename.items.find((e) => e.rename === null);
    expect(wipAtHaiku).toBeDefined();
    const preRenameSha = wipAtHaiku?.version ?? '';
    const documentId = await documentIdOf(server.port, 'haiku.md');

    await crossSecondBoundary();
    expect(
      (
        await renamePath(server.port, {
          kind: 'file',
          fromPath: 'haiku.md',
          toPath: 'writing-haiku.md',
          ...AGENT,
        })
      ).status,
    ).toBe(200);

    expect(await documentIdOf(server.port, 'writing-haiku.md')).toBe(documentId);
    const versionRes = await getHistoryVersion(server.port, documentId, preRenameSha);
    expect(versionRes.status).toBe(200);
    expect(versionRes.body.content).toContain('Haiku v1');
    expect(versionRes.body.content).toContain('original body');
  }, 60_000);

  test('an outside rename of an open document keeps its document ID and history, also after a restart', async () => {
    const first = await createRestartableServer({});
    cleanups.push(() => first.shutdown());
    const written = await agentWriteMdAndAwaitWip(first, '# Moved outside v1\n', {
      documentPath: 'moved-outside-a.md',
      position: 'replace',
      ...AGENT,
    });
    const client = await createTestClient(first.port, 'moved-outside-a.md', {
      skipInvariantWatcher: true,
    });
    cleanups.push(() => client.cleanup());
    await pollUntil(() => client.ytext.toString().includes('Moved outside v1'), 15_000, 50);
    const documentId = await documentIdOf(first.port, 'moved-outside-a.md');
    await crossSecondBoundary();

    renameSync(
      join(first.contentDir, 'moved-outside-a.md'),
      join(first.contentDir, 'moved-outside-b.md'),
    );
    await pollUntil(
      async () =>
        (await documentIdIfLive(first, 'moved-outside-b.md')) !== undefined &&
        (await getVersions(first, 'moved-outside-b.md')).has(written),
      20_000,
      100,
      'the outside rename to carry the version from before it',
    );

    const second = await first.shutdownAndRestartOnSamePort({ downtimeMs: 0 });
    cleanups.push(() => second.shutdown());
    expect(await documentIdOf(second.port, 'moved-outside-b.md')).toBe(documentId);
    expect([...(await getVersions(second, 'moved-outside-b.md'))]).toContain(written);
  }, 90_000);

  test('rename followed at once by a graceful restart keeps the document ID and its pre-rename history', async () => {
    const first = await createRestartableServer({});
    cleanups.push(() => first.shutdown());
    const preRename = new Set([
      await agentWriteMdAndAwaitWip(first, '# Restart v1\n', {
        documentPath: 'restart-a.md',
        position: 'replace',
        ...AGENT,
      }),
    ]);
    expect(preRename.size).toBeGreaterThan(0);
    const documentId = await documentIdOf(first.port, 'restart-a.md');
    await crossSecondBoundary();

    expect(
      (
        await renamePath(first.port, {
          kind: 'file',
          fromPath: 'restart-a.md',
          toPath: 'restart-b.md',
          ...AGENT,
        })
      ).status,
    ).toBe(200);

    const second = await first.shutdownAndRestartOnSamePort({ downtimeMs: 0 });
    cleanups.push(() => second.shutdown());

    expect(await documentIdOf(second.port, 'restart-b.md')).toBe(documentId);
    expect([...(await getVersions(second, 'restart-b.md'))]).toEqual(
      expect.arrayContaining([...preRename]),
    );
  }, 90_000);

  test('a version restore right after a rename restores a pre-rename commit under the new name', async () => {
    const server = await bootServer();
    await agentWriteMdAndAwaitWip(server, '# Poem v1\n\nfirst stanza\n', {
      documentPath: 'poem.md',
      position: 'replace',
      ...AGENT,
    });
    const [preRenameSha] = await getWipShas(server, 'poem.md');
    expect(preRenameSha).toBeDefined();
    if (!preRenameSha) throw new Error('preRenameSha unset');
    await agentWriteMdAndAwaitWip(server, '\nsecond stanza\n', {
      documentPath: 'poem.md',
      position: 'append',
      ...AGENT,
    });
    await crossSecondBoundary();

    expect(
      (
        await renamePath(server.port, {
          kind: 'file',
          fromPath: 'poem.md',
          toPath: 'verse.md',
          ...AGENT,
        })
      ).status,
    ).toBe(200);

    const verseClient = await createTestClient(server.port, 'verse.md');
    cleanups.push(() => verseClient.cleanup());
    const rb = await restoreVersionRequest(server.port, {
      documentPath: 'verse.md',
      version: preRenameSha,
      ...AGENT,
    });
    expect(rb.status).toBe(200);
    const versePath = join(server.contentDir, 'verse.md');
    await pollUntil(() => !readFileSync(versePath, 'utf-8').includes('second stanza'), 10_000, 25);
    expect(readFileSync(versePath, 'utf-8')).toContain('first stanza');
  }, 60_000);

  test(
    '1000-doc folder rename completes within budget',
    async () => {
      const COUNT = LARGE_FOLDER_DOCS;
      const server = await bootServerWithFolderOfDocs('big', COUNT);

      const t0 = performance.now();
      const renameRes = await renamePath(server.port, {
        kind: 'folder',
        fromPath: 'big',
        toPath: 'huge',
        ...AGENT,
      });
      const elapsed = performance.now() - t0;
      expect(renameRes.status).toBe(200);
      expect(renameRes.body.moved?.filter(({ file }) => file.kind === 'document')).toHaveLength(
        COUNT,
      );
      expect(elapsed).toBeLessThan(LARGE_FOLDER_RENAME_BUDGET_MS);

      await pollUntil(
        () =>
          !existsSync(join(server.contentDir, 'big')) &&
          docInodes(server, 'huge', COUNT).every((ino) => ino !== -1),
        RENAMED_FILES_WAIT_MS,
        250,
        'the store-backed host to place every moved file in the renamed folder',
      );
    },
    LARGE_FOLDER_RENAME_TEST_TIMEOUT_MS,
  );
});
