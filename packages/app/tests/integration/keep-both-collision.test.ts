import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getMetrics } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test } from 'vitest';
import {
  agentWriteMd,
  agentWriteMdRequest,
  createPublicationHold,
  createTestClient,
  createTestServer,
  pollUntil,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
} from './test-harness';

let server: TestServer | undefined;
let client: TestClient | undefined;
const publication = createPublicationHold();

afterEach(async () => {
  publication.release();
  await client?.cleanup();
  client = undefined;
  await server?.cleanup();
  server = undefined;
});

function liveText(s: TestServer, docName: string): string {
  return s.hocuspocus.documents.get(docName)?.getText('source').toString() ?? '';
}

async function openWithUnsavedEdit(
  docName: string,
  saved: string,
  edit: { find: string; replace: string },
): Promise<{ s: TestServer; c: TestClient; file: string }> {
  const s = await createTestServer({
    debounce: 300_000,
    maxDebounce: 600_000,
    ...publication.options,
  });
  server = s;
  const file = join(s.contentDir, `${docName}.md`);
  await agentWriteMd(s.port, saved, { docName, position: 'replace' });
  await pollUntil(
    () => existsSync(file) && readFileSync(file, 'utf-8') === saved,
    10_000,
    25,
    'the seeded document to reach disk',
  );
  publication.hold(`${docName}.md`);
  const c = await createTestClient(s.port, docName);
  client = c;
  await pollUntil(() => c.ytext.toString() === saved);
  c.doc.transact(() => {
    const at = c.ytext.toString().indexOf(edit.find);
    c.ytext.delete(at, edit.find.length);
    c.ytext.insert(at, edit.replace);
  });
  await pollUntil(() => liveText(s, docName).includes(edit.replace));
  return { s, c, file };
}

async function flushPendingStore(s: TestServer, docName: string): Promise<void> {
  publication.release();
  const id = `onStoreDocument-${docName}`;
  if (s.hocuspocus.debouncer.isDebounced(id)) {
    await s.hocuspocus.debouncer.executeNow(id);
  }
  await recheckLocalFiles(s);
}

const SAVED = '# Doc\n\nShared paragraph.\n\nTail.\n';
const EDITED_OUTSIDE = '# Doc\n\nShared paragraph, edited outside.\n\nTail.\n';
const BOTH_KEPT =
  '# Doc\n\nShared paragraph, edited here.\n\nShared paragraph, edited outside.\n\nTail.\n';
const PARAGRAPH_EDIT = { find: 'Shared paragraph.', replace: 'Shared paragraph, edited here.' };

const CHECK_SAVED = '# Doc\n\nA\n\nB\n\nC\n';
const CHECK_HERE = '# Doc\n\nA\n\nX\n\nB edited\n\nC\n';
const CHECK_OUTSIDE = '# Doc\n\nA\n\nX\n\nB\n\nC\n';
const CHECK_EDIT = { find: 'B\n\nC', replace: 'X\n\nB edited\n\nC' };

describe('an outside edit to the block being edited here keeps both versions', () => {
  test('the watcher lands both versions live and on disk and raises nothing', async () => {
    const docName = `keep-both-${randomUUID()}`;
    const { s, c, file } = await openWithUnsavedEdit(docName, SAVED, PARAGRAPH_EDIT);
    const conflictsBefore = getMetrics().conflictCount;

    writeFileSync(file, EDITED_OUTSIDE);
    await recheckLocalFiles(s);

    await pollUntil(() => liveText(s, docName) === BOTH_KEPT, 10_000, 25, 'both versions live');
    await pollUntil(
      () => c.ytext.toString() === BOTH_KEPT,
      5_000,
      25,
      'both versions on the client',
    );
    await flushPendingStore(s, docName);
    await pollUntil(() => readFileSync(file, 'utf-8') === BOTH_KEPT, 5_000, 25, 'both on disk');
    expect(getMetrics().conflictCount).toBe(conflictsBefore);
  }, 60_000);

  test('a merge that fails the fidelity check keeps the version here live and on disk', async () => {
    const docName = `keep-live-${randomUUID()}`;
    const { s, file } = await openWithUnsavedEdit(docName, CHECK_SAVED, CHECK_EDIT);
    const keptLiveBefore = getMetrics().reconcileKeptLive;

    writeFileSync(file, CHECK_OUTSIDE);
    await recheckLocalFiles(s);
    await pollUntil(
      () => getMetrics().reconcileKeptLive > keptLiveBefore,
      10_000,
      25,
      'the keep-live path to run',
    );
    await flushPendingStore(s, docName);
    await pollUntil(() => readFileSync(file, 'utf-8') === CHECK_HERE, 5_000, 25, 'live on disk');

    expect(liveText(s, docName)).toBe(CHECK_HERE);
  }, 60_000);
});

async function writeOverOutsideEdit(
  saved: string,
  edit: { find: string; replace: string },
  outside: string,
  docName: string,
): Promise<{ s: TestServer; file: string; res: Response }> {
  publication.holdIntake(`${docName}.md`);
  const { s, file } = await openWithUnsavedEdit(docName, saved, edit);
  writeFileSync(file, outside);
  publication.releasePublication();
  const res = await agentWriteMdRequest(s, {
    docName,
    markdown: 'Agent line.\n',
    position: 'append',
  });
  return { s, file, res };
}

describe('an agent write over an outside edit to the block being edited here', () => {
  test('lands on both versions and answers both-kept, saved, with re-read as the next step', async () => {
    const docName = `agent-keep-both-${randomUUID()}`;
    const { s, file, res } = await writeOverOutsideEdit(
      SAVED,
      PARAGRAPH_EDIT,
      EDITED_OUTSIDE,
      docName,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      type?: string;
      title?: string;
      detail?: string;
      outcome?: string;
      saved?: boolean;
      nextStep?: string;
      warnings?: Array<{ code: string; detail: string }>;
    };
    expect(body).toMatchObject({ outcome: 'both_kept', saved: true, nextStep: 're_read' });
    expect(readFileSync(file, 'utf-8')).toContain('Agent line.');
    const reconciled = body.warnings?.find((w) => w.code === 'disk_edit_reconciled');
    expect(reconciled?.detail).toContain('do not retry it');

    const live = liveText(s, docName);
    expect(live.startsWith(BOTH_KEPT.trimEnd())).toBe(true);
    expect(live).toContain('Agent line.');
    await pollUntil(() => readFileSync(file, 'utf-8') === liveText(s, docName), 5_000, 25, 'disk');
  }, 60_000);

  test('a merge that fails the fidelity check lands the write on the version here and answers merged-first', async () => {
    const docName = `agent-keep-live-${randomUUID()}`;
    const { s, file, res } = await writeOverOutsideEdit(
      CHECK_SAVED,
      CHECK_EDIT,
      CHECK_OUTSIDE,
      docName,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      outcome?: string;
      saved?: boolean;
      nextStep?: string;
      warnings?: Array<{ code: string; detail: string }>;
    };
    expect(body).toMatchObject({ outcome: 'merged_first', saved: true, nextStep: 're_read' });
    expect(body.warnings?.find((w) => w.code === 'disk_edit_reconciled')?.detail).toContain(
      'the version here was kept',
    );

    const live = liveText(s, docName);
    expect(live.startsWith(CHECK_HERE.trimEnd())).toBe(true);
    expect(live).toContain('Agent line.');
    await pollUntil(() => readFileSync(file, 'utf-8') === liveText(s, docName), 5_000, 25, 'disk');
  }, 60_000);

  test('a write whose save to the file is still held answers projection-held, not saved, with re-read as the next step', async () => {
    const docName = `agent-held-${randomUUID()}`;
    publication.holdIntake(`${docName}.md`);
    const { s, file } = await openWithUnsavedEdit(docName, SAVED, PARAGRAPH_EDIT);

    const res = await agentWriteMdRequest(s, {
      docName,
      markdown: 'Agent line.\n',
      position: 'append',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      outcome: 'projection_held',
      saved: false,
      nextStep: 're_read',
    });
    expect(liveText(s, docName)).toContain('Agent line.');
    expect(readFileSync(file, 'utf-8')).toBe(SAVED);
  }, 60_000);
});
