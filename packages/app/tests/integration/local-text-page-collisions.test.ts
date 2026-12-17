import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  fileTreeOpening,
  type LocalHostProbe,
  readLoadedDocument,
  withHarnessLocalHost,
} from './local-kind-characterization.test-helper';
import { assertAllConverged, createPageRequest, createTestClients } from './test-harness';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const TEXT_BYTES = 'Plain text\r\n\t[[notes]] stays text\n# not a heading';
const PAGE_SOURCE = '# The page\n\nPage **body**.\n';

const DIAGRAM_KINDS = [
  {
    name: 'flow.mmd',
    page: 'flow.mmd.md',
    text: 'graph TD\n  start --> finish\n',
  },
  {
    name: 'board.excalidraw',
    page: 'board.excalidraw.mdx',
    text: '{"type":"excalidraw","version":2,"elements":[]}\n',
  },
] as const;

const PAIRS = [
  { text: 'README', page: 'README.md' },
  { text: 'test.py', page: 'test.py.md' },
] as const;

async function servedText(probe: LocalHostProbe, path: string): Promise<string> {
  const response = await fetch(
    `http://127.0.0.1:${probe.port}/v1/brains/local/assets/download?path=${encodeURIComponent(path)}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  const body = await response.text();
  if (!response.ok)
    throw new Error(`The path download route for ${path} answered ${response.status}: ${body}`);
  return body;
}

function registeredPath(probe: LocalHostProbe, path: string): string | undefined {
  const registry = probe.server.localBrain.storage.docRegistry;
  const id = registry.idForPath(path);
  return id === undefined ? undefined : registry.pathForId(id);
}

async function expectPageWins(probe: LocalHostProbe, pair: (typeof PAIRS)[number]): Promise<void> {
  expect(registeredPath(probe, pair.page)).toBe(pair.page);
  expect(registeredPath(probe, pair.text)).toBeUndefined();
  expect(await fileTreeOpening(probe.port, pair.page)).toEqual({
    kind: 'document',
    documentPath: pair.page,
    editor: 'markdown',
  });
  await expect
    .poll(() => fileTreeOpening(probe.port, pair.text), { timeout: 15_000, interval: 100 })
    .toEqual({ kind: 'asset' });
  expect(await servedText(probe, pair.text)).toBe(TEXT_BYTES);
  const folder = probe.server.localBrain.project.folder;
  expect(await readFile(join(folder, pair.text), 'utf8')).toBe(TEXT_BYTES);
}

describe.each(PAIRS)('the text file $text beside the page $page on the local host', (pair) => {
  test('a page appearing on disk after the text document takes the name and leaves the file as it was', async () => {
    await withHarnessLocalHost(new Map([[pair.text, utf8(TEXT_BYTES)]]), async (probe) => {
      expect(registeredPath(probe, pair.text)).toBe(pair.text);
      await writeFile(join(probe.server.localBrain.project.folder, pair.page), PAGE_SOURCE);
      await expect
        .poll(() => registeredPath(probe, pair.page), { timeout: 15_000, interval: 100 })
        .toBe(pair.page);
      expect(await readLoadedDocument(probe, pair.page)).toMatchObject({ source: PAGE_SOURCE });
      await expectPageWins(probe, pair);
    });
  });

  test('a text file appearing on disk after the page stays a read-only file', async () => {
    await withHarnessLocalHost(new Map([[pair.page, utf8(PAGE_SOURCE)]]), async (probe) => {
      await writeFile(join(probe.server.localBrain.project.folder, pair.text), TEXT_BYTES);
      await expect
        .poll(() => fileTreeOpening(probe.port, pair.text), { timeout: 15_000, interval: 100 })
        .toEqual({ kind: 'asset' });
      await probe.server.localBrain.files.reconcile();
      expect(await readLoadedDocument(probe, pair.page)).toMatchObject({ source: PAGE_SOURCE });
      await expectPageWins(probe, pair);
    });
  });

  test('creating the page while the text document exists keeps the page and turns the text file read-only', async () => {
    await withHarnessLocalHost(new Map([[pair.text, utf8(TEXT_BYTES)]]), async (probe) => {
      const response = await createPageRequest(probe.port, { path: pair.page });
      expect(response.status, await response.text()).toBeLessThan(300);
      await probe.server.localBrain.files.reconcile();
      await expectPageWins(probe, pair);
    });
  });
});

describe.each(DIAGRAM_KINDS)('the diagram-shaped logical name $name', ({ name, page, text }) => {
  test('bridges its Markdown page suffix across two clients', async () => {
    await withHarnessLocalHost(new Map([[page, utf8(PAGE_SOURCE)]]), async (probe) => {
      expect(registeredPath(probe, page)).toBe(page);
      const clients = await createTestClients(probe.port, {
        count: 2,
        documentPath: page,
        perClientOptions: { resetOnCleanup: false },
      });
      try {
        expect(clients.map((client) => client.ytext.toString())).toEqual([
          PAGE_SOURCE,
          PAGE_SOURCE,
        ]);
        await assertAllConverged(clients);
        expect(clients.every((client) => client.fragment.length > 0)).toBe(true);
      } finally {
        for (const client of clients) await client.cleanup();
      }
    });
  });

  test('keeps its genuine text document bytes unbridged across two clients', async () => {
    await withHarnessLocalHost(new Map([[name, utf8(text)]]), async (probe) => {
      expect(registeredPath(probe, name)).toBe(name);
      const clients = await createTestClients(probe.port, {
        count: 2,
        documentPath: name,
        perClientOptions: {
          skipInvariantWatcher: true,
          resetOnCleanup: false,
          createOnStoreBacked: false,
        },
      });
      try {
        expect(clients.map((client) => client.ytext.toString())).toEqual([text, text]);
        expect(clients.map((client) => client.fragment.length)).toEqual([0, 0]);
      } finally {
        for (const client of clients) await client.cleanup();
      }
    });
  });
});
