import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { APP_SHELL_ORIGIN, versionedAssetHref } from '@inkeep/openknowledge-core';
import { NAME_ONLY_SCOPE, routeAndAdmit } from '@inkeep/openknowledge-core/route-admit';
import { type ContainedOpen, openContainedFile } from '@inkeep/openknowledge-daemon/containment';
import { afterEach, beforeEach, describe, expect, type TestContext, test } from 'vitest';
import type { CloudAssetRootKind } from '../state-store.ts';
import {
  CLOUD_RENDER_SCHEME,
  type LocalAssetSchemeDeps,
  localAssetHandler,
  type RenderOutcome,
  renderSchemeUrl,
  type SyncedCopy,
  sha256OfContainedFile,
} from './render-scheme.ts';

const TOKEN = '0123456789abcdef0123456789abcdef';
const OTHER_TOKEN = 'fedcba9876543210fedcba9876543210';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
const INERT_CSP = "sandbox; default-src 'none'";
const MEDIA_CSP = "sandbox allow-scripts; default-src 'none'; media-src 'self'";
const SVG_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'";

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function bytesOf(length: number): Buffer {
  return Buffer.from(Array.from({ length }, (_unused, index) => (index * 31 + 7) % 256));
}

interface Fetch {
  readonly origin?: string | null;
  readonly range?: string;
}

interface Rig {
  readonly staging: string;
  readonly folder: string;
  readonly outside: string;
  readonly live: Set<string>;
  readonly roots: Map<CloudAssetRootKind, string>;
  readonly synced: Map<string, SyncedCopy>;
  readonly handles: FileHandle[];
  readonly opened: { readonly root: string; readonly relPath: string }[];
  deps: LocalAssetSchemeDeps;
  get(url: string, fetch?: Fetch): Promise<RenderOutcome>;
}

const tmpRoots: string[] = [];

function freshDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpRoots.push(dir);
  return dir;
}

function createRig(): Rig {
  const staging = freshDir('ok-render-staging-');
  const folder = freshDir('ok-render-folder-');
  const outside = freshDir('ok-render-outside-');
  const live = new Set<string>([TOKEN, OTHER_TOKEN]);
  const roots = new Map<CloudAssetRootKind, string>([
    ['staging', staging],
    ['folder', folder],
  ]);
  const synced = new Map<string, SyncedCopy>();
  const handles: FileHandle[] = [];
  const opened: { root: string; relPath: string }[] = [];
  const rig: Rig = {
    staging,
    folder,
    outside,
    live,
    roots,
    synced,
    handles,
    opened,
    deps: {
      isLive: (token) => live.has(token),
      rootOf: (token, kind) => (live.has(token) ? (roots.get(kind) ?? null) : null),
      openContained: async (root, relPath): Promise<ContainedOpen> => {
        opened.push({ root, relPath });
        const open = await openContainedFile(root, relPath);
        if (open.kind === 'opened') handles.push(open.handle);
        return open;
      },
      syncedCopyOf: async (_token, relPath) => synced.get(relPath) ?? null,
      digestOf: sha256OfContainedFile,
      hostNameRules: 'posix',
    },
    async get(url, fetch = {}) {
      const request = new Request(url, {
        headers: fetch.range === undefined ? {} : { range: fetch.range },
      });
      const origin = 'origin' in fetch ? fetch.origin : APP_SHELL_ORIGIN;
      if (origin !== undefined)
        Object.defineProperty(request, 'initiatorOrigin', { value: origin });
      return localAssetHandler(request, rig.deps);
    },
  };
  return rig;
}

async function body(outcome: RenderOutcome): Promise<Buffer> {
  return Buffer.from(await outcome.response.arrayBuffer());
}

async function expectRefused(outcome: RenderOutcome, refusal: string, status: number) {
  expect(outcome).toMatchObject({ kind: 'refused', refusal });
  expect(outcome.response.status).toBe(status);
  expect(outcome.response.headers.get('cache-control')).toBe('no-store');
  expect(await body(outcome)).toHaveLength(0);
}

function stagedUrl(relPath: string, token = TOKEN): string {
  return renderSchemeUrl(token, 'staging', relPath);
}

function folderUrl(relPath: string, token = TOKEN): string {
  return renderSchemeUrl(token, 'folder', relPath);
}

let rig: Rig;

beforeEach(() => {
  rig = createRig();
});

afterEach(async () => {
  for (const handle of rig.handles.splice(0)) await handle.close().catch(() => undefined);
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the render scheme serves a window its own staged and synced files', () => {
  test("the minting window's top frame gets a staged image's bytes with inert, uncached headers", async () => {
    mkdirSync(join(rig.staging, 'images'));
    writeFileSync(join(rig.staging, 'images', 'shot one.png'), PNG);

    const outcome = await rig.get(stagedUrl('images/shot one.png'));

    expect(outcome.kind).toBe('served');
    expect(outcome.response.status).toBe(200);
    expect(Object.fromEntries(outcome.response.headers)).toEqual({
      'accept-ranges': 'bytes',
      'access-control-allow-origin': APP_SHELL_ORIGIN,
      'cache-control': 'no-store',
      'content-length': String(PNG.byteLength),
      'content-security-policy': INERT_CSP,
      'content-type': 'image/png',
      'x-content-type-options': 'nosniff',
    });
    expect((await body(outcome)).equals(PNG)).toBe(true);
    expect(rig.handles.every((handle) => handle.fd === -1)).toBe(true);
  });

  test.each([
    ['vector.svg', 'image/svg+xml', SVG_CSP],
    ['clip.mp4', 'video/mp4', MEDIA_CSP],
    ['clip.webm', 'video/webm', MEDIA_CSP],
    ['voice.mp3', 'audio/mpeg', MEDIA_CSP],
    ['paper.pdf', 'application/pdf', INERT_CSP],
    ['photo.JPG', 'image/jpeg', INERT_CSP],
  ])('%s is served as %s under its sandboxing policy', async (name, type, csp) => {
    writeFileSync(join(rig.staging, name), PNG);

    const outcome = await rig.get(stagedUrl(name));

    expect(outcome.kind).toBe('served');
    expect(outcome.response.headers.get('content-type')).toBe(type);
    expect(outcome.response.headers.get('content-security-policy')).toBe(csp);
    expect(outcome.response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(outcome.response.headers.get('cache-control')).toBe('no-store');
    await body(outcome);
  });

  test
    .runIf(process.platform !== 'win32')
    .each([
      'CON.png',
      'aux.png',
      'c\\d.png',
      'shot.png ',
      'shot.png\u00a0',
      'ab:c.png',
      'two\nlines.png',
    ])(
    '%j, which macOS holds and the cloud stores verbatim, renders from the staging and folder roots',
    async (name) => {
      writeFileSync(join(rig.staging, name), PNG);
      writeFileSync(join(rig.folder, name), PNG);
      rig.synced.set(name, { kind: 'settled', sha256: sha256(PNG) });

      for (const url of [stagedUrl(name), folderUrl(name)]) {
        const outcome = await rig.get(url);
        expect(outcome.kind, url).toBe('served');
        expect(outcome.response.headers.get('content-type')).toBe('image/png');
        expect(outcome.response.headers.get('content-security-policy')).toBe(INERT_CSP);
        expect((await body(outcome)).equals(PNG)).toBe(true);
      }
      expect(rig.opened).toEqual([
        { root: rig.staging, relPath: name },
        { root: rig.folder, relPath: name },
      ]);
    },
  );

  test('the app origin can read its authorized image response through CORS while a foreign custom origin receives no bytes', async () => {
    writeFileSync(join(rig.staging, 'shot.png'), PNG);
    const own = await rig.get(stagedUrl('shot.png'));
    expect(own.kind).toBe('served');
    expect(own.response.headers.get('Access-Control-Allow-Origin')).toBe(APP_SHELL_ORIGIN);
    expect((await body(own)).equals(PNG)).toBe(true);
    await expectRefused(
      await rig.get(stagedUrl('shot.png'), { origin: 'ok-app://foreign' }),
      'foreign-initiator',
      403,
    );
  });

  test('a file whose name the lane does not upload, or that no page renders inline, is refused', async () => {
    for (const name of ['page.md', 'notes.mdx', 'archive.zip', 'report.docx', 'id_rsa.png']) {
      writeFileSync(join(rig.staging, name), PNG);
      await expectRefused(await rig.get(stagedUrl(name)), 'not-renderable', 403);
    }
    expect(rig.handles).toHaveLength(0);
  });

  test.each([
    'run.sh',
    'Makefile',
    'LICENSE',
    'notes.txt',
    'table.csv',
    'conf.yaml',
    'feed.xml',
    'index.html',
    'legacy.htm',
    'page.xhtml',
    'app.js',
    'module.mjs',
    'src/a.ts',
    'script.py',
    'tool.exe',
    'setup.msi',
    'notes.rtf',
    'track.gpx',
  ])('%s, which folder sync syncs, is never served inline', async (name) => {
    expect(routeAndAdmit({ relPath: name }, NAME_ONLY_SCOPE).route).not.toBe('out-of-scope');
    mkdirSync(join(rig.staging, 'src'), { recursive: true });
    writeFileSync(join(rig.staging, name), '<script>document.title="ran"</script>');

    await expectRefused(await rig.get(stagedUrl(name)), 'not-renderable', 403);
    expect(rig.opened).toEqual([]);
  });

  test.each([
    ['page.png', 'image/png'],
    ['data.json', 'application/json'],
    ['Cargo.toml', 'application/toml'],
    ['pnpm-lock.lock', 'text/plain'],
  ])(
    '%s holding a page with a script keeps the type its disk extension names, sandboxed and unsniffed',
    async (name, type) => {
      writeFileSync(join(rig.staging, name), '<html><script>document.title="ran"</script></html>');

      const outcome = await rig.get(stagedUrl(name));

      expect(outcome.kind).toBe('served');
      expect(outcome.response.headers.get('content-type')).toBe(type);
      expect(outcome.response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(outcome.response.headers.get('content-security-policy')).toBe(INERT_CSP);
      expect(outcome.response.headers.get('content-disposition')).toBeNull();
      await body(outcome);
    },
  );

  test('a missing file and a brain with no root of that kind answer not found', async () => {
    await expectRefused(await rig.get(stagedUrl('missing.png')), 'absent', 404);

    rig.roots.delete('staging');
    writeFileSync(join(rig.staging, 'shot.png'), PNG);
    await expectRefused(await rig.get(stagedUrl('shot.png')), 'no-root', 404);
  });
});

describe("only the app's own origin, holding a live grant's token, gets bytes", () => {
  beforeEach(() => {
    writeFileSync(join(rig.staging, 'shot.png'), PNG);
  });

  test('a token never minted and a token revoked after minting are refused', async () => {
    await expectRefused(
      await rig.get(stagedUrl('shot.png', 'abcdefabcdefabcdefabcdefabcdefab')),
      'unknown-token',
      403,
    );

    rig.live.delete(TOKEN);
    await expectRefused(await rig.get(stagedUrl('shot.png')), 'unknown-token', 403);
    expect(rig.handles).toHaveLength(0);
  });

  test.each([
    ['missing', undefined],
    ['null', null],
    ['an opaque sandboxed frame', 'null'],
    ['a third-party page', 'https://embed.example'],
    ['a development server', 'http://localhost:5173'],
    ['a page loaded from a file', 'file://'],
    ['a local brain server', 'http://127.0.0.1:52001'],
    ['another host of the app scheme', 'ok-app://elsewhere'],
  ])('an initiator origin that is %s is refused', async (_label, origin) => {
    await expectRefused(await rig.get(stagedUrl('shot.png'), { origin }), 'foreign-initiator', 403);
  });

  test('the same token serves every request the app origin makes while its grant lives', async () => {
    for (let request = 0; request < 3; request++) {
      const outcome = await rig.get(stagedUrl('shot.png'));
      expect(outcome.kind).toBe('served');
      expect((await body(outcome)).equals(PNG)).toBe(true);
    }
  });
});

describe('only paths contained in the root are read', () => {
  const HOSTILE_PATHS: readonly (readonly [string, string])[] = [
    ['an encoded climb', '..%2F..%2Fsecret.png'],
    ['an encoded dot climb that leaves no root kind', '%2e%2e/%2E%2E/secret.png'],
    ['a backslash climb', '..%5C..%5Csecret.png'],
    ['an encoded absolute path', '%2Fetc%2Fpasswd.png'],
    ['an empty segment', '/etc/passwd.png'],
    ['an encoded NUL', 'shot%00.png'],
    ['a malformed escape', 'shot%E0%A4%A.png'],
    ['a hidden publish temp', '.ok-upload.tmp.abcdef.png'],
    ['a project state folder', '.openknowledge/shot.png'],
    ['a lone root kind', ''],
  ];

  const WINDOWS_HAZARD_PATHS: readonly (readonly [string, string])[] = [
    ['a literal backslash', 'images\\shot.png'],
    ['an encoded backslash', 'c%5Cd.png'],
    ['a UNC path', '%5C%5Cserver%5Cshare%5Cshot.png'],
    ['a drive letter', 'C%3A%5Cshot.png'],
    ['a bare drive-relative name', 'C:shot.png'],
    ['an alternate data stream', 'shot.png:secret.png'],
    ['an encoded alternate data stream', 'shot.png%3AZone.Identifier'],
    ['a reserved device name', 'CON.png'],
    ['a reserved device name in a folder', 'images/nul.png'],
    ['a numbered reserved device name', 'com1.png'],
    ['a lowercase printer port', 'lpt9.jpg'],
    ['a port numbered zero', 'COM0.png'],
    ['a superscript port', 'LPT%C2%B9.png'],
    ['a console input device', 'CONIN$.png'],
    ['a device name with a space before its extension', 'nul%20.png'],
    ['a trailing dot', 'shot.png.'],
    ['a trailing space', 'shot.png%20'],
    ['a control byte', 'shot%0A.png'],
    ['a Windows wildcard', 'shot*.png'],
    ['a quote', 'shot%22.png'],
    ['a pipe', 'shot%7C.png'],
  ];

  test.each(HOSTILE_PATHS)(
    '%s is refused before anything is opened on every host',
    async (_label, raw) => {
      const url = `${CLOUD_RENDER_SCHEME}://${TOKEN}/staging/${raw}`;

      for (const hostNameRules of ['posix', 'windows'] as const) {
        rig.deps = { ...rig.deps, hostNameRules };
        await expectRefused(await rig.get(url), 'bad-path', 400);
      }
      expect(rig.opened).toEqual([]);
    },
  );

  test.each(WINDOWS_HAZARD_PATHS)(
    '%s is refused on Windows before anything is opened',
    async (_label, raw) => {
      rig.deps = { ...rig.deps, hostNameRules: 'windows' };
      const url = `${CLOUD_RENDER_SCHEME}://${TOKEN}/staging/${raw}`;

      await expectRefused(await rig.get(url), 'bad-path', 400);
      expect(rig.opened).toEqual([]);
    },
  );

  test.skipIf(process.platform === 'win32').each(WINDOWS_HAZARD_PATHS)(
    '%s names one literal file inside the root on macOS and Linux',
    async (_label, raw) => {
      const url = `${CLOUD_RENDER_SCHEME}://${TOKEN}/staging/${raw}`;

      const outcome = await rig.get(url);

      expect(outcome.kind === 'refused' ? outcome.refusal : outcome.kind).not.toBe('bad-path');
      const root = '/srv/staging/files';
      for (const { relPath } of rig.opened) {
        const resolved = posix.resolve(root, relPath);
        expect(resolved.startsWith(`${root}/`), relPath).toBe(true);
        expect(posix.relative(root, resolved).split('/').includes('..'), relPath).toBe(false);
      }
      if (outcome.kind === 'served') await body(outcome);
    },
  );

  test.each([
    [
      'another scheme',
      'unknown-token',
      'https://0123456789abcdef0123456789abcdef/staging/shot.png',
    ],
    [
      'an uppercase token',
      'unknown-token',
      `${CLOUD_RENDER_SCHEME}://${TOKEN.toUpperCase()}/staging/shot.png`,
    ],
    ['a short token', 'unknown-token', `${CLOUD_RENDER_SCHEME}://0123/staging/shot.png`],
    ['a port', 'unknown-token', `${CLOUD_RENDER_SCHEME}://${TOKEN}:80/staging/shot.png`],
    ['credentials', 'unknown-token', `${CLOUD_RENDER_SCHEME}://user:pw@${TOKEN}/staging/shot.png`],
    ['an unknown root kind', 'bad-path', `${CLOUD_RENDER_SCHEME}://${TOKEN}/home/shot.png`],
    ['no root kind', 'bad-path', `${CLOUD_RENDER_SCHEME}://${TOKEN}/shot.png`],
    ['a root kind and no file', 'bad-path', `${CLOUD_RENDER_SCHEME}://${TOKEN}/staging`],
  ])('a URL with %s is refused as %s before anything is opened', async (_label, refusal, url) => {
    writeFileSync(join(rig.staging, 'shot.png'), PNG);

    const outcome = await localAssetHandler(
      { url, headers: new Headers(), initiatorOrigin: APP_SHELL_ORIGIN },
      rig.deps,
    );

    await expectRefused(outcome, refusal, refusal === 'bad-path' ? 400 : 403);
    expect(rig.opened).toEqual([]);
  });

  test('a doubly encoded climb is decoded once and names a literal file, never a parent', async () => {
    writeFileSync(join(rig.outside, 'shot.png'), PNG);
    const url = `${CLOUD_RENDER_SCHEME}://${TOKEN}/staging/%252e%252e/shot.png`;

    await expectRefused(await rig.get(url), 'absent', 404);
    expect(rig.opened).toEqual([{ root: rig.staging, relPath: '%2e%2e/shot.png' }]);
  });

  test.each([
    ['POSIX', 'posix', [[posix, '/srv/staging/files']]],
    [
      'Windows',
      'windows',
      [
        [posix, '/srv/staging/files'],
        [win32, 'C:\\Users\\me\\staging\\files'],
      ],
    ],
  ] as const)(
    'every path the handler opens under %s rules stays inside the root on that host',
    async (_label, hostNameRules, hosts) => {
      const pieces = [
        '..',
        '.',
        '%2e',
        '%2E',
        '%2f',
        '%5c',
        '/',
        '\\',
        ':',
        'C:',
        '%3a',
        '%00',
        'CON',
        'aux',
        ' ',
        '%20',
        '~1',
        '%25',
        '..%2f',
        'a',
        'b',
        'shot.png',
        'clip.mp4',
        'images',
        '%E2%80%AE',
        '?',
        '#',
        '//',
        'Ω',
        '.png',
        'LONGFI~1.PNG',
        '%5C%5C',
        'nul.',
        'x.png ',
      ];
      let seed = 0x5eed;
      const next = () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return seed;
      };
      const opened: string[] = [];
      const deps: LocalAssetSchemeDeps = {
        ...rig.deps,
        hostNameRules,
        openContained: async (_root, relPath) => {
          opened.push(relPath);
          return { kind: 'absent' };
        },
      };
      for (let iteration = 0; iteration < 20_000; iteration++) {
        const length = 1 + (next() % 6);
        const raw = `${Array.from({ length }, () => pieces[next() % pieces.length]).join('')}.png`;
        await localAssetHandler(
          {
            url: `${CLOUD_RENDER_SCHEME}://${TOKEN}/staging/${raw}`,
            headers: new Headers(),
            initiatorOrigin: APP_SHELL_ORIGIN,
          },
          deps,
        );
      }
      for (const relPath of opened) {
        for (const [platformPath, root] of hosts) {
          const resolved = platformPath.resolve(root, relPath);
          const relative = platformPath.relative(root, resolved);
          expect(resolved.startsWith(`${root}${platformPath.sep}`), relPath).toBe(true);
          expect(relative.split(platformPath.sep).includes('..'), relPath).toBe(false);
          expect(platformPath.isAbsolute(relative), relPath).toBe(false);
          expect(platformPath.resolve(root, platformPath.normalize(relative)), relPath).toBe(
            resolved,
          );
        }
      }
      expect(opened.length).toBeGreaterThan(1_000);
    },
  );

  test('a link to a file outside the root, a linked folder and a link to another file inside are refused', async () => {
    writeFileSync(join(rig.outside, 'secret.png'), PNG);
    symlinkSync(join(rig.outside, 'secret.png'), join(rig.staging, 'escape.png'));
    symlinkSync(rig.outside, join(rig.staging, 'vault'));
    writeFileSync(join(rig.staging, 'real.png'), PNG);
    symlinkSync(join(rig.staging, 'real.png'), join(rig.staging, 'alias.png'));

    for (const relPath of ['escape.png', 'vault/secret.png', 'alias.png']) {
      await expectRefused(await rig.get(stagedUrl(relPath)), 'contained-read-refused', 403);
    }
    expect(rig.handles).toHaveLength(0);
  });

  test('on a case-sensitive volume, names that differ only in case each serve their own bytes', async (ctx: TestContext) => {
    writeFileSync(join(rig.staging, 'Shot.png'), PNG);
    ctx.skip(
      existsSync(join(rig.staging, 'shot.png')),
      'this volume is case-insensitive, so a second name differing only in case cannot exist',
    );
    const lower = bytesOf(64);
    writeFileSync(join(rig.staging, 'shot.png'), lower);

    expect((await body(await rig.get(stagedUrl('Shot.png')))).equals(PNG)).toBe(true);
    expect((await body(await rig.get(stagedUrl('shot.png')))).equals(lower)).toBe(true);
  });

  test('on a case-insensitive volume, the other case names the same file inside the root and nothing else', async (ctx: TestContext) => {
    writeFileSync(join(rig.staging, 'Shot.png'), PNG);
    writeFileSync(join(rig.outside, 'shot.png'), bytesOf(64));
    ctx.skip(
      !existsSync(join(rig.staging, 'shot.png')),
      'this volume is case-sensitive, so the other case names no file',
    );

    expect((await body(await rig.get(stagedUrl('shot.png')))).equals(PNG)).toBe(true);
  });

  test('an 8.3 short name is refused as an alias of the long name', async (ctx: TestContext) => {
    writeFileSync(join(rig.staging, 'longfilename-render.png'), PNG);
    const shortName = 'LONGFI~1.PNG';
    ctx.skip(process.platform !== 'win32', '8.3 short names exist only on Windows volumes');
    ctx.skip(
      !existsSync(join(rig.staging, shortName)),
      'this Windows volume does not generate 8.3 short names',
    );

    await expectRefused(await rig.get(stagedUrl(shortName)), 'contained-read-refused', 403);
  });
});

describe('each Range is answered with a 206 covering the span it asked for', () => {
  const SIZE = 5_000;
  const bytes = bytesOf(SIZE);

  beforeEach(() => {
    writeFileSync(join(rig.staging, 'clip.mp4'), bytes);
  });

  test.each([
    ['the first open-ended request a player sends', 'bytes=0-', 0, SIZE - 1],
    ['a mid-file seek, through the end of the file', 'bytes=1376-', 1376, SIZE - 1],
    ['a closed span', 'bytes=10-19', 10, 19],
    ['a span running past the end', 'bytes=4990-9999', 4990, SIZE - 1],
    ['a suffix', 'bytes=-100', SIZE - 100, SIZE - 1],
    ['a suffix longer than the file', 'bytes=-99999', 0, SIZE - 1],
    ['the last byte', 'bytes=4999-4999', SIZE - 1, SIZE - 1],
  ])('%s (%s)', async (_label, range, start, end) => {
    const outcome = await rig.get(stagedUrl('clip.mp4'), { range });

    expect(outcome.response.status).toBe(206);
    expect(outcome.response.headers.get('content-range')).toBe(`bytes ${start}-${end}/${SIZE}`);
    expect(outcome.response.headers.get('content-length')).toBe(String(end - start + 1));
    expect(outcome.response.headers.get('content-security-policy')).toBe(MEDIA_CSP);
    expect((await body(outcome)).equals(bytes.subarray(start, end + 1))).toBe(true);
    expect(rig.handles.every((handle) => handle.fd === -1)).toBe(true);
  });

  test.each([
    ['paper.pdf', 'bytes=1024-2047', 1024, 2047, INERT_CSP],
    ['paper.pdf', 'bytes=4000-', 4000, SIZE - 1, INERT_CSP],
    ['paper.pdf', 'bytes=-100', SIZE - 100, SIZE - 1, INERT_CSP],
    ['shot.png', 'bytes=10-19', 10, 19, INERT_CSP],
    ['vector.svg', 'bytes=2500-', 2500, SIZE - 1, SVG_CSP],
  ])(
    '%s, which is not media, still gets a 206 covering the span %s asks for',
    async (name, range, start, end, csp) => {
      writeFileSync(join(rig.staging, name), bytes);

      const outcome = await rig.get(stagedUrl(name), { range });

      expect(outcome.response.status).toBe(206);
      expect(outcome.response.headers.get('content-range')).toBe(`bytes ${start}-${end}/${SIZE}`);
      expect(outcome.response.headers.get('content-length')).toBe(String(end - start + 1));
      expect(outcome.response.headers.get('content-security-policy')).toBe(csp);
      expect((await body(outcome)).equals(bytes.subarray(start, end + 1))).toBe(true);
      expect(rig.handles.every((handle) => handle.fd === -1)).toBe(true);
    },
  );

  test.each([
    ['the first open-ended request a player sends', 'bytes=0-', 0],
    ['a mid-file seek past the first 64 KiB', 'bytes=70000-', 70_000],
  ])(
    '%s (%s) on a file larger than 64 KiB runs through the end of the file',
    async (_label, range, start) => {
      const large = bytesOf(300 * 1024);
      writeFileSync(join(rig.staging, 'long.mp4'), large);

      const outcome = await rig.get(stagedUrl('long.mp4'), { range });

      expect(outcome.response.status).toBe(206);
      expect(outcome.response.headers.get('content-range')).toBe(
        `bytes ${start}-${large.byteLength - 1}/${large.byteLength}`,
      );
      expect(outcome.response.headers.get('content-length')).toBe(String(large.byteLength - start));
      expect((await body(outcome)).equals(large.subarray(start))).toBe(true);
    },
  );

  test.each([
    ['starting at the end of the file', 'bytes=5000-'],
    ['an empty suffix', 'bytes=-0'],
  ])('a range %s is not satisfiable and names the size', async (_label, range) => {
    const outcome = await rig.get(stagedUrl('clip.mp4'), { range });

    await expectRefused(outcome, 'range-not-satisfiable', 416);
    expect(outcome.response.headers.get('content-range')).toBe(`bytes */${SIZE}`);
    expect(rig.handles.every((handle) => handle.fd === -1)).toBe(true);
  });

  test.each([
    ['several spans', 'bytes=0-1,3-4'],
    ['a span that ends before it starts', 'bytes=9-3'],
    ['another unit', 'items=0-1'],
  ])('a Range with %s is answered with the whole file', async (_label, range) => {
    const outcome = await rig.get(stagedUrl('clip.mp4'), { range });

    expect(outcome.response.status).toBe(200);
    expect((await body(outcome)).equals(bytes)).toBe(true);
  });
});

describe('a synced-folder file renders from disk only while it matches its settled cloud copy', () => {
  test('a settled file renders until its bytes change on disk', async () => {
    const path = join(rig.folder, 'shot.png');
    const url = folderUrl('shot.png');
    writeFileSync(path, PNG);
    rig.synced.set('shot.png', { kind: 'settled', sha256: sha256(PNG) });
    const outcome = await rig.get(url);
    expect(outcome.kind).toBe('served');
    expect((await body(outcome)).equals(PNG)).toBe(true);

    writeFileSync(path, bytesOf(PNG.length));
    await expectRefused(await rig.get(url), 'local-copy-differs', 409);
    expect(rig.handles.at(-1)?.fd).toBe(-1);
  });

  test('a drop still uploading from the folder is served from disk', async () => {
    writeFileSync(join(rig.folder, 'shot.png'), PNG);
    rig.synced.set('shot.png', { kind: 'pending' });

    expect((await body(await rig.get(folderUrl('shot.png')))).equals(PNG)).toBe(true);
  });

  test('a settled file without a recorded tag can verify a whole-file ETag or local digest', async () => {
    writeFileSync(join(rig.folder, 'shot.png'), PNG);
    const digest = sha256(PNG);
    rig.synced.set('shot.png', { kind: 'settled', sha256: digest });

    for (const version of [`"sha256-${digest}"`, digest]) {
      const outcome = await rig.get(versionedAssetHref(folderUrl('shot.png'), version));
      expect((await body(outcome)).equals(PNG)).toBe(true);
    }
  });

  test('a cloud version requires an exact match with the recorded tag', async () => {
    writeFileSync(join(rig.folder, 'shot.png'), PNG);
    const etag = '"Revision-42"';
    const digest = sha256(PNG);
    const get = (version: string) => rig.get(versionedAssetHref(folderUrl('shot.png'), version));

    rig.synced.set('shot.png', { kind: 'settled', sha256: digest });
    await expectRefused(await get(etag), 'listed-version-unconfirmed', 409);

    rig.synced.set('shot.png', { kind: 'settled', sha256: digest, etag });
    expect((await body(await get(etag))).equals(PNG)).toBe(true);
    await expectRefused(await get('"revision-42"'), 'local-copy-behind', 409);
    await expectRefused(await get(`"sha256-${digest}"`), 'local-copy-behind', 409);
    expect(rig.handles.at(-1)?.fd).toBe(-1);
  });

  test('a staged file is held to its listed version by the digest of its bytes', async () => {
    writeFileSync(join(rig.staging, 'shot.png'), PNG);

    const current = await rig.get(
      versionedAssetHref(stagedUrl('shot.png'), `"sha256-${sha256(PNG)}"`),
    );
    expect((await body(current)).equals(PNG)).toBe(true);
    await expectRefused(
      await rig.get(versionedAssetHref(stagedUrl('shot.png'), sha256(bytesOf(64)))),
      'local-copy-behind',
      409,
    );
  });

  test('a folder file the daemon keeps no record of is refused without being opened', async () => {
    writeFileSync(join(rig.folder, 'shot.png'), PNG);

    await expectRefused(await rig.get(folderUrl('shot.png')), 'not-synced', 404);
    expect(rig.handles).toHaveLength(0);
  });

  test('a staged file renders from disk without a fingerprint check', async () => {
    writeFileSync(join(rig.staging, 'shot.png'), PNG);
    rig.synced.set('shot.png', { kind: 'settled', sha256: sha256(bytesOf(64)) });

    expect((await body(await rig.get(stagedUrl('shot.png')))).equals(PNG)).toBe(true);
  });

  test('a fingerprint that cannot be read is refused and the file is closed', async () => {
    writeFileSync(join(rig.folder, 'shot.png'), PNG);
    rig.synced.set('shot.png', { kind: 'settled', sha256: sha256(PNG) });
    rig.deps = {
      ...rig.deps,
      digestOf: async (file) => {
        await file.handle.close();
        return sha256OfContainedFile(file);
      },
    };

    await expectRefused(await rig.get(folderUrl('shot.png')), 'unreadable', 404);
    expect(rig.handles[0]?.fd).toBe(-1);
  });

  test('the digest of an opened file reads every byte of it', async () => {
    const big = bytesOf(3 * 1024 * 1024 + 17);
    writeFileSync(join(rig.folder, 'big.png'), big);
    const open = await openContainedFile(rig.folder, 'big.png');
    if (open.kind !== 'opened') throw new Error(`expected an open file, got ${open.kind}`);
    rig.handles.push(open.handle);

    expect(await sha256OfContainedFile(open)).toBe(sha256(big));
  });
});
