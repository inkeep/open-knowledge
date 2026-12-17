import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LocalApiClientOptions } from '@inkeep/openknowledge-core/local-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { fetchDocNotices } from '../../src/hooks/use-doc-notices';
import {
  agentWriteMd,
  createPublicationHold,
  createTestClient,
  createTestServer,
  fetchDocumentContent,
  getServerState,
  pollUntil,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
} from './test-harness';

const SAVED = '# Doc\n\nShared paragraph.\n\nTail.\n';

const localServer = vi.hoisted(() => ({ origin: undefined as string | undefined }));

vi.mock('../../src/lib/local-api-client', async () => {
  const { createLocalApiClient } = await import('@inkeep/openknowledge-core/local-api');
  return {
    connectLocalApi: async (options: Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'>) =>
      localServer.origin === undefined
        ? undefined
        : createLocalApiClient({ ...options, origin: localServer.origin }),
  };
});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  localServer.origin = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openUnsavedPage(): Promise<{
  server: TestServer;
  publication: ReturnType<typeof createPublicationHold>;
  client: TestClient;
  documentPath: string;
  file: string;
  movedName: string;
  moved: string;
}> {
  const publication = createPublicationHold();
  const server = await createTestServer({
    ...publication.options,
    debounce: 300_000,
    maxDebounce: 600_000,
  });
  cleanups.push(() => server.cleanup());
  cleanups.push(() => publication.release());
  localServer.origin = server.baseUrl;
  const stem = `outside-move-${randomUUID()}`;
  const documentPath = `${stem}.md`;
  const file = join(server.contentDir, documentPath);
  await agentWriteMd(server, SAVED, { documentPath, position: 'replace' });
  await pollUntil(
    () => existsSync(file) && readFileSync(file, 'utf-8') === SAVED,
    10_000,
    25,
    'the seeded document to reach disk',
  );
  publication.hold(documentPath);
  const client = await createTestClient(server.port, documentPath, { skipInvariantWatcher: true });
  cleanups.push(() => client.cleanup());
  await pollUntil(() => client.ytext.toString() === SAVED, 10_000, 25, 'the client to load');
  const movedName = `${stem}-moved.md`;
  return {
    server,
    publication,
    client,
    documentPath,
    file,
    movedName,
    moved: join(server.contentDir, movedName),
  };
}

async function typeUnsaved(
  rig: Pick<Awaited<ReturnType<typeof openUnsavedPage>>, 'server' | 'client' | 'documentPath'>,
  line: string,
): Promise<void> {
  rig.client.ytext.insert(rig.client.ytext.length, `\n${line}\n`);
  await pollUntil(
    () => getServerState(rig.server, rig.documentPath)?.ytext.toString().includes(line) ?? false,
    10_000,
    25,
    `"${line}"`,
  );
}

async function contentOf(server: TestServer, documentPath: string): Promise<string> {
  const response = await fetchDocumentContent(server.port, documentPath);
  if (response.status !== 200) return '';
  return ((await response.json()) as { content?: string }).content ?? '';
}

async function awaitMovedTo(client: TestClient, movedName: string): Promise<void> {
  await pollUntil(
    () => client.doc.getMap('lifecycle').get('status') === 'renamed',
    15_000,
    25,
    'the open editor to be told of the move',
  );
  expect(client.doc.getMap('lifecycle').get('newPath')).toBe(movedName);
}

describe('an open document with unsaved typing whose file moves outside the app', () => {
  test('the moved document carries the typing that was not saved yet', async () => {
    const rig = await openUnsavedPage();
    await typeUnsaved(rig, 'Typed before the move.');
    expect(readFileSync(rig.file, 'utf-8')).toBe(SAVED);

    renameSync(rig.file, rig.moved);
    await pollUntil(
      async () => (await contentOf(rig.server, rig.movedName)).includes('Typed before the move.'),
      10_000,
      25,
      'the moved document to carry the typing',
    );
    await awaitMovedTo(rig.client, rig.movedName);
    expect(await contentOf(rig.server, rig.movedName)).toContain('Shared paragraph.');
    expect(existsSync(rig.file)).toBe(false);
  }, 60_000);

  test('a move with an edit outside merges the edit with the typing', async () => {
    const rig = await openUnsavedPage();
    await typeUnsaved(rig, 'Typed before the move and edit.');

    renameSync(rig.file, rig.moved);
    writeFileSync(rig.moved, '# Doc\n\nShared paragraph.\n\nTail, edited outside.\n');
    await awaitMovedTo(rig.client, rig.movedName);
    await pollUntil(
      async () => {
        const moved = await contentOf(rig.server, rig.movedName);
        return (
          moved.includes('Typed before the move and edit.') && moved.includes('edited outside')
        );
      },
      10_000,
      25,
      'the typing and the outside edit to merge in the moved document',
    );
    expect(existsSync(rig.file)).toBe(false);
  }, 60_000);

  test('a notice on the document follows it to its new name', async () => {
    const rig = await openUnsavedPage();
    rig.client.doc.transact(() => {
      const at = rig.client.ytext.toString().indexOf('Shared paragraph.');
      rig.client.ytext.delete(at, 'Shared paragraph.'.length);
      rig.client.ytext.insert(at, 'Shared paragraph, edited here.');
    });
    await pollUntil(
      () =>
        getServerState(rig.server, rig.documentPath)?.ytext.toString().includes('edited here') ??
        false,
    );
    writeFileSync(rig.file, '# Doc\n\nShared paragraph, edited outside.\n\nTail.\n');
    await recheckLocalFiles(rig.server);
    await pollUntil(
      async () =>
        ((await fetchDocNotices()) ?? []).some(
          (notice) => notice.kind !== 'unknown' && notice.path === rig.documentPath,
        ),
      10_000,
      50,
      'the both-kept notice',
    );

    renameSync(rig.file, rig.moved);
    await awaitMovedTo(rig.client, rig.movedName);
    await pollUntil(
      async () =>
        ((await fetchDocNotices()) ?? []).some(
          (notice) => notice.kind !== 'unknown' && notice.path === rig.movedName,
        ),
      10_000,
      50,
      'the notice at the new name',
    );

    const notices = (await fetchDocNotices()) ?? [];
    expect(
      notices.filter((notice) => notice.kind !== 'unknown' && notice.path === rig.documentPath),
    ).toEqual([]);
    expect(
      notices.filter((notice) => notice.kind !== 'unknown' && notice.path === rig.movedName),
    ).toEqual([expect.objectContaining({ kind: 'both_kept', file: rig.movedName })]);
  }, 60_000);
});

describe('an open document with unsaved typing whose file is deleted outside the app', () => {
  test('the folder host keeps the typing and writes the file back', async () => {
    const rig = await openUnsavedPage();
    await typeUnsaved(rig, 'Typed before the delete.');
    expect(readFileSync(rig.file, 'utf-8')).toBe(SAVED);

    rmSync(rig.file);

    const kept = `${SAVED}\nTyped before the delete.\n`;
    await recheckLocalFiles(rig.server);
    expect(existsSync(rig.file)).toBe(false);
    expect(await contentOf(rig.server, rig.documentPath)).toBe(kept);
    expect(rig.client.doc.getMap('lifecycle').get('status')).toBeUndefined();

    rig.publication.release();
    await recheckLocalFiles(rig.server);
    await pollUntil(
      () => existsSync(rig.file) && readFileSync(rig.file, 'utf-8') === kept,
      10_000,
      25,
      'the file to come back with the typing',
    );
    expect(await contentOf(rig.server, rig.documentPath)).toBe(kept);
  }, 60_000);
});
