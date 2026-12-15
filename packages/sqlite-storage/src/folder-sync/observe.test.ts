import { afterEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type BrainDb, openNodeSqliteDb } from '../db/open.ts';
import { observeFolderSyncPath } from './observe.ts';

const BRAIN = '12345678-1234-4234-8234-123456789012';
const NFC = 'résumé'.normalize('NFC');
const NFD = 'résumé'.normalize('NFD');
const opened: BrainDb[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

interface Row {
  readonly id: string;
  readonly name: string;
  readonly fold: string | null;
  readonly extension?: '.mdx' | '.MD' | '.Mdx';
  readonly folder?: string;
}

async function brainWith(
  docs: readonly Row[],
  folders: readonly Omit<Row, 'extension'>[] = [],
): Promise<BrainDb> {
  const db = openNodeSqliteDb(':memory:');
  opened.push(db);
  await applyLocalBrainMigrations(db);
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [BRAIN, 'Project']);
  for (const folder of folders)
    await db.query(
      `INSERT INTO folders (folder_id, brain_id, parent_folder_id, name, name_fold)
       VALUES (?, ?, ?, ?, ?)`,
      [folder.id, BRAIN, folder.folder ?? null, folder.name, folder.fold],
    );
  for (const doc of docs) {
    const suffix = doc.extension ?? '.md';
    await db.query(
      `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch)
       VALUES (?, ?, ?, ?, ?, 'epoch')`,
      [
        doc.id,
        BRAIN,
        doc.folder ?? null,
        `${doc.name}${suffix}`,
        doc.fold === null ? null : `${doc.fold}${suffix}`,
      ],
    );
  }
  return db;
}

async function observedAt(db: BrainDb, path: string) {
  const { occupant, contested } = await db.transaction((transaction) =>
    observeFolderSyncPath(transaction, BRAIN, path),
  );
  return { occupant, contested };
}

test.each([
  ['decomposed', NFD, NFC],
  ['composed', NFC, NFD],
])(
  'a path names the page spelled exactly that way, and is contested, when the %s legacy twin owns its fold',
  async (_owner, owner, twin) => {
    const db = await brainWith([
      { id: 'doc-owner', name: owner, fold: NFC },
      { id: 'doc-twin', name: twin, fold: null },
      { id: 'doc-plain', name: 'plain', fold: 'plain' },
    ]);

    expect(await observedAt(db, `${NFC}.md`)).toEqual({
      occupant: { kind: 'document', itemId: owner === NFC ? 'doc-owner' : 'doc-twin' },
      contested: true,
    });
    expect(await observedAt(db, 'plain.md')).toEqual({
      occupant: { kind: 'document', itemId: 'doc-plain' },
      contested: undefined,
    });
  },
);

test.each([
  ['holds', NFC],
  ['does not hold', null],
])(
  'a path names the page stored under its other Unicode spelling when no page has its exact spelling and that page %s the fold',
  async (_holds, fold) => {
    const db = await brainWith([{ id: 'doc-nfd', name: NFD, fold }]);

    expect(await observedAt(db, `${NFC}.md`)).toEqual({
      occupant: { kind: 'document', itemId: 'doc-nfd' },
      contested: undefined,
    });
  },
);

test('a page path is not taken by a legacy twin with another page extension, and neither path is contested', async () => {
  const db = await brainWith([
    { id: 'doc-nfd-md', name: NFD, fold: NFC },
    { id: 'doc-nfc-mdx', name: NFC, fold: null, extension: '.mdx' },
  ]);

  expect(await observedAt(db, `${NFC}.md`)).toEqual({
    occupant: { kind: 'document', itemId: 'doc-nfd-md' },
    contested: undefined,
  });
  expect(await observedAt(db, `${NFC}.mdx`)).toEqual({
    occupant: { kind: 'document', itemId: 'doc-nfc-mdx' },
    contested: undefined,
  });
});

test.each([
  ['decomposed', NFD, NFC],
  ['composed', NFC, NFD],
])(
  'a path through twin parent folders is contested when the %s twin owns their fold',
  async (_owner, owner, twin) => {
    const db = await brainWith(
      [
        { id: 'in-owner', name: 'notes', fold: 'notes', folder: 'folder-owner' },
        { id: 'in-twin', name: 'notes', fold: 'notes', folder: 'folder-twin' },
        { id: 'in-plain', name: 'notes', fold: 'notes', folder: 'folder-plain' },
      ],
      [
        { id: 'folder-owner', name: owner, fold: NFC },
        { id: 'folder-twin', name: twin, fold: null },
        { id: 'folder-plain', name: 'plain', fold: 'plain' },
      ],
    );

    expect(await observedAt(db, `${NFC}/notes.md`)).toEqual({
      occupant: { kind: 'document', itemId: owner === NFC ? 'in-owner' : 'in-twin' },
      contested: true,
    });
    expect((await observedAt(db, `${NFC}/absent.md`)).contested).toBe(true);
    expect(await observedAt(db, 'plain/notes.md')).toEqual({
      occupant: { kind: 'document', itemId: 'in-plain' },
      contested: undefined,
    });
  },
);

test.each([
  ['decomposed', NFD, NFC],
  ['composed', NFC, NFD],
])(
  'a path below twin parent folders is contested when its deeper folder exists only under the twin not spelled that way, and the %s twin owns their fold',
  async (_owner, owner, twin) => {
    const db = await brainWith(
      [{ id: 'deep', name: 'notes', fold: 'notes', folder: 'sub-nfd' }],
      [
        { id: 'folder-owner', name: owner, fold: NFC },
        { id: 'folder-twin', name: twin, fold: null },
        {
          id: 'sub-nfd',
          name: 'sub',
          fold: 'sub',
          folder: owner === NFD ? 'folder-owner' : 'folder-twin',
        },
      ],
    );

    expect(await observedAt(db, `${NFC}/sub/notes.md`)).toEqual({
      occupant: null,
      contested: true,
    });
  },
);

test.each([
  ['holds', NFC],
  ['does not hold', null],
])(
  'a path names the page in a folder stored under its other Unicode spelling when no folder has its exact spelling and that folder %s the fold',
  async (_holds, fold) => {
    const db = await brainWith(
      [{ id: 'in-nfd', name: 'notes', fold: 'notes', folder: 'folder-nfd' }],
      [{ id: 'folder-nfd', name: NFD, fold }],
    );

    expect(await observedAt(db, `${NFC}/notes.md`)).toEqual({
      occupant: { kind: 'document', itemId: 'in-nfd' },
      contested: undefined,
    });
  },
);

test.each([
  ['.MD', 'scripts/Guide.MD'],
  ['.Mdx', 'scripts/Guide.Mdx'],
] as const)(
  'a path names the page stored with its extension spelled %s, and so does the same stem under another spelling of a page extension',
  async (extension, path) => {
    const db = await brainWith(
      [{ id: 'doc-guide', name: 'Guide', fold: 'Guide', extension, folder: 'folder-scripts' }],
      [{ id: 'folder-scripts', name: 'scripts', fold: 'scripts' }],
    );

    expect(await observedAt(db, path)).toEqual({
      occupant: { kind: 'document', itemId: 'doc-guide' },
      contested: undefined,
    });
    expect(await observedAt(db, 'scripts/Guide.md')).toEqual({
      occupant: { kind: 'document', itemId: 'doc-guide' },
      contested: undefined,
    });
  },
);
