import { expect, test } from 'vitest';
import { createAuthenticatedTransport } from '../transport.ts';
import { createFolderSyncApi } from './api.ts';
import { ManifestBuilder, SnapshotIndex } from './manifest.ts';

const URL_OF_BRAIN = 'https://cloud.test/projects/11111111-1111-4111-8111-111111111111';
const IDENTITY = {
  bindingId: '22222222-2222-4222-8222-222222222222',
  incarnationId: '33333333-3333-4333-8333-333333333333',
};
const DOCUMENT = { kind: 'document', itemId: '44444444-4444-4444-8444-444444444444' } as const;
const SNAPSHOT_ID = `sha256:${'a'.repeat(64)}`;

function cloudAnswering(page: (body: { subjects: unknown[]; renames: unknown[] }) => unknown) {
  return createFolderSyncApi(
    URL_OF_BRAIN,
    createAuthenticatedTransport(
      URL_OF_BRAIN,
      async () => ({ authorization: 'Bearer test' }),
      async (_input, init) => Response.json(page(JSON.parse(String(init?.body)))),
    ),
  );
}

const snapshotPage = (entries: unknown[], dependencies: unknown[]) => ({
  id: SNAPSHOT_ID,
  entries,
  dependencies,
  page: { kind: 'complete' },
});

test('a snapshot entry of a kind this version does not know is left out, so its path holds as unobserved while the rest of the snapshot is used', async () => {
  const api = cloudAnswering(() =>
    snapshotPage(
      [
        {
          index: 0,
          subject: { kind: 'path', path: 'known.md' },
          kind: 'absent',
          path: 'known.md',
          parent: { kind: 'root' },
          pathVersion: 'v1',
        },
        {
          index: 1,
          subject: { kind: 'path', path: 'later.md' },
          kind: 'mount_point',
          path: 'later.md',
        },
      ],
      [],
    ),
  );

  const { entries } = await api.snapshot(IDENTITY, [
    { kind: 'path', path: 'known.md' },
    { kind: 'path', path: 'later.md' },
  ]);

  expect(entries).toEqual([
    expect.objectContaining({ index: 0, kind: 'absent', path: 'known.md' }),
  ]);
  const builder = new ManifestBuilder(new SnapshotIndex(entries));
  expect(() => builder.present('later.md', 'document')).toThrow(
    expect.objectContaining({ problem: { code: 'unobserved', path: 'later.md' } }),
  );
  expect(() => builder.present('known.md', 'document')).toThrow(
    expect.objectContaining({ problem: { code: 'missing', path: 'known.md' } }),
  );
});

test('rename dependencies of a kind this version does not know are left out, so that rename reads as unanswered while the others keep their answers', async () => {
  const rename = (toPath: string) => ({ item: DOCUMENT, toPath });
  const api = cloudAnswering(() =>
    snapshotPage(
      [],
      [
        { index: 0, rename: rename('a.md'), kind: 'incomplete', reason: 'busy' },
        { index: 1, rename: rename('b.md'), kind: 'partial', referrers: [] },
      ],
    ),
  );

  const { dependencies } = await api.snapshot(IDENTITY, [], [rename('a.md'), rename('b.md')]);

  expect(dependencies).toEqual([
    expect.objectContaining({ index: 0, kind: 'incomplete', reason: 'busy' }),
  ]);
});
