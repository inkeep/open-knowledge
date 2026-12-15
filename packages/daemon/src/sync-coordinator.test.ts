import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_DOCUMENT_MAX_BYTES, DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { NAME_ONLY_SCOPE } from '@inkeep/openknowledge-core/route-admit';
import { statMtimeMs } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { pathFold, type SyncMode, sha256Bytes } from './asset-model.ts';
import { DETECTOR_POLICY } from './bulk-policy.ts';
import { CustodyStore } from './custody-store.ts';
import { fileIdOf } from './file-id.ts';
import { FolderLock, FolderLockedError } from './folder-lock.ts';
import { createLaneRouter, nameRouter } from './lane.ts';
import { createDaemonLogger } from './logger.ts';
import { manualTime } from './settler-time.test-helper.ts';
import {
  absenceConfirmed,
  DEFAULT_RECONCILE_INTERVAL_MS,
  healVisitOrder,
  inventoryStartIndex,
  parseServerListing,
  restoredLimitBytes,
  SyncCoordinator,
  type UploadNowHandoff,
} from './sync-coordinator.ts';
import type { DaemonTransport } from './transport.ts';

function errnoError(code: string): Error {
  const err = new Error(`${code}: injected`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('coordinator asset admission composition', () => {
  let folder: string;
  let stateDir: string;
  let coordinator: SyncCoordinator | null;
  const logger = createDaemonLogger('admission-composition', { level: 'silent' });
  const data = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-admission-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-admission-state-'));
    coordinator = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await coordinator?.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function bind(mode: SyncMode = 'upload-only') {
    coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      stateDir,
      workspaceId: 'admission-composition',
      serverUrl: 'http://127.0.0.1:1',
      mode,
      changeDriven: false,
      reconcileIntervalMs: 600_000,
      inventoryIntervalMs: 600_000,
      logger,
      transport: {
        fetch: async (url) =>
          new URL(url).pathname.endsWith('/files')
            ? Response.json({ items: [], nextCursor: null, folderRevision: null })
            : new Response(null, { status: 404 }),
      },
    });
    await coordinator.initialScanSettled;
    return coordinator;
  }

  function spellingHolds(): [string, string][] {
    const store = CustodyStore.open(join(stateDir, 'custody.db'), { logger });
    try {
      return store.assets
        .holds('admission-composition')
        .filter((hold) => hold.fingerprint.kind === 'spelling')
        .map((hold) => [hold.relPath, hold.reason]);
    } finally {
      store.close();
    }
  }

  test('an omitted operation mode refuses startup before opening custody or sending requests', async () => {
    const fetch = vi.fn();
    await expect(
      Reflect.apply(SyncCoordinator.start, SyncCoordinator, [
        {
          folder,
          stateDir,
          workspaceId: 'missing-mode',
          serverUrl: 'http://127.0.0.1:1',
          transport: { fetch },
        },
      ]),
    ).rejects.toThrow('folderSync must select');
    expect(fetch).not.toHaveBeenCalled();
    expect(() => lstatSync(join(stateDir, 'custody.db'))).toThrow();
    const explicit = await bind();
    expect(explicit.folderSync).toBeNull();
  });

  test.each([
    {
      relPath: '._private.png',
      spellingReadsDisk: false,
      branch: 'refused by name before any disk read, even when its disk is unreadable',
    },
    {
      relPath: 'private.png.tmp.12345678-1234-1234-1234-123456789abc',
      spellingReadsDisk: true,
      branch: 'refused while its disk is unavailable',
    },
  ])(
    'off-lane $relPath is $branch, without an asset hold',
    async ({ relPath, spellingReadsDisk }) => {
      const path = join(folder, relPath);
      writeFileSync(path, data);
      const hints = lstatSync(path, { bigint: true });
      const native = realpathSync.native;
      const checked = vi.spyOn(realpathSync, 'native').mockImplementation((name, options) => {
        if (String(name) === path) throw errnoError('EACCES');
        return native(name, options);
      });
      const running = await bind();
      checked.mockClear();
      expect(
        running.uploadNow({
          relPath,
          sha256: sha256Bytes(data),
          size: Number(hints.size),
          mtimeMs: statMtimeMs(hints),
          inode: fileIdOf(hints),
          pageDocName: 'notes',
        }),
      ).toEqual({ kind: 'refused', reason: 'outside-asset-lane' });
      expect(checked.mock.calls.map(([name]) => String(name)).includes(path)).toBe(
        spellingReadsDisk,
      );
      expect(await running.drainCheck()).toEqual({ kind: 'drained' });
      const store = CustodyStore.open(join(stateDir, 'custody.db'), { logger });
      try {
        expect(store.assets.holds('admission-composition')).toEqual([]);
        expect(store.assets.links('admission-composition')).toEqual([]);
      } finally {
        store.close();
      }
      expect(new Uint8Array(readFileSync(path))).toEqual(data);
    },
  );

  test.each([false, true])(
    'production handoff preserves admission when ignored is %s',
    async (ignored) => {
      const relPath = 'private.png';
      const path = join(folder, relPath);
      writeFileSync(path, data);
      if (ignored) writeFileSync(join(folder, '.gitignore'), '.gitignore\nprivate.png\n');
      const hints = lstatSync(path, { bigint: true });
      const running = await bind();
      expect(
        running.uploadNow({
          relPath,
          sha256: sha256Bytes(data),
          size: Number(hints.size),
          mtimeMs: statMtimeMs(hints),
          inode: fileIdOf(hints),
          pageDocName: 'notes',
        }),
      ).toEqual(ignored ? { kind: 'refused', reason: 'outside-asset-lane' } : { kind: 'accepted' });
      const store = CustodyStore.open(join(stateDir, 'custody.db'), { logger });
      try {
        expect(store.assets.links('admission-composition').map((link) => link.docName)).toEqual(
          ignored ? [] : ['notes'],
        );
        expect(
          store.assets
            .holds('admission-composition')
            .filter((hold) => hold.fingerprint.kind === 'spelling'),
        ).toEqual([]);
      } finally {
        store.close();
      }
      if (ignored) {
        expect(await running.drainCheck()).toEqual({ kind: 'drained' });
        expect(await running.endUploads('discard')).toEqual({
          kind: 'ended',
          ended: 0,
          unreachable: 0,
          refused: 0,
          owed: 0,
        });
        expect(new Uint8Array(readFileSync(path))).toEqual(data);
      }
    },
  );

  test.each(['drain', 'discard', 'handoff'] as const)(
    'an unavailable asset spelling check survives the production %s composition',
    async (operation) => {
      const path = join(folder, 'private.png');
      writeFileSync(path, data);
      const hints = lstatSync(path, { bigint: true });
      const native = realpathSync.native;
      vi.spyOn(realpathSync, 'native').mockImplementation((name, options) => {
        if (String(name) === path) throw errnoError('EACCES');
        return native(name, options);
      });
      const running = await bind();
      if (operation === 'drain') {
        expect(await running.drainCheck()).toEqual({ kind: 'pending' });
      } else if (operation === 'discard') {
        expect(await running.endUploads('discard')).toEqual({
          kind: 'ended',
          ended: 0,
          unreachable: 1,
          refused: 0,
          owed: 0,
        });
      } else {
        expect(
          running.uploadNow({
            relPath: 'private.png',
            sha256: sha256Bytes(data),
            size: Number(hints.size),
            mtimeMs: statMtimeMs(hints),
            inode: fileIdOf(hints),
            pageDocName: 'notes',
          }),
        ).toEqual({ kind: 'accepted' });
        const store = CustodyStore.open(join(stateDir, 'custody.db'), { logger });
        try {
          expect(
            store.assets
              .linksOf('admission-composition', pathFold('private.png'))
              .map((link) => link.docName),
          ).toEqual(['notes']);
        } finally {
          store.close();
        }
      }
      expect(spellingHolds()).toEqual([['private.png', 'permission']]);
      expect(new Uint8Array(readFileSync(path))).toEqual(data);
    },
  );

  const companionRelPath = '.agents/skills/example/companion.md';
  const textCompanion = new TextEncoder().encode('# Companion\n\nNotes.\n');
  const binaryCompanion = new Uint8Array([...data, 0]);

  function writeSkillCompanion(bytes: Uint8Array) {
    mkdirSync(join(folder, '.agents/skills/example'), { recursive: true });
    writeFileSync(
      join(folder, '.agents/skills/example/SKILL.md'),
      '---\nname: example\ndescription: Example skill\n---\n\n# Example\n',
    );
    const path = join(folder, companionRelPath);
    writeFileSync(path, bytes);
    const hints = lstatSync(path, { bigint: true });
    return {
      path,
      handoff: {
        relPath: companionRelPath,
        sha256: sha256Bytes(bytes),
        size: Number(hints.size),
        mtimeMs: statMtimeMs(hints),
        inode: fileIdOf(hints),
        pageDocName: 'notes',
      },
    };
  }

  function companionLinks(): string[] {
    const store = CustodyStore.open(join(stateDir, 'custody.db'), { logger });
    try {
      return store.assets
        .linksOf('admission-composition', pathFold(companionRelPath))
        .map((link) => link.docName);
    } finally {
      store.close();
    }
  }

  test.each([
    {
      content: 'text',
      bytes: textCompanion,
      answer: { kind: 'refused', reason: 'outside-asset-lane' },
      linked: [],
    },
    { content: 'binary', bytes: binaryCompanion, answer: { kind: 'accepted' }, linked: ['notes'] },
  ])(
    'a hand-off of a readable skill-folder document with $content bytes is accepted with its page link only when its bytes are an asset',
    async ({ bytes, answer, linked }) => {
      const { handoff } = writeSkillCompanion(bytes);
      const running = await bind();

      expect(running.uploadNow(handoff)).toEqual(answer);
      expect(companionLinks()).toEqual(linked);
    },
  );

  test.each([
    { content: 'text', bytes: textCompanion, recoveredDrain: { kind: 'drained' } },
    { content: 'binary', bytes: binaryCompanion, recoveredDrain: { kind: 'pending' } },
  ])(
    'the one hand-off of a skill-folder document with $content bytes sent while its spelling check fails is refused for good, so after recovery it has no page link and drains only if its bytes are not an asset',
    async ({ bytes, recoveredDrain }) => {
      const { path, handoff } = writeSkillCompanion(bytes);
      const native = realpathSync.native;
      const failing = vi.spyOn(realpathSync, 'native').mockImplementation((name, options) => {
        if (String(name) === path) throw errnoError('EACCES');
        return native(name, options);
      });
      const running = await bind();

      expect(running.uploadNow(handoff)).toEqual({ kind: 'refused', reason: 'outside-asset-lane' });
      expect(await running.drainCheck()).toEqual({ kind: 'pending' });
      expect(spellingHolds()).toEqual([[companionRelPath, 'permission']]);
      expect(companionLinks()).toEqual([]);

      failing.mockRestore();
      expect(await running.drainCheck()).toEqual(recoveredDrain);
      expect(spellingHolds()).toEqual([]);
      expect(companionLinks()).toEqual([]);
      expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
    },
  );

  test('in two-way mode an asset first seen with an unavailable spelling check is held, not dropped as excluded', async () => {
    const path = join(folder, 'private.png');
    writeFileSync(path, data);
    const native = realpathSync.native;
    vi.spyOn(realpathSync, 'native').mockImplementation((name, options) => {
      if (String(name) === path) throw errnoError('EACCES');
      return native(name, options);
    });
    const running = await bind('two-way');
    await running.reconcileServerIndex();
    expect(spellingHolds()).toEqual([['private.png', 'permission']]);
    expect(new Uint8Array(readFileSync(path))).toEqual(data);
  });
});

describe('restoredLimitBytes', () => {
  test('a too-large file row restored at load names the upload cap in force', () => {
    expect(
      restoredLimitBytes({ docId: 'asset:big.bin', reason: 'too-large' }, 6 * 1024 * 1024),
    ).toBe(6 * 1024 * 1024);
  });

  test('a too-large page row restored at load names the cloud page cap, not the file upload cap', () => {
    expect(restoredLimitBytes({ docId: 'doc-1', reason: 'too-large' }, 6 * 1024 * 1024)).toBe(
      CLOUD_DOCUMENT_MAX_BYTES,
    );
  });

  test('a page-too-large row restored at load names the page line', () => {
    expect(restoredLimitBytes({ docId: 'doc-1', reason: 'page-too-large' }, 1)).toBe(
      DOCUMENT_OPEN_BYTE_LIMIT,
    );
  });

  test('a row whose refusal carries no limit stays without one', () => {
    expect(restoredLimitBytes({ docId: 'asset:x', reason: 'name-refused' }, 1)).toBeNull();
  });
});

describe('DEFAULT_RECONCILE_INTERVAL_MS', () => {
  test('is a positive finite period so the autonomous reconcile loop is bounded, not a busy poll', () => {
    expect(Number.isFinite(DEFAULT_RECONCILE_INTERVAL_MS)).toBe(true);
    expect(DEFAULT_RECONCILE_INTERVAL_MS).toBeGreaterThan(0);
  });

  test('is a slow safety poll of at least a minute, because cloud change signals drive the fast path', () => {
    expect(DEFAULT_RECONCILE_INTERVAL_MS).toBeGreaterThanOrEqual(60_000);
  });
});

describe('absenceConfirmed', () => {
  test('a stat that succeeds means the path is present', () => {
    expect(absenceConfirmed(() => undefined)).toBe(false);
  });

  test('ENOENT on the exact path is the only confirmation of absence', () => {
    expect(
      absenceConfirmed(() => {
        throw errnoError('ENOENT');
      }),
    ).toBe(true);
  });

  test.each(['EACCES', 'EPERM', 'EIO', 'ELOOP', 'ENOTDIR'])(
    'a %s stat is not an absence, so no cloud deletion is derived from it',
    (code) => {
      expect(
        absenceConfirmed(() => {
          throw errnoError(code);
        }),
      ).toBe(false);
    },
  );

  test('a throw with no errno is not an absence', () => {
    expect(
      absenceConfirmed(() => {
        throw new Error('something else went wrong');
      }),
    ).toBe(false);
  });
});

describe('healVisitOrder', () => {
  const entries = ['a', 'b', 'c', 'd', 'e'].map((serverDocName) => ({ serverDocName }));
  const names = (order: readonly { serverDocName: string }[]) =>
    order.map((entry) => entry.serverDocName);

  test('without signalled documents the pass resumes after the cursor and wraps', () => {
    const { order, signalledCount } = healVisitOrder(entries, 'b', new Set());
    expect(names(order)).toEqual(['c', 'd', 'e', 'a', 'b']);
    expect(signalledCount).toBe(0);
  });

  test('documents the cloud named are visited first, once, wherever the cursor is', () => {
    const { order, signalledCount } = healVisitOrder(entries, 'b', new Set(['a', 'e']));
    expect(names(order)).toEqual(['a', 'e', 'c', 'd', 'b']);
    expect(signalledCount).toBe(2);
  });

  test('a named document the folder does not hold adds nothing', () => {
    const { order, signalledCount } = healVisitOrder(entries, null, new Set(['zzz']));
    expect(names(order)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(signalledCount).toBe(0);
  });
});

describe('inventoryStartIndex', () => {
  const paths = ['a.md', 'b.md', 'c.md', 'd.md'];

  test('a fresh pass starts at the beginning', () => {
    expect(inventoryStartIndex(paths, null)).toBe(0);
  });

  test('a pass resumes after the last path it inspected', () => {
    expect(inventoryStartIndex(paths, 'b.md')).toBe(2);
  });

  test('a cursor at the end wraps around to the beginning', () => {
    expect(inventoryStartIndex(paths, 'd.md')).toBe(0);
  });

  test('a cursor whose path is gone resumes at the next surviving path', () => {
    expect(inventoryStartIndex(['a.md', 'd.md'], 'b.md')).toBe(1);
  });

  test('an empty folder has no start index to compute', () => {
    expect(inventoryStartIndex([], 'a.md')).toBe(0);
  });
});

describe('parseServerListing', () => {
  const sha = 'ab'.repeat(32);
  const beachId = '5f0f7c2e-8c3a-4b0e-9c1d-2a6f9e7b1c3d';
  const at = '2026-11-01T00:00:00.000Z';
  const router = nameRouter;
  const empty = {
    documents: [],
    folders: [],
    assets: [],
    symlinks: [],
    uploads: [],
    skippedDocNames: [],
    outsideLaneDocuments: [],
    inboundFloor: [],
    unsupportedNames: [],
    revisions: new Map(),
    executables: new Set(),
  };

  function document(path: string, extra: Record<string, unknown> = {}) {
    return {
      kind: 'document',
      id: `id-${path}`,
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
      path,
      title: path,
      documentType: /\.mdx?$/i.test(path) ? 'markdown' : 'text',
      size: 1,
      version: '1.1',
      executable: false,
      createdAt: at,
      updatedAt: at,
      ...extra,
    };
  }

  function asset(path: string, extra: Record<string, unknown> = {}) {
    return {
      kind: 'asset',
      id: beachId,
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
      path,
      createdAt: at,
      updatedAt: at,
      size: 2048,
      contentType: 'image/png',
      assetClass: 'png',
      mediaKind: 'image',
      sha256: sha,
      etag: null,
      executable: false,
      status: 'complete',
      assetReason: null,
      ...extra,
    };
  }

  function upload(path: string, status: string) {
    return asset(path, { status, sha256: null, contentType: null });
  }

  function link(path: string, linkTarget: string) {
    return {
      kind: 'symlink',
      id: `link-${path}`,
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
      path,
      createdAt: at,
      updatedAt: at,
      linkTarget,
      resolved: { kind: 'folder', folderId: 'folder-1' },
    };
  }

  const folder = (path: string) => ({
    kind: 'folder',
    id: `folder-${path}`,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path,
    createdAt: at,
    updatedAt: at,
    hasChildren: true,
  });

  test('rows split by kind into documents, folders, asset records, uploads and links', () => {
    const assetId = 'opaque-beach-id';
    const listing = parseServerListing(
      {
        items: [
          folder('notes'),
          document('notes/plan.md', { version: '3.7' }),
          document('deck.mdx', { version: '1.2' }),
          asset('img/beach.png', { id: assetId }),
          upload('img/local.png', 'uploading'),
          link('.claude/skills', '../.agents/skills'),
        ],
      },
      router,
    );

    expect(listing).toEqual({
      ...empty,
      documents: [
        { docName: 'notes/plan', relPath: 'notes/plan.md', docId: 'id-notes/plan.md' },
        { docName: 'deck', relPath: 'deck.mdx', docId: 'id-deck.mdx' },
      ],
      folders: ['notes'],
      assets: [
        {
          assetId,
          path: 'img/beach.png',
          sha256: sha,
          byteLength: 2048,
          executable: false,
          assetClass: 'png',
        },
      ],
      symlinks: [{ path: '.claude/skills', target: '../.agents/skills' }],
      uploads: [{ path: 'img/local.png', state: 'uploading' }],
      revisions: new Map([
        ['notes/plan', '3.7'],
        ['deck', '1.2'],
      ]),
    });
  });

  test('a link to a skill folder lands, while a link named like a never-synced entry in a skill root is refused', () => {
    const listing = parseServerListing(
      {
        items: [
          link('.claude/skills/review', '../../shared/skill'),
          link('.claude/skills/node_modules', '../../shared/skill'),
          link('.agents/skills/.DS_Store', '../../shared/skill'),
        ],
      },
      router,
    );

    expect(listing.symlinks).toEqual([
      { path: '.claude/skills/review', target: '../../shared/skill' },
    ]);
    expect(listing.inboundFloor).toEqual([
      '.claude/skills/node_modules',
      '.agents/skills/.DS_Store',
    ]);
  });

  test('an upload that has not completed holds its path in its status, an unknown status reads as uploading, and the other rows still parse', () => {
    const listing = parseServerListing(
      {
        items: [
          document('notes/plan.md'),
          asset('img/beach.png', { etag: `"sha256-${sha}"` }),
          upload('img/coming.png', 'uploading'),
          upload('img/stalled.png', 'incomplete'),
          upload('img/scanned.png', 'scanning'),
        ],
      },
      router,
    );

    expect(listing.documents).toEqual([
      { docName: 'notes/plan', relPath: 'notes/plan.md', docId: 'id-notes/plan.md' },
    ]);
    expect(listing.assets).toEqual([
      {
        assetId: beachId,
        path: 'img/beach.png',
        sha256: sha,
        byteLength: 2048,
        etag: `"sha256-${sha}"`,
        executable: false,
        assetClass: 'png',
      },
    ]);
    expect(listing.uploads).toEqual([
      { path: 'img/coming.png', state: 'uploading' },
      { path: 'img/stalled.png', state: 'incomplete' },
      { path: 'img/scanned.png', state: 'uploading' },
    ]);
  });

  test('a complete asset with no recorded digest is a record without one', () => {
    expect(
      parseServerListing({ items: [asset('img/large.png', { sha256: null })] }, router).assets,
    ).toEqual([
      {
        assetId: beachId,
        path: 'img/large.png',
        sha256: null,
        byteLength: 2048,
        executable: false,
        assetClass: 'png',
      },
    ]);
  });

  test('a document the cloud marks executable is named, and only a true flag counts', () => {
    const listing = parseServerListing(
      {
        items: [
          document('scripts/run.md', { executable: true }),
          document('scripts/plain.md', { executable: false }),
          document('notes.md', { executable: 'yes' }),
          document('deck.mdx'),
        ],
      },
      router,
    );

    expect(listing.executables).toEqual(new Set(['scripts/run']));
  });

  test.each([
    ['a body without an items array', {}, 'no-documents'],
    ['a null body', null, 'no-documents'],
    ['items that are not an array', { items: 'none' }, 'no-documents'],
    [
      'an asset row whose digest does not parse',
      { items: [asset('img/torn.png', { sha256: 'x' })] },
      'malformed-asset-row',
    ],
    [
      'an asset row whose id is not a safe path segment',
      { items: [asset('img/a.png', { id: '..' })] },
      'malformed-asset-row',
    ],
    [
      'a complete asset row with no id',
      { items: [asset('img/a.png', { id: undefined })] },
      'malformed-asset-row',
    ],
    [
      'a complete asset row with no digest field',
      { items: [asset('img/a.png', { sha256: undefined })] },
      'malformed-asset-row',
    ],
    [
      'an asset row with no status',
      { items: [asset('img/a.png', { status: undefined })] },
      'malformed-asset-row',
    ],
    [
      'an asset row whose path climbs out of the folder',
      { items: [asset('../a.png')] },
      'malformed-asset-row',
    ],
    [
      'an upload row whose path climbs out of the folder',
      { items: [upload('../a.png', 'uploading')] },
      'malformed-asset-row',
    ],
  ])('%s is refused as an incomplete listing', (_label, body, refusal) => {
    expect(() => parseServerListing(body, router)).toThrow(
      `the cloud listing is incomplete (${refusal}), so nothing is reconciled against it`,
    );
  });

  test('a Markdown document is named by its path without .md or .mdx, in any case, and a text document by its whole path', () => {
    const listing = parseServerListing(
      {
        items: [
          document('notes.txt'),
          document('src/app.ts'),
          document('Makefile'),
          document('Shout.MD'),
          document('deck.MdX'),
          document('plan.txt.md'),
        ],
      },
      router,
    );

    expect(listing.documents.map(({ docName, relPath }) => [docName, relPath])).toEqual([
      ['notes.txt', 'notes.txt'],
      ['src/app.ts', 'src/app.ts'],
      ['Makefile', 'Makefile'],
      ['Shout', 'Shout.MD'],
      ['deck', 'deck.MdX'],
      ['plan.txt', 'plan.txt.md'],
    ]);
    expect(listing.skippedDocNames).toEqual([]);
  });

  test('a document of a type this version does not know is read as a text document', () => {
    const listing = parseServerListing(
      { items: [document('kept.md'), document('notes.txt', { documentType: 'notebook' })] },
      router,
    );

    expect(listing.documents.map(({ docName }) => docName)).toEqual(['kept', 'notes.txt']);
  });

  test.each([
    ['a Markdown document whose path has no .md or .mdx', { documentType: 'markdown' }],
    ['a document with no path', { path: undefined }],
    ['a document with an empty path', { path: '' }],
  ])('%s is left out of the listed documents', (_label, extra) => {
    const listing = parseServerListing(
      { items: [document('kept.md'), document('notes', extra)] },
      router,
    );

    expect(listing.documents.map(({ docName }) => docName)).toEqual(['kept']);
    expect(listing.skippedDocNames).toEqual([]);
  });

  test('a document whose path leaves the document lane is skipped and named', () => {
    const listing = parseServerListing(
      {
        items: [
          document('photo.png'),
          document('LICENSE'),
          document('logo.svg'),
          document('kept.json'),
          document('readme.md'),
        ],
      },
      createLaneRouter({
        scope: {
          ...NAME_ONLY_SCOPE,
          claimedRoute: (relPath) => (relPath === 'kept.json' ? 'file' : undefined),
        },
      }),
    );

    expect(listing).toEqual({
      ...empty,
      documents: [
        { docName: 'LICENSE', relPath: 'LICENSE', docId: 'id-LICENSE' },
        { docName: 'readme', relPath: 'readme.md', docId: 'id-readme.md' },
      ],
      skippedDocNames: ['photo.png', 'logo.svg', 'kept.json'],
      outsideLaneDocuments: [
        { docName: 'photo.png', relPath: 'photo.png', docId: 'id-photo.png' },
        { docName: 'logo.svg', relPath: 'logo.svg', docId: 'id-logo.svg' },
        { docName: 'kept.json', relPath: 'kept.json', docId: 'id-kept.json' },
      ],
      revisions: new Map([
        ['photo.png', '1.1'],
        ['LICENSE', '1.1'],
        ['logo.svg', '1.1'],
        ['kept.json', '1.1'],
        ['readme', '1.1'],
      ]),
    });
  });

  test('a document revision is its version, and a row without one has none', () => {
    const listing = parseServerListing(
      {
        items: [
          document('stored.md', { version: '3.7' }),
          document('bare.md', { version: undefined }),
          folder('notes'),
        ],
      },
      router,
    );

    expect(listing.revisions).toEqual(new Map([['stored', '3.7']]));
  });
});

describe('stopping a coordinator', () => {
  let folder: string;
  let stateDir: string;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-coordinator-stop-folder-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-coordinator-stop-state-')));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function bindAttempt(): 'bound' | 'refused' {
    try {
      FolderLock.acquire({ folder, stateDir }).release();
      return 'bound';
    } catch (err) {
      if (err instanceof FolderLockedError) return 'refused';
      throw err;
    }
  }

  test('keeps the folder locked against another daemon until the listing in flight when stop began has finished', async () => {
    let gateListing = false;
    const { promise: listingInFlight, resolve: listingRequested } = Promise.withResolvers<void>();
    const { promise: listingAnswered, resolve: answerListing } = Promise.withResolvers<void>();
    const transport: DaemonTransport = {
      fetch: async (input) => {
        if (gateListing && /\/v1\/brains\/[^/]+\/files$/.test(new URL(input).pathname)) {
          listingRequested();
          await listingAnswered;
        }
        return new Response(null, { status: 404 });
      },
    };
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      serverUrl: 'http://127.0.0.1:1',
      workspaceId: 'ws-stop',
      stateDir,
      changeDriven: false,
      reconcileIntervalMs: 600_000,
      inventoryIntervalMs: 600_000,
      logger: createDaemonLogger('coordinator-stop', { level: 'silent' }),
      transport,
    });
    await coordinator.initialScanSettled;
    gateListing = true;
    const reconcile = coordinator.reconcileServerIndex();
    await listingInFlight;

    let stopped = false;
    const stopping = coordinator.stop().then(() => {
      stopped = true;
    });
    const whileStopping: ('bound' | 'refused')[] = [];
    for (let probe = 0; probe < 20; probe++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      whileStopping.push(bindAttempt());
    }

    expect(stopped).toBe(false);
    expect(new Set(whileStopping)).toEqual(new Set(['refused']));

    answerListing();
    await stopping;
    await reconcile.catch(() => undefined);

    expect(bindAttempt()).toBe('bound');
  });
});

describe('a link removal and a later drop under the same name, both handed off while local changes settle', () => {
  const workspaceId = 'settling-handoffs';
  const logger = createDaemonLogger(workspaceId, { level: 'silent' });
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 7, 7]);
  let folder: string;
  let stateDir: string;
  let coordinator: SyncCoordinator | null;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-settling-handoffs-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-settling-handoffs-state-'));
    coordinator = null;
  });

  afterEach(async () => {
    await coordinator?.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function until(label: string, read: () => boolean): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (!read()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  function dropped(pageDocName: string): UploadNowHandoff {
    const path = join(folder, 'shot.png');
    writeFileSync(path, bytes);
    const st = lstatSync(path, { bigint: true });
    return {
      relPath: 'shot.png',
      sha256: sha256Bytes(bytes),
      size: Number(st.size),
      mtimeMs: statMtimeMs(st),
      inode: fileIdOf(st),
      pageDocName,
    };
  }

  async function droppedOnceWatched(
    running: SyncCoordinator,
    pageDocName: string,
  ): Promise<UploadNowHandoff> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const handoff = dropped(pageDocName);
      const rewriteAt = Date.now() + 250;
      while (running.safetyStatus().phase !== 'settling' && Date.now() < rewriteAt)
        await new Promise((resolve) => setTimeout(resolve, 10));
      if (running.safetyStatus().phase === 'settling') return handoff;
      if (Date.now() > deadline) throw new Error('the coordinator watcher never reported the drop');
    }
  }

  function pageLinks(): [string, boolean][] {
    const store = CustodyStore.open(join(stateDir, 'custody.db'), { logger });
    try {
      return store.assets
        .linksOf(workspaceId, pathFold('shot.png'))
        .map((link): [string, boolean] => [link.docName, link.removing])
        .sort(([a], [b]) => a.localeCompare(b));
    } finally {
      store.close();
    }
  }

  test.each([
    {
      redropOnto: 'notes',
      links: [
        ['notes', false],
        ['old', true],
      ],
    },
    { redropOnto: 'old', links: [['old', false]] },
  ])(
    'once they settle, the drop onto $redropOnto keeps its page link and only links recorded before the removal are removed',
    async ({ redropOnto, links }) => {
      const time = manualTime();
      const running = await SyncCoordinator.start({
        folderSync: 'legacy-local',
        folder,
        stateDir,
        workspaceId,
        serverUrl: 'http://127.0.0.1:1',
        mode: 'upload-only',
        changeDriven: false,
        reconcileIntervalMs: 600_000,
        inventoryIntervalMs: 600_000,
        settlerClock: time.clock,
        settlerTimers: time.timers,
        logger,
        transport: {
          fetch: async (url) =>
            new URL(url).pathname.endsWith('/files')
              ? Response.json({ items: [], nextCursor: null, folderRevision: null })
              : new Response(null, { status: 404 }),
        },
      });
      coordinator = running;
      time.advance(DETECTOR_POLICY.quietMs);
      await running.initialScanSettled;
      const first = await droppedOnceWatched(running, 'old');

      expect(running.uploadNow(first)).toEqual({ kind: 'accepted' });
      rmSync(join(folder, 'shot.png'));
      expect(
        running.removeLinks({ relPath: 'shot.png', sha256: sha256Bytes(bytes) }),
      ).toMatchObject({
        kind: 'accepted',
      });
      expect(running.uploadNow(dropped(redropOnto))).toEqual({ kind: 'accepted' });
      expect(running.safetyStatus().phase).toBe('settling');

      await until('local changes to settle', () => {
        time.advance(DETECTOR_POLICY.quietMs);
        return running.safetyStatus().phase === 'ready';
      });

      expect(pageLinks()).toEqual(links);
    },
  );
});
