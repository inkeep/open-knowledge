import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type ExecCatalogPlan,
  type ExecCatalogRequest,
  foldAssetName,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'case-clash-test', summary: undefined };
const NFC = 'Caf\u00e9';
const NFD = 'Cafe\u0301';

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;
let marker = 0;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-registry-case-clash-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function createFile(path: string) {
  const slash = path.lastIndexOf('/');
  return registry.createAsset({
    folder: slash < 0 ? '' : path.slice(0, slash),
    filename: path.slice(slash + 1),
    ext: 'png',
    sha256: (marker++).toString(16).padStart(64, '0'),
    byteLength: 1,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'case-clash-test',
    now: new Date(10),
  });
}

async function storeFile(path: string): Promise<void> {
  expect(await createFile(path), path).toMatchObject({ ok: true, record: { path } });
}

async function storeFileNamedBeforeTheRefusal(path: string, stored: string): Promise<void> {
  await storeFile(path);
  const leaf = stored.slice(stored.lastIndexOf('/') + 1);
  await db.query('UPDATE assets SET name = ?, name_fold = ? WHERE name = ?', [
    leaf,
    foldAssetName(leaf),
    path.slice(path.lastIndexOf('/') + 1),
  ]);
  registry = await createSqliteDocRegistry({ db, brainId });
}

function reserveCreate(
  folder: string,
  filename: string,
  sha256: string,
  matchCollisionCandidates?: true,
) {
  return registry.reserveUpload({
    assertCurrent() {},
    uploadId: randomUUID(),
    now: 10,
    expiresAt: 20,
    hardExpiresAt: 30,
    declaredSize: 1,
    declaredContentType: 'image/png',
    declaredExt: 'png',
    mode: 'single',
    partSize: 1,
    partCount: 1,
    uploadedBy: 'tester',
    uploadedVia: 'case-clash-test',
    idempotencyKey: undefined,
    requestHash: randomUUID(),
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: 1_000_000 },
    target: {
      kind: 'create',
      assetId: randomUUID(),
      folder,
      filename,
      sha256Claim: sha256,
      ...(matchCollisionCandidates === undefined ? {} : { matchCollisionCandidates }),
    },
  });
}

function storedFiles(): string[] {
  return registry
    .folderGraph()
    .flatMap((node) => node.assets ?? [])
    .map((asset) => asset.path)
    .sort();
}

function folders(): string[] {
  return registry
    .folderGraph()
    .map((node) => node.path)
    .filter((path) => path !== '')
    .sort();
}

function exec(
  request: Partial<ExecCatalogRequest>,
): Promise<Omit<Extract<ExecCatalogPlan, { ok: false }>, 'ok'> | 'committed'> {
  return registry.runExecCommit(
    async (plan) => {
      if (!plan.ok) {
        const { ok: _refused, ...refusal } = plan;
        return refusal;
      }
      await db.transaction((conn) => plan.sql(conn as never));
      plan.settle();
      return 'committed' as const;
    },
    {
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [],
      createdFolders: [],
      createdDocs: [],
      createdAssets: [],
      attribution,
      ...request,
    },
  );
}

describe('document and import destinations', () => {
  test('missing folders never replace a document or an asset and a document cannot replace a folder', async () => {
    expect(await registry.create(storedDocumentPath('one.md'), attribution)).toMatchObject({
      ok: true,
    });
    await storeFile('two.png');
    expect(await registry.createFolder({ path: 'three.md', attribution })).toEqual({ ok: true });
    for (const path of ['one.md', 'two.png']) {
      expect(
        await registry.create(storedDocumentPath(`${path}/nested/page.md`), attribution),
      ).toEqual({
        ok: false,
        reason: 'parent-collision',
      });
      expect(await reserveCreate(`${path}/nested`, 'x.json', 'ab'.repeat(32), true)).toEqual({
        kind: 'name-collision',
      });
    }
    expect(await registry.create(storedDocumentPath('three.md'), attribution)).toMatchObject({
      ok: false,
    });
    expect(folders()).toEqual(['three.md']);
    expect(registry.list()).toEqual(['one.md']);
  });

  test('an import reuses matching bytes only up to the first available name', async () => {
    await storeFile('docs/report.json');
    await storeFile('docs/report-1.json');
    await storeFile('docs/report-3.json');
    const first = registry.resolveAssetPath('docs/report-1.json');
    const third = registry.resolveAssetPath('docs/report-3.json');
    if (first === undefined || third === undefined) throw new Error('missing stored file');
    expect(await reserveCreate('docs', 'report.json', first.sha256, true)).toMatchObject({
      kind: 'deduped',
      asset: { path: 'docs/report-1.json' },
    });
    expect(await reserveCreate('docs', 'report.json', third.sha256, true)).toMatchObject({
      kind: 'created',
      path: 'docs/report-2.json',
    });
    expect(await reserveCreate('docs', 'report.json', first.sha256)).toMatchObject({
      kind: 'created',
      path: 'docs/report-4.json',
    });
  });

  test('a link at the exact import destination is occupied and is never followed', async () => {
    await storeFile('original.json');
    expect(
      await registry.createSymlink({ path: 'alias.json', target: 'original.json', attribution }),
    ).toMatchObject({ ok: true });
    const original = registry.resolveAssetPath('original.json');
    if (original === undefined) throw new Error('missing original');
    expect(await reserveCreate('', 'alias.json', original.sha256, true)).toMatchObject({
      kind: 'created',
      path: 'alias-1.json',
    });
  });
});

describe('a name that differs from a sibling only by letter case or Unicode form is refused, never renamed', () => {
  test('a new file beside a stored file of the same name in another case or form is refused and names it', async () => {
    await storeFile('img/Photo.png');
    await storeFile(`img/${NFC}.png`);

    expect(await createFile('img/photo.png')).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: 'img/Photo.png',
    });
    expect(await createFile(`img/${NFD}.png`)).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: `img/${NFC}.png`,
    });
    await storeFile('img/Photo2.png');
    expect(storedFiles()).toEqual(['img/Photo.png', 'img/Photo2.png', `img/${NFC}.png`].sort());
  });

  test('a new file with exactly a stored name and other bytes keeps its numbered name', async () => {
    await storeFile('img/Photo.png');
    expect(await createFile('img/Photo.png')).toMatchObject({
      ok: true,
      record: { path: 'img/Photo-1.png' },
    });
  });

  test('pages, text documents and folders refuse a case or form variant of any sibling', async () => {
    expect(await registry.create(storedDocumentPath('Notes.md'), attribution)).toMatchObject({
      ok: true,
    });
    expect(await registry.create(storedDocumentPath('notes.md'), attribution)).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: 'Notes.md',
    });
    expect(await registry.create(storedDocumentPath('notes.mdx'), attribution)).toMatchObject({
      ok: true,
    });

    await storeFile('Config.json');
    expect(await registry.create(storedDocumentPath('config.json'), attribution)).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: 'Config.json',
    });

    expect(await registry.create(storedDocumentPath(`${NFC}.md`), attribution)).toMatchObject({
      ok: true,
    });
    expect(await registry.create(storedDocumentPath(`${NFD}.md`), attribution)).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: `${NFC}.md`,
    });

    expect(await registry.createFolder({ path: 'Docs', attribution })).toEqual({ ok: true });
    for (const refused of [
      registry.createFolder({ path: 'docs', attribution }),
      registry.createFolder({ path: 'docs/deeper', attribution }),
      registry.create(storedDocumentPath('docs/page.md'), attribution),
      createFile('docs/a.png'),
    ])
      expect(await refused).toEqual({ ok: false, reason: 'case-clash', clashesWith: 'Docs' });

    expect([...registry.list()].sort()).toEqual(['Notes.md', `${NFC}.md`, 'notes.mdx'].sort());
    expect(folders()).toEqual(['Docs']);
    expect(storedFiles()).toEqual(['Config.json']);
  });

  test('a rename onto a case or form variant of another record is refused, and nothing moves', async () => {
    await storeFile('img/Photo.png');
    await storeFile('img/other.png');
    expect(
      await registry.renameAssetRecord({
        fromPath: 'img/other.png',
        toPath: 'img/photo.png',
        attribution,
      }),
    ).toEqual({ ok: false, reason: 'case-clash', clashesWith: 'img/Photo.png' });

    await registry.create(storedDocumentPath('Notes.md'), attribution);
    await registry.create(storedDocumentPath('draft.md'), attribution);
    expect(
      await registry.rename({
        scope: 'doc',
        from: storedDocumentPath('draft.md'),
        to: storedDocumentPath('notes.md'),
        attribution,
      }),
    ).toEqual({ ok: false, reason: 'case-clash', clashesWith: 'Notes.md' });

    await registry.createFolder({ path: 'Docs', attribution });
    await registry.createFolder({ path: 'archive', attribution });
    expect(
      await registry.rename({ scope: 'subtree', from: 'archive', to: 'docs', attribution }),
    ).toEqual({ ok: false, reason: 'case-clash', clashesWith: 'Docs' });

    expect(storedFiles()).toEqual(['img/Photo.png', 'img/other.png']);
    expect([...registry.list()].sort()).toEqual(['Notes.md', 'draft.md']);
    expect(folders()).toEqual(['Docs', 'archive', 'img']);
  });

  test('renaming a record to a case variant of its own name renames it', async () => {
    await storeFile('img/Photo.png');
    expect(
      await registry.renameAssetRecord({
        fromPath: 'img/Photo.png',
        toPath: 'img/photo.png',
        attribution,
      }),
    ).toEqual({ ok: true, from: 'img/Photo.png', to: 'img/photo.png' });
    expect(storedFiles()).toEqual(['img/photo.png']);

    await registry.create(storedDocumentPath('README.md'), attribution);
    expect(
      await registry.rename({
        scope: 'doc',
        from: storedDocumentPath('README.md'),
        to: storedDocumentPath('Readme.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true, renamed: [{ from: 'README.md', to: 'Readme.md' }] });
    expect(registry.list()).toEqual(['Readme.md']);

    expect(
      await registry.rename({ scope: 'subtree', from: 'img', to: 'IMG', attribution }),
    ).toMatchObject({ ok: true });
    expect(folders()).toEqual(['IMG']);
    expect(storedFiles()).toEqual(['IMG/photo.png']);
  });

  test('an exec command refuses a case or form variant of a sibling, and renames a file to its own case variant', async () => {
    await storeFile('img/Photo.png');
    await storeFile('img/other.png');
    await registry.create(storedDocumentPath('Notes.md'), attribution);
    await registry.createFolder({ path: 'Docs', attribution });

    expect(await exec({ createdDocs: [storedDocumentPath('img/photo.png')] })).toEqual({
      reason: 'case-clash',
      subject: 'img/photo.png',
      clashesWith: 'img/Photo.png',
    });
    expect(await exec({ createdAssets: [{ from: 'img/other.png', to: 'img/PHOTO.png' }] })).toEqual(
      { reason: 'case-clash', subject: 'img/PHOTO.png', clashesWith: 'img/Photo.png' },
    );
    expect(await exec({ renamedAssets: [{ from: 'img/other.png', to: 'img/photo.png' }] })).toEqual(
      { reason: 'case-clash', subject: 'img/photo.png', clashesWith: 'img/Photo.png' },
    );
    expect(await exec({ createdDocs: [storedDocumentPath('notes.md')] })).toEqual({
      reason: 'case-clash',
      subject: 'notes.md',
      clashesWith: 'Notes.md',
    });
    expect(await exec({ createdFolders: ['docs'] })).toEqual({
      reason: 'case-clash',
      subject: 'docs',
      clashesWith: 'Docs',
    });
    expect(await exec({ createdDocs: [storedDocumentPath('docs/page.md')] })).toEqual({
      reason: 'case-clash',
      subject: 'docs/page.md',
      clashesWith: 'Docs',
    });
    expect(storedFiles()).toEqual(['img/Photo.png', 'img/other.png']);

    expect(await exec({ renamedAssets: [{ from: 'img/Photo.png', to: 'img/photo.png' }] })).toBe(
      'committed',
    );
    expect(storedFiles()).toEqual(['img/other.png', 'img/photo.png']);
  });
});

describe('a name that a Mac folds onto a sibling once case is fully folded, as Straße onto strasse, is refused like any other case variant', () => {
  const SHARP = 'Straße';
  const LONG = 'noteſ';

  test('creating a page, a folder or a page inside a new folder at such a name is refused and names the sibling', async () => {
    expect(await registry.create(storedDocumentPath('strasse.md'), attribution)).toMatchObject({
      ok: true,
    });
    expect(await registry.create(storedDocumentPath('notes.md'), attribution)).toMatchObject({
      ok: true,
    });
    expect(await registry.createFolder({ path: 'gasse', attribution })).toEqual({ ok: true });

    expect(await registry.create(storedDocumentPath(`${SHARP}.md`), attribution)).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: 'strasse.md',
    });
    expect(await registry.create(storedDocumentPath(`${LONG}.md`), attribution)).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: 'notes.md',
    });
    expect(await registry.createFolder({ path: 'GAßE', attribution })).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: 'gasse',
    });
    expect(await registry.create(storedDocumentPath('gaße/page.md'), attribution)).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: 'gasse',
    });
    expect([...registry.list()].sort()).toEqual(['notes.md', 'strasse.md']);
    expect(folders()).toEqual(['gasse']);
  });

  test('a new file, or a file renamed, onto such a name beside a stored file is refused and names it', async () => {
    await storeFile('img/strasse.png');
    await storeFile('img/other.png');

    expect(await createFile(`img/${SHARP}.png`)).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: 'img/strasse.png',
    });
    expect(
      await registry.renameAssetRecord({
        fromPath: 'img/other.png',
        toPath: `img/${SHARP}.png`,
        attribution,
      }),
    ).toEqual({ ok: false, reason: 'case-clash', clashesWith: 'img/strasse.png' });
    expect(storedFiles()).toEqual(['img/other.png', 'img/strasse.png']);
  });

  test('renaming a page or a folder onto such a name is refused, and nothing moves', async () => {
    await registry.create(storedDocumentPath('strasse.md'), attribution);
    await registry.create(storedDocumentPath('draft.md'), attribution);
    await registry.createFolder({ path: 'gasse', attribution });
    await registry.createFolder({ path: 'archive', attribution });

    expect(
      await registry.rename({
        scope: 'doc',
        from: storedDocumentPath('draft.md'),
        to: storedDocumentPath(`${SHARP}.md`),
        attribution,
      }),
    ).toEqual({
      ok: false,
      reason: 'case-clash',
      clashesWith: 'strasse.md',
    });
    expect(
      await registry.rename({ scope: 'subtree', from: 'archive', to: 'Gaße', attribution }),
    ).toEqual({ ok: false, reason: 'case-clash', clashesWith: 'gasse' });
    expect([...registry.list()].sort()).toEqual(['draft.md', 'strasse.md']);
    expect(folders()).toEqual(['archive', 'gasse']);
  });

  test('a page renamed to such a spelling of its own name is renamed', async () => {
    await registry.create(storedDocumentPath('strasse.md'), attribution);
    expect(
      await registry.rename({
        scope: 'doc',
        from: storedDocumentPath('strasse.md'),
        to: storedDocumentPath(`${SHARP}.md`),
        attribution,
      }),
    ).toMatchObject({ ok: true, renamed: [{ from: 'strasse.md', to: `${SHARP}.md` }] });
    expect(registry.list()).toEqual([`${SHARP}.md`]);
  });

  test('an exec command that creates or moves a page onto such a name is refused', async () => {
    await registry.create(storedDocumentPath('strasse.md'), attribution);
    await registry.create(storedDocumentPath('notes.md'), attribution);
    await registry.create(storedDocumentPath('draft.md'), attribution);

    expect(
      await exec({
        renamedDocs: [
          { from: storedDocumentPath('draft.md'), to: storedDocumentPath(`${SHARP}.md`) },
        ],
      }),
    ).toEqual({
      reason: 'case-clash',
      subject: `${SHARP}.md`,
      clashesWith: 'strasse.md',
    });
    expect(await exec({ createdDocs: [storedDocumentPath(`${LONG}.md`)] })).toEqual({
      reason: 'case-clash',
      subject: `${LONG}.md`,
      clashesWith: 'notes.md',
    });
    expect([...registry.list()].sort()).toEqual(['draft.md', 'notes.md', 'strasse.md']);
  });

  test.each([
    {
      lane: 'folder move',
      request: { renamedFolders: [{ from: 'archive', to: 'Gaße' }] },
      subject: 'Gaße',
      clashesWith: 'gasse',
    },
    {
      lane: 'file move',
      request: { renamedAssets: [{ from: 'img/other.png', to: `img/${SHARP}.png` }] },
      subject: `img/${SHARP}.png`,
      clashesWith: 'img/strasse.png',
    },
    {
      lane: 'file copy',
      request: { createdAssets: [{ from: 'img/other.png', to: `img/${SHARP}.png` }] },
      subject: `img/${SHARP}.png`,
      clashesWith: 'img/strasse.png',
    },
    {
      lane: 'file import',
      request: {
        importedAssets: [
          {
            path: `img/${SHARP}.png`,
            sha256: 'f'.repeat(64),
            ext: 'png',
            byteLength: 1,
            contentType: 'image/png',
          },
        ],
      },
      subject: `img/${SHARP}.png`,
      clashesWith: 'img/strasse.png',
    },
    {
      lane: 'page create',
      request: { createdDocs: [storedDocumentPath(`img/${SHARP}.png`)] },
      subject: `img/${SHARP}.png`,
      clashesWith: 'img/strasse.png',
    },
  ] satisfies readonly {
    lane: string;
    request: Partial<ExecCatalogRequest>;
    subject: string;
    clashesWith: string;
  }[])(
    'an exec $lane onto such a name beside a stored sibling is refused, names the sibling, and changes nothing',
    async ({ request, subject, clashesWith }) => {
      await registry.createFolder({ path: 'gasse', attribution });
      await registry.createFolder({ path: 'archive', attribution });
      await storeFile('img/strasse.png');
      await storeFile('img/other.png');

      expect(await exec(request)).toEqual({ reason: 'case-clash', subject, clashesWith });
      expect(storedFiles()).toEqual(['img/other.png', 'img/strasse.png']);
      expect(folders()).toEqual(['archive', 'gasse', 'img']);
      expect(registry.list()).toEqual([]);
    },
  );

  test('one exec command that creates both spellings of such a name, or a page and a file the name folds together, is refused', async () => {
    await storeFile('img/other.png');

    expect(
      await exec({
        createdDocs: [storedDocumentPath('strasse.md'), storedDocumentPath(`${SHARP}.md`)],
      }),
    ).toEqual({ reason: 'case-clash', subject: `${SHARP}.md`, clashesWith: 'strasse.md' });
    expect(
      await exec({
        createdDocs: [storedDocumentPath(`img/${SHARP}.png`)],
        createdAssets: [{ from: 'img/other.png', to: 'img/strasse.png' }],
      }),
    ).toEqual({
      reason: 'case-clash',
      subject: 'img/strasse.png',
      clashesWith: `img/${SHARP}.png`,
    });
    expect(registry.list()).toEqual([]);
    expect(storedFiles()).toEqual(['img/other.png']);
  });

  test('a file uploaded again at exactly the name of one of a stored pair keeps its exact-name answer: same bytes are deduped, other bytes take a numbered name', async () => {
    await storeFile(`img/${SHARP}.png`);
    await storeFileNamedBeforeTheRefusal('img/placeholder.png', 'img/strasse.png');
    expect(storedFiles()).toEqual([`img/${SHARP}.png`, 'img/strasse.png']);
    const stored = registry.resolveAssetPath(`img/${SHARP}.png`);
    if (stored === undefined) throw new Error('the stored file is missing');

    expect(
      await registry.createAsset({
        folder: 'img',
        filename: `${SHARP}.png`,
        ext: 'png',
        sha256: stored.sha256,
        byteLength: 1,
        contentType: 'image/png',
        uploadedBy: 'tester',
        uploadedVia: 'case-clash-test',
        now: new Date(10),
      }),
    ).toMatchObject({ ok: true, deduped: true, record: { path: `img/${SHARP}.png` } });
    expect(await reserveCreate('img', `${SHARP}.png`, stored.sha256)).toMatchObject({
      kind: 'deduped',
      asset: { path: `img/${SHARP}.png` },
    });
    expect(await createFile(`img/${SHARP}.png`)).toMatchObject({
      ok: true,
      record: { path: `img/${SHARP}-1.png` },
    });
    const variant = await createFile('img/STRASSE.png');
    expect(variant).toMatchObject({ ok: false, reason: 'case-clash' });
    expect([`img/${SHARP}.png`, 'img/strasse.png']).toContain(
      'clashesWith' in variant ? variant.clashesWith : undefined,
    );
    expect(storedFiles()).toEqual([`img/${SHARP}-1.png`, `img/${SHARP}.png`, 'img/strasse.png']);
  });

  test.each(['a retried upload', 'a file record'] as const)(
    "%s at the exact name of an upload left unfinished beside a stored file whose name folds onto it gets that name's own answer, not a clash",
    async (lane) => {
      await storeFile('img/placeholder.png');
      const left = await reserveCreate('img', `${SHARP}.png`, 'a'.repeat(64));
      if (left.kind !== 'created') throw new Error('the first upload was not reserved');
      await db.query("UPDATE uploads SET state = 'unfinished' WHERE upload_id = ?", [
        left.upload.uploadId,
      ]);
      await storeFileNamedBeforeTheRefusal('img/other.png', 'img/strasse.png');

      if (lane === 'a retried upload')
        expect(await reserveCreate('img', `${SHARP}.png`, 'a'.repeat(64))).toMatchObject({
          kind: 'created',
          path: `img/${SHARP}.png`,
          upload: { assetId: left.upload.assetId },
          previous: { uploadId: left.upload.uploadId },
        });
      else
        expect(await createFile(`img/${SHARP}.png`)).toMatchObject({
          ok: true,
          record: { path: `img/${SHARP}-1.png` },
        });
    },
  );

  test.each(['a file', 'a folder'] as const)(
    '%s renamed onto the exact name of one of a stored pair gets the answer for a taken name, not a clash, and nothing moves',
    async (lane) => {
      await storeFile(`img/${SHARP}.png`);
      await storeFileNamedBeforeTheRefusal('img/placeholder.png', 'img/strasse.png');
      await storeFile('img/other.png');
      await registry.createFolder({ path: 'img/box', attribution });

      for (const toPath of ['img/strasse.png', `img/${SHARP}.png`])
        expect(
          lane === 'a file'
            ? await registry.renameAssetRecord({ fromPath: 'img/other.png', toPath, attribution })
            : await registry.rename({ scope: 'subtree', from: 'img/box', to: toPath, attribution }),
        ).toEqual({
          ok: false,
          reason: lane === 'a file' ? 'destination-exists' : 'asset-collision',
        });
      expect(storedFiles()).toEqual([`img/${SHARP}.png`, 'img/other.png', 'img/strasse.png']);
      expect(folders()).toEqual(['img', 'img/box']);
    },
  );

  test.each(['a file record', 'an upload'] as const)(
    '%s given a numbered name because its own name is taken skips a number whose name folds onto another file',
    async (lane) => {
      await storeFile(`img/${SHARP}.png`);
      await storeFile('img/strasse-1.png');

      const landed =
        lane === 'a file record'
          ? await createFile(`img/${SHARP}.png`)
          : await reserveCreate('img', `${SHARP}.png`, 'f'.repeat(64));

      expect(landed).toMatchObject(
        lane === 'a file record'
          ? { ok: true, record: { path: `img/${SHARP}-2.png` } }
          : { kind: 'created', path: `img/${SHARP}-2.png` },
      );
    },
  );

  test('a deleted file restored beside a file whose name folds onto its own comes back under a numbered name, and the other file stays', async () => {
    registry = await createSqliteDocRegistry({
      db,
      brainId,
      trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
    });
    await storeFile(`img/${SHARP}.png`);
    const deleted = await registry.deleteAssetRecord({ path: `img/${SHARP}.png`, attribution });
    if (!deleted.ok || deleted.trashEntryId === undefined)
      throw new Error('the delete left no trash entry');
    await storeFile('img/strasse.png');

    expect(
      await registry.restoreTrashEntry({ entryId: deleted.trashEntryId, attribution }),
    ).toMatchObject({ ok: true, state: 'restored', restoredPath: `img/${SHARP}-1.png` });
    expect(storedFiles()).toEqual([`img/${SHARP}-1.png`, 'img/strasse.png']);
  });

  test('a duplicated file skips a copy name that folds onto another file', async () => {
    await storeFile(`img/${SHARP}.png`);
    await storeFile('img/strasse copy.png');

    expect(
      await registry.duplicateAssetRecord({ path: `img/${SHARP}.png`, attribution }),
    ).toMatchObject({ ok: true, path: `img/${SHARP} copy 2.png` });
    expect(storedFiles()).toEqual([
      `img/${SHARP} copy 2.png`,
      `img/${SHARP}.png`,
      'img/strasse copy.png',
    ]);
  });

  test.each([
    { deleted: 'notes', live: 'notes' },
    { deleted: 'OTHER', live: 'other' },
    { deleted: SHARP, live: 'strasse' },
  ])(
    'restoring a deleted page named $deleted beside a page created since as $live is refused as a duplicate, and the page stays deleted',
    async ({ deleted, live }) => {
      const deletedPath = storedDocumentPath(`${deleted}.md`);
      const livePath = storedDocumentPath(`${live}.md`);
      expect(await registry.create(deletedPath, attribution)).toMatchObject({ ok: true });
      const removed = await registry.delete({ scope: 'doc', path: deletedPath, attribution });
      if (!removed.ok || removed.tombstone === undefined)
        throw new Error('the delete left no tombstone');
      expect(await registry.create(livePath, attribution)).toMatchObject({ ok: true });

      expect(await registry.restoreDeleted({ tombstone: removed.tombstone, attribution })).toEqual({
        ok: false,
        reason: 'duplicate',
      });
      expect(registry.list()).toEqual([livePath]);
    },
  );

  test.each([
    { deleted: 'archive', live: 'archive' },
    { deleted: 'ARCHIVE', live: 'archive' },
    { deleted: 'Gaße', live: 'gasse' },
  ])(
    'restoring a deleted folder named $deleted beside a folder created since as $live is refused as a duplicate, and the folder stays deleted',
    async ({ deleted, live }) => {
      expect(
        await registry.create(storedDocumentPath(`${deleted}/page.md`), attribution),
      ).toMatchObject({
        ok: true,
      });
      const removed = await registry.delete({ scope: 'subtree', path: deleted, attribution });
      if (!removed.ok || removed.tombstone === undefined)
        throw new Error('the delete left no tombstone');
      expect(await registry.createFolder({ path: live, attribution })).toEqual({ ok: true });

      expect(await registry.restoreDeleted({ tombstone: removed.tombstone, attribution })).toEqual({
        ok: false,
        reason: 'duplicate',
      });
      expect(folders()).toEqual([live]);
      expect(registry.list()).toEqual([]);
    },
  );
});
