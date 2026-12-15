import { basename } from 'node:path';
import {
  type FileRoute,
  NAME_ONLY_SCOPE,
  type RouteScope,
  routedBytes,
} from '@inkeep/openknowledge-core/route-admit';
import { atomicTempPath } from '@inkeep/openknowledge-core/server';
import { describe, expect, test } from 'vitest';
import { type AssetId, parkingPath, type RelPath } from './asset-model.ts';
import { createLaneRouter, nameRouter } from './lane.ts';

describe('nameRouter', () => {
  test.each([
    ['notes/page.md', 'document'],
    ['notes/page.mdx', 'document'],
    ['notes/PAGE.MD', 'document'],
    ['data/table.csv', 'document'],
    ['site/index.html', 'document'],
    ['config/app.json', 'document'],
    ['pnpm.lock', 'document'],
    ['notes/todo.txt', 'document'],
    ['src/index.ts', 'document'],
    ['diagrams/seq.mmd', 'document'],
    ['art/logo.svg', 'asset'],
    ['images/PHOTO.PNG', 'asset'],
    ['bin/setup.exe', 'asset'],
    ['LICENSE', 'document'],
    ['v1.2/LICENSE', 'document'],
    ['.md', 'asset'],
    ['images/.png', 'asset'],
    ['.env', 'out-of-scope'],
    ['.git/config', 'out-of-scope'],
  ])('%s routes to %s', (relPath, lane) => {
    expect(nameRouter.route(relPath).lane).toBe(lane);
  });

  test('an out-of-scope path carries the reason the shared check gave', () => {
    expect(nameRouter.route('.envrc')).toEqual({
      lane: 'out-of-scope',
      relPath: '.envrc',
      reason: 'secret',
    });
    expect(nameRouter.route('.git/HEAD')).toEqual({
      lane: 'out-of-scope',
      relPath: '.git/HEAD',
      reason: 'reserved-path',
    });
  });

  test('a parked asset routes to the asset lane', () => {
    const parked = parkingPath(
      'art/photo.png' as RelPath,
      'fc7eafdf-d0e5-425d-9597-baad8629afd4' as AssetId,
    );

    expect(nameRouter.route(parked)).toEqual({ lane: 'asset', relPath: parked });
  });
});

describe('createLaneRouter', () => {
  const claimedFiles = new Set(['art/logo.md', 'notes/café.md']);
  const claims: RouteScope = {
    ...NAME_ONLY_SCOPE,
    claimedRoute: (relPath) => (claimedFiles.has(relPath.normalize('NFC')) ? 'file' : undefined),
  };
  const router = createLaneRouter({ scope: claims });
  const claimedEverywhere = createLaneRouter({
    scope: { ...NAME_ONLY_SCOPE, claimedRoute: () => 'file' },
  });

  test('routes text companions from a discovered skill folder through the document lane', () => {
    const skill = '.agents/skills/example/';
    const routed = createLaneRouter({
      scope: { ...NAME_ONLY_SCOPE, isSkillFolderFile: (path) => path.startsWith(skill) },
    });
    expect(routed.route(`${skill}scripts/run.sh`).lane).toBe('document');
    expect(routed.route(`${skill}data/config.json`).lane).toBe('document');
    expect(routed.route(`${skill}assets/logo.png`).lane).toBe('asset');
    expect(routed.route(`${skill}SKILL.md`).lane).toBe('document');
    expect(routed.route('src/run.sh').lane).toBe('document');
  });

  test('a document-extension path claimed as a file stays an asset', () => {
    expect(router.route('art/logo.md')).toEqual({ lane: 'asset', relPath: 'art/logo.md' });
  });

  test('an unclaimed path of the same kind routes as a page', () => {
    expect(router.route('art/icon.md')).toEqual({ lane: 'document', relPath: 'art/icon.md' });
  });

  test('the claim is looked up by the NFC spelling and the route keeps the verbatim spelling', () => {
    const nfd = 'notes/café.md';

    expect(router.route(nfd)).toEqual({ lane: 'asset', relPath: nfd });
  });

  test('the claim does not case-fold', () => {
    expect(router.route('art/LOGO.md')).toEqual({ lane: 'document', relPath: 'art/LOGO.md' });
  });

  test('a staging copy named by the shared atomic temp rule stays out of scope even when claimed', () => {
    const staging = basename(atomicTempPath('/folder/images/photo.png'));

    expect(claimedEverywhere.route(`images/${staging}`)).toEqual({
      lane: 'out-of-scope',
      relPath: `images/${staging}`,
      reason: 'ignored',
    });
    expect(nameRouter.route(`images/${staging}`).lane).toBe('out-of-scope');
  });

  test('a macOS AppleDouble sidecar stays out of scope in both lanes, even when claimed', () => {
    const sidecars = ['._photo.png', 'notes/._crashy.png', 'notes/._page.md', 'notes/._'];

    for (const relPath of sidecars) {
      expect(router.route(relPath).lane).toBe('out-of-scope');
      expect(claimedEverywhere.route(relPath).lane).toBe('out-of-scope');
    }
  });

  test('a name or folder that only resembles an AppleDouble sidecar keeps its lane', () => {
    expect(
      ['._stash/photo.png', 'notes/a._b.png', 'notes/_photo.png', 'notes/.photo.png'].map(
        (relPath) => router.route(relPath).lane,
      ),
    ).toEqual(['asset', 'asset', 'asset', 'asset']);
    expect(router.route('._stash/page.md')).toEqual({
      lane: 'document',
      relPath: '._stash/page.md',
    });
  });

  test('text files join the document lane while they fit and decode, as pages do, and other files join the asset lane', () => {
    const empty = createLaneRouter({
      scope: NAME_ONLY_SCOPE,
      fileAt: (relPath) => routedBytes(relPath, new Uint8Array(0)),
    });
    const full = createLaneRouter({
      scope: NAME_ONLY_SCOPE,
      fileAt: (relPath) => routedBytes(relPath, new TextEncoder().encode('{"a":1}\n')),
    });
    const paths = [
      'notes/empty.txt',
      'config/app.json',
      'pkg/__init__.py',
      'notes/.gitkeep',
      'LICENSE',
      'src/index.ts',
      'site/index.html',
      'notes/page.md',
    ];
    const lanes = (routed: typeof empty) =>
      Object.fromEntries(paths.map((relPath) => [relPath, routed.route(relPath).lane]));
    const expected = {
      'notes/empty.txt': 'document',
      'config/app.json': 'document',
      'pkg/__init__.py': 'document',
      'notes/.gitkeep': 'asset',
      LICENSE: 'document',
      'src/index.ts': 'document',
      'site/index.html': 'document',
      'notes/page.md': 'document',
    };

    expect(lanes(empty)).toEqual(expected);
    expect(lanes(full)).toEqual(expected);
  });

  test('a scope refusal routes the path out of scope with the refusal as its reason', () => {
    const refusing = createLaneRouter({
      scope: { refusal: (relPath) => (relPath.startsWith('dist/') ? 'ignored' : undefined) },
    });

    expect(refusing.route('dist/app.js')).toEqual({
      lane: 'out-of-scope',
      relPath: 'dist/app.js',
      reason: 'ignored',
    });
    expect(refusing.route('src/app.js').lane).toBe('document');
    expect(refusing.route('src/app.bin').lane).toBe('asset');
  });
});

describe('createLaneRouter in upload-only mode', () => {
  const claimed = new Set(['art/logo.md']);
  const scope: RouteScope = {
    ...NAME_ONLY_SCOPE,
    claimedRoute: (relPath): FileRoute | undefined => (claimed.has(relPath) ? 'file' : undefined),
  };
  const router = createLaneRouter({ scope, mode: 'upload-only' });

  test('a document path routes out of scope, so the document lane never sees it', () => {
    expect(
      ['notes/page.md', 'README.md', 'docs/guide.mdx', 'config.yaml', 'Makefile'].map((relPath) =>
        router.route(relPath),
      ),
    ).toEqual([
      { lane: 'out-of-scope', relPath: 'notes/page.md', reason: 'ignored' },
      { lane: 'out-of-scope', relPath: 'README.md', reason: 'ignored' },
      { lane: 'out-of-scope', relPath: 'docs/guide.mdx', reason: 'ignored' },
      { lane: 'out-of-scope', relPath: 'config.yaml', reason: 'ignored' },
      { lane: 'out-of-scope', relPath: 'Makefile', reason: 'ignored' },
    ]);
  });

  test('an asset path and a document-extension path claimed as a file keep the asset lane', () => {
    expect(router.route('img/photo.png')).toEqual({ lane: 'asset', relPath: 'img/photo.png' });
    expect(router.route('art/logo.md')).toEqual({ lane: 'asset', relPath: 'art/logo.md' });
  });

  test('the two-way router still routes the same document path to the document lane', () => {
    expect(createLaneRouter({ scope, mode: 'two-way' }).route('notes/page.md')).toEqual({
      lane: 'document',
      relPath: 'notes/page.md',
    });
  });
});

test('a binary markdown skill companion uses the asset lane while SKILL.md remains a document', () => {
  const router = createLaneRouter({
    scope: {
      ...NAME_ONLY_SCOPE,
      isSkillFolderFile: (path) => path.startsWith('.agents/skills/example/'),
    },
    fileAt: (relPath) =>
      routedBytes(
        relPath,
        relPath.endsWith('binary.md') || relPath.endsWith('SKILL.md')
          ? new Uint8Array([0x23, 0xff])
          : new TextEncoder().encode('# text\n'),
      ),
  });
  expect(router.route('.agents/skills/example/data/binary.md').lane).toBe('asset');
  expect(router.route('.agents/skills/example/SKILL.md').lane).toBe('document');
  expect(router.route('.agents/skills/example/notes.md').lane).toBe('document');
  expect(router.route('docs/binary.md').lane).toBe('asset');
});
