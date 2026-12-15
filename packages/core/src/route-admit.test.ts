import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { assetClassOfBytes } from './asset-type.ts';
import {
  documentBytesShortfall,
  documentImportRouteAndAdmit,
  type FileRoute,
  fileRouteOfName,
  isDocumentName,
  isGitOrSecretInboundPath,
  NAME_ONLY_SCOPE,
  type RoutedFile,
  type RouteScope,
  routeAndAdmit,
  routedBytes,
} from './route-admit.ts';

const LINE = 512 * 1024;

const PEM_HEAD = new TextEncoder().encode('-----BEGIN PRIVATE KEY-----');
const ZIP_HEAD = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function onDisk(relPath: string, bytes: Uint8Array): RoutedFile {
  return routedBytes(relPath, bytes);
}

function ofSize(relPath: string, size: number, fill = 0x61): RoutedFile {
  return onDisk(relPath, new Uint8Array(size).fill(fill));
}

describe('a path routes by its name when nothing else is known', () => {
  test.each([
    ['notes/page.md', 'page', 'page'],
    ['notes/page.mdx', 'page', 'page'],
    ['notes/PAGE.MD', 'page', 'page'],
    ['..md', 'page', 'page'],
    ['data.json', 'file', 'page'],
    ['config/app.yaml', 'file', 'page'],
    ['src/index.ts', 'file', 'page'],
    ['scripts/run.sh', 'file', 'page'],
    ['bin/setup.exe', 'file', 'file'],
    ['site/index.html', 'file', 'page'],
    ['Makefile', 'file', 'page'],
    ['LICENSE', 'file', 'page'],
    ['.gitignore', 'file', 'page'],
    ['.github/workflows/ci.yml', 'file', 'page'],
    ['pnpm-lock.yaml', 'file', 'page'],
    ['.md', 'file', 'file'],
    ['notes/.mdx', 'file', 'file'],
    ['notes/page.md.bak', 'file', 'file'],
    ['diagrams/flow.mmd', 'file', 'page'],
    ['diagrams/board.excalidraw', 'file', 'page'],
    ['diagrams/arch.svg', 'file', 'file'],
    ['images/photo.png', 'file', 'file'],
  ] satisfies [string, FileRoute, FileRoute][])(
    '%s has the Markdown name route %s and the document route %s',
    (relPath, markdownRoute, route) => {
      expect(fileRouteOfName(relPath)).toBe(markdownRoute);
      expect(routeAndAdmit({ relPath }, NAME_ONLY_SCOPE)).toEqual({ route });
    },
  );
});

describe('a text name is a document exactly where a Markdown file of its size is a page', () => {
  test.each([
    'src/app.ts',
    'config.yaml',
    'Makefile',
    'diagrams/board.excalidraw',
    'diagrams/flow.mmd',
    'notes.txt',
  ])('%s routes as notes.md does for every size and encoding', (relPath) => {
    const files: [string, Uint8Array][] = [
      ['empty', new Uint8Array(0)],
      ['exactly 512 KiB', new Uint8Array(LINE).fill(0x61)],
      ['one byte over 512 KiB', new Uint8Array(LINE + 1).fill(0x61)],
      ['Latin-1', Uint8Array.of(0x63, 0x61, 0x66, 0xe9)],
      ['BOM and CRLF', utf8('﻿a\r\nb\r\n')],
    ];
    for (const [label, bytes] of files) {
      expect(routeAndAdmit(onDisk(relPath, bytes), NAME_ONLY_SCOPE), label).toEqual(
        routeAndAdmit(onDisk('notes.md', bytes), NAME_ONLY_SCOPE),
      );
    }
  });

  test('a text name that no document can carry, with a backslash or two dots, is a file', () => {
    for (const relPath of ['notes/c\\d.txt', 'notes/a..b.txt', 'v1..2/config.yaml'])
      expect(routeAndAdmit(onDisk(relPath, utf8('plain\n')), NAME_ONLY_SCOPE), relPath).toEqual({
        route: 'file',
      });
    expect(routeAndAdmit(onDisk('notes/CON.txt', utf8('plain\n')), NAME_ONLY_SCOPE)).toEqual({
      route: 'page',
    });
  });

  test('an SVG, an image or an unknown name is a file whatever its bytes', () => {
    for (const relPath of ['diagrams/arch.svg', 'images/photo.png', 'data.bin', 'archive.zip'])
      expect(routeAndAdmit(onDisk(relPath, utf8('plain words\n')), NAME_ONLY_SCOPE)).toEqual({
        route: 'file',
      });
  });

  test('a text file inside a skill folder routes like any other, and a claim on it holds', () => {
    const skill: RouteScope = {
      ...NAME_ONLY_SCOPE,
      isSkillFolderFile: (relPath) => relPath.startsWith('skills/x/'),
    };
    expect(routeAndAdmit(onDisk('skills/x/scripts/helper.py', utf8('print(1)\n')), skill)).toEqual({
      route: 'page',
    });
    expect(
      routeAndAdmit(onDisk('skills/x/scripts/helper.py', utf8('print(1)\n')), {
        ...skill,
        claimedRoute: () => 'file',
      }),
    ).toEqual({ route: 'file' });
    expect(routeAndAdmit(onDisk('scripts/helper.py', utf8('print(1)\n')), skill)).toEqual({
      route: 'page',
    });
  });

  test('a text name beside a live page of its name is a file, even when claimed as a document', () => {
    const pages = new Set(['README.md', 'docs/LICENSE.mdx', 'test.py.md']);
    const besidePages: RouteScope = {
      ...NAME_ONLY_SCOPE,
      pageExists: (pagePath) => pages.has(pagePath),
    };
    for (const relPath of ['README', 'docs/LICENSE', 'test.py'])
      expect(routeAndAdmit(onDisk(relPath, utf8('plain words\n')), besidePages), relPath).toEqual({
        route: 'file',
      });
    expect(
      routeAndAdmit(onDisk('README', utf8('plain words\n')), {
        ...besidePages,
        claimedRoute: () => 'page',
      }),
    ).toEqual({ route: 'file' });
    for (const relPath of ['LICENSE', 'docs/README', 'test.ts', 'README.md'])
      expect(routeAndAdmit(onDisk(relPath, utf8('plain words\n')), besidePages), relPath).toEqual({
        route: 'page',
      });
    expect(routeAndAdmit(onDisk('.env', utf8('TOKEN=1\n')), besidePages)).toEqual({
      route: 'out-of-scope',
      reason: 'secret',
    });
  });

  test('a secret, reserved or transient text name is out of scope before its bytes are weighed', () => {
    expect(routeAndAdmit(onDisk('.git/config.yaml', utf8('a: 1\n')), NAME_ONLY_SCOPE)).toEqual({
      route: 'out-of-scope',
      reason: 'reserved-path',
    });
    expect(routeAndAdmit(onDisk('infra/prod.tfvars', utf8('a = 1\n')), NAME_ONLY_SCOPE)).toEqual({
      route: 'out-of-scope',
      reason: 'secret',
    });
    expect(routeAndAdmit(onDisk('src/._app.ts', utf8('a\n')), NAME_ONLY_SCOPE)).toEqual({
      route: 'out-of-scope',
      reason: 'ignored',
    });
  });
});

describe('a document name is a page name or a text name, whose bytes decide its kind', () => {
  test.each([
    'notes/page.md',
    'notes/PAGE.MDX',
    'src/app.ts',
    'config.yaml',
    'data.json',
    'notes.txt',
    'flow.mmd',
    'board.excalidraw',
    'Makefile',
    'Dockerfile',
    'LICENSE',
    '.gitignore',
    'scripts/run.sh',
  ])('%s is a document name', (relPath) => {
    expect(isDocumentName(relPath)).toBe(true);
  });

  test.each([
    'diagrams/arch.svg',
    'images/photo.png',
    'slides/deck.key',
    'archive.zip',
    '.env',
    'id_rsa',
    'notes/Makefile.bak',
  ])('%s is not a document name', (relPath) => {
    expect(isDocumentName(relPath)).toBe(false);
  });
});

describe('the bytes a document name holds say why they stay a file', () => {
  test('the import decision carries the existing reason from the same routing facts', () => {
    const pageExists = (path: string) => path === 'src/app.ts.md';
    const skill = (path: string) => path.startsWith('skills/x/');
    expect(
      documentImportRouteAndAdmit(onDisk('src/app.ts', utf8('export {}\n')), {
        ...NAME_ONLY_SCOPE,
        pageExists,
      }),
    ).toEqual({ route: 'file', storedFileReason: 'page_collision' });
    expect(
      documentImportRouteAndAdmit(onDisk('skills/x/helper.py', utf8('print(1)\n')), {
        ...NAME_ONLY_SCOPE,
        isSkillFolderFile: skill,
      }),
    ).toEqual({ route: 'page' });
    expect(
      documentImportRouteAndAdmit(onDisk('skills/x/latin.py', Uint8Array.of(0xe9)), {
        ...NAME_ONLY_SCOPE,
        isSkillFolderFile: skill,
      }),
    ).toEqual({ route: 'file', storedFileReason: 'not_utf8' });
    expect(documentImportRouteAndAdmit(ofSize('large.md', LINE + 1), NAME_ONLY_SCOPE)).toEqual({
      route: 'file',
      storedFileReason: 'over_edit_limit',
    });
    expect(
      documentImportRouteAndAdmit(onDisk('latin.md', Uint8Array.of(0xe9)), NAME_ONLY_SCOPE),
    ).toEqual({ route: 'file', storedFileReason: 'not_utf8' });
    expect(
      documentImportRouteAndAdmit(onDisk('notes.md', utf8('# Notes\n')), NAME_ONLY_SCOPE),
    ).toEqual({ route: 'page' });
  });

  test('bytes past the line are too large, whatever their encoding', () => {
    expect(documentBytesShortfall(new Uint8Array(LINE + 1).fill(0x61))).toBe('too-large');
    expect(documentBytesShortfall(new Uint8Array(LINE + 1).fill(0xe9))).toBe('too-large');
  });

  test('bytes within the line that do not decode as UTF-8 are not UTF-8', () => {
    expect(documentBytesShortfall(Uint8Array.of(0x63, 0x61, 0x66, 0xe9, 0x0a))).toBe('not-utf8');
  });

  test('UTF-8 bytes up to exactly the line fall short of nothing', () => {
    expect(documentBytesShortfall(new Uint8Array(LINE).fill(0x61))).toBeUndefined();
    expect(documentBytesShortfall(utf8('\ufeff{"caf\u00e9": 1}\r\n'))).toBeUndefined();
    expect(documentBytesShortfall(new Uint8Array())).toBeUndefined();
  });

  test('a file the shared rule keeps a file for its bytes always has a shortfall', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 64 }),
        fc.constantFrom('notes.md', 'config.json', 'Makefile'),
        (bytes, relPath) => {
          const route = routeAndAdmit(onDisk(relPath, bytes), NAME_ONLY_SCOPE);
          expect(route.route === 'file').toBe(documentBytesShortfall(bytes) !== undefined);
        },
      ),
    );
  });
});

describe('paths that can never sync are out of scope with their reason', () => {
  test.each([
    ['', 'name'],
    ['/abs/notes.md', 'name'],
    ['notes//page.md', 'name'],
    ['./page.md', 'name'],
    ['notes/../page.md', 'name'],
    ['notes/\0.md', 'name'],
    ['.git/config', 'reserved-path'],
    ['.git/hooks/pre-commit', 'reserved-path'],
    ['vendor/lib/.GIT/HEAD', 'reserved-path'],
    ['GIT~1/hooks/pre-commit', 'reserved-path'],
    ['git~2/config', 'reserved-path'],
    ['.g\u200cit/hooks/pre-commit', 'reserved-path'],
    ['.\ufeffgit/config', 'reserved-path'],
    ['.git./config', 'reserved-path'],
    ['.git /config', 'reserved-path'],
    ['.git::$INDEX_ALLOCATION/hooks/pre-commit', 'reserved-path'],
    ['.env', 'secret'],
    ['.e\u200cnv', 'secret'],
    ['.env.production', 'secret'],
    ['skills/x/.envrc', 'secret'],
    ['infra/prod.tfvars', 'secret'],
    ['.ssh/config', 'secret'],
    ['._photo.png', 'ignored'],
    ['notes/._page.md', 'ignored'],
    ['notes/page.md.tmp.0f8b7c1e-5a4d-4c3b-9a2e-1d0c9b8a7f6e', 'ignored'],
    ['.ok-upload.tmp.0f8b7c1e-5a4d-4c3b-9a2e-1d0c9b8a7f6e', 'ignored'],
  ])('%j is out of scope as %s', (relPath, reason) => {
    expect(routeAndAdmit({ relPath }, NAME_ONLY_SCOPE)).toEqual({ route: 'out-of-scope', reason });
  });

  test('names that only resemble a reserved, transient or secret path keep their route', () => {
    expect(
      [
        '.gitignore',
        '.github/dependabot.yml',
        'git/notes.md',
        'notes/a._b.png',
        '._stash/page.md',
        'src/env.ts',
        'notes/page.md.tmp.1',
      ].map((relPath) => routeAndAdmit({ relPath }, NAME_ONLY_SCOPE)),
    ).toEqual([
      { route: 'page' },
      { route: 'page' },
      { route: 'page' },
      { route: 'file' },
      { route: 'page' },
      { route: 'page' },
      { route: 'file' },
    ]);
  });

  test('a .key file is withheld unless its first bytes open a ZIP container', () => {
    expect(routeAndAdmit(onDisk('deck.key', ZIP_HEAD), NAME_ONLY_SCOPE)).toEqual({
      route: 'file',
    });
    expect(routeAndAdmit(onDisk('server.key', PEM_HEAD), NAME_ONLY_SCOPE)).toEqual({
      route: 'out-of-scope',
      reason: 'secret',
    });
    expect(routeAndAdmit({ relPath: 'deck.key' }, NAME_ONLY_SCOPE)).toEqual({
      route: 'out-of-scope',
      reason: 'secret',
    });
  });
});

describe('Markdown is a page only while it fits the line and decodes as UTF-8', () => {
  test('a .md of exactly 512 KiB is a page and one byte more is a file', () => {
    expect(routeAndAdmit(ofSize('big.md', LINE), NAME_ONLY_SCOPE)).toEqual({ route: 'page' });
    expect(routeAndAdmit(ofSize('big.md', LINE + 1), NAME_ONLY_SCOPE)).toEqual({ route: 'file' });
  });

  test('the line counts UTF-8 bytes, so multibyte text over the line is a file', () => {
    const text = 'é'.repeat(LINE / 2 + 1);
    expect(text.length).toBeLessThan(LINE);
    expect(routeAndAdmit(onDisk('accents.md', utf8(text)), NAME_ONLY_SCOPE)).toEqual({
      route: 'file',
    });
  });

  test('a Latin-1 .md, or one with a single invalid byte past the sniff window, is a file', () => {
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    const late = new Uint8Array(9000).fill(0x61);
    late[8500] = 0xff;
    expect(routeAndAdmit(onDisk('latin1.md', latin1), NAME_ONLY_SCOPE)).toEqual({
      route: 'file',
    });
    expect(routeAndAdmit(onDisk('late.mdx', late), NAME_ONLY_SCOPE)).toEqual({ route: 'file' });
  });

  test('a BOM, CRLF or empty .md stays a page', () => {
    expect(
      [
        onDisk('bom.md', new Uint8Array([0xef, 0xbb, 0xbf, 0x23, 0x0a])),
        onDisk('crlf.md', utf8('# A\r\nb\r\n')),
        onDisk('empty.md', new Uint8Array(0)),
      ].map((file) => routeAndAdmit(file, NAME_ONLY_SCOPE)),
    ).toEqual([{ route: 'page' }, { route: 'page' }, { route: 'page' }]);
  });

  test.each([
    ['its size cannot be read', { readSize: () => undefined, readsAsUtf8: () => true }],
    ['neither can be read', { readSize: () => undefined, readsAsUtf8: () => undefined }],
  ])('a .md is a file, never a page, when %s', (_case, readers) => {
    expect(routeAndAdmit({ relPath: 'gone.md', ...readers }, NAME_ONLY_SCOPE)).toEqual({
      route: 'file',
    });
  });

  test('a .md that fits the line but whose bytes cannot be read routes by its name, never as a file', () => {
    expect(
      routeAndAdmit(
        { relPath: 'locked.md', readSize: () => 10, readsAsUtf8: () => undefined },
        { ...NAME_ONLY_SCOPE, maxFileBytes: 1 },
      ),
    ).toEqual({ route: 'page' });
  });

  test('a .md with no file at its path routes by its name, so a cloud page missing on disk stays a page', () => {
    expect(
      routeAndAdmit(
        { relPath: 'gone.md', readSize: () => null, readsAsUtf8: () => undefined },
        NAME_ONLY_SCOPE,
      ),
    ).toEqual({ route: 'page' });
  });

  test('a .md with no readers at all routes by its name', () => {
    expect(routeAndAdmit({ relPath: 'notes.md' }, NAME_ONLY_SCOPE)).toEqual({ route: 'page' });
  });

  test('an oversize .md is never read whole', () => {
    let reads = 0;
    const verdict = routeAndAdmit(
      {
        relPath: 'huge.md',
        readSize: () => 10 * LINE,
        readsAsUtf8: () => {
          reads += 1;
          return true;
        },
      },
      NAME_ONLY_SCOPE,
    );
    expect(verdict).toEqual({ route: 'file' });
    expect(reads).toBe(0);
  });
});

describe('a claimed route survives changes to the bytes', () => {
  const claimedAs =
    (route: FileRoute): RouteScope['claimedRoute'] =>
    () =>
      route;

  test('a demoted file stays a file after it shrinks back into a valid page', () => {
    expect(
      routeAndAdmit(onDisk('notes.md', utf8('# small\n')), {
        ...NAME_ONLY_SCOPE,
        claimedRoute: claimedAs('file'),
      }),
    ).toEqual({ route: 'file' });
  });

  test('a bound page stays a page when it grows past the line or stops decoding', () => {
    const scope = { ...NAME_ONLY_SCOPE, claimedRoute: claimedAs('page') };
    expect(routeAndAdmit(ofSize('notes.md', LINE + 1), scope)).toEqual({ route: 'page' });
    expect(routeAndAdmit(onDisk('notes.md', new Uint8Array([0xff])), scope)).toEqual({
      route: 'page',
    });
  });

  test('a claim never turns a name that is neither Markdown nor text into a page', () => {
    expect(
      routeAndAdmit(
        { relPath: 'images/photo.png' },
        { ...NAME_ONLY_SCOPE, claimedRoute: claimedAs('page') },
      ),
    ).toEqual({ route: 'file' });
  });

  test('a claimed text file stays a file when it fits, and a bound text document stays one when it grows', () => {
    expect(
      routeAndAdmit(onDisk('config.yaml', utf8('a: 1\n')), {
        ...NAME_ONLY_SCOPE,
        claimedRoute: claimedAs('file'),
      }),
    ).toEqual({ route: 'file' });
    expect(
      routeAndAdmit(ofSize('config.yaml', LINE + 1), {
        ...NAME_ONLY_SCOPE,
        claimedRoute: claimedAs('page'),
      }),
    ).toEqual({ route: 'page' });
  });
});

describe('Markdown inside a skill folder keeps the skill-folder rule', () => {
  const skill = {
    ...NAME_ONLY_SCOPE,
    isSkillFolderFile: (relPath: string) => relPath.startsWith('skills/x/'),
  };
  const binary = new Uint8Array([0x23, 0xff, 0x0a]);

  test('a companion .md that does not decode is a file, and SKILL.md stays a page', () => {
    expect(routeAndAdmit(onDisk('skills/x/data/blob.md', binary), skill)).toEqual({
      route: 'file',
    });
    expect(routeAndAdmit(onDisk('skills/x/SKILL.md', binary), skill)).toEqual({
      route: 'page',
    });
  });

  test('a companion .md over the line stays a page inside a skill folder', () => {
    expect(routeAndAdmit(ofSize('skills/x/notes.md', LINE + 1), skill)).toEqual({
      route: 'page',
    });
    expect(routeAndAdmit(ofSize('docs/notes.md', LINE + 1), skill)).toEqual({ route: 'file' });
  });

  test.each([LINE + 1, 20 * 1024 * 1024])(
    'does not decode an oversized skill page of %i bytes',
    (size) => {
      let reads = 0;
      const file = {
        relPath: 'skills/x/notes.md',
        readSize: () => size,
        readsAsUtf8: () => {
          reads++;
          return true;
        },
      };
      expect(routeAndAdmit(file, { ...skill, deferOversizedSkillPages: true })).toEqual({
        route: 'page',
      });
      expect(reads).toBe(0);
      expect(
        routeAndAdmit(file, {
          ...skill,
          deferOversizedSkillPages: true,
          claimedRoute: () => 'file',
        }),
      ).toEqual({
        route: 'file',
      });
      expect(reads).toBe(0);
    },
  );

  test.each([false, undefined])(
    'preserves oversized companion routing for UTF-8 verdict %s outside folder sync',
    (utf8) => {
      expect(
        routeAndAdmit(
          {
            relPath: 'skills/x/notes.md',
            readSize: () => LINE + 1,
            readsAsUtf8: () => utf8,
          },
          skill,
        ),
      ).toEqual({ route: 'file' });
    },
  );

  test('still checks companion encoding at the page limit', () => {
    let reads = 0;
    expect(
      routeAndAdmit(
        {
          relPath: 'skills/x/notes.md',
          readSize: () => LINE,
          readsAsUtf8: () => {
            reads++;
            return false;
          },
        },
        skill,
      ),
    ).toEqual({ route: 'file' });
    expect(reads).toBe(1);
  });

  test('a claimed companion .md keeps its claim, and a binary one is a file whatever its claim', () => {
    const claimed = { ...skill, claimedRoute: () => 'file' as const };
    expect(routeAndAdmit(onDisk('skills/x/notes.md', utf8('# ok\n')), claimed)).toEqual({
      route: 'file',
    });
    expect(
      routeAndAdmit(onDisk('skills/x/blob.md', binary), {
        ...skill,
        claimedRoute: () => 'page',
      }),
    ).toEqual({ route: 'file' });
  });

  test('a claimed companion .md whose bytes cannot be read keeps its claim, and only a read that fails to decode makes it a file', () => {
    const claimedPage: RouteScope = {
      ...NAME_ONLY_SCOPE,
      isSkillFolderFile: () => true,
      claimedRoute: () => 'page',
    };
    expect(
      routeAndAdmit({ relPath: 'skills/x/ref.md', readsAsUtf8: () => undefined }, claimedPage),
    ).toEqual({ route: 'page' });
    expect(
      routeAndAdmit({ relPath: 'skills/x/ref.md', readsAsUtf8: () => false }, claimedPage),
    ).toEqual({ route: 'file' });
  });
});

describe('the scope admits or refuses the routed path', () => {
  test('the scope sees the route the bytes chose and its refusal is the reason', () => {
    const asked: [string, FileRoute][] = [];
    const scope: RouteScope = {
      refusal: (relPath, route) => {
        asked.push([relPath, route]);
        return relPath.startsWith('dist/') ? 'ignored' : undefined;
      },
    };
    expect(routeAndAdmit(ofSize('big.md', LINE + 1), scope)).toEqual({ route: 'file' });
    expect(routeAndAdmit({ relPath: 'dist/app.js' }, scope)).toEqual({
      route: 'out-of-scope',
      reason: 'ignored',
    });
    expect(routeAndAdmit({ relPath: 'dist/app.bin' }, scope)).toEqual({
      route: 'out-of-scope',
      reason: 'ignored',
    });
    expect(
      routeAndAdmit({ relPath: '.openknowledge/config.yml' }, { refusal: () => 'reserved-path' }),
    ).toEqual({ route: 'out-of-scope', reason: 'reserved-path' });
    expect(asked).toEqual([
      ['big.md', 'file'],
      ['dist/app.js', 'page'],
      ['dist/app.bin', 'file'],
    ]);
  });

  test('a file over the scope cap is out of scope for size, while a page is not', () => {
    const capped = { ...NAME_ONLY_SCOPE, maxFileBytes: 100 };
    expect(routeAndAdmit(ofSize('video.mp4', 101), capped)).toEqual({
      route: 'out-of-scope',
      reason: 'size',
    });
    expect(routeAndAdmit(ofSize('video.mp4', 100), capped)).toEqual({ route: 'file' });
    expect(routeAndAdmit(ofSize('notes.md', 101), capped)).toEqual({ route: 'page' });
    expect(routeAndAdmit({ relPath: 'video.mp4' }, capped)).toEqual({ route: 'file' });
  });
});

const nameChar = fc.constantFrom(...'abcXYZ019-_ ()&@,~'.split(''));
const segment = fc.string({ unit: nameChar, minLength: 1, maxLength: 8 });
const extension = fc.constantFrom('', '.exe', '.zip', '.png', '.bin', '.svg');
const textExtension = fc.constantFrom('.json', '.ts', '.txt', '.html', '.py', '.yaml', '.mmd');

describe('every name that is neither Markdown nor text is a file', () => {
  test('folders, stems and extensions of any kind route to the file lane', () => {
    fc.assert(
      fc.property(fc.array(segment, { maxLength: 3 }), segment, extension, (dirs, stem, ext) => {
        const relPath = [...dirs, `${stem}${ext}`].join('/');
        expect(routeAndAdmit({ relPath }, NAME_ONLY_SCOPE)).toEqual({ route: 'file' });
      }),
    );
  });

  test('the same names with a text extension are documents while they fit and decode', () => {
    fc.assert(
      fc.property(
        fc.array(segment, { maxLength: 3 }),
        segment,
        textExtension,
        (dirs, stem, ext) => {
          const relPath = [...dirs, `${stem}${ext}`].join('/');
          expect(routeAndAdmit(onDisk(relPath, utf8('a\n')), NAME_ONLY_SCOPE)).toEqual({
            route: 'page',
          });
          expect(routeAndAdmit(ofSize(relPath, LINE + 1), NAME_ONLY_SCOPE)).toEqual({
            route: 'file',
          });
        },
      ),
    );
  });

  test('the same names with a Markdown extension are pages', () => {
    fc.assert(
      fc.property(
        fc.array(segment, { maxLength: 3 }),
        segment,
        fc.constantFrom('.md', '.mdx', '.MD'),
        (dirs, stem, ext) => {
          const relPath = [...dirs, `${stem}${ext}`].join('/');
          expect(routeAndAdmit({ relPath }, NAME_ONLY_SCOPE)).toEqual({ route: 'page' });
        },
      ),
    );
  });
});

describe('a cloud file never lands in .git or on the secret floor', () => {
  test.each([
    ['.git/hooks/pre-commit', 'text'],
    ['.git/config', 'text'],
    ['.git', 'text'],
    ['vendor/lib/.GIT/HEAD', 'text'],
    ['.env', 'text'],
    ['.envrc', 'text'],
    ['skills/x/.envrc', 'text'],
    ['.npmrc', 'text'],
    ['.ssh/authorized_keys', 'text'],
    ['infra/prod.tfvars', 'text'],
    ['home/.config/gh/hosts.yml', 'text'],
    ['keys/id_ed25519', 'generic'],
    ['certs/server.key', 'text'],
    ['certs/server.key', 'generic'],
    ['certs/server.key', 'png'],
    ['certs/server.key', null],
    ['ENV~1', 'text'],
    ['ENV~1.LOC', 'text'],
    ['NPMRC~1', 'text'],
    ['AWS~1/config', 'text'],
    ['SSH~1/config', 'text'],
    ['keys/ID_ED2~1', 'text'],
    ['infra/PROD~1.TFV', 'text'],
    ['home/CONFIG~1/gh/hosts.yml', 'text'],
    ['ENVPRO~1.LOC', 'text'],
    ['ENVDEV~1.LOC', 'text'],
    ['ENVTES~1.LOC', 'text'],
    ['app/ENVPRO~1.LOC', 'text'],
    ['KEYSTO~1', 'text'],
    ['TFVARS~1', 'text'],
    ['TFSTAT~1', 'text'],
    ['PEM~1', 'text'],
    ['.env::$DATA', 'text'],
  ])('%j stored as %j is refused', (relPath, storedClass) => {
    expect(isGitOrSecretInboundPath(relPath, storedClass)).toBe(true);
  });

  test.each([
    ['scripts/ok.sh', 'text'],
    ['.gitignore', 'text'],
    ['.github/workflows/ci.yml', 'text'],
    ['git/notes.md', null],
    ['src/env.ts', 'text'],
    ['slides/deck.key', 'zip'],
    ['slides/Deck.KEY', 'key'],
    ['slides/deck.key', 'pptx'],
    ['PROGRA~1/notes.txt', 'text'],
    ['BUILD~1.TXT', 'text'],
    ['home/CONFIG~1/app.yml', 'text'],
  ])('%j stored as %j lands', (relPath, storedClass) => {
    expect(isGitOrSecretInboundPath(relPath, storedClass)).toBe(false);
  });

  test('a .key file lands when the class the cloud records for its bytes is a ZIP container', async () => {
    const keynote = Uint8Array.from([
      0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00, 0x08, 0x00, 0x00, 0x00, 0x21, 0x00,
    ]);
    const pem = new TextEncoder().encode('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n');
    expect(isGitOrSecretInboundPath('slides/deck.key', await assetClassOfBytes(keynote))).toBe(
      false,
    );
    expect(isGitOrSecretInboundPath('certs/server.key', await assetClassOfBytes(pem))).toBe(true);
  });

  test('a .git segment of any letter case anywhere in the path is refused, and other paths land', () => {
    const gitSpelling = fc
      .array(fc.boolean(), { minLength: 3, maxLength: 3 })
      .map(
        (upper) => `.${['g', 'i', 't'].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join('')}`,
      );
    fc.assert(
      fc.property(
        fc.array(segment, { maxLength: 3 }),
        fc.array(segment, { maxLength: 2 }),
        segment,
        extension,
        gitSpelling,
        (before, after, stem, ext, git) => {
          const plain = [...before, ...after, `${stem}${ext}`].join('/');
          const underGit = [...before, git, ...after, `${stem}${ext}`].join('/');
          expect(isGitOrSecretInboundPath(plain, 'text')).toBe(false);
          expect(isGitOrSecretInboundPath(underGit, 'text')).toBe(true);
        },
      ),
    );
  });
});
