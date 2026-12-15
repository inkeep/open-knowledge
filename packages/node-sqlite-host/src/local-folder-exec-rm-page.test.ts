import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { connectFetchMcpClient, waitWithinTestBudget } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import {
  bootFolderHostRig,
  call,
  documentHistory,
  type FolderHostSandbox,
  newestVersion,
  onDisk,
  writeAsAgent,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const sandboxes: FolderHostSandbox[] = [];

const livePages = (host: LocalFolderHost): string[] =>
  [...host.localBrain.storage.docRegistry.list()].sort();

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

async function execAsAgent(host: LocalFolderHost, command: string) {
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  try {
    const result = await client.callTool({ name: 'exec', arguments: { command } });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
  } finally {
    await client.close();
  }
}

function pageId(host: LocalFolderHost, name: DocumentPath): string | undefined {
  return host.localBrain.storage.docRegistry.idForPath(name);
}

async function trashEntries(host: LocalFolderHost) {
  const listed = await call(host, 'GET', 'trash');
  expect(listed.status).toBe(200);
  return listed.body.items as { id: string; kind: string; path: string }[];
}

test('an agent rm of a page leaves one entry that restores the same page with its history and comments', async () => {
  const rig = await bootFolderHostRig({
    'notes/a.md': '# A\n\nThe quick brown fox.\n',
    'notes/b.md': '# B\n',
  });
  sandboxes.push(rig);
  const { host } = rig;
  await host.opening;
  const imported = await newestVersion(host, 'notes/a.md');
  await writeAsAgent(host, 'notes/a', '# A\n\nThe quick brown fox jumps.\n');
  const idBefore = pageId(host, storedDocumentPath('notes/a.md'));
  expect(idBefore).toEqual(expect.any(String));
  const historyBefore = await documentHistory(host, 'notes/a.md');
  expect(historyBefore.versions[0]?.version).not.toBe(imported);
  const comments = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  }).brains.comments;
  const created = await comments.create({
    brainId: 'local',
    idempotencyKey: crypto.randomUUID(),
    documentId: idBefore ?? '',
    target: { kind: 'text', quote: 'quick brown fox' },
    visibility: 'shared',
    body: 'Which fox?',
  });

  await execAsAgent(host, 'rm notes/a.md');
  await waitWithinTestBudget(
    'the removed page reaching the trash',
    async () => (await trashEntries(host)).some((entry) => entry.path === 'notes/a.md'),
    { timeoutMs: 30_000 },
  );

  const entries = await trashEntries(host);
  expect(entries.map(({ kind, path }) => ({ kind, path }))).toEqual([
    { kind: 'document', path: 'notes/a.md' },
  ]);
  expect(await onDisk(join(rig.folder, 'notes/a.md'))).toBeNull();
  expect(livePages(host)).toEqual(['notes/b.md']);

  const restored = await call(
    host,
    'POST',
    `trash/${encodeURIComponent(entries[0]?.id ?? '')}/restore`,
    {},
  );
  expect(restored.status, JSON.stringify(restored.body)).toBe(200);
  await host.localBrain.files.reconcile();

  expect(await readFile(join(rig.folder, 'notes/a.md'), 'utf8')).toBe(
    '# A\n\nThe quick brown fox jumps.\n',
  );
  expect(pageId(host, storedDocumentPath('notes/a.md'))).toBe(idBefore);
  expect(await documentHistory(host, 'notes/a.md')).toEqual(historyBefore);
  const threads = await comments.list({ brainId: 'local', documentId: idBefore ?? '' });
  expect(threads.items.map((thread) => [thread.id, thread.path])).toEqual([
    [created.id, 'notes/a.md'],
  ]);
  expect(threads.items[0]?.messages.map((message) => message.body)).toEqual(['Which fox?']);
  expect(await trashEntries(host)).toEqual([]);
}, 60_000);
