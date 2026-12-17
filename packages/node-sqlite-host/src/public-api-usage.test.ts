import {
  createPublicApiClient,
  knownRows,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { ACCEPTED_RESOURCE_ID_PATTERNS } from '@inkeep/openknowledge-core/resource-ids';
import { afterAll, assert, beforeAll, expect, test, vi } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const FILES = {
  'alpha.md': '# Alpha\n\nA short page.\n',
  'notes/plan.md': '# Plan\n\nA longer page with a few more words in it than alpha has.\n',
  'media/logo.png': 'not-a-real-png-but-twenty-nine',
};

let rig: FolderHostRig;
let api: PublicApiClient;
let bootStartedAt: number;

beforeAll(async () => {
  bootStartedAt = Date.now();
  rig = await bootFolderHostRig(FILES);
  api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: rig.url,
  });
  expect(await rig.host.settleProjection(10_000)).toBe(true);
  await vi.waitFor(
    async () => {
      const { breakdown } = await api.brains.usage.get({
        brainId: 'local',
        includeBreakdown: true,
      });
      expect(breakdown?.textBytes).toBe(
        Buffer.byteLength(FILES['alpha.md']) + Buffer.byteLength(FILES['notes/plan.md']),
      );
    },
    { timeout: 15_000, interval: 50 },
  );
}, 60_000);

function takenInSinceBoot(createdAt: string | undefined): boolean {
  return (
    createdAt !== undefined &&
    Date.parse(createdAt) >= bootStartedAt &&
    Date.parse(createdAt) <= Date.now()
  );
}

afterAll(async () => {
  await rig?.close();
});

test('a plain usage read carries no breakdown, and includeBreakdown splits the total into its parts', async () => {
  const plain = await api.brains.usage.get({ brainId: 'local' });
  expect(plain).not.toHaveProperty('breakdown');

  const measured = await api.brains.usage.get({ brainId: 'local', includeBreakdown: true });
  const { breakdown } = measured;
  if (breakdown === undefined) throw new Error('the breakdown is missing');
  expect(
    breakdown.textBytes + breakdown.historyBytes + breakdown.trashBytes + breakdown.otherBytes,
  ).toBe(measured.usedBytes);
  expect(breakdown.historyBytes).toBeGreaterThan(0);
  expect(breakdown.trashBytes).toBe(0);
});

async function documentIdOf(path: string): Promise<string> {
  return (await api.brains.documents.lookup({ brainId: 'local', path })).id;
}

test('the usage lists name the documents and the uploaded files by ID, largest first, and each reads alone by its ID', async () => {
  const documents = await api.brains.usage.documents.list({ brainId: 'local' });
  expect(
    documents.items.map(
      ({ historyBytes: _historyBytes, createdAt: _createdAt, ...listed }) => listed,
    ),
  ).toEqual([
    {
      id: await documentIdOf('notes/plan.md'),
      path: 'notes/plan.md',
      bytes: Buffer.byteLength(FILES['notes/plan.md']),
    },
    {
      id: await documentIdOf('alpha.md'),
      path: 'alpha.md',
      bytes: Buffer.byteLength(FILES['alpha.md']),
    },
  ]);
  for (const item of documents.items) expect(item.historyBytes).toBeGreaterThan(0);
  for (const item of documents.items) expect(takenInSinceBoot(item.createdAt)).toBe(true);

  for (const item of documents.items)
    expect(await api.brains.usage.documents.get({ brainId: 'local', documentId: item.id })).toEqual(
      item,
    );
  await expect(
    api.brains.usage.documents.get({
      brainId: 'local',
      documentId: 'doc_0123456789abcdefghjkmnpqrs',
    }),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { type: 'urn:openknowledge:error:document-not-found' },
  });

  const media = await api.brains.files.list({
    params: { brainId: 'local' },
    query: { folderPath: 'media' },
  });
  assert(media.status === 200, 'the media folder lists a page');
  const logoEntries = knownRows(media.body.items).filter(
    (entry) => entry.kind === 'asset' && entry.path === 'media/logo.png',
  );
  expect(logoEntries).toHaveLength(1);
  const [logoEntry] = logoEntries;
  assert.isDefined(logoEntry);
  expect(logoEntry).toMatchObject({ status: 'complete' });
  expect(logoEntry.id).toMatch(ACCEPTED_RESOURCE_ID_PATTERNS.asset);
  expect(logoEntry.id.startsWith('path:')).toBe(false);

  const assets = await api.brains.usage.assets.list({ brainId: 'local' });
  const [listedLogo] = assets.items;
  assert.isDefined(listedLogo);
  expect(takenInSinceBoot(listedLogo.createdAt)).toBe(true);
  expect(logoEntry.createdAt).toBe(listedLogo.createdAt);
  const logo = {
    id: logoEntry.id,
    path: 'media/logo.png',
    bytes: Buffer.byteLength(FILES['media/logo.png']),
    historyBytes: 0,
    createdAt: listedLogo.createdAt,
  };
  expect(assets).toEqual({ items: [logo], nextCursor: null });
  expect(await api.brains.usage.assets.get({ brainId: 'local', assetId: logoEntry.id })).toEqual(
    logo,
  );
});

test('a local server pages each usage list with nextCursor, and answers 400 for a cursor from the other list or that is not a cursor', async () => {
  const brain = { brainId: 'local' };
  const everything = await api.brains.usage.documents.list(brain);
  expect(everything.nextCursor).toBeNull();
  const first = await api.brains.usage.documents.list({ ...brain, limit: 1 });
  expect(first.items).toEqual(everything.items.slice(0, 1));
  const { nextCursor } = first;
  if (nextCursor === null) throw new Error('the first page has no nextCursor');
  expect(await api.brains.usage.documents.list({ ...brain, limit: 1, cursor: nextCursor })).toEqual(
    { items: everything.items.slice(1, 2), nextCursor: null },
  );

  for (const [list, cursor] of [
    ['documents', 'not-a-cursor'],
    ['assets', nextCursor],
  ] as const)
    await expect(
      list === 'documents'
        ? api.brains.usage.documents.list({ ...brain, cursor })
        : api.brains.usage.assets.list({ ...brain, cursor }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('each entry of a folder listing has a creation time from after the brain started, and a document has the one the documents list answers', async () => {
  const root = await api.brains.files.list({
    params: { brainId: 'local' },
    query: { group: 'folders' },
  });
  assert(root.status === 200, 'the root lists a page');
  expect(knownRows(root.body.items).map((entry) => [entry.kind, entry.path])).toEqual([
    ['folder', 'media'],
    ['folder', 'notes'],
    ['document', 'alpha.md'],
  ]);
  for (const entry of knownRows(root.body.items))
    expect(takenInSinceBoot(entry.createdAt)).toBe(true);

  const documents = await api.brains.usage.documents.list({ brainId: 'local' });
  const alpha = documents.items.find((item) => item.path === 'alpha.md');
  assert.isDefined(alpha);
  expect(knownRows(root.body.items).find((entry) => entry.path === 'alpha.md')?.createdAt).toBe(
    alpha.createdAt,
  );
});
