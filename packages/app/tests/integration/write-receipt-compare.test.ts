import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as Y from 'yjs';
import { applyAgentMarkdownWrite } from '../../../server/src/agent-sessions';
import { localDocExtensions } from '../../../server/src/local-doc-extensions';
import { getMetrics } from '../../../server/src/metrics';
import {
  agentWriteMdRequest,
  createPublicationHold,
  createTestClient,
  createTestServer,
  listDocumentVersions,
  pollUntil,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
} from './test-harness';

const SEED = '# Doc\n\nfirst paragraph\n\nsecond paragraph\n';

let server: TestServer | undefined;
let client: TestClient | undefined;
const ownedDirs: string[] = [];
const publication = createPublicationHold();

afterEach(async () => {
  publication.release();
  vi.restoreAllMocks();
  delete process.env.OK_TEST_COMPARE_READ_FAULT;
  delete process.env.OK_TEST_STORE_RESTAT_RACE;
  delete process.env.OK_TEST_STORE_FAULT;
  await client?.cleanup();
  client = undefined;
  await server?.cleanup();
  server = undefined;
  for (const dir of ownedDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startWithDoc(
  options: Parameters<typeof createTestServer>[0] = {},
): Promise<{ server: TestServer; docName: string; file: string }> {
  const started = await createTestServer({
    debounce: 50,
    maxDebounce: 200,
    ...options,
  });
  server = started;
  const docName = `receipt-${randomUUID()}`;
  const file = join(started.contentDir, `${docName}.md`);
  await seedFile(started, file, SEED);
  return { server: started, docName, file };
}

async function deliverLateEcho(target: TestServer, path: string): Promise<void> {
  const versionsBefore = await versionNames(target, path);
  await recheckLocalFiles(target);
  expect(await versionNames(target, path)).toEqual(versionsBefore);
}

async function versionNames(target: TestServer, path: string): Promise<string[]> {
  const page = await listDocumentVersions(target.port, path, { limit: 100 });
  return page.items.map((item) => item.version);
}

async function seedFile(target: TestServer, file: string, content: string): Promise<void> {
  writeFileSync(file, content);
  await recheckLocalFiles(target);
}

async function openClient(
  port: number,
  docName: string,
  options?: Parameters<typeof createTestClient>[2],
): Promise<TestClient> {
  client = await createTestClient(port, docName, options);
  const opened = client;
  await pollUntil(() => opened.ytext.toString() === SEED, 5_000, 25, 'the seeded document');
  return opened;
}

function typeAfter(doc: Y.Doc, text: Y.Text, anchor: string, insertion: string): void {
  const at = text.toString().indexOf(anchor);
  if (at < 0) throw new Error(`anchor not found: ${anchor}`);
  doc.transact(() => text.insert(at + anchor.length, insertion));
}

function serverText(target: TestServer, docName: string): string | undefined {
  return target.hocuspocus.documents.get(docName)?.getText('source').toString();
}

function fileHolds(file: string, expected: string): boolean {
  try {
    return readFileSync(file, 'utf-8') === expected;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function expectDiskAndLiveToSettleOn(
  target: TestServer,
  docName: string,
  file: string,
  expected: string,
): Promise<void> {
  await pollUntil(() => fileHolds(file, expected), 8_000, 25, 'the merged bytes on disk');
  await pollUntil(() => serverText(target, docName) === expected, 5_000, 25, 'the live text');
  expect(readFileSync(file, 'utf-8')).toBe(expected);
}

describe('compare before every Markdown write', () => {
  test('a person save over an outside edit in another block merges both, byte for byte', async () => {
    const { server: s, docName, file } = await startWithDoc();
    const c = await openClient(s.port, docName);

    writeFileSync(file, '# Doc\n\nfirst paragraph changed outside\n\nsecond paragraph\n');
    typeAfter(c.doc, c.ytext, 'second paragraph', ' typed here');

    await expectDiskAndLiveToSettleOn(
      s,
      docName,
      file,
      '# Doc\n\nfirst paragraph changed outside\n\nsecond paragraph typed here\n',
    );
  });

  test('an outside change the bridge normalizer would tolerate is kept, not written over', async () => {
    const { server: s, docName, file } = await startWithDoc();
    const c = await openClient(s.port, docName);

    writeFileSync(file, '# Doc\n\nfirst paragraph   \n\nsecond paragraph\n');
    typeAfter(c.doc, c.ytext, 'second paragraph', ' typed here');

    await expectDiskAndLiveToSettleOn(
      s,
      docName,
      file,
      '# Doc\n\nfirst paragraph   \n\nsecond paragraph typed here\n',
    );
  });

  test('an agent store over an outside change its pre-write merge skipped merges it first', async () => {
    const { server: s, docName, file } = await startWithDoc();
    await openClient(s.port, docName);

    writeFileSync(file, '# Doc\n\nfirst paragraph   \n\nsecond paragraph\n');
    const response = await agentWriteMdRequest(s, {
      docName,
      markdown: '\nagent line\n',
      position: 'append',
    });
    expect(response.status).toBe(200);

    await expectDiskAndLiveToSettleOn(
      s,
      docName,
      file,
      '# Doc\n\nfirst paragraph   \n\nsecond paragraph\n\nagent line\n',
    );
  });

  test('a whole-document agent replace saved by the ordinary store merges an outside edit', async () => {
    const { server: s, docName, file } = await startWithDoc();
    const session = await s.sessionManager.getSession(docName, 'acp-replace', {
      displayName: 'ACP agent',
      colorSeed: 'acp-replace',
      clientName: 'acp',
    });
    await pollUntil(
      () => serverText(s, docName) === SEED,
      5_000,
      25,
      'the session to load the document',
    );

    writeFileSync(file, '# Doc\n\nfirst paragraph changed outside\n\nsecond paragraph\n');
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        localDocExtensions,
        session.dc.document,
        '# Doc\n\nfirst paragraph\n\nsecond paragraph rewritten by the agent\n',
        'replace',
      );
    }, session.origin);

    await expectDiskAndLiveToSettleOn(
      s,
      docName,
      file,
      '# Doc\n\nfirst paragraph changed outside\n\nsecond paragraph rewritten by the agent\n',
    );
  });

  test('an edit pending at shutdown is merged with an outside edit, never written over it', async () => {
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-receipt-shutdown-')));
    ownedDirs.push(contentDir);
    const {
      server: s,
      docName,
      file,
    } = await startWithDoc({
      contentDir,
      keepContentDir: true,
      debounce: 60_000,
      maxDebounce: 120_000,
    });
    await s.hocuspocus.openDirectConnection(docName);
    const live = s.hocuspocus.documents.get(docName);
    if (!live) throw new Error('document not loaded');
    await pollUntil(() => live.getText('source').toString() === SEED, 5_000, 25, 'the load');

    typeAfter(live, live.getText('source'), 'second paragraph', ' typed here');
    const outside = '# Doc\n\nfirst paragraph changed outside\n\nsecond paragraph\n';
    writeFileSync(file, outside);
    expect(readFileSync(file, 'utf-8')).not.toContain('typed here');

    await s.cleanup();
    server = undefined;

    const merged = '# Doc\n\nfirst paragraph changed outside\n\nsecond paragraph typed here\n';
    expect(readFileSync(file, 'utf-8')).toBe(outside);
    server = await createTestServer({
      contentDir,
      keepContentDir: true,
      debounce: 50,
      maxDebounce: 200,
    });
    client = await createTestClient(server.port, docName);
    await expectDiskAndLiveToSettleOn(server, docName, file, merged);
  });

  test('a change made while the server was stopped is found at load and kept by the next save', async () => {
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-receipt-restart-')));
    ownedDirs.push(contentDir);
    const first = await startWithDoc({ contentDir, keepContentDir: true });
    const c = await openClient(first.server.port, first.docName, { resetOnCleanup: false });
    typeAfter(c.doc, c.ytext, 'second paragraph', ' saved before quitting');
    const saved = '# Doc\n\nfirst paragraph\n\nsecond paragraph saved before quitting\n';
    await pollUntil(() => fileHolds(first.file, saved), 8_000, 25, 'the save');
    await c.cleanup();
    client = undefined;
    await first.server.cleanup();
    server = undefined;

    const editedWhileStopped =
      '# Doc\n\nfirst paragraph edited while stopped\n\nsecond paragraph saved before quitting\n';
    writeFileSync(first.file, editedWhileStopped);

    server = await createTestServer({
      contentDir,
      keepContentDir: true,
      debounce: 50,
      maxDebounce: 200,
    });
    const restarted = server;
    client = await createTestClient(restarted.port, first.docName);
    const reopened = client;
    await pollUntil(
      () => reopened.ytext.toString() === editedWhileStopped,
      5_000,
      25,
      'the disk version at load',
    );

    typeAfter(reopened.doc, reopened.ytext, 'saved before quitting', ' and after');
    const final =
      '# Doc\n\nfirst paragraph edited while stopped\n\nsecond paragraph saved before quitting and after\n';
    await expectDiskAndLiveToSettleOn(restarted, first.docName, first.file, final);
  });

  test('an .mdx document survives a cold restart, finds a change made while stopped and a late echo of its save changes nothing', async () => {
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-receipt-mdx-restart-')));
    ownedDirs.push(contentDir);
    const docName = `receipt-mdx-${randomUUID()}`;
    const file = join(contentDir, `${docName}.mdx`);
    writeFileSync(file, SEED);
    server = await createTestServer({
      contentDir,
      keepContentDir: true,
      debounce: 50,
      maxDebounce: 200,
    });
    const first = await openClient(server.port, docName, { resetOnCleanup: false });
    typeAfter(first.doc, first.ytext, 'second paragraph', ' saved before quitting');
    const saved = '# Doc\n\nfirst paragraph\n\nsecond paragraph saved before quitting\n';
    await pollUntil(() => fileHolds(file, saved), 8_000, 25, 'the save');
    await first.cleanup();
    client = undefined;
    await server.cleanup();
    server = undefined;

    const edited =
      '# Doc\n\nfirst paragraph edited while stopped\n\nsecond paragraph saved before quitting\n';
    writeFileSync(file, edited);
    server = await createTestServer({
      contentDir,
      keepContentDir: true,
      debounce: 50,
      maxDebounce: 200,
    });
    const restarted = server;
    await new Promise((resolve) => setImmediate(resolve));
    client = await createTestClient(restarted.port, docName);
    const reopened = client;
    await pollUntil(() => reopened.ytext.toString() === edited, 5_000, 25, 'the load');

    typeAfter(reopened.doc, reopened.ytext, 'quitting', ' and after');
    const final =
      '# Doc\n\nfirst paragraph edited while stopped\n\nsecond paragraph saved before quitting and after\n';
    await pollUntil(() => fileHolds(file, final), 8_000, 25, 'the save after restart');
    await deliverLateEcho(restarted, `${docName}.mdx`);
    expect(serverText(restarted, docName)).toBe(final);
    expect(readFileSync(file, 'utf-8')).toBe(final);
  });

  test('an echo of our own save delivered after the tracker window changes nothing', async () => {
    const { server: s, docName, file } = await startWithDoc();
    const c = await openClient(s.port, docName);
    typeAfter(c.doc, c.ytext, 'second paragraph', ' typed here');
    const saved = '# Doc\n\nfirst paragraph\n\nsecond paragraph typed here\n';
    await pollUntil(() => fileHolds(file, saved), 8_000, 25, 'the save');

    await deliverLateEcho(s, `${docName}.md`);

    expect(serverText(s, docName)).toBe(saved);
    expect(c.ytext.toString()).toBe(saved);
    expect(readFileSync(file, 'utf-8')).toBe(saved);
  });
});

async function startWithUnsavedEdit(
  saved: string,
  edit: { find: string; replace: string },
): Promise<{ server: TestServer; docName: string; file: string }> {
  const started = await createTestServer({
    debounce: 300_000,
    maxDebounce: 600_000,
    ...publication.options,
  });
  server = started;
  const docName = `receipt-collide-${randomUUID()}`;
  const file = join(started.contentDir, `${docName}.md`);
  await seedFile(started, file, saved);
  publication.hold(`${docName}.md`);
  client = await createTestClient(started.port, docName);
  const opened = client;
  await pollUntil(() => opened.ytext.toString() === saved, 5_000, 25, 'the seeded document');
  opened.doc.transact(() => {
    const at = opened.ytext.toString().indexOf(edit.find);
    opened.ytext.delete(at, edit.find.length);
    opened.ytext.insert(at, edit.replace);
  });
  await pollUntil(
    () => serverText(started, docName)?.includes(edit.replace) === true,
    5_000,
    25,
    'the unsaved edit to reach the server',
  );
  return { server: started, docName, file };
}

async function runPendingStore(target: TestServer, docName: string): Promise<void> {
  publication.release();
  const id = `onStoreDocument-${docName}`;
  if (target.hocuspocus.debouncer.isDebounced(id)) {
    await target.hocuspocus.debouncer.executeNow(id);
  }
  await recheckLocalFiles(target);
}

describe('compare before every Markdown write: an outside edit to the block being saved', () => {
  test('a person save keeps both versions of the block, live and on disk', async () => {
    const saved = '# Doc\n\nShared paragraph.\n\nTail.\n';
    const {
      server: s,
      docName,
      file,
    } = await startWithUnsavedEdit(saved, {
      find: 'Shared paragraph.',
      replace: 'Shared paragraph, edited here.',
    });
    const bothKeptBefore = getMetrics().reconcileBothKept;
    const outside = '# Doc\n\nShared paragraph, edited outside.\n\nTail.\n';

    writeFileSync(file, outside);
    await runPendingStore(s, docName);

    const bothKept =
      '# Doc\n\nShared paragraph, edited here.\n\nShared paragraph, edited outside.\n\nTail.\n';
    await expectDiskAndLiveToSettleOn(s, docName, file, bothKept);
    expect(getMetrics().reconcileBothKept).toBe(bothKeptBefore + 1);
  });

  test('a person save whose merge fails the fidelity check keeps the version here', async () => {
    const saved = '# Doc\n\nA\n\nB\n\nC\n';
    const {
      server: s,
      docName,
      file,
    } = await startWithUnsavedEdit(saved, {
      find: 'B\n\nC',
      replace: 'X\n\nB edited\n\nC',
    });
    const keptLiveBefore = getMetrics().reconcileKeptLive;
    const outside = '# Doc\n\nA\n\nX\n\nB\n\nC\n';

    writeFileSync(file, outside);
    await runPendingStore(s, docName);

    const here = '# Doc\n\nA\n\nX\n\nB edited\n\nC\n';
    await expectDiskAndLiveToSettleOn(s, docName, file, here);
    expect(getMetrics().reconcileKeptLive).toBe(keptLiveBefore + 1);
  });
});
