import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import { createSqliteDocRegistry } from '../registry/registry.ts';
import { isUniqueViolationOn } from './errors.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';
import { DOCS_SIBLING_FOLD_UNIQUE_INDEX } from './schema.ts';

const BRAIN = 'brain-main';
const CAFE = { nfc: 'Café'.normalize('NFC'), nfd: 'Café'.normalize('NFD') };
const RESUME = {
  nfc: 'résumé'.normalize('NFC'),
  nfd: 'résumé'.normalize('NFD'),
  mixed: `r${'é'.normalize('NFC')}sum${'é'.normalize('NFD')}`,
};

async function brainWithCollisions() {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [BRAIN, BRAIN]);
  const folders = { cafeNfc: 'folder-cafe-nfc', cafeNfd: 'folder-cafe-nfd' };
  const docs = {
    resumeNfc: 'doc-resume-nfc',
    resumeNfd: 'doc-resume-nfd',
    cafeA: 'doc-a',
    cafeB: 'doc-b',
    kelvin: 'doc-kelvin',
    kelvinSign: 'doc-kelvin-sign',
  };
  await db.query(
    `INSERT INTO folders (folder_id, brain_id, name, name_fold) VALUES
       (?, ?, ?, ?), (?, ?, ?, NULL)`,
    [folders.cafeNfc, BRAIN, CAFE.nfc, CAFE.nfc, folders.cafeNfd, BRAIN, CAFE.nfd],
  );
  await db.query(
    `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch) VALUES
       (?, ?, NULL, ?, ?, 'e'), (?, ?, NULL, ?, NULL, 'e'),
       (?, ?, NULL, 'Kelvin.md', 'Kelvin.md', 'e'), (?, ?, NULL, ?, NULL, 'e'),
       (?, ?, ?, 'a.md', 'a.md', 'e'), (?, ?, ?, 'b.md', 'b.md', 'e')`,
    [
      docs.resumeNfc,
      BRAIN,
      `${RESUME.nfc}.md`,
      `${RESUME.nfc}.md`,
      docs.resumeNfd,
      BRAIN,
      `${RESUME.nfd}.md`,
      docs.kelvin,
      BRAIN,
      docs.kelvinSign,
      BRAIN,
      String.fromCodePoint(0x212a).concat('elvin.md'),
      docs.cafeA,
      BRAIN,
      folders.cafeNfc,
      docs.cafeB,
      BRAIN,
      folders.cafeNfd,
    ],
  );
  await db.query(
    `INSERT INTO assets (asset_id, brain_id, parent_folder_id, name, name_fold, ext, sha256, byte_length, content_type, uploaded_by)
     VALUES ('asset-photo', ?, ?, 'Photo.png', 'photo.png', 'png', ?, 3, 'image/png', 'principal')`,
    [BRAIN, folders.cafeNfc, 'a'.repeat(64)],
  );
  return { db, folders, docs };
}

test('the database refuses a fresh normalization twin of a folded name', async () => {
  const { db } = await brainWithCollisions();
  const twin = db.query(
    `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch)
     VALUES ('doc-twin', $1, NULL, $2, $3, 'epoch-twin')`,
    [BRAIN, `${RESUME.mixed}.md`, `${RESUME.nfc}.md`],
  );
  await expect(twin).rejects.toSatisfy((err: unknown) =>
    isUniqueViolationOn(err, DOCS_SIBLING_FOLD_UNIQUE_INDEX),
  );
});

test('the registry keeps colliding names reachable by exact spelling', async () => {
  const { db, folders, docs } = await brainWithCollisions();
  const registry = await createSqliteDocRegistry({ db, brainId: BRAIN });

  expect(registry.list()).toHaveLength(6);
  expect(registry.idForPath(storedDocumentPath(`${RESUME.nfc}.md`))).toBe(docs.resumeNfc);
  expect(registry.idForPath(storedDocumentPath(`${RESUME.nfd}.md`))).toBe(docs.resumeNfd);
  expect(registry.idForPath(storedDocumentPath(`${CAFE.nfc}/a.md`))).toBe(docs.cafeA);
  expect(registry.idForPath(storedDocumentPath(`${CAFE.nfd}/b.md`))).toBe(docs.cafeB);
  expect(registry.foldCollisions().map((collision) => collision.ids)).toEqual(
    expect.arrayContaining([
      [folders.cafeNfc, folders.cafeNfd],
      [docs.resumeNfc, docs.resumeNfd],
      [docs.kelvin, docs.kelvinSign],
    ]),
  );
  expect(await registry.create(storedDocumentPath(`${RESUME.mixed}.md`))).toEqual({
    ok: false,
    reason: 'case-clash',
    clashesWith: expect.toBeOneOf([`${RESUME.nfc}.md`, `${RESUME.nfd}.md`]),
  });
  expect(await registry.create(storedDocumentPath(`${CAFE.nfd}/c.md`))).toMatchObject({
    ok: true,
    path: `${CAFE.nfd}/c.md`,
  });
  expect(registry.resolveAssetPath(`${CAFE.nfd}/photo.png`)).toBeUndefined();
  expect(registry.resolveAssetPath(`${CAFE.nfc}/photo.png`)?.assetId).toBe('asset-photo');
});
