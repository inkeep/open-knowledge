import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DocNoticeListed, DocNoticesSuccessSchema } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  createPublicationHold,
  createTestClient,
  createTestServer,
  pollUntil,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
} from './test-harness';

const publication = createPublicationHold();
let server: TestServer | undefined;
let client: TestClient | undefined;
const homes: string[] = [];

afterEach(async () => {
  publication.release();
  await client?.cleanup();
  client = undefined;
  await server?.cleanup();
  server = undefined;
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function ownHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-engineless-home-')));
  homes.push(home);
  return home;
}

interface Rig {
  s: TestServer;
  c: TestClient;
  path: string;
}

const CASES = [
  {
    file: 'diagrams/flow.mmd',
    saved: 'graph TD\n  A-->B\n',
    edit: { find: 'A-->B', replace: 'A-->C' },
    outside: 'graph TD\n  A-->D\n',
  },
  {
    file: 'boards/plan.excalidraw',
    saved: '{"type":"excalidraw","version":2,"elements":[{"id":"a","type":"rectangle","x":0}]}\n',
    edit: { find: '"x":0', replace: '"x":10' },
    outside:
      '{"type":"excalidraw","version":2,"elements":[{"id":"a","type":"rectangle","x":20}]}\n',
  },
  {
    file: 'notes/todo.txt',
    saved: 'first line\nsecond line\n',
    edit: { find: 'second line', replace: 'second line, edited here' },
    outside: 'first line\nsecond line, edited outside\n',
  },
] as const;

function liveText(s: TestServer, documentPath: string): string | null {
  return s.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? null;
}

async function openSaved(
  file: string,
  saved: string,
  options: {
    keepContentDir?: boolean;
    home?: string;
  } = {},
): Promise<Rig> {
  const s = await createTestServer({
    debounce: 300_000,
    maxDebounce: 600_000,
    keepContentDir: options.keepContentDir,
    configHomedirOverride: options.home,
    ...publication.options,
  });
  server = s;
  const path = join(s.contentDir, file);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, saved, 'utf-8');
  const c = await createTestClient(s.port, file, {
    skipInvariantWatcher: true,
    resetOnCleanup: false,
    createOnStoreBacked: false,
  });
  client = c;
  await pollUntil(() => c.ytext.toString() === saved, 10_000, 25, `${file} to load`);
  await recheckLocalFiles(s);
  publication.hold(file);
  return { s, c, path };
}

function editInClient(c: TestClient, find: string, replace: string): void {
  c.doc.transact(() => {
    const at = c.ytext.toString().indexOf(find);
    c.ytext.delete(at, find.length);
    c.ytext.insert(at, replace);
  });
}

async function flushPendingStore(s: TestServer, documentPath: string): Promise<void> {
  publication.release();
  const id = `onStoreDocument-${documentPath}`;
  if (s.hocuspocus.debouncer.isDebounced(id)) {
    await s.hocuspocus.debouncer.executeNow(id);
  }
  await recheckLocalFiles(s);
}

async function noticesFor(s: TestServer, documentPath: string): Promise<DocNoticeListed[]> {
  const res = await fetch(`${s.baseUrl}/v1/local/doc-notices`);
  if (!res.ok) throw new Error(`Listing notices answered ${res.status}: ${await res.text()}`);
  const { items } = DocNoticesSuccessSchema.parse(await res.json());
  return items.filter((notice) => notice.kind !== 'unknown' && notice.path === documentPath);
}

describe('an outside write to a file with no merge engine, under unsaved edits', () => {
  for (const kase of CASES) {
    test(`${kase.file}: the save keeps the edits live and on disk and raises no notice`, async () => {
      const { s, c, path } = await openSaved(kase.file, kase.saved);
      const undo = new Y.UndoManager(c.ytext);
      editInClient(c, kase.edit.find, kase.edit.replace);
      const here = kase.saved.replace(kase.edit.find, kase.edit.replace);
      await pollUntil(
        () => liveText(s, kase.file) === here,
        10_000,
        25,
        'the edit to reach the server',
      );
      writeFileSync(path, kase.outside, 'utf-8');

      await flushPendingStore(s, kase.file);

      await pollUntil(
        () => readFileSync(path, 'utf-8') === here,
        10_000,
        25,
        'the save to write the edits',
      );
      expect(liveText(s, kase.file)).toBe(here);
      expect(c.ytext.toString()).toBe(here);
      expect(undo.undoStack).toHaveLength(1);
      expect(await noticesFor(s, kase.file)).toEqual([]);
      undo.undo();
      await pollUntil(() => liveText(s, kase.file) === kase.saved, 10_000, 25, 'the undo to land');
    });
  }
});

describe('an outside version that is not UTF-8', () => {
  const kase = CASES[2];
  const here = kase.saved.replace(kase.edit.find, kase.edit.replace);

  test('holds the save with a notice, leaves the file alone while held, and saves once the file changes', async () => {
    const home = ownHome();
    const rig = await openSaved(kase.file, kase.saved, { home });
    editInClient(rig.c, kase.edit.find, kase.edit.replace);
    await pollUntil(() => liveText(rig.s, kase.file) === here, 10_000, 25, 'the edit');
    const utf16 = Buffer.from('\ufefffirst line\r\n', 'utf16le');
    writeFileSync(rig.path, utf16);
    await flushPendingStore(rig.s, kase.file);
    await pollUntil(
      async () => (await noticesFor(rig.s, kase.file)).some((n) => n.kind === 'save_held'),
      10_000,
      25,
      'the held-save notice',
    );
    expect(await noticesFor(rig.s, kase.file)).toEqual([
      expect.objectContaining({ kind: 'save_held', cause: 'not_utf8' }),
    ]);
    await new Promise((settle) => setTimeout(settle, 400));
    await recheckLocalFiles(rig.s);
    expect(await noticesFor(rig.s, kase.file)).toEqual([
      expect.objectContaining({ kind: 'save_held', cause: 'not_utf8' }),
    ]);
    expect(readFileSync(rig.path).equals(utf16)).toBe(true);

    writeFileSync(rig.path, kase.outside, 'utf-8');
    await recheckLocalFiles(rig.s);

    await pollUntil(
      () => readFileSync(rig.path, 'utf-8') === here,
      10_000,
      25,
      'the save to land once the file changed',
    );
    expect(await noticesFor(rig.s, kase.file)).toEqual([]);
  });
});

describe('an outside write to an open, unedited file with no merge engine', () => {
  const kase = CASES[0];

  test('a focus re-read applies it live with no notice', async () => {
    const { s, c, path } = await openSaved(kase.file, kase.saved);
    const writeOutside = (): void => writeFileSync(path, kase.outside, 'utf-8');
    s.writeBeforeTargetedRefresh(writeOutside);

    const res = await fetch(`${s.baseUrl}/v1/local/documents/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [kase.file] }),
    });
    expect(await res.json()).toEqual({ found: 1 });

    await pollUntil(() => c.ytext.toString() === kase.outside, 10_000, 25, 'the re-read to apply');
    expect(await noticesFor(s, kase.file)).toEqual([]);
  });
});
