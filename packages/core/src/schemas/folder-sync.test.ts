import { describe, expect, test } from 'vitest';
import { ServerInfoSuccessSchema } from './api/_envelope.ts';
import { CC1ServerInfoPayloadSchema } from './cc1.ts';
import type { FolderSync } from './folder-sync.ts';

const PAUSED: FolderSync = {
  kind: 'paused',
  repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  action: 'switch',
};

const CC1_BASE = { v: 1, ch: 'server-info', seq: 0, serverInstanceId: 'server-1' } as const;
const HTTP_BASE = { serverInstanceId: 'server-1' } as const;

const parsers = {
  'CC1 server-info, current': CC1ServerInfoPayloadSchema,
  'CC1 server-info, before folderSync': CC1ServerInfoPayloadSchema.omit({ folderSync: true }),
  'HTTP server-info, current': ServerInfoSuccessSchema,
  'HTTP server-info, before folderSync': ServerInfoSuccessSchema.omit({ folderSync: true }),
};

function baseFor(name: string): Record<string, unknown> {
  return name.startsWith('CC1') ? { ...CC1_BASE } : { ...HTTP_BASE };
}

describe('folderSync on server-info', () => {
  for (const [name, schema] of Object.entries(parsers)) {
    test(`${name} accepts a message without folderSync`, () => {
      const parsed = schema.safeParse(baseFor(name));
      expect(parsed.success).toBe(true);
      expect(parsed.data).not.toHaveProperty('folderSync');
    });

    test(`${name} accepts a message with folderSync`, () => {
      expect(schema.safeParse({ ...baseFor(name), folderSync: PAUSED }).success).toBe(true);
    });

    test(`${name} drops a malformed folderSync and keeps the rest of the message`, () => {
      const parsed = schema.safeParse({
        ...baseFor(name),
        currentBranch: 'main',
        folderSync: { kind: 'paused', pauses: [] },
      });
      expect(parsed.success).toBe(true);
      expect(parsed.data).toMatchObject({ serverInstanceId: 'server-1', currentBranch: 'main' });
      if (!name.endsWith('before folderSync')) expect(parsed.data?.folderSync).toBeUndefined();
    });
  }

  test('the current parsers read a paused folderSync as sent', () => {
    expect(
      CC1ServerInfoPayloadSchema.parse({ ...CC1_BASE, folderSync: PAUSED }).folderSync,
    ).toEqual(PAUSED);
    expect(ServerInfoSuccessSchema.parse({ ...HTTP_BASE, folderSync: PAUSED }).folderSync).toEqual(
      PAUSED,
    );
  });

  test('a pause this version does not know keeps the folder shown as paused', () => {
    const unknownPause: FolderSync = {
      ...PAUSED,
      pauses: [
        { kind: 'sparse-checkout', path: 'docs', lockedBranch: 'main', checkedOutBranch: 'main' },
      ],
      action: null,
    };
    expect(
      CC1ServerInfoPayloadSchema.parse({ ...CC1_BASE, folderSync: unknownPause }).folderSync,
    ).toEqual(unknownPause);
    expect(
      ServerInfoSuccessSchema.parse({ ...HTTP_BASE, folderSync: unknownPause }).folderSync,
    ).toEqual(unknownPause);
  });

  test('a syncing folderSync carries the locked branches without pauses', () => {
    const syncing: FolderSync = {
      kind: 'syncing',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'main' }],
    };
    expect(
      CC1ServerInfoPayloadSchema.parse({ ...CC1_BASE, folderSync: syncing }).folderSync,
    ).toEqual(syncing);
  });
});
