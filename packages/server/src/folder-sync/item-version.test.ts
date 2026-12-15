import { FolderSyncOperationSchema } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import {
  decodeFolderSyncVersion,
  encodeFolderSyncVersion,
  type FolderSyncVersionFields,
} from './item-version.ts';

const BRAIN = '12345678-1234-4234-8234-123456789012';
const ITEM = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01';

const versions: FolderSyncVersionFields[] = [
  {
    resource: 'document',
    projectId: BRAIN,
    itemId: ITEM,
    epoch: 'e1',
    seq: 7,
    pathRevision: 2,
    deleted: false,
  },
  {
    resource: 'asset',
    projectId: BRAIN,
    itemId: ITEM,
    contentRevision: 3,
    pathRevision: 1,
    deleted: true,
  },
  { resource: 'path', projectId: BRAIN, parentId: null, occupant: null },
  {
    resource: 'path',
    projectId: BRAIN,
    parentId: 'folder-1',
    occupant: { kind: 'document', itemId: ITEM },
  },
  {
    resource: 'references',
    projectId: BRAIN,
    targetId: ITEM,
    digest: `sha256:${'c'.repeat(64)}`,
  },
];

test('every version round-trips through a token the operation schema accepts', () => {
  for (const fields of versions) {
    const token = encodeFolderSyncVersion(fields);
    expect(decodeFolderSyncVersion(token, BRAIN)).toEqual(fields);
    const accepted = FolderSyncOperationSchema.safeParse({
      operationId: 'delete',
      kind: 'document_delete',
      dependsOn: [],
      guards: [],
      path: 'a.md',
      item: {
        resource: { kind: 'document', itemId: ITEM },
        expected: { kind: 'snapshot', version: token },
      },
    });
    expect(accepted.success, token).toBe(true);
  }
});

test('a version answers only the brain and exact fields it was minted for', () => {
  const token = encodeFolderSyncVersion(versions[0] as FolderSyncVersionFields);
  expect(decodeFolderSyncVersion(token, '22345678-1234-4234-8234-123456789012')).toBeUndefined();
  expect(decodeFolderSyncVersion(token.slice(0, -2), BRAIN)).toBeUndefined();
  expect(decodeFolderSyncVersion(`ofs2.${token.slice(5)}`, BRAIN)).toBeUndefined();
  expect(decodeFolderSyncVersion('ofs1.not*base64', BRAIN)).toBeUndefined();
  const extra = Buffer.from(JSON.stringify({ ...versions[0], extra: 1 })).toString('base64url');
  expect(decodeFolderSyncVersion(`ofs1.${extra}`, BRAIN)).toBeUndefined();
  const reordered = Buffer.from(JSON.stringify({ seq: 7, ...versions[0] })).toString('base64url');
  expect(decodeFolderSyncVersion(`ofs1.${reordered}`, BRAIN)).toBeUndefined();
  expect(() =>
    encodeFolderSyncVersion({ ...versions[0], seq: -1 } as FolderSyncVersionFields),
  ).toThrow();
});

test('existing version tokens retain their bytes and remain readable', () => {
  const tokens = [
    'ofs1.eyJkZWxldGVkIjpmYWxzZSwiZXBvY2giOiJlMSIsIml0ZW1JZCI6IjBiOGY2YTRlLTJhNTEtNGEzNy05YTVlLTBjOWIxZjFkMmEwMSIsInBhdGhSZXZpc2lvbiI6MiwicHJvamVjdElkIjoiMTIzNDU2NzgtMTIzNC00MjM0LTgyMzQtMTIzNDU2Nzg5MDEyIiwicmVzb3VyY2UiOiJkb2N1bWVudCIsInNlcSI6N30',
    'ofs1.eyJjb250ZW50UmV2aXNpb24iOjMsImRlbGV0ZWQiOnRydWUsIml0ZW1JZCI6IjBiOGY2YTRlLTJhNTEtNGEzNy05YTVlLTBjOWIxZjFkMmEwMSIsInBhdGhSZXZpc2lvbiI6MSwicHJvamVjdElkIjoiMTIzNDU2NzgtMTIzNC00MjM0LTgyMzQtMTIzNDU2Nzg5MDEyIiwicmVzb3VyY2UiOiJhc3NldCJ9',
    'ofs1.eyJvY2N1cGFudCI6bnVsbCwicGFyZW50SWQiOm51bGwsInByb2plY3RJZCI6IjEyMzQ1Njc4LTEyMzQtNDIzNC04MjM0LTEyMzQ1Njc4OTAxMiIsInJlc291cmNlIjoicGF0aCJ9',
    'ofs1.eyJvY2N1cGFudCI6eyJpdGVtSWQiOiIwYjhmNmE0ZS0yYTUxLTRhMzctOWE1ZS0wYzliMWYxZDJhMDEiLCJraW5kIjoiZG9jdW1lbnQifSwicGFyZW50SWQiOiJmb2xkZXItMSIsInByb2plY3RJZCI6IjEyMzQ1Njc4LTEyMzQtNDIzNC04MjM0LTEyMzQ1Njc4OTAxMiIsInJlc291cmNlIjoicGF0aCJ9',
    'ofs1.eyJkaWdlc3QiOiJzaGEyNTY6Y2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjYyIsInByb2plY3RJZCI6IjEyMzQ1Njc4LTEyMzQtNDIzNC04MjM0LTEyMzQ1Njc4OTAxMiIsInJlc291cmNlIjoicmVmZXJlbmNlcyIsInRhcmdldElkIjoiMGI4ZjZhNGUtMmE1MS00YTM3LTlhNWUtMGM5YjFmMWQyYTAxIn0',
  ];
  expect(versions.map(encodeFolderSyncVersion)).toEqual(tokens);
  expect(tokens.map((token) => decodeFolderSyncVersion(token, BRAIN))).toEqual(versions);
});
