import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  createPublicApiClient,
  knownRows,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import type { ListedFile } from '@inkeep/openknowledge-core/schemas/api';
import { afterAll, assert, beforeAll, expect, onTestFinished, test } from 'vitest';
import { listedNameOf } from './files-listing.test-helper.ts';
import {
  bootFolderHostRig,
  type FolderHostRig,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';

let rig: FolderHostRig;
let api: PublicApiClient;
let bootStartedAt: number;

beforeAll(async () => {
  bootStartedAt = Date.now();
  rig = await bootFolderHostRig({
    'alpha.md': '# Alpha\n\nA short page.\n',
    'notes/plan.md': '# Plan\n\nA page in a folder.\n',
    'media/logo.png': 'not-a-real-png-but-twenty-nine',
    'dist/generated.md': '# Generated\n',
  });
  api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: rig.url,
  });
  expect(await rig.host.settleProjection(10_000)).toBe(true);
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

function takenInSinceBoot(createdAt: string | null | undefined): boolean {
  return (
    createdAt !== null &&
    createdAt !== undefined &&
    Date.parse(createdAt) >= bootStartedAt &&
    Date.parse(createdAt) <= Date.now()
  );
}

async function spaceTimeOf(path: string): Promise<string> {
  const documents = await api.brains.usage.documents.list({ brainId: 'local' });
  const listed = documents.items.find((item) => item.path === path);
  assert.isDefined(listed, `${path} is in the usage list`);
  return listed.createdAt;
}

async function listedFiles(client: PublicApiClient): Promise<ListedFile[]> {
  const answer = await client.brains.files.list({
    params: { brainId: 'local' },
    query: { recursive: true, limit: 5000 },
  });
  assert(answer.status === 200, 'the listing answers a page');
  return knownRows(answer.body.items);
}

test('the recursive listing answers, for every folder, document and asset, when the brain took it in', async () => {
  const items = await listedFiles(api);
  const byPath = new Map(items.map((entry) => [listedNameOf(entry), entry]));
  expect([...byPath.keys()].sort()).toEqual([
    'alpha',
    'media',
    'media/logo.png',
    'notes',
    'notes/plan',
  ]);
  for (const entry of items) expect(takenInSinceBoot(entry.createdAt)).toBe(true);
  expect(byPath.get('alpha')?.createdAt).toBe(await spaceTimeOf('alpha.md'));
  expect(byPath.get('notes/plan')?.createdAt).toBe(await spaceTimeOf('notes/plan.md'));
});

test('the listing answers, for a linked page, file and folder, the time the brain took in each link', async () => {
  const sandbox = await makeFolderHostSandbox({
    'page.md': '# Page\n',
    'media/logo.png': 'not-a-real-png',
    'guides/start.md': '# Start\n',
  });
  onTestFinished(() => sandbox.close());
  symlinkSync('page.md', join(sandbox.folder, 'linked-page.md'));
  symlinkSync('media/logo.png', join(sandbox.folder, 'linked-logo.png'));
  symlinkSync('guides', join(sandbox.folder, 'linked-guides'));
  const host = await sandbox.start();
  expect(await host.settleProjection(10_000)).toBe(true);
  const linked = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: host.url,
  });

  const links = new Map(
    (await listedFiles(linked)).flatMap((entry) =>
      entry.kind === 'symlink' ? [[entry.path, entry.createdAt] as const] : [],
    ),
  );
  expect([...links.keys()].sort()).toEqual(['linked-guides', 'linked-logo.png', 'linked-page.md']);
  for (const createdAt of links.values()) expect(takenInSinceBoot(createdAt)).toBe(true);
}, 60_000);
