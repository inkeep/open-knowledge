import { FileEntrySchema, FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, test } from 'vitest';
import { nameRouter } from './lane.ts';
import { parseServerListing } from './sync-coordinator.ts';

const SHA = 'ab'.repeat(32);
const ASSET_ID = '5f0f7c2e-8c3a-4b0e-9c1d-2a6f9e7b1c3d';
const AT = '2026-11-01T00:00:00.000Z';
const base = {
  kind: 'asset',
  id: ASSET_ID,
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
  createdAt: AT,
  updatedAt: AT,
  size: 2048,
  contentType: 'image/png',
  assetClass: 'png',
  mediaKind: 'image',
  executable: false,
  assetReason: null,
  historyBytes: 0,
} as const;
const unstored = { sha256: null, etag: null, contentType: null } as const;

const CORPUS = {
  complete: { ...base, path: 'img/ready.png', sha256: SHA, etag: null, status: 'complete' },
  uploading: { ...base, ...unstored, path: 'img/coming.png', status: 'uploading' },
  incomplete: { ...base, ...unstored, path: 'img/stalled.png', status: 'incomplete' },
  completePartsDigest: {
    ...base,
    path: 'img/large.png',
    sha256: null,
    etag: null,
    status: 'complete',
  },
  completeWithEtag: {
    ...base,
    path: 'img/ready.png',
    sha256: SHA,
    etag: `"sha256-${SHA}"`,
    status: 'complete',
  },
  completePartsEtag: {
    ...base,
    path: 'img/large.png',
    sha256: null,
    etag: `"sha256-parts-8388608-${SHA}"`,
    status: 'complete',
  },
  completeMalformedEtag: {
    ...base,
    path: 'img/large.png',
    sha256: null,
    etag: 'not-a-digest',
    status: 'complete',
  },
  completeTornDigest: {
    ...base,
    path: 'img/torn.png',
    sha256: 'not-hex',
    etag: null,
    status: 'complete',
  },
} as const;

function document(path: string) {
  return {
    kind: 'document',
    id: `doc-${path}`,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path,
    title: path,
    documentType: /\.mdx?$/i.test(path) ? 'markdown' : 'text',
    size: 1,
    version: '1.1',
    executable: false,
    createdAt: AT,
    updatedAt: AT,
  } as const;
}

function link(path: string, linkTarget: string) {
  return {
    kind: 'symlink',
    id: `link-${path}`,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path,
    createdAt: AT,
    updatedAt: AT,
    linkTarget,
    resolved: null,
  } as const;
}

function assetAt(path: string, assetClass: string) {
  return { ...CORPUS.complete, id: crypto.randomUUID(), path, assetClass };
}

const router = nameRouter;

describe('the listing-row corpus across the shared schema and the daemon parser', () => {
  test('the shared schema accepts every asset lifecycle row and refuses a digest that is not hex', () => {
    expect(
      Object.fromEntries(
        Object.entries(CORPUS).map(([name, row]) => [name, FileEntrySchema.safeParse(row).success]),
      ),
    ).toEqual({
      complete: true,
      uploading: true,
      incomplete: true,
      completePartsDigest: true,
      completeWithEtag: true,
      completePartsEtag: true,
      completeMalformedEtag: true,
      completeTornDigest: false,
    });
  });

  test('a listed page accepts an uploading row and refuses one whose digest is not hex', () => {
    const pageOf = (row: (typeof CORPUS)[keyof typeof CORPUS]) =>
      FilePageSchema.safeParse({ items: [row], nextCursor: null, folderRevision: null }).success;
    expect([pageOf(CORPUS.uploading), pageOf(CORPUS.completeTornDigest)]).toEqual([true, false]);
  });

  test('the daemon parses uploading and incomplete rows as in-flight entries, never as records or a refusal', () => {
    const listing = parseServerListing(
      { items: [CORPUS.complete, CORPUS.uploading, CORPUS.incomplete] },
      router,
    );
    expect(listing.assets).toEqual([
      {
        assetId: ASSET_ID,
        path: 'img/ready.png',
        sha256: SHA,
        byteLength: 2048,
        executable: false,
        assetClass: 'png',
      },
    ]);
    expect(listing.uploads).toEqual([
      { path: 'img/coming.png', state: 'uploading' },
      { path: 'img/stalled.png', state: 'incomplete' },
    ]);
  });

  test('the daemon accepts a complete row with no whole-file sha256 as a record with no listed digest', () => {
    expect(parseServerListing({ items: [CORPUS.completePartsDigest] }, router).assets).toEqual([
      {
        assetId: ASSET_ID,
        path: 'img/large.png',
        sha256: null,
        byteLength: 2048,
        executable: false,
        assetClass: 'png',
      },
    ]);
  });

  test('the daemon parses a row carrying an etag as the same record plus that etag', () => {
    const withEtag = parseServerListing(
      { items: [CORPUS.completeWithEtag, CORPUS.completePartsEtag] },
      router,
    );
    const without = parseServerListing(
      { items: [CORPUS.complete, CORPUS.completePartsDigest] },
      router,
    );
    expect(without.assets).toHaveLength(2);
    expect(withEtag.assets).toEqual([
      { ...without.assets[0], etag: CORPUS.completeWithEtag.etag },
      { ...without.assets[1], etag: CORPUS.completePartsEtag.etag },
    ]);
  });

  test('the daemon parses a row with a malformed etag as the same row without one', () => {
    expect(parseServerListing({ items: [CORPUS.completeMalformedEtag] }, router).assets).toEqual(
      parseServerListing({ items: [CORPUS.completePartsDigest] }, router).assets,
    );
  });

  test('the daemon parses rows carrying fields it does not know exactly as the same rows without them', () => {
    const unknown = { thumbnail: { width: 64, height: 48 }, rank: 7, labels: ['draft'] };
    const rows = [
      {
        kind: 'folder',
        id: 'folder-img',
        brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
        path: 'img',
        createdAt: AT,
        updatedAt: AT,
        hasChildren: true,
      },
      document('notes/plan.md'),
      CORPUS.completeWithEtag,
      CORPUS.completePartsEtag,
      CORPUS.uploading,
      CORPUS.incomplete,
    ];
    const plain = parseServerListing({ items: rows }, router);
    expect(plain.folders).toEqual(['img']);
    expect(plain.documents).toHaveLength(1);
    expect(plain.assets).toHaveLength(2);
    expect(plain.uploads).toHaveLength(2);
    expect(
      parseServerListing(
        { items: rows.map((row) => ({ ...row, ...unknown })), nextCursor: null },
        router,
      ),
    ).toEqual(plain);
    for (const row of [CORPUS.completePartsEtag, CORPUS.uploading])
      expect(FileEntrySchema.safeParse({ ...row, ...unknown }).success).toBe(true);
  });

  test('on a Windows host, names Windows cannot hold are named for listing and their documents never reach the page lane', () => {
    const items = [
      assetAt('a:b.txt', 'text'),
      assetAt('docs/CON.png', 'png'),
      assetAt('.env', 'text'),
      assetAt('img/a.png', 'png'),
      document('trail./notes.md'),
      document('q?.md'),
      document('notes/plan.md'),
    ];

    const onWindows = parseServerListing({ items }, router, 'windows');
    expect(onWindows.unsupportedNames).toEqual([
      'a:b.txt',
      'docs/CON.png',
      'trail./notes.md',
      'q?.md',
    ]);
    expect(onWindows.inboundFloor).toEqual(['.env']);
    expect(onWindows.documents.map((row) => row.relPath)).toEqual(['notes/plan.md']);
    expect(onWindows.skippedPaths).toEqual(['trail./notes.md', 'q?.md']);
    expect(onWindows.assets.map((record) => record.path)).toEqual([
      'a:b.txt',
      'docs/CON.png',
      '.env',
      'img/a.png',
    ]);

    const elsewhere = parseServerListing({ items }, router, 'posix');
    expect(elsewhere.unsupportedNames).toEqual([]);
    expect(elsewhere.documents.map((row) => row.relPath)).toEqual([
      'trail./notes.md',
      'q?.md',
      'notes/plan.md',
    ]);
  });

  test('records on the inbound floor are named for listing, while their asset rows stay for the lane to skip', () => {
    const listing = parseServerListing(
      {
        items: [
          assetAt('.env', 'text'),
          assetAt('slides/deck.key', 'zip'),
          assetAt('certs/server.key', 'text'),
          assetAt('img/a.png', 'png'),
          assetAt('.claude/settings.json', 'text'),
          assetAt('.cursor/mcp.json', 'text'),
          assetAt('node_modules/.bin/x', 'text'),
          assetAt('.claude/skills/x/scripts/run.sh', 'text'),
          document('.git/notes.md'),
          document('.env.md'),
          document('.claude/CLAUDE.md'),
          document('notes/plan.md'),
        ],
      },
      router,
    );

    expect(listing.inboundFloor).toEqual([
      '.env',
      'certs/server.key',
      '.claude/settings.json',
      '.cursor/mcp.json',
      'node_modules/.bin/x',
      '.git/notes.md',
      '.env.md',
      '.claude/CLAUDE.md',
    ]);
    expect(listing.assets.map((record) => record.path)).toEqual([
      '.env',
      'slides/deck.key',
      'certs/server.key',
      'img/a.png',
      '.claude/settings.json',
      '.cursor/mcp.json',
      'node_modules/.bin/x',
      '.claude/skills/x/scripts/run.sh',
    ]);
    expect(listing.documents.map((row) => row.relPath)).toEqual(['notes/plan.md']);
    expect(listing.skippedPaths).toEqual(['.git/notes.md', '.env.md', '.claude/CLAUDE.md']);
  });

  test('link rows at a credentials or git path are named for listing and never projected, while tool skills links still land', () => {
    const items = [
      link('.env', 'notes.md'),
      link('home/.ssh/config', '../../notes.md'),
      link('.git/hooks/pre-commit', '../../notes.md'),
      link('docs/CON', '../notes.md'),
      link('.claude/skills', '../.agents/skills'),
      link('alias.md', 'notes.md'),
    ];

    const onWindows = parseServerListing({ items }, router, 'windows');
    expect(onWindows.inboundFloor).toEqual(['.env', 'home/.ssh/config', '.git/hooks/pre-commit']);
    expect(onWindows.unsupportedNames).toEqual(['docs/CON']);
    expect(onWindows.symlinks).toEqual([
      { path: '.claude/skills', target: '../.agents/skills' },
      { path: 'alias.md', target: 'notes.md' },
    ]);

    const elsewhere = parseServerListing({ items }, router, 'posix');
    expect(elsewhere.inboundFloor).toEqual(['.env', 'home/.ssh/config', '.git/hooks/pre-commit']);
    expect(elsewhere.unsupportedNames).toEqual([]);
    expect(elsewhere.symlinks.map((row) => row.path)).toEqual([
      'docs/CON',
      '.claude/skills',
      'alias.md',
    ]);
  });

  test('link rows at an editor config or dependency path never land, while served skill roots and their skill folders do', () => {
    const items = [
      link('.claude/settings.json', '../notes/s.json'),
      link('.cursor/mcp.json', '../notes/m.json'),
      link('node_modules/x', '../notes'),
      link('.claude/skills/pdf/run.sh', '../../../notes/r.sh'),
      link('.claude/skills', '../.agents/skills'),
      link('.claude/skills/pdf', '../../skills/pdf'),
    ];

    const listing = parseServerListing({ items }, router, 'posix');

    expect(listing.inboundFloor).toEqual([
      '.claude/settings.json',
      '.cursor/mcp.json',
      'node_modules/x',
    ]);
    expect(listing.symlinks.map((row) => row.path)).toEqual([
      '.claude/skills/pdf/run.sh',
      '.claude/skills',
      '.claude/skills/pdf',
    ]);
  });

  test('the daemon still refuses the whole listing on an asset row the shared schema refuses', () => {
    expect(() => parseServerListing({ items: [CORPUS.completeTornDigest] }, router)).toThrow(
      'malformed-asset-row',
    );
  });
});
