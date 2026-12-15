import { describe, expect, test } from 'vitest';
import type { StoredFileToDocumentResult } from './stored-file-to-document.ts';
import {
  failedStoredTextFileMigrationAssetIds,
  InvalidStoredTextFileMigrationMarkerError,
  type MigrationMarkers,
  migrateStoredSkillTextFilesToDocuments,
  migrateStoredTextFilesToDocuments,
  STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES,
  STORED_SKILL_TEXT_FILE_MIGRATION_MARKER,
  STORED_TEXT_FILE_MIGRATION_FAILURES,
  STORED_TEXT_FILE_MIGRATION_MARKER,
} from './stored-text-file-migration.ts';

function markers(value: unknown): MigrationMarkers {
  return {
    get: () => value,
    put: () => {},
  };
}

function completionHost(value: unknown): Parameters<typeof migrateStoredTextFilesToDocuments>[0] {
  const unreachable = () => {
    throw new Error('migration must not run after reading a completion marker');
  };
  return {
    projectId: 'project',
    markers: {
      get: (key) => (key === STORED_TEXT_FILE_MIGRATION_MARKER ? value : undefined),
      put: unreachable,
    },
    registry: {
      folderGraph: unreachable,
      catalogEventsOfSession: unreachable,
    },
    heldEdits: {
      read: unreachable,
      reserveConflictCopy: unreachable,
      clearConflictCopy: unreachable,
      drop: unreachable,
      heldAssetIds: unreachable,
    },
    storedFileAt: unreachable,
    swap: unreachable,
    writeStoredFile: unreachable,
  };
}

describe('stored text file migration markers', () => {
  test('accepts only a zero-failure completion marker', async () => {
    const completed = {
      restored: 1,
      converted: 2,
      notRestorable: 3,
      keptAsFile: 4,
      ineligible: 5,
      failed: 0,
    };

    await expect(migrateStoredTextFilesToDocuments(completionHost(completed))).resolves.toEqual({
      kind: 'already-done',
    });
    await expect(
      migrateStoredTextFilesToDocuments(completionHost({ ...completed, failed: 1 })),
    ).rejects.toThrow(InvalidStoredTextFileMigrationMarkerError);
  });

  test('reads the persisted failed asset IDs', () => {
    expect(failedStoredTextFileMigrationAssetIds(markers(['asset-a', 'asset-b']))).toStrictEqual(
      new Set(['asset-a', 'asset-b']),
    );
  });

  test('reads the failed asset IDs of both migrations together', () => {
    const persisted = new Map<string, unknown>([
      [STORED_TEXT_FILE_MIGRATION_FAILURES, ['asset-a', 'asset-shared']],
      [STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES, ['asset-b', 'asset-shared']],
    ]);

    expect(
      failedStoredTextFileMigrationAssetIds({
        get: (key) => persisted.get(key),
        put: () => {},
      }),
    ).toStrictEqual(new Set(['asset-a', 'asset-b', 'asset-shared']));
  });

  test.each([null, { assetId: 'asset-a' }, ['asset-a', 42]])(
    'refuses an invalid persisted failure marker %#',
    (value) => {
      expect(() => failedStoredTextFileMigrationAssetIds(markers(value))).toThrow(
        `Stored text file migration marker ${STORED_TEXT_FILE_MIGRATION_FAILURES} is invalid`,
      );
    },
  );

  test.each([null, { assetId: 'asset-a' }, ['asset-a', 42]])(
    'refuses an invalid persisted skill failure marker %#',
    (value) => {
      expect(() =>
        failedStoredTextFileMigrationAssetIds({
          get: (key) => (key === STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES ? value : undefined),
          put: () => {},
        }),
      ).toThrow(
        `Stored text file migration marker ${STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES} is invalid`,
      );
    },
  );
});

describe('stored skill text file migration', () => {
  const asset = (path: string, ext: string, assetId: string) => ({
    path,
    ext,
    assetId,
    byteLength: 5,
    updatedAt: 1,
  });
  const folderGraph = () => [
    {
      path: '.agents/skills/demo',
      childFolders: [],
      docs: [],
      assets: [
        asset('.agents/skills/demo/run.sh', 'skillfile', 'asset-run'),
        asset('.agents/skills/demo/latin.py', 'skillfile', 'asset-latin'),
        asset('.agents/skills/demo/logo.png', 'skillfile', 'asset-logo'),
        asset('.agents/skills/demo/kept.json', 'text', 'asset-kept'),
      ],
    },
  ];

  function hostWith(swap: (path: string) => Promise<StoredFileToDocumentResult>) {
    const stored = new Map<string, unknown>();
    const swapped: string[] = [];
    return {
      stored,
      swapped,
      host: {
        projectId: 'project',
        markers: {
          get: (key: string) => stored.get(key),
          put: (key: string, value: unknown) => stored.set(key, value),
        } as MigrationMarkers,
        registry: { folderGraph },
        swap: ({ path }: { readonly path: string }) => {
          swapped.push(path);
          return swap(path);
        },
      },
    };
  }

  test('converts only skill-stored text names, keeps what cannot convert, and runs once', async () => {
    const { host, stored, swapped } = hostWith(async (path) =>
      path.endsWith('latin.py')
        ? { ok: false, reason: 'not-utf8' }
        : ({ ok: true } as StoredFileToDocumentResult),
    );

    await expect(migrateStoredSkillTextFilesToDocuments(host)).resolves.toEqual({
      converted: 1,
      keptAsFile: 1,
      failed: 0,
    });
    expect(swapped).toEqual(['.agents/skills/demo/latin.py', '.agents/skills/demo/run.sh']);
    expect(stored.get(STORED_SKILL_TEXT_FILE_MIGRATION_MARKER)).toEqual({
      converted: 1,
      keptAsFile: 1,
      failed: 0,
    });
    expect(stored.get(STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES)).toEqual([]);
    await expect(migrateStoredSkillTextFilesToDocuments(host)).resolves.toBe('already-done');
    expect(swapped).toHaveLength(2);
  });

  test('a file that fails to convert leaves the marker unset so the next cold start retries', async () => {
    const { host, stored } = hostWith(async (path) => {
      if (path.endsWith('latin.py')) throw new Error('storage unavailable');
      return { ok: false, reason: 'changed' };
    });

    await expect(migrateStoredSkillTextFilesToDocuments(host)).resolves.toEqual({
      converted: 0,
      keptAsFile: 0,
      failed: 2,
    });
    expect(stored.has(STORED_SKILL_TEXT_FILE_MIGRATION_MARKER)).toBe(false);
    expect(stored.get(STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES)).toEqual([
      'asset-latin',
      'asset-run',
    ]);
  });
});

describe('stored text file migration writers', () => {
  const textFile = (path: string, assetId: string) => ({
    path,
    ext: 'json',
    assetId,
    sha256: 'a'.repeat(64),
    etag: `etag-${assetId}`,
    storedLeaf: `leaf-${assetId}`,
    byteLength: 5,
    updatedAt: 1,
  });

  test('a held edit saves as the person who made it, and the migration’s own conversion as the system', async () => {
    const swapped: { path: string; actor: string; writer: unknown }[] = [];
    const written: { path: string; actor: string; writer: unknown }[] = [];
    const host: Parameters<typeof migrateStoredTextFilesToDocuments>[0] = {
      projectId: 'project',
      markers: markers(undefined),
      registry: {
        folderGraph: () => [
          {
            path: '',
            childFolders: [],
            docs: [],
            assets: [textFile('held.json', 'asset-held'), textFile('plain.json', 'asset-plain')],
          },
        ],
        catalogEventsOfSession: async () => [],
      },
      heldEdits: {
        read: async (assetId) =>
          assetId === 'asset-held'
            ? {
                kind: 'valid',
                edit: { text: 'typed', baseEtag: 'etag-asset-held', principalId: 'usr_held' },
              }
            : { kind: 'absent' },
        reserveConflictCopy: async () => ({ kind: 'invalid' }),
        clearConflictCopy: async () => 'invalid',
        drop: async () => {},
        heldAssetIds: () => [],
      },
      storedFileAt: () => undefined,
      swap: async (request) => {
        swapped.push({
          path: request.path,
          actor: request.attribution.actor,
          writer: request.attribution.writer,
        });
        return { ok: false, reason: 'not-utf8' };
      },
      writeStoredFile: async (write, caller) => {
        written.push({
          path: write.path,
          actor: caller.attribution.actor,
          writer: caller.attribution.writer,
        });
        return { ok: true } as never;
      },
    };

    await migrateStoredTextFilesToDocuments(host);

    const system = {
      principalId: 'openknowledge-service',
      clientId: null,
      connectionType: 'system',
      sessionId: null,
      sessionName: null,
    };
    const person = {
      principalId: 'usr_held',
      clientId: null,
      connectionType: null,
      sessionId: null,
      sessionName: null,
    };
    expect(swapped).toEqual([
      { path: 'held.json', actor: 'usr_held', writer: person },
      { path: 'plain.json', actor: 'openknowledge-service', writer: system },
    ]);
    expect(written).toEqual([{ path: 'held.json', actor: 'usr_held', writer: person }]);
  });
});
