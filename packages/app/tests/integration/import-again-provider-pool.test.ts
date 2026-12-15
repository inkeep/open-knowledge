import './idb-preload';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { holdFirstOpenCheck } from '../../../node-sqlite-host/src/first-open-window.test-helper';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { readRecoveredEdits } from '../../src/editor/recovered-edits';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import {
  createTestServer,
  pollUntil,
  seedPoolServerInstanceId,
  type TestServer,
} from './test-harness';

const REFUSED_EDIT = 'Typed while the copy was failing: IMPORT-AGAIN-EDIT-3f9a';
const NOTES = '# Launch notes\n\nThe paragraph the import copies.\n';
const LATER_PAGE = '# Later page\n\nWritten to disk after the check failed.\n';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  vi.clearAllMocks();
}, 60_000);

async function failedServer(): Promise<TestServer> {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-import-again-pool-')));
  cleanups.push(() => rmSync(contentDir, { recursive: true, force: true }));
  writeFileSync(join(contentDir, 'notes.md'), NOTES, 'utf-8');
  const check = holdFirstOpenCheck();
  cleanups.push(() => check.release());
  const booting = createTestServer({ contentDir, keepFailedFirstOpen: true });
  await check.checking;
  check.fail('notes.md');
  const server = await booting;
  cleanups.push(() => server.cleanup());
  return server;
}

async function importAgain(server: TestServer): Promise<void> {
  const next = new Promise<{ readonly opening: Promise<void> }>((resolve, reject) => {
    const stop = server.onImportAgain((event) => {
      stop();
      if (event.kind === 'opening') resolve(event);
      else reject(event.error);
    });
  });
  const response = await fetch(`${server.baseUrl}/v1/local/brain-open/retry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(await response.json()).toEqual({ started: true });
  await (await next).opening;
}

function textOf(pool: ProviderPool): string | undefined {
  return pool.getActive()?.provider.document.getText('source').toString();
}

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

test('after Import again a page open in the pool shows its re-imported file once, and an edit the failed copy refused comes back as a recovered edit', async () => {
  const server = await failedServer();
  const pool = new ProviderPool(3, `${server.wsUrl}/collab`);
  cleanups.push(() => pool.dispose());
  await seedPoolServerInstanceId(server, pool);
  pool.open('notes.md');
  pool.setActive('notes.md');
  await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
  const failedEntry = pool.getActive();
  if (failedEntry === undefined) throw new Error('Expected the pool to open the page');
  const stored = textOf(pool) ?? '';
  expect(stored).toBe(NOTES);
  failedEntry.provider.document.getText('source').insert(stored.length, `\n${REFUSED_EDIT}\n`);
  await pollUntil(() => failedEntry.provider.unsyncedChanges > 0, 5_000, 50);
  writeFileSync(join(server.contentDir, 'later.md'), LATER_PAGE, 'utf-8');

  await importAgain(server);
  await pollUntil(
    () => pool.getActive() !== failedEntry && pool.getActive()?.provider.isSynced === true,
    30_000,
    50,
  );

  const text = textOf(pool) ?? '';
  expect(readFileSync(join(server.contentDir, 'notes.md'), 'utf-8')).toBe(NOTES);
  expect(text).toBe(NOTES);
  expect(occurrences(text, '# Launch notes')).toBe(1);
  expect(occurrences(text, 'The paragraph the import copies.')).toBe(1);
  const copies = await readRecoveredEdits({ namespace: null, storageScope: localBrainScope() });
  expect(copies).toHaveLength(1);
  expect(copies[0]?.reason).toBe('document-changed');
  expect(copies[0]?.markdown).toContain(REFUSED_EDIT);

  pool.open('later.md');
  pool.setActive('later.md');
  await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
  expect(textOf(pool)).toBe(LATER_PAGE);
}, 120_000);
