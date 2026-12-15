import { afterEach, expect, test, vi } from 'vitest';
import * as z from 'zod';
import {
  generateResourceId,
  mintedResourceIdFromUuid,
  RESOURCE_ID_PREFIXES,
  type ResourceIdKind,
} from './resource-ids.ts';

vi.mock('./resource-id-minting.ts', () => ({ RESOURCE_ID_MINTING: 'legacy' }));

const AUTH_RECORD_KINDS = ['workspace', 'membership', 'invitation', 'fileInvitation'] as const;
const UUID_KINDS = [
  'brain',
  'document',
  'folder',
  'asset',
  'symlink',
  'commentThread',
  'commentMessage',
  'upload',
  'trashEntry',
  'catalogEvent',
  'historyCapture',
  'folderSyncBinding',
  'folderSyncBatch',
  'site',
  'publishedPage',
  'siteSnapshot',
  'publishJob',
  'brainOperation',
  'grant',
] as const satisfies readonly ResourceIdKind[];

const FIXED_UUID = '0b5f2f7e-8c4a-4d3e-9f21-6a7b8c9d0e1f';

function hyphenate(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

test.each(AUTH_RECORD_KINDS)(
  'with the switch off, %s IDs are minted exactly as before: prefix plus a UUID',
  (kind) => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(FIXED_UUID);
    expect(generateResourceId(kind)).toBe(`${RESOURCE_ID_PREFIXES[kind]}${FIXED_UUID}`);
  },
);

test.each(UUID_KINDS)('with the switch off, %s IDs are minted as bare UUIDs', (kind) => {
  vi.spyOn(crypto, 'randomUUID').mockReturnValue(FIXED_UUID);
  expect(generateResourceId(kind)).toBe(FIXED_UUID);
});

test('with the switch off, asset version IDs are 32 lowercase hex digits, like the SQLite default', () => {
  const id = generateResourceId('assetVersion');
  expect(id).toHaveLength(32);
  expect(id).toBe(id.toLowerCase());
  expect(z.guid().safeParse(hyphenate(id)).success).toBe(true);
});

test.each(UUID_KINDS)(
  'with the switch off, the %s ID a UUID maps to is the UUID itself',
  (kind) => {
    expect(mintedResourceIdFromUuid(kind, FIXED_UUID)).toBe(FIXED_UUID);
  },
);
