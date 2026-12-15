import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import {
  CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH,
  CLOUD_ASSET_WRITE_LINKED_PATHS_MAX,
  CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX,
  CLOUD_ASSET_WRITE_PAGE_ID_MAX_LENGTH,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { CLOUD_UPLOAD_LIMITS, type UploadLimits } from '@inkeep/openknowledge-core/uploads';
import type { AssetWriteRoot } from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CLOUD_ASSET_WRITE_BYTES_MAX } from '../../shared/asset-write-bytes-max.ts';
import { type AssetPublisher, createAssetPublisher } from './asset-publish.ts';
import { type AssetWriteHandoff, createAssetWriter, uploadNowHandoff } from './asset-write.ts';

const log = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('../desktop-logger.ts', () => ({ getLogger: () => log }));
const realpathHolds = vi.hoisted(() => ({
  before: undefined as undefined | ((path: string) => void),
  after: undefined as undefined | ((path: string) => void),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    realpath: (async (...args: Parameters<typeof actual.realpath>) => {
      realpathHolds.before?.(String(args[0]));
      try {
        return await actual.realpath(...args);
      } finally {
        realpathHolds.after?.(String(args[0]));
      }
    }) as typeof actual.realpath,
  };
});
vi.mock('@inkeep/openknowledge-core/uploads', async (importOriginal) => {
  const original = await importOriginal<typeof import('@inkeep/openknowledge-core/uploads')>();
  return {
    ...original,
    CLOUD_UPLOAD_LIMITS: { ...original.CLOUD_UPLOAD_LIMITS, maxSize: 20 * 1024 * 1024 },
  };
});

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-10-05T12:34:56Z');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
]);
const OTHER_JPEG = Buffer.concat([JPEG, Buffer.from([0x02])]);
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const BRAIN_LIMITS: UploadLimits = { ...CLOUD_UPLOAD_LIMITS, maxSize: 20 * MIB };
const BRAIN_CAP = BRAIN_LIMITS.maxSize;

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function listTree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((entry) => {
      const abs = join(dir, entry);
      const info = statSync(abs);
      return `${relative(dir, abs).split(sep).join('/')}:${info.isDirectory() ? 'dir' : info.size}`;
    })
    .sort();
}

describe('createAssetWriter', () => {
  let root: string;
  let folder: string;
  let dropped: string;
  let handoffs: AssetWriteHandoff[];
  let attachmentFolderPath: string | undefined;
  let destination: AssetWriteRoot;
  let rootAsks: number;
  let advertised: UploadLimits;

  function writer(publisher: AssetPublisher = createAssetPublisher()) {
    return createAssetWriter({
      writeRoot: () => {
        rootAsks += 1;
        return destination;
      },
      isBound: () => destination.kind === 'folder',
      rememberAttachmentFolder: () => attachmentFolderPath,
      publisher,
      onWritten: (handoff) => handoffs.push(handoff),
      now: () => NOW,
    });
  }

  function changingSourceBeforeCopy(change: () => void): AssetPublisher {
    const publisher = createAssetPublisher();
    return {
      publish(request) {
        change();
        return publisher.publish(request);
      },
    };
  }

  function droppedFile(name: string, bytes: Uint8Array): string {
    const abs = join(dropped, name);
    writeFileSync(abs, bytes);
    return abs;
  }

  function handedLimits() {
    return { projectUrl: BRAIN, uploadLimits: advertised };
  }

  function dropRequest(path: string, name: string, target: Record<string, unknown> = {}) {
    return {
      kind: 'asset-write',
      name,
      source: { kind: 'path', path },
      target: { parentDocName: 'notes/page.md', linksPage: true, ...handedLimits(), ...target },
    };
  }

  function pasteRequest(bytes: Uint8Array, name = 'image.png') {
    return {
      kind: 'asset-write',
      name,
      source: { kind: 'bytes', bytes: new Uint8Array(bytes) },
      target: {
        parentDocName: 'notes/page.md',
        linksPage: true,
        intake: 'clipboard_paste',
        ...handedLimits(),
      },
    };
  }

  function pasteRequestWith(bytes: Uint8Array, name: string, target: Record<string, unknown>) {
    return {
      ...pasteRequest(bytes, name),
      target: {
        parentDocName: 'notes/page.md',
        linksPage: true,
        intake: 'clipboard_paste',
        ...handedLimits(),
        ...target,
      },
    };
  }

  beforeEach(() => {
    log.warn.mockClear();
    log.error.mockClear();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-write-')));
    folder = join(root, 'bound');
    dropped = join(root, 'desktop');
    mkdirSync(join(folder, 'notes'), { recursive: true });
    mkdirSync(dropped);
    handoffs = [];
    attachmentFolderPath = './';
    destination = { kind: 'folder', folder, projectDir: folder };
    rootAsks = 0;
    advertised = BRAIN_LIMITS;
  });

  afterEach(() => {
    realpathHolds.before = undefined;
    realpathHolds.after = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  test.each([
    ['readme.txt', Buffer.from('plain text\n')],
    ['table.csv', Buffer.from('a,b\n1,2\n')],
    ['data.json', Buffer.from('{"a":1}\n')],
    ['empty.py', Buffer.alloc(0)],
    ['run.sh', Buffer.from('#!/bin/sh\necho hi\n')],
    ['Makefile', Buffer.from('all:\n\techo hi\n')],
    ['index.html', Buffer.from('<!doctype html><script>alert(1)</script>\n')],
  ])(
    'a dropped small UTF-8 %s lands beside the page under its own name with its exact bytes, for folder sync to make the document, as a Markdown file does',
    async (name, bytes) => {
      const result = await writer().write(BRAIN, dropRequest(droppedFile(name, bytes), name));

      expect(result).toEqual({ ok: true, path: `notes/${name}`, deduped: false, page: true });
      expect(readFileSync(join(folder, 'notes', name))).toEqual(bytes);
      expect(handoffs).toEqual([]);
    },
  );

  test.each([
    ['tool.exe', Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00])],
    ['latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])],
    ['big.json', Buffer.alloc(512 * 1024 + 1, 'a')],
  ])(
    'a dropped %s lands beside the page under its own name and is handed to the daemon',
    async (name, bytes) => {
      const result = await writer().write(BRAIN, dropRequest(droppedFile(name, bytes), name));

      expect(result).toEqual({ ok: true, path: `notes/${name}`, deduped: false });
      expect(readFileSync(join(folder, 'notes', name))).toEqual(bytes);
      expect(handoffs.map((handoff) => [handoff.relPath, handoff.sha256])).toEqual([
        [`notes/${name}`, sha256(bytes)],
      ]);
    },
  );

  test.each([
    ['Photo.png', 'photo.png'],
    ['caf\u00e9.png', 'cafe\u0301.png'],
    ['Notes.md', 'notes.md'],
  ])(
    'a synced %s refuses a drop named %s, which differs from it only by case or Unicode form, naming it, and nothing is written',
    async (stored, variant) => {
      writeFileSync(join(folder, 'notes', stored), 'already synced\n');

      const result = await writer().write(
        BRAIN,
        dropRequest(droppedFile(variant, Buffer.from('a different file\n')), variant),
      );

      expect(result).toEqual({
        ok: false,
        reason: 'name-refused',
        nameReason: 'case-clash',
        clashesWith: `notes/${stored}`,
      });
      expect(readdirSync(join(folder, 'notes'))).toEqual([stored]);
      expect(readFileSync(join(folder, 'notes', stored), 'utf8')).toBe('already synced\n');
      expect(handoffs).toEqual([]);
    },
  );

  test.each([
    [
      '.envrc',
      Buffer.from('export TOKEN=1\n'),
      { reason: 'name-refused', nameReason: 'secret-path' },
    ],
    ['.env', Buffer.from('TOKEN=1\n'), { reason: 'name-refused', nameReason: 'secret-path' }],
    [
      'id_rsa',
      Buffer.from('-----BEGIN KEY-----\n'),
      { reason: 'name-refused', nameReason: 'secret-path' },
    ],
    [
      'server.key',
      Buffer.from('-----BEGIN PRIVATE KEY-----\n'),
      { reason: 'name-refused', nameReason: 'secret-path' },
    ],
  ] as const)(
    'a dropped %s leaves the folder unchanged and is refused as %o',
    async (name, bytes, refusal) => {
      const before = listTree(folder);

      await expect(
        writer().write(BRAIN, dropRequest(droppedFile(name, bytes), name)),
      ).resolves.toEqual({ ok: false, ...refusal });
      expect(listTree(folder)).toEqual(before);
      expect(handoffs).toEqual([]);
    },
  );

  describe('a credential file reached under a harmless name', () => {
    const CREDENTIALS = Buffer.from('[default]\naws_access_key_id = AKIAEXAMPLEEXAMPLE00\n');

    function awsFolder(): string {
      const aws = join(root, 'home', '.aws');
      mkdirSync(aws, { recursive: true });
      return aws;
    }

    async function expectRefused(path: string, name: string) {
      const before = listTree(folder);

      await expect(writer().write(BRAIN, dropRequest(path, name))).resolves.toEqual({
        ok: false,
        reason: 'name-refused',
        nameReason: 'secret-path',
      });
      expect(listTree(folder)).toEqual(before);
      expect(handoffs).toEqual([]);
    }

    test('through a file symlink is refused and nothing is written', async () => {
      const credentials = join(awsFolder(), 'credentials');
      writeFileSync(credentials, CREDENTIALS);
      const link = join(dropped, 'notes.txt');
      symlinkSync(credentials, link);

      await expectRefused(link, 'notes.txt');
    });

    test('through a symlinked folder is refused and nothing is written', async () => {
      const aws = awsFolder();
      writeFileSync(join(aws, 'config'), Buffer.from('[default]\nregion = us-east-1\n'));
      symlinkSync(aws, join(dropped, 'awslink'));

      await expectRefused(join(dropped, 'awslink', 'config'), 'config');
    });

    function linkedFolderPlainWhileResolved() {
      const aws = awsFolder();
      writeFileSync(join(aws, 'config'), CREDENTIALS);
      const inbox = join(dropped, 'inbox');
      symlinkSync(aws, inbox);
      const source = join(inbox, 'config');
      const swaps = { count: 0 };
      realpathHolds.before = (path) => {
        if (path !== source) return;
        renameSync(inbox, `${inbox}.link`);
        mkdirSync(inbox);
        writeFileSync(join(inbox, 'config'), 'harmless notes\n');
      };
      realpathHolds.after = (path) => {
        if (path !== source) return;
        renameSync(inbox, `${inbox}.plain`);
        renameSync(`${inbox}.link`, inbox);
        swaps.count += 1;
      };
      return { source, swaps };
    }

    test.skipIf(process.platform === 'win32')(
      'through a linked folder that is a plain folder only while its real path is resolved is refused as a changed path and nothing is written',
      async () => {
        const { source, swaps } = linkedFolderPlainWhileResolved();
        const before = listTree(folder);

        await expect(writer().write(BRAIN, dropRequest(source, 'config'))).resolves.toEqual({
          ok: false,
          reason: 'unreadable',
        });
        expect(swaps.count).toBe(1);
        expect(log.warn).toHaveBeenCalledWith(
          expect.objectContaining({ cause: 'source-path-changed' }),
          expect.any(String),
        );
        expect(listTree(folder)).toEqual(before);
        expect(handoffs).toEqual([]);
      },
    );

    test.runIf(process.platform === 'win32')(
      'on Windows, through a linked folder that is a plain folder only while its real path is resolved, lands: the check follows links so it never blocks the main process',
      async () => {
        const { source, swaps } = linkedFolderPlainWhileResolved();

        await expect(writer().write(BRAIN, dropRequest(source, 'config'))).resolves.toMatchObject({
          ok: true,
        });
        expect(swaps.count).toBe(1);
      },
    );

    test('through a short-name alias of its folder and file is refused and nothing is written', async () => {
      const alias = join(dropped, 'AWS~1');
      mkdirSync(alias);
      writeFileSync(join(alias, 'CREDEN~1'), CREDENTIALS);

      await expectRefused(join(alias, 'CREDEN~1'), 'CREDEN~1');
    });
  });

  test('a file under a folder named env lands, since only the credential names themselves stay local', async () => {
    const bytes = Buffer.from('export const env = {};\n');

    await expect(
      writer().write(
        BRAIN,
        dropRequest(droppedFile('env.ts', bytes), 'env.ts', {
          parentDocName: 'src/env.ts',
          linksPage: false,
          placement: 'parent_dir',
          folder: 'src',
        }),
      ),
    ).resolves.toEqual({ ok: true, path: 'src/env.ts', deduped: false, page: true });
    expect(readFileSync(join(folder, 'src', 'env.ts'))).toEqual(bytes);
  });

  test('a Keynote deck named .key lands beside the page', async () => {
    const deck = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00]);

    await expect(
      writer().write(BRAIN, dropRequest(droppedFile('deck.key', deck), 'deck.key')),
    ).resolves.toEqual({ ok: true, path: 'notes/deck.key', deduped: false });
    expect(readFileSync(join(folder, 'notes', 'deck.key'))).toEqual(deck);
  });

  test('a file the folder ignore rules skip is refused with a path reason and never written', async () => {
    writeFileSync(join(folder, '.gitignore'), 'build/\n*.log\n');
    const before = listTree(folder);

    await expect(
      writer().write(BRAIN, dropRequest(droppedFile('debug.log', Buffer.from('x\n')), 'debug.log')),
    ).resolves.toEqual({ ok: false, reason: 'name-refused', nameReason: 'folder-ignored' });
    expect(listTree(folder)).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test('a file the project root ignore rules skip above the bound folder is refused and never written', async () => {
    writeFileSync(join(root, '.gitignore'), '/bound/notes/*.log\n');
    destination = { kind: 'folder', folder, projectDir: root };
    const before = listTree(folder);

    await expect(
      writer().write(BRAIN, dropRequest(droppedFile('debug.log', Buffer.from('x\n')), 'debug.log')),
    ).resolves.toEqual({ ok: false, reason: 'name-refused', nameReason: 'folder-ignored' });
    expect(listTree(folder)).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test('a file an ignore rule between the project root and the bound folder skips is refused and never written', async () => {
    const nested = join(root, 'area', 'bound');
    mkdirSync(join(nested, 'notes'), { recursive: true });
    writeFileSync(join(root, 'area', '.gitignore'), 'bound/notes/*.log\n');
    destination = { kind: 'folder', folder: nested, projectDir: root };
    const before = listTree(nested);

    await expect(
      writer().write(BRAIN, dropRequest(droppedFile('debug.log', Buffer.from('x\n')), 'debug.log')),
    ).resolves.toEqual({ ok: false, reason: 'name-refused', nameReason: 'folder-ignored' });
    expect(listTree(nested)).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test('a paste whose project root ignore rules cannot be read is refused and never written', async () => {
    mkdirSync(join(root, '.gitignore'));
    destination = { kind: 'folder', folder, projectDir: root };
    const before = listTree(folder);

    await expect(writer().write(BRAIN, pasteRequest(PNG))).resolves.toEqual({
      ok: false,
      reason: 'disk',
    });
    expect(listTree(folder)).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  describe('a dropped Markdown file', () => {
    const NOTES = Buffer.from('# Notes\r\n\r\nSome text.\r\n');
    const LINE = 512 * 1024;

    function sidebarDrop(name: string, bytes: Uint8Array) {
      return dropRequest(droppedFile(name, bytes), name, {
        parentDocName: `notes/${name}`,
        linksPage: false,
        placement: 'parent_dir',
        folder: 'notes',
      });
    }

    test('lands in the synced folder under its own name with its exact bytes, for folder sync to make the page', async () => {
      await expect(writer().write(BRAIN, sidebarDrop('notes.md', NOTES))).resolves.toEqual({
        ok: true,
        path: 'notes/notes.md',
        deduped: false,
        page: true,
      });
      expect(readFileSync(join(folder, 'notes', 'notes.md'))).toEqual(NOTES);
      expect(handoffs).toEqual([]);
    });

    test('of exactly the page line is a page, and one byte over it is a file handed to the daemon', async () => {
      const exact = Buffer.alloc(LINE, 'a');
      const over = Buffer.alloc(LINE + 1, 'a');

      const answers = [
        await writer().write(BRAIN, sidebarDrop('exact.md', exact)),
        await writer().write(BRAIN, sidebarDrop('over.md', over)),
      ];

      expect(answers).toEqual([
        { ok: true, path: 'notes/exact.md', deduped: false, page: true },
        { ok: true, path: 'notes/over.md', deduped: false },
      ]);
      expect(handoffs.map((handoff) => handoff.relPath)).toEqual(['notes/over.md']);
    });

    test('that is not UTF-8 is a file handed to the daemon', async () => {
      const latin1 = Buffer.from([0x23, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a]);

      await expect(writer().write(BRAIN, sidebarDrop('latin1.md', latin1))).resolves.toEqual({
        ok: true,
        path: 'notes/latin1.md',
        deduped: false,
      });
      expect(handoffs.map((handoff) => handoff.relPath)).toEqual(['notes/latin1.md']);
    });

    test('pasted as bytes is routed the same way as a dropped file', async () => {
      await expect(
        writer().write(BRAIN, pasteRequestWith(NOTES, 'notes.md', { intake: undefined })),
      ).resolves.toEqual({ ok: true, path: 'notes/notes.md', deduped: false, page: true });
      expect(readFileSync(join(folder, 'notes', 'notes.md'))).toEqual(NOTES);
    });

    test('with the same bytes already at its name links the page that is there and writes nothing', async () => {
      writeFileSync(join(folder, 'notes', 'notes.md'), NOTES);
      const before = listTree(folder);

      await expect(writer().write(BRAIN, sidebarDrop('notes.md', NOTES))).resolves.toEqual({
        ok: true,
        path: 'notes/notes.md',
        deduped: true,
        page: true,
      });
      expect(listTree(folder)).toEqual(before);
    });

    test('whose name holds other bytes lands as a conflict copy beside it, which folder sync uploads as a file', async () => {
      writeFileSync(join(folder, 'notes', 'notes.md'), '# Already here\n');
      const actor = createHash('sha256').update(folder).digest('hex').slice(0, 8);
      const copy = `notes/notes.md.sync-conflict-20261005-123456-${actor}`;

      await expect(writer().write(BRAIN, sidebarDrop('notes.md', NOTES))).resolves.toEqual({
        ok: true,
        path: copy,
        deduped: false,
      });
      expect(readFileSync(join(folder, 'notes', 'notes.md'), 'utf8')).toBe('# Already here\n');
      expect(readFileSync(join(folder, copy))).toEqual(NOTES);
      expect(handoffs.map((handoff) => [handoff.relPath, handoff.sha256])).toEqual([
        [copy, sha256(NOTES)],
      ]);
    });

    test('with no synced folder is left for the server import and nothing is staged', async () => {
      const staging = join(root, 'staging');
      mkdirSync(staging);
      destination = { kind: 'staging', folder: staging, projectDir: staging };

      await expect(writer().write(BRAIN, sidebarDrop('notes.md', NOTES))).resolves.toEqual({
        ok: false,
        reason: 'not-bound',
      });
      expect(rootAsks).toBe(0);
      expect(listTree(staging)).toEqual([]);
      expect(handoffs).toEqual([]);
    });

    test.each([
      ['over the page line', 'over.md', Buffer.alloc(LINE + 1, 'a'), 'path'],
      ['that is not UTF-8', 'latin1.md', Buffer.from([0x23, 0x20, 0x63, 0x61, 0x66, 0xe9]), 'path'],
      ['over the page line, pasted as bytes', 'over.md', Buffer.alloc(LINE + 1, 'a'), 'bytes'],
    ] as const)(
      '%s with no synced folder is left for the server import and nothing is staged',
      async (_case, name, bytes, sourceKind) => {
        const staging = join(root, 'staging');
        mkdirSync(staging);
        destination = { kind: 'staging', folder: staging, projectDir: staging };
        const request =
          sourceKind === 'path'
            ? sidebarDrop(name, bytes)
            : pasteRequestWith(bytes, name, { intake: undefined });

        await expect(writer().write(BRAIN, request)).resolves.toEqual({
          ok: false,
          reason: 'not-bound',
        });
        expect(rootAsks).toBe(0);
        expect(listTree(staging)).toEqual([]);
        expect(handoffs).toEqual([]);
      },
    );
  });

  test('a name whose every suffixed form is taken by other files is refused as exhausted', async () => {
    const occupants = ['photo.jpg', ...Array.from({ length: 99 }, (_, i) => `photo-${i + 1}.jpg`)];
    for (const [index, name] of occupants.entries()) {
      writeFileSync(join(folder, 'notes', name), Buffer.concat([JPEG, Buffer.from([index])]));
    }
    const before = listTree(folder);

    await expect(
      writer().write(
        BRAIN,
        dropRequest(
          droppedFile('photo.jpg', Buffer.concat([JPEG, Buffer.from([0xff, 0xff])])),
          'photo.jpg',
        ),
      ),
    ).resolves.toEqual({ ok: false, reason: 'name-refused', nameReason: 'collision-exhausted' });
    expect(listTree(folder)).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test.each([
    ['an attachment folder under the project-state folder', '.openknowledge/att', 'notes/page.md'],
    ['an attachment folder under a .git folder', 'media/.git', 'notes/page.md'],
    ['a paste into a template tab', undefined, '.openknowledge/templates/meeting'],
  ])(
    '%s is refused as a reserved path before anything is written',
    async (_label, attachment, parentDocName) => {
      attachmentFolderPath = attachment;
      mkdirSync(join(folder, '.openknowledge', 'templates'), { recursive: true });
      const before = listTree(folder);

      await expect(
        writer().write(BRAIN, {
          ...pasteRequest(PNG),
          target: { parentDocName, linksPage: true, ...handedLimits() },
        }),
      ).resolves.toEqual({ ok: false, reason: 'name-refused', nameReason: 'reserved-path' });
      expect(listTree(folder)).toEqual(before);
      expect(handoffs).toEqual([]);
    },
  );

  test('a sidebar drop into a .git folder is refused as a reserved path before anything is written', async () => {
    mkdirSync(join(folder, '.git'));
    const before = listTree(folder);

    await expect(
      writer().write(
        BRAIN,
        dropRequest(droppedFile('shot.jpg', JPEG), 'shot.jpg', {
          parentDocName: '.git/shot.jpg',
          placement: 'parent_dir',
          folder: '.git',
        }),
      ),
    ).resolves.toEqual({ ok: false, reason: 'name-refused', nameReason: 'reserved-path' });
    expect(listTree(folder)).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test('a drop refused for being over the size limit, for a credential name or for a bad name never asks main for a place to stage it', async () => {
    const big = join(dropped, 'big.png');
    writeFileSync(big, PNG);
    truncateSync(big, BRAIN_CAP + 1);
    destination = {
      kind: 'staging',
      folder: join(root, 'staging'),
      projectDir: join(root, 'staging'),
    };

    const answers = [
      await writer().write(BRAIN, dropRequest(big, 'big.png')),
      await writer().write(
        BRAIN,
        dropRequest(droppedFile('.envrc', Buffer.from('export TOKEN=1\n')), '.envrc'),
      ),
      await writer().write(
        BRAIN,
        dropRequest(droppedFile('long.png', PNG), `${'a'.repeat(252)}.png`),
      ),
    ];

    expect(answers.map((answer) => (answer.ok ? 'written' : answer.reason))).toEqual([
      'too-large',
      'name-refused',
      'name-refused',
    ]);
    expect(rootAsks).toBe(0);
    expect(handoffs).toEqual([]);
  });

  test('a drop into a brain with no bound folder lands in its staging folder and is handed over as staged', async () => {
    const staging = join(root, 'staging');
    mkdirSync(staging);
    destination = { kind: 'staging', folder: staging, projectDir: staging };
    const before = listTree(folder);

    const result = await writer().write(
      BRAIN,
      dropRequest(droppedFile('photo.png', JPEG), 'photo.png'),
    );

    expect(result).toEqual({ ok: true, path: 'notes/photo.png', deduped: false });
    expect(readFileSync(join(staging, 'notes', 'photo.png'))).toEqual(JPEG);
    expect(listTree(folder)).toEqual(before);
    expect(handoffs.map((handoff) => [handoff.root, handoff.relPath, handoff.pageDocName])).toEqual(
      [[{ kind: 'staging', folder: staging }, 'notes/photo.png', 'notes/page.md']],
    );
  });

  test('a file one byte over the brain’s cap is refused before it is read', async () => {
    const big = join(dropped, 'big.png');
    writeFileSync(big, PNG);
    truncateSync(big, BRAIN_CAP + 1);
    const before = listTree(folder);

    await expect(writer().write(BRAIN, dropRequest(big, 'big.png'))).resolves.toEqual({
      ok: false,
      reason: 'too-large',
      maxSize: BRAIN_CAP,
    });
    expect(listTree(folder)).toEqual(before);
  });

  test('a dropped file over 20 MiB is written when the brain advertises a higher cap', async () => {
    advertised = { ...CLOUD_UPLOAD_LIMITS, maxSize: 5 * GIB };
    const big = join(dropped, 'big.png');
    writeFileSync(big, PNG);
    truncateSync(big, 21 * MIB);

    await expect(writer().write(BRAIN, dropRequest(big, 'big.png'))).resolves.toEqual({
      ok: true,
      path: 'notes/big.png',
      deduped: false,
    });
    expect(statSync(join(folder, 'notes', 'big.png')).size).toBe(21 * MIB);
    expect(handoffs.map((handoff) => [handoff.relPath, handoff.size])).toEqual([
      ['notes/big.png', 21 * MIB],
    ]);
  });

  test('a dropped file over the advertised cap is refused naming that cap', async () => {
    advertised = { ...CLOUD_UPLOAD_LIMITS, maxSize: 64 * MIB };
    const big = join(dropped, 'big.png');
    writeFileSync(big, PNG);
    truncateSync(big, 64 * MIB + 1);
    const before = listTree(folder);

    await expect(writer().write(BRAIN, dropRequest(big, 'big.png'))).resolves.toEqual({
      ok: false,
      reason: 'too-large',
      maxSize: 64 * MIB,
    });
    expect(listTree(folder)).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test.each([
    ['absent', undefined],
    ['not an object', 64 * MIB],
    ['missing a member', { maxSize: 64 * MIB }],
    ['a size that is not a number', { ...CLOUD_UPLOAD_LIMITS, maxSize: 'sixty-four' }],
  ])(
    'limits handed as %s are refused as an invalid request with nothing written',
    async (_label, uploadLimits) => {
      const before = listTree(folder);

      await expect(
        writer().write(
          BRAIN,
          dropRequest(droppedFile('photo.png', PNG), 'photo.png', { uploadLimits }),
        ),
      ).resolves.toEqual({ ok: false, reason: 'invalid-request' });
      expect(listTree(folder)).toEqual(before);
      expect(handoffs).toEqual([]);
    },
  );

  test('pasted bytes over the pasted-bytes cap are refused even when the brain advertises a higher cap', async () => {
    advertised = { ...CLOUD_UPLOAD_LIMITS, maxSize: 5 * GIB };
    const bytes = new Uint8Array(CLOUD_ASSET_WRITE_BYTES_MAX + 1);
    bytes.set(PNG);
    const before = listTree(folder);

    await expect(writer().write(BRAIN, pasteRequest(bytes))).resolves.toEqual({
      ok: false,
      reason: 'too-large',
      maxSize: CLOUD_ASSET_WRITE_BYTES_MAX,
    });
    expect(listTree(folder)).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test('pasted bytes at the pasted-bytes cap are written when the brain advertises a higher cap', async () => {
    advertised = { ...CLOUD_UPLOAD_LIMITS, maxSize: 5 * GIB };
    const bytes = new Uint8Array(CLOUD_ASSET_WRITE_BYTES_MAX);
    bytes.set(PNG);

    await expect(writer().write(BRAIN, pasteRequest(bytes))).resolves.toEqual({
      ok: true,
      path: 'notes/pasted-20261005-123456.png',
      deduped: false,
    });
  });

  test('a file exactly at the brain’s cap is written', async () => {
    const atLimit = join(dropped, 'limit.png');
    writeFileSync(atLimit, PNG);
    truncateSync(atLimit, BRAIN_CAP);

    await expect(writer().write(BRAIN, dropRequest(atLimit, 'limit.png'))).resolves.toEqual({
      ok: true,
      path: 'notes/limit.png',
      deduped: false,
    });
  });

  test('a JPEG named photo.png lands beside the page under that name and is handed to the daemon', async () => {
    const result = await writer().write(
      BRAIN,
      dropRequest(droppedFile('photo.png', JPEG), 'photo.png'),
    );

    expect(result).toEqual({ ok: true, path: 'notes/photo.png', deduped: false });
    expect(readFileSync(join(folder, 'notes', 'photo.png'))).toEqual(JPEG);
    expect(listTree(folder)).toEqual([`notes/photo.png:${JPEG.byteLength}`, 'notes:dir']);
    const info = statSync(join(folder, 'notes', 'photo.png'));
    expect(handoffs).toEqual([
      {
        projectUrl: BRAIN,
        root: { kind: 'folder', folder },
        relPath: 'notes/photo.png',
        sha256: sha256(JPEG),
        size: JPEG.byteLength,
        mtimeMs: info.mtimeMs,
        inode: `${statSync(join(folder, 'notes', 'photo.png'), { bigint: true }).ino}`,
        pageDocName: 'notes/page.md',
        pageId: null,
        fallback: false,
        deduped: false,
      },
    ]);
  });

  test('a clipboard image lands as pasted-<time>.png in the configured attachment folder', async () => {
    attachmentFolderPath = 'assets';

    await expect(writer().write(BRAIN, pasteRequest(PNG))).resolves.toEqual({
      ok: true,
      path: 'assets/pasted-20261005-123456.png',
      deduped: false,
    });
    expect(readFileSync(join(folder, 'assets', 'pasted-20261005-123456.png'))).toEqual(PNG);
  });

  test('under the default setting a paste lands in its page’s own folder whichever Markdown extension the page carries', async () => {
    attachmentFolderPath = undefined;

    const markdown = await writer().write(
      BRAIN,
      pasteRequestWith(PNG, 'image.png', { parentDocName: 'notes/page.md' }),
    );
    const mdx = await writer().write(
      BRAIN,
      pasteRequestWith(PNG, 'image.png', { parentDocName: 'notes/page.mdx' }),
    );

    expect([markdown, mdx]).toEqual([
      { ok: true, path: 'notes/page.assets/pasted-20261005-123456.png', deduped: false },
      { ok: true, path: 'notes/page.assets/pasted-20261005-123456-1.png', deduped: false },
    ]);
  });

  test('two pastes of one screenshot in the same second land as two files, neither reusing the other', async () => {
    const first = await writer().write(BRAIN, pasteRequest(PNG));
    const second = await writer().write(BRAIN, pasteRequest(PNG));

    expect([first, second]).toEqual([
      { ok: true, path: 'notes/pasted-20261005-123456.png', deduped: false },
      { ok: true, path: 'notes/pasted-20261005-123456-1.png', deduped: false },
    ]);
    expect(readFileSync(join(folder, 'notes', 'pasted-20261005-123456-1.png'))).toEqual(PNG);
    expect(handoffs.map((handoff) => [handoff.relPath, handoff.deduped])).toEqual([
      ['notes/pasted-20261005-123456.png', false],
      ['notes/pasted-20261005-123456-1.png', false],
    ]);
  });

  test.each(['image.png', 'Clipboard 2026.png', 'Untitled design.png'])(
    'a clipboard paste named %s never reuses the same bytes already at the generated paste name',
    async (name) => {
      writeFileSync(join(folder, 'notes', 'pasted-20261005-123456.png'), PNG);

      await expect(writer().write(BRAIN, pasteRequest(PNG, name))).resolves.toEqual({
        ok: true,
        path: 'notes/pasted-20261005-123456-1.png',
        deduped: false,
      });
      expect(readFileSync(join(folder, 'notes', 'pasted-20261005-123456.png'))).toEqual(PNG);
    },
  );

  test.each(['image.png', 'Clipboard 2026.png', 'Untitled design.png'])(
    'a drop named %s that is not a clipboard paste keeps its own name',
    async (name) => {
      await expect(
        writer().write(BRAIN, dropRequest(droppedFile(name, PNG), name)),
      ).resolves.toEqual({ ok: true, path: `notes/${name}`, deduped: false });
      expect(readFileSync(join(folder, 'notes', name))).toEqual(PNG);
    },
  );

  test('a clipboard paste is named by the type its bytes hold, not the extension it came with', async () => {
    await expect(writer().write(BRAIN, pasteRequest(JPEG, 'image.png'))).resolves.toEqual({
      ok: true,
      path: 'notes/pasted-20261005-123456.jpg',
      deduped: false,
    });
  });

  test('a nameless file is refused before anything is written', async () => {
    const before = listTree(folder);

    await expect(writer().write(BRAIN, pasteRequest(PNG, ''))).resolves.toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    expect(listTree(folder)).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test.each([
    '_image.png',
    'Q&A (draft), v2 @ home.png',
    '.hidden.png',
    'a..b.png',
    'Screenshot 2026-10-05 at 9.41.07\u202fAM.png',
    ...(process.platform === 'win32'
      ? []
      : ['CON.png', 'shot.png ', 'tab.png\t', 'c\\d.png', 'bell\u0007.png']),
  ])('a drop named %s lands under exactly that name', async (name) => {
    await expect(
      writer().write(BRAIN, dropRequest(droppedFile('dropped.png', PNG), name)),
    ).resolves.toEqual({ ok: true, path: `notes/${name}`, deduped: false });
    expect(readFileSync(join(folder, 'notes', name))).toEqual(PNG);
  });

  test('the same bytes met under a suffixed name are not reused: the drop takes the next free name', async () => {
    writeFileSync(join(folder, 'notes', 'photo.jpg'), OTHER_JPEG);
    writeFileSync(join(folder, 'notes', 'photo-1.jpg'), JPEG);

    await expect(
      writer().write(BRAIN, dropRequest(droppedFile('photo.jpg', JPEG), 'photo.jpg')),
    ).resolves.toEqual({ ok: true, path: 'notes/photo-2.jpg', deduped: false });
    expect(readFileSync(join(folder, 'notes', 'photo.jpg'))).toEqual(OTHER_JPEG);
    expect(readFileSync(join(folder, 'notes', 'photo-1.jpg'))).toEqual(JPEG);
    expect(readFileSync(join(folder, 'notes', 'photo-2.jpg'))).toEqual(JPEG);
    expect(handoffs.map((handoff) => [handoff.relPath, handoff.deduped])).toEqual([
      ['notes/photo-2.jpg', false],
    ]);
  });

  test('a renamed copy of a file already in the folder lands as its own file', async () => {
    writeFileSync(join(folder, 'notes', 'photo.jpg'), JPEG);

    await expect(
      writer().write(BRAIN, dropRequest(droppedFile('banner.jpg', JPEG), 'banner.jpg')),
    ).resolves.toEqual({ ok: true, path: 'notes/banner.jpg', deduped: false });
    expect(readFileSync(join(folder, 'notes', 'banner.jpg'))).toEqual(JPEG);
    expect(statSync(join(folder, 'notes', 'banner.jpg')).ino).not.toBe(
      statSync(join(folder, 'notes', 'photo.jpg')).ino,
    );
  });

  test('an attachment setting written with a trailing slash still names a clean folder path', async () => {
    attachmentFolderPath = 'assets/';

    await expect(writer().write(BRAIN, pasteRequest(PNG))).resolves.toEqual({
      ok: true,
      path: 'assets/pasted-20261005-123456.png',
      deduped: false,
    });
  });

  test('a sidebar drop into a folder is handed over with no page to link', async () => {
    mkdirSync(join(folder, 'research'));

    await writer().write(
      BRAIN,
      dropRequest(droppedFile('shot.jpg', JPEG), 'shot.jpg', {
        parentDocName: 'research/shot.jpg',
        linksPage: false,
        placement: 'parent_dir',
        folder: 'research',
      }),
    );

    expect(handoffs.map((handoff) => [handoff.relPath, handoff.pageDocName])).toEqual([
      ['research/shot.jpg', null],
    ]);
  });

  test('whether a write links its page is what the target says, whatever folder it names', async () => {
    mkdirSync(join(folder, 'research'));

    await expect(
      writer().write(
        BRAIN,
        dropRequest(droppedFile('chart.jpg', JPEG), 'chart.jpg', {
          placement: 'parent_dir',
          folder: 'research',
        }),
      ),
    ).resolves.toEqual({ ok: true, path: 'research/chart.jpg', deduped: false });
    await expect(
      writer().write(BRAIN, {
        ...pasteRequest(PNG),
        target: { parentDocName: 'notes/page.md' },
      }),
    ).resolves.toEqual({ ok: false, reason: 'invalid-request' });

    expect(handoffs.map((handoff) => [handoff.relPath, handoff.pageDocName])).toEqual([
      ['research/chart.jpg', 'notes/page.md'],
    ]);
  });

  test("a page drop carries the page's document id to the daemon hand-off, and a drop that links no page carries none", async () => {
    mkdirSync(join(folder, 'research'));

    await writer().write(BRAIN, pasteRequestWith(PNG, 'shot.png', { pageId: 'doc-42' }));
    await writer().write(
      BRAIN,
      dropRequest(droppedFile('chart.jpg', JPEG), 'chart.jpg', {
        parentDocName: 'research/chart.jpg',
        linksPage: false,
        pageId: 'doc-42',
        placement: 'parent_dir',
        folder: 'research',
      }),
    );

    expect(handoffs.map((handoff) => [handoff.relPath, handoff.pageId])).toEqual([
      ['notes/shot.png', 'doc-42'],
      ['research/chart.jpg', null],
    ]);
    expect(handoffs.map((handoff) => uploadNowHandoff(handoff).pageId)).toEqual([
      'doc-42',
      undefined,
    ]);
  });

  test.each([
    ['blank', '  '],
    ['too long', 'd'.repeat(CLOUD_ASSET_WRITE_PAGE_ID_MAX_LENGTH + 1)],
    ['holding a NUL', 'doc\u00001'],
    ['not a string', 42],
  ])(
    'a page id that is %s is refused as an invalid request with nothing written',
    async (_label, pageId) => {
      const before = listTree(folder);

      await expect(
        writer().write(BRAIN, pasteRequestWith(PNG, 'shot.png', { pageId })),
      ).resolves.toEqual({ ok: false, reason: 'invalid-request' });
      expect(listTree(folder)).toEqual(before);
      expect(handoffs).toEqual([]);
    },
  );

  test('a page id as long as the write call accepts is kept', async () => {
    const pageId = 'd'.repeat(CLOUD_ASSET_WRITE_PAGE_ID_MAX_LENGTH);

    await writer().write(BRAIN, pasteRequestWith(PNG, 'shot.png', { pageId }));

    expect(handoffs.map((handoff) => handoff.pageId)).toEqual([pageId]);
  });

  test('a sidebar drop into a folder ignores the attachment setting', async () => {
    attachmentFolderPath = 'assets';
    mkdirSync(join(folder, 'research'));

    await expect(
      writer().write(
        BRAIN,
        dropRequest(droppedFile('shot.jpg', JPEG), 'shot.jpg', {
          parentDocName: 'research/shot.jpg',
          linksPage: false,
          placement: 'parent_dir',
          folder: 'research',
        }),
      ),
    ).resolves.toEqual({ ok: true, path: 'research/shot.jpg', deduped: false });
  });

  test('re-dropping the same bytes links the existing file and writes no second one', async () => {
    const source = droppedFile('photo.jpg', JPEG);
    await writer().write(BRAIN, dropRequest(source, 'photo.jpg'));
    const before = listTree(folder);

    await expect(writer().write(BRAIN, dropRequest(source, 'photo.jpg'))).resolves.toEqual({
      ok: true,
      path: 'notes/photo.jpg',
      deduped: true,
    });
    expect(listTree(folder)).toEqual(before);
    expect(handoffs.map((handoff) => [handoff.relPath, handoff.deduped])).toEqual([
      ['notes/photo.jpg', false],
      ['notes/photo.jpg', true],
    ]);
  });

  describe('names the dropping page already links', () => {
    test('a drop named like a different file the page links, which is not on disk here, lands under the next free name', async () => {
      const result = await writer().write(
        BRAIN,
        dropRequest(droppedFile('diagram.png', PNG), 'diagram.png', {
          linkedAssetPaths: ['notes/diagram.png'],
        }),
      );

      expect(result).toEqual({ ok: true, path: 'notes/diagram-1.png', deduped: false });
      expect(listTree(folder)).toEqual([`notes/diagram-1.png:${PNG.byteLength}`, 'notes:dir']);
      expect(handoffs.map((handoff) => [handoff.relPath, handoff.pageDocName])).toEqual([
        ['notes/diagram-1.png', 'notes/page.md'],
      ]);
    });

    test('every suffixed name the page links is skipped too, compared the way the cloud folds names', async () => {
      const result = await writer().write(
        BRAIN,
        pasteRequestWith(PNG, 'Diagram.png', {
          linkedAssetPaths: ['Notes/DIAGRAM.png', 'notes/diagram-1.png'],
        }),
      );

      expect(result).toEqual({ ok: true, path: 'notes/Diagram-2.png', deduped: false });
    });

    test('a linked name in another folder, or a page link that is no brain path, neither renames the drop nor becomes where it lands', async () => {
      const result = await writer().write(
        BRAIN,
        dropRequest(droppedFile('diagram.png', PNG), 'diagram.png', {
          linkedAssetPaths: [
            'diagram.png',
            'other/notes/diagram.png',
            '../notes/diagram.png',
            '/notes/diagram.png',
            `${root}/elsewhere.png`,
          ],
        }),
      );

      expect(result).toEqual({ ok: true, path: 'notes/diagram.png', deduped: false });
      expect(listTree(root)).toEqual([
        `bound/notes/diagram.png:${PNG.byteLength}`,
        'bound/notes:dir',
        'bound:dir',
        `desktop/diagram.png:${PNG.byteLength}`,
        'desktop:dir',
      ]);
    });

    test('the same bytes already at a name the page links are linked, not copied under a new name', async () => {
      writeFileSync(join(folder, 'notes', 'diagram.png'), PNG);
      const before = listTree(folder);

      await expect(
        writer().write(
          BRAIN,
          dropRequest(droppedFile('diagram.png', PNG), 'diagram.png', {
            linkedAssetPaths: ['notes/diagram.png'],
          }),
        ),
      ).resolves.toEqual({ ok: true, path: 'notes/diagram.png', deduped: true });
      expect(listTree(folder)).toEqual(before);
    });

    test('a page linking as many paths as the write call accepts still places the drop', async () => {
      const linkedAssetPaths = Array.from(
        { length: CLOUD_ASSET_WRITE_LINKED_PATHS_MAX },
        (_, index) => (index === 0 ? 'notes/diagram.png' : `notes/other-${index}.png`),
      );

      await expect(
        writer().write(
          BRAIN,
          dropRequest(droppedFile('diagram.png', PNG), 'diagram.png', { linkedAssetPaths }),
        ),
      ).resolves.toEqual({ ok: true, path: 'notes/diagram-1.png', deduped: false });
    });

    test.each([
      ['not a list', 'notes/diagram.png'],
      ['an entry that is not text', ['notes/a.png', 42]],
      ['an empty entry', ['']],
      ['an entry carrying a NUL', ['notes/a\0.png']],
      [
        'an entry longer than a path can be',
        ['x'.repeat(CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH + 1)],
      ],
      [
        'more entries than the write call accepts',
        Array.from(
          { length: CLOUD_ASSET_WRITE_LINKED_PATHS_MAX + 1 },
          (_, index) => `notes/${index}.png`,
        ),
      ],
    ])(
      'a linked-path list that is %s is refused before anything is written',
      async (_label, linkedAssetPaths) => {
        const before = listTree(folder);

        await expect(
          writer().write(
            BRAIN,
            dropRequest(droppedFile('diagram.png', PNG), 'diagram.png', { linkedAssetPaths }),
          ),
        ).resolves.toEqual({ ok: false, reason: 'invalid-request' });
        expect(listTree(folder)).toEqual(before);
        expect(handoffs).toEqual([]);
      },
    );
  });

  describe("names already in the window's listing", () => {
    let staging: string;

    beforeEach(() => {
      staging = join(root, 'staging');
      mkdirSync(staging);
      destination = { kind: 'staging', folder: staging, projectDir: staging };
    });

    const listedDrop = (name: string, bytes: Uint8Array, listedAssets: unknown) =>
      dropRequest(droppedFile(name, bytes), name, { listedAssets });

    test('a staged drop named like another listed file lands under the next free name, and the hand-off names it there', async () => {
      const result = await writer().write(
        BRAIN,
        listedDrop('diagram.png', PNG, [{ path: 'notes/diagram.png', sha256: sha256(JPEG) }]),
      );

      expect(result).toEqual({ ok: true, path: 'notes/diagram-1.png', deduped: false });
      expect(listTree(staging)).toEqual([`notes/diagram-1.png:${PNG.byteLength}`, 'notes:dir']);
      expect(handoffs.map((handoff) => [handoff.relPath, handoff.root.kind])).toEqual([
        ['notes/diagram-1.png', 'staging'],
      ]);
    });

    test('every suffixed name in the listing is skipped too, compared the way the cloud folds names', async () => {
      const result = await writer().write(
        BRAIN,
        listedDrop('Diagram.png', PNG, [
          { path: 'Notes/DIAGRAM.png', sha256: sha256(JPEG) },
          { path: 'notes/diagram-1.png', sha256: sha256(PNG) },
        ]),
      );

      expect(result).toEqual({ ok: true, path: 'notes/Diagram-2.png', deduped: false });
    });

    test('a staged drop whose own name is listed with the same bytes keeps that name, so the cloud can take it as the file it already has', async () => {
      const result = await writer().write(
        BRAIN,
        listedDrop('diagram.png', PNG, [{ path: 'notes/diagram.png', sha256: sha256(PNG) }]),
      );

      expect(result).toEqual({ ok: true, path: 'notes/diagram.png', deduped: false });
      expect(readFileSync(join(staging, 'notes', 'diagram.png'))).toEqual(PNG);
    });

    test('a listed name with no digest, such as another upload still in flight, is skipped even for a drop of that exact name', async () => {
      const result = await writer().write(
        BRAIN,
        listedDrop('diagram.png', PNG, [{ path: 'notes/diagram.png' }]),
      );

      expect(result).toEqual({ ok: true, path: 'notes/diagram-1.png', deduped: false });
    });

    test('a pasted image whose stamped name is listed with the same bytes still moves on, since only a named drop keeps its exact name', async () => {
      const result = await writer().write(
        BRAIN,
        pasteRequestWith(PNG, 'image.png', {
          listedAssets: [{ path: 'notes/pasted-20261005-123456.png', sha256: sha256(PNG) }],
        }),
      );

      expect(result).toEqual({
        ok: true,
        path: 'notes/pasted-20261005-123456-1.png',
        deduped: false,
      });
    });

    test('a listed name in another folder leaves the staged drop its name', async () => {
      const result = await writer().write(
        BRAIN,
        listedDrop('diagram.png', PNG, [
          { path: 'diagram.png', sha256: sha256(JPEG) },
          { path: 'other/notes/diagram.png', sha256: sha256(JPEG) },
        ]),
      );

      expect(result).toEqual({ ok: true, path: 'notes/diagram.png', deduped: false });
    });

    test('a drop into a synced folder keeps its name whatever the listing says, since the folder already holds what the cloud lists', async () => {
      destination = { kind: 'folder', folder, projectDir: folder };

      const result = await writer().write(
        BRAIN,
        listedDrop('diagram.png', PNG, [{ path: 'notes/diagram.png', sha256: sha256(JPEG) }]),
      );

      expect(result).toEqual({ ok: true, path: 'notes/diagram.png', deduped: false });
    });

    test('a listing as long as the write call accepts still places the drop', async () => {
      const listedAssets = Array.from(
        { length: CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX },
        (_, index) =>
          index === 0 ? { path: 'notes/diagram.png' } : { path: `notes/other-${index}.png` },
      );

      await expect(
        writer().write(BRAIN, listedDrop('diagram.png', PNG, listedAssets)),
      ).resolves.toEqual({ ok: true, path: 'notes/diagram-1.png', deduped: false });
    });

    test.each([
      ['not a list', { path: 'notes/a.png' }],
      ['an entry that is a bare path', ['notes/a.png']],
      ['an entry with a key the write call does not know', [{ path: 'notes/a.png', id: 'x' }]],
      ['an entry with no path', [{ sha256: 'a'.repeat(64) }]],
      ['an entry carrying a NUL', [{ path: 'notes/a\0.png' }]],
      [
        'an entry longer than a path can be',
        [{ path: 'x'.repeat(CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH + 1) }],
      ],
      [
        'a digest that is not a lowercase sha256',
        [{ path: 'notes/a.png', sha256: 'A'.repeat(64) }],
      ],
      [
        'more entries than the write call accepts',
        Array.from({ length: CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX + 1 }, (_, index) => ({
          path: `notes/${index}.png`,
        })),
      ],
    ])('a listing that is %s is refused before anything is written', async (_label, listed) => {
      await expect(writer().write(BRAIN, listedDrop('diagram.png', PNG, listed))).resolves.toEqual({
        ok: false,
        reason: 'invalid-request',
      });
      expect(listTree(staging)).toEqual([]);
      expect(handoffs).toEqual([]);
    });
  });

  test('a different file under the same name walks to a free name on disk', async () => {
    await writer().write(BRAIN, dropRequest(droppedFile('photo.jpg', JPEG), 'photo.jpg'));
    const second = join(dropped, 'second');
    mkdirSync(second);
    const otherSource = join(second, 'photo.jpg');
    writeFileSync(otherSource, OTHER_JPEG);

    const result = await writer().write(BRAIN, dropRequest(otherSource, 'photo.jpg'));

    expect(result).toMatchObject({ ok: true, deduped: false });
    const path = result.ok ? result.path : '';
    expect(path).not.toBe('notes/photo.jpg');
    expect(readFileSync(join(folder, path))).toEqual(OTHER_JPEG);
    expect(readFileSync(join(folder, 'notes', 'photo.jpg'))).toEqual(JPEG);
  });

  test('a brain whose staging folder is unavailable and a bound folder that is gone are refused without writing', async () => {
    destination = { kind: 'refused', reason: 'staging-unavailable' };
    await expect(writer().write(BRAIN, pasteRequest(PNG))).resolves.toEqual({
      ok: false,
      reason: 'staging-unavailable',
    });

    destination = { kind: 'folder', folder: join(root, 'gone'), projectDir: join(root, 'gone') };
    await expect(writer().write(BRAIN, pasteRequest(PNG))).resolves.toEqual({
      ok: false,
      reason: 'folder-missing',
    });
    expect(listTree(root)).not.toContain('gone:dir');
  });

  test('a bound folder swapped for a symlink after bind is refused as missing with nothing written or handed over', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'page.md'), '# Page\n');
    renameSync(folder, `${folder}-moved`);
    symlinkSync(elsewhere, folder);

    await expect(writer().write(BRAIN, pasteRequest(PNG))).resolves.toEqual({
      ok: false,
      reason: 'folder-missing',
    });
    await expect(
      writer().write(BRAIN, dropRequest(droppedFile('photo.jpg', JPEG), 'photo.jpg')),
    ).resolves.toEqual({ ok: false, reason: 'folder-missing' });
    expect(readdirSync(elsewhere)).toEqual(['page.md']);
    expect(handoffs).toEqual([]);
  });

  test('a dropped path that vanished is unreadable and a dropped folder is unsupported', async () => {
    await expect(
      writer().write(BRAIN, dropRequest(join(dropped, 'missing.png'), 'missing.png')),
    ).resolves.toEqual({ ok: false, reason: 'unreadable' });
    expect(log.warn).toHaveBeenCalledWith(
      { operation: 'inspect', code: 'ENOENT' },
      expect.any(String),
    );
    await expect(writer().write(BRAIN, dropRequest(dropped, 'desktop'))).resolves.toEqual({
      ok: false,
      reason: 'unsupported-file',
    });
    expect(listTree(folder)).toEqual(['notes:dir']);
  });

  test('a dropped file moved away while its real path is resolved is refused as a changed path and nothing is written', async () => {
    const source = droppedFile('photo.jpg', JPEG);
    const before = listTree(folder);
    const moves = { count: 0 };
    realpathHolds.before = (path) => {
      if (path !== source) return;
      renameSync(source, join(root, 'moved-photo.jpg'));
      moves.count += 1;
    };

    await expect(writer().write(BRAIN, dropRequest(source, 'photo.jpg'))).resolves.toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(moves.count).toBe(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'inspect', cause: 'source-path-changed' }),
      expect.any(String),
    );
    expect(listTree(folder)).toEqual(before);
    expect(handoffs).toEqual([]);
  });

  test('a dropped file that grows after the checks is copied only up to the size that was checked', async () => {
    const source = droppedFile('recording.jpg', JPEG);

    const result = await writer(
      changingSourceBeforeCopy(() => appendFileSync(source, Buffer.alloc(4096, 0x41))),
    ).write(BRAIN, dropRequest(source, 'recording.jpg'));

    expect(result).toEqual({ ok: true, path: 'notes/recording.jpg', deduped: false });
    expect(readFileSync(join(folder, 'notes/recording.jpg'))).toEqual(JPEG);
    expect(handoffs.map((handoff) => [handoff.size, handoff.sha256])).toEqual([
      [JPEG.byteLength, sha256(JPEG)],
    ]);
  });

  test('a dropped file swapped for other bytes after the checks still copies the file that was checked', async () => {
    const source = droppedFile('photo.jpg', JPEG);
    const swap = join(root, 'swap.md');
    writeFileSync(swap, '# not an image\n');

    const result = await writer(
      changingSourceBeforeCopy(() => {
        if (process.platform === 'win32') renameSync(source, join(root, 'checked-photo.jpg'));
        renameSync(swap, source);
        expect(readFileSync(source, 'utf8')).toBe('# not an image\n');
      }),
    ).write(BRAIN, dropRequest(source, 'photo.jpg'));

    expect(result).toEqual({ ok: true, path: 'notes/photo.jpg', deduped: false });
    expect(readFileSync(join(folder, 'notes/photo.jpg'))).toEqual(JPEG);
  });
});
