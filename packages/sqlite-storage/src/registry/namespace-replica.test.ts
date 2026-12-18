import { expect, test } from 'vitest';
import { NamespaceReplica } from './namespace-replica.ts';

test('loads 130000 siblings in order under a non-root folder', () => {
  const children = Array.from({ length: 130_000 }, (_, i) => ({
    folderId: String(i),
    parentFolderId: 'parent',
    name: `child-${i}`,
  }));
  const replica = NamespaceReplica.fromRows(
    [...children, { folderId: 'parent', parentFolderId: null, name: 'parent' }],
    [],
  );

  expect(replica.foldersIn('parent').map((folder) => folder.name)).toEqual(
    children.map((child) => child.name),
  );
});
