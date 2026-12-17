import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { createInspectableServer, type InspectableServer, pollUntil } from './test-harness';

const TEST_TIMEOUT_MS = 60_000;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function bootLocal(): Promise<InspectableServer> {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-text-own-save-')));
  cleanups.push(() => rmSync(contentDir, { recursive: true, force: true }));
  const server = await createInspectableServer({ contentDir, keepContentDir: true });
  cleanups.push(() => server.shutdown());
  return server;
}

async function rescanFiles(port: number): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/api/test-rescan-files`, { method: 'POST' });
  expect(res.status).toBe(200);
}

interface EditingClient {
  readonly source: Y.Text;
  readonly refusals: string[];
  readonly closes: string[];
}

async function openClient(port: number, documentPath: string): Promise<EditingClient> {
  const document = new Y.Doc();
  const refusals: string[] = [];
  const closes: string[] = [];
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${port}/collab`,
    name: documentPath,
    document,
    onAuthenticationFailed: ({ reason }) => refusals.push(reason),
    onClose: ({ event }) => closes.push(`${event.code} ${event.reason}`),
  });
  cleanups.push(() => {
    provider.destroy();
    document.destroy();
  });
  await new Promise<void>((resolve) => {
    if (provider.isSynced) resolve();
    else provider.on('synced', () => resolve());
  });
  return { source: document.getText('source'), refusals, closes };
}

const readDisk = (server: InspectableServer, relPath: string): string =>
  readFileSync(join(server.contentDir, relPath), 'utf8');

describe('saving an on-disk text document on a local brain', () => {
  const cases = [
    { relPath: 'ctl/plain.txt', seed: 'alpha\nbeta\n', anchor: 'alpha'.length },
    {
      relPath: 'parity/board.excalidraw',
      seed: '{\n  "type": "excalidraw",\n  "version": 2,\n  "elements": []\n}\n',
      anchor: 1,
    },
  ] as const;

  test.each(cases)(
    'the folder sync reading back its own save of $relPath keeps the session, so the next edit saves too',
    async ({ relPath, seed, anchor }) => {
      const server = await bootLocal();
      mkdirSync(join(server.contentDir, relPath, '..'), { recursive: true });
      writeFileSync(join(server.contentDir, relPath), seed);
      await rescanFiles(server.port);

      const client = await openClient(server.port, relPath);
      expect(client.source.toString()).toBe(seed);

      client.source.insert(anchor, ' first-edit');
      await pollUntil(() => readDisk(server, relPath).includes(' first-edit'), 15_000, 50);
      await rescanFiles(server.port);

      client.source.insert(anchor, ' second-edit');
      await pollUntil(() => readDisk(server, relPath).includes(' second-edit'), 15_000, 50);

      expect(readDisk(server, relPath)).toBe(client.source.toString());
      expect(client.refusals).toEqual([]);
      expect(client.closes).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'an outside save to an open text document reaches the editor without resetting it',
    async () => {
      const server = await bootLocal();
      const relPath = 'ctl/notes.txt';
      mkdirSync(join(server.contentDir, 'ctl'), { recursive: true });
      writeFileSync(join(server.contentDir, relPath), 'alpha\n');
      await rescanFiles(server.port);
      const client = await openClient(server.port, relPath);

      writeFileSync(join(server.contentDir, relPath), 'alpha\nfrom another editor\n');
      await rescanFiles(server.port);
      await pollUntil(
        () => client.source.toString() === 'alpha\nfrom another editor\n',
        15_000,
        50,
      );

      client.source.insert(0, 'typed ');
      await pollUntil(() => readDisk(server, relPath).startsWith('typed alpha'), 15_000, 50);
      expect(readDisk(server, relPath)).toBe('typed alpha\nfrom another editor\n');
      expect(client.refusals).toEqual([]);
      expect(client.closes).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});

test('a socket refused for an unlisted connection type adds nothing to the brain, and one that names none opens', async () => {
  const server = await bootLocal();
  writeFileSync(join(server.contentDir, 'unlisted.txt'), 'alpha\n');
  const listed = async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/brains/local/files`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status).toBe(200);
    return (await response.text()).includes('unlisted.txt');
  };
  const document = new Y.Doc();
  const refused = Promise.withResolvers<string>();
  const mistyped = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'made-up' }),
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: 'unlisted.txt',
    document,
    onAuthenticationFailed: ({ reason }) => refused.resolve(reason),
    onSynced: () => refused.resolve('synced'),
  });
  cleanups.push(() => {
    mistyped.destroy();
    document.destroy();
  });
  expect(await refused.promise).toBe('client-outdated');
  expect(await listed()).toBe(false);

  const untypedDocument = new Y.Doc();
  const opened = Promise.withResolvers<string>();
  const untyped = new HocuspocusProvider({
    token: JSON.stringify({}),
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: 'unlisted.txt',
    document: untypedDocument,
    onAuthenticationFailed: ({ reason }) => opened.resolve(reason),
    onSynced: () => opened.resolve('synced'),
  });
  cleanups.push(() => {
    untyped.destroy();
    untypedDocument.destroy();
  });
  expect(await opened.promise).toBe('synced');
  expect(await listed()).toBe(true);
});
