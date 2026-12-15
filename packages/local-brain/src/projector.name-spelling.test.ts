import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CustodyStore } from '@inkeep/openknowledge-daemon';
import { type DocId, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { UpdateAppender } from '@inkeep/openknowledge-sqlite-storage/persistence/append';
import { createSqliteDocRegistry } from '@inkeep/openknowledge-sqlite-storage/registry/registry';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { isPublicationArtifactOf } from '../../daemon/src/publication-artifact.test-helper.ts';
import { LocalProjector, type ProjectionPass } from './projector.ts';

const touched = vi.hoisted(() => [] as string[]);

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(
    Object.entries(server).map(([name, value]) => [
      name,
      name.startsWith('traced') && typeof value === 'function'
        ? (...args: unknown[]) => {
            for (const arg of args) if (typeof arg === 'string') touched.push(arg);
            return Reflect.apply(value, server, args);
          }
        : value,
    ]),
  );
});

const attribution = { actor: 'tester', session: 'name-spelling-test', summary: undefined };
const SHARP = { occupant: 'strasse', spelling: 'Straße' } as const;
const LONG = { occupant: 'notes', spelling: 'noteſ' } as const;
const TEXTS = {
  'the same': { other: 'the other page\n', page: 'the other page\n' },
  different: { other: 'the other page\n', page: 'this page\n' },
  empty: { other: '', page: '' },
} as const;

let root: string;
let db: NodeProjectDb;
let projector: LocalProjector;
let folderC: string;
const brain = randomUUID();
const binding = randomUUID();
const generation = randomUUID();
const editors = new Map<
  string,
  { readonly epoch: string; readonly appender: UpdateAppender; readonly source: Y.Doc }
>();

beforeEach(async () => {
  touched.length = 0;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-projector-name-spelling-')));
  db = openNodeSqliteDb(':memory:');
  await applyLocalProjectMigrations(db);
  folderC = randomUUID();
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query(
      `INSERT INTO local_projection_bindings
      (binding_id, brain_id, generation, binding_epoch, state, root_path)
      VALUES (?, ?, ?, 1, 'active', ?)`,
      [binding, brain, generation, root],
    );
    tx.query(
      'INSERT INTO folders(folder_id, brain_id, parent_folder_id, name) VALUES (?, ?, NULL, ?)',
      [folderC, brain, 'c'],
    );
  });
  projector = new LocalProjector({ db, bindingId: binding, folder: root });
});

afterEach(() => {
  for (const { appender, source } of editors.values()) {
    appender.destroy();
    source.destroy();
  }
  editors.clear();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

async function storedPage(name: string, text: string): Promise<DocId> {
  const docId = parseDocId(randomUUID());
  const epoch = randomUUID();
  await db.query(
    'INSERT INTO docs(doc_id, brain_id, name, current_epoch, parent_folder_id) VALUES (?, ?, ?, ?, ?)',
    [docId, brain, `${name}.md`, epoch, folderC],
  );
  editors.set(docId, {
    epoch,
    appender: new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } }),
    source: new Y.Doc(),
  });
  if (text !== '') await append(docId, text);
  return docId;
}

async function append(docId: DocId, text: string): Promise<void> {
  const editor = editors.get(docId);
  if (editor === undefined) throw new Error(`No editor for ${docId}`);
  const before = Y.encodeStateVector(editor.source);
  const body = editor.source.getText('source');
  body.insert(body.length, text);
  await editor.appender.append(
    {
      epoch: editor.epoch,
      bytes: Y.encodeStateAsUpdate(editor.source, before),
      metadata: {
        actor: 'agent-exec',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: brain,
        doc: docId,
        timestamp: Date.now(),
        summary: 'Edit',
      },
    },
    'fail-fast',
  );
}

async function storeNamedBeforeTheRefusal(docId: string, name: string): Promise<void> {
  await db.query('UPDATE docs SET name = ? WHERE doc_id = ?', [`${name}.md`, docId]);
}

const registry = () => createSqliteDocRegistry({ db, brainId: brain });

async function renameThroughRegistry(from: DocumentPath, to: DocumentPath): Promise<void> {
  expect(await (await registry()).rename({ scope: 'doc', from, to, attribution })).toMatchObject({
    ok: true,
  });
}

async function renameThroughExec(from: DocumentPath, to: DocumentPath): Promise<void> {
  const store = await registry();
  expect(
    await store.runExecCommit(
      async (plan) => {
        if (!plan.ok) return plan.reason;
        await db.transaction((conn) => plan.sql(conn as never));
        plan.settle();
        return 'renamed';
      },
      {
        deletedDocs: [],
        deletedFolders: [],
        renamedDocs: [{ from, to }],
        createdFolders: [],
        createdDocs: [],
        createdAssets: [],
        attribution,
      },
    ),
  ).toBe('renamed');
}

const renames = { registry: renameThroughRegistry, exec: renameThroughExec };

function filesInC(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(join(root, 'c'))
      .sort()
      .map((name) => [name, readFileSync(join(root, 'c', name), 'utf8')]),
  );
}

function touchedAt(...names: readonly string[]): string[] {
  const targets = names.map((name) => join(root, 'c', name));
  return touched.filter((path) =>
    targets.some((target) => path.startsWith(target) || isPublicationArtifactOf(path, target)),
  );
}

async function passAfterRestart(): Promise<ProjectionPass> {
  projector = new LocalProjector({ db, bindingId: binding, folder: root });
  await projector.recoverOwnedPublications();
  return projector.drain();
}

function diskFolds(spelling: string, occupant: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'ok-projector-name-fold-'));
  try {
    writeFileSync(join(dir, `${spelling}.md`), '');
    return existsSync(join(dir, `${occupant}.md`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const pending = async () =>
  (await LocalProjectionJournal.pending(db, binding)).map((ticket) => ticket.relPath);

const heldAt = (spelling: string, occupant: string) => [
  {
    relPath: `c/${spelling}.md`,
    clashesWith: `c/${occupant}.md`,
    hazard: 'name-clash',
    kind: 'document',
  },
];

test.each([
  { via: 'registry', ...SHARP, text: 'the same' },
  { via: 'registry', ...SHARP, text: 'different' },
  { via: 'registry', ...SHARP, text: 'empty' },
  { via: 'registry', ...LONG, text: 'the same' },
  { via: 'exec', ...SHARP, text: 'the same' },
  { via: 'exec', ...LONG, text: 'different' },
] as const)(
  'a page held as $spelling beside $occupant and renamed back through the $via path leaves the file of $occupant alone and lands at its own name when the texts are $text',
  async ({ via, occupant, spelling, text }) => {
    const texts = TEXTS[text];
    await storedPage(occupant, texts.other);
    const page = await storedPage('x', texts.page);
    expect((await projector.drain()).conflicts).toEqual([]);
    await storeNamedBeforeTheRefusal(page, spelling);
    expect((await projector.drain()).heldNames).toEqual(heldAt(spelling, occupant));
    touched.length = 0;
    await renames[via](storedDocumentPath(`c/${spelling}.md`), storedDocumentPath('c/x.md'));

    const next = await projector.drain();
    const later = await projector.drain();
    const restarted = await passAfterRestart();

    expect({
      next: { conflicts: next.conflicts, heldNames: next.heldNames },
      later: { conflicts: later.conflicts, settled: later.settled },
      restarted: { conflicts: restarted.conflicts, settled: restarted.settled },
      pending: await pending(),
      files: filesInC(),
      touchedAtTheOtherName: touchedAt(`${occupant}.md`, `${spelling}.md`),
    }).toEqual({
      next: { conflicts: [], heldNames: undefined },
      later: { conflicts: [], settled: 0 },
      restarted: { conflicts: [], settled: 0 },
      pending: [],
      files: { [`${occupant}.md`]: texts.other, 'x.md': texts.page },
      touchedAtTheOtherName: [],
    });
  },
);

test.each([{ text: 'the same' }, { text: 'different' }, { text: 'empty' }] as const)(
  'a page stored as Straße beside strasse and renamed away before it is written leaves strasse.md alone and lands at its new name when the texts are $text',
  async ({ text }) => {
    const texts = TEXTS[text];
    await storedPage(SHARP.occupant, texts.other);
    expect((await projector.drain()).conflicts).toEqual([]);
    await storedPage(SHARP.spelling, texts.page);
    expect((await projector.drain()).heldNames).toEqual(heldAt(SHARP.spelling, SHARP.occupant));
    touched.length = 0;
    await renameThroughRegistry(
      storedDocumentPath(`c/${SHARP.spelling}.md`),
      storedDocumentPath('c/x.md'),
    );

    const next = await projector.drain();
    const restarted = await passAfterRestart();

    expect({
      next: { conflicts: next.conflicts, heldNames: next.heldNames },
      restarted: { conflicts: restarted.conflicts, settled: restarted.settled },
      pending: await pending(),
      files: filesInC(),
      touchedAtTheOtherName: touchedAt(`${SHARP.occupant}.md`, `${SHARP.spelling}.md`),
    }).toEqual({
      next: { conflicts: [], heldNames: undefined },
      restarted: { conflicts: [], settled: 0 },
      pending: [],
      files: { [`${SHARP.occupant}.md`]: texts.other, 'x.md': texts.page },
      touchedAtTheOtherName: [],
    });
  },
);

test.each([{ text: 'the same' }, { text: 'different' }, { text: 'empty' }] as const)(
  'a page held as Straße beside strasse and then deleted removes only its own file when the texts are $text',
  async ({ text }) => {
    const texts = TEXTS[text];
    await storedPage(SHARP.occupant, texts.other);
    const page = await storedPage('x', texts.page);
    expect((await projector.drain()).conflicts).toEqual([]);
    await storeNamedBeforeTheRefusal(page, SHARP.spelling);
    expect((await projector.drain()).heldNames).toEqual(heldAt(SHARP.spelling, SHARP.occupant));
    touched.length = 0;
    expect(
      await (await registry()).delete({
        scope: 'doc',
        path: storedDocumentPath(`c/${SHARP.spelling}.md`),
        attribution,
      }),
    ).toMatchObject({ ok: true });

    const next = await projector.drain();
    const restarted = await passAfterRestart();

    expect({
      next: { conflicts: next.conflicts, heldNames: next.heldNames },
      restarted: { conflicts: restarted.conflicts, settled: restarted.settled },
      pending: await pending(),
      files: filesInC(),
      touchedAtTheOtherName: touchedAt(`${SHARP.occupant}.md`, `${SHARP.spelling}.md`),
    }).toEqual({
      next: { conflicts: [], heldNames: undefined },
      restarted: { conflicts: [], settled: 0 },
      pending: [],
      files: { [`${SHARP.occupant}.md`]: texts.other },
      touchedAtTheOtherName: [],
    });
  },
);

test.each([{ text: 'the same' }, { text: 'different' }] as const)(
  'a page held as Straße beside strasse, edited while held and renamed back, lands at its own name with its latest text and leaves strasse.md alone, when the texts are $text',
  async ({ text }) => {
    const texts = TEXTS[text];
    await storedPage(SHARP.occupant, texts.other);
    const page = await storedPage('x', texts.page);
    expect((await projector.drain()).conflicts).toEqual([]);
    await storeNamedBeforeTheRefusal(page, SHARP.spelling);
    expect((await projector.drain()).heldNames).toEqual(heldAt(SHARP.spelling, SHARP.occupant));
    await append(page, 'edited while held\n');
    await renameThroughRegistry(
      storedDocumentPath(`c/${SHARP.spelling}.md`),
      storedDocumentPath('c/x.md'),
    );

    const passes = [await projector.drain(), await projector.drain(), await passAfterRestart()];

    expect({
      conflicts: passes.flatMap((pass) => pass.conflicts),
      held: passes.map((pass) => pass.heldNames),
      pending: await pending(),
      files: filesInC(),
    }).toEqual({
      conflicts: [],
      held: [undefined, undefined, undefined],
      pending: [],
      files: {
        [`${SHARP.occupant}.md`]: texts.other,
        'x.md': `${texts.page}edited while held\n`,
      },
    });
  },
);

test.each([
  { stored: 'renamed onto it', text: 'the same' },
  { stored: 'renamed onto it', text: 'empty' },
  { stored: 'created at it', text: 'the same' },
] as const)(
  'a page $stored as Straße beside strasse stays held through passes and a restart, and both files keep their bytes, when the texts are $text',
  async ({ stored, text }) => {
    const texts = TEXTS[text];
    await storedPage(SHARP.occupant, texts.other);
    if (stored === 'renamed onto it') {
      const page = await storedPage('x', texts.page);
      expect((await projector.drain()).conflicts).toEqual([]);
      await storeNamedBeforeTheRefusal(page, SHARP.spelling);
    } else {
      expect((await projector.drain()).conflicts).toEqual([]);
      await storedPage(SHARP.spelling, texts.page);
    }
    const files = filesInC();

    const passes = [await projector.drain(), await projector.drain(), await passAfterRestart()];

    expect({
      held: passes.map((pass) => pass.heldNames),
      conflicts: passes.flatMap((pass) => pass.conflicts),
      pending: await pending(),
      files: filesInC(),
    }).toEqual({
      held: passes.map(() => heldAt(SHARP.spelling, SHARP.occupant)),
      conflicts: [],
      pending: [`c/${SHARP.spelling}.md`],
      files,
    });
    expect(files[`${SHARP.occupant}.md`]).toBe(texts.other);
  },
);

test.each([
  { change: 'deleted', text: 'the same' },
  { change: 'deleted', text: 'different' },
  { change: 'renamed away', text: 'the same' },
  { change: 'renamed away', text: 'different' },
] as const)(
  'a page published as Straße and $change while strasse waits on its name takes only its own file and lets strasse land, when the texts are $text',
  async ({ change, text }) => {
    const texts = TEXTS[text];
    await storedPage(SHARP.spelling, texts.page);
    expect((await projector.drain()).conflicts).toEqual([]);
    await storedPage(SHARP.occupant, texts.other);
    expect((await projector.drain()).heldNames).toEqual(heldAt(SHARP.occupant, SHARP.spelling));
    if (change === 'deleted')
      expect(
        await (await registry()).delete({
          scope: 'doc',
          path: storedDocumentPath(`c/${SHARP.spelling}.md`),
          attribution,
        }),
      ).toMatchObject({ ok: true });
    else
      await renameThroughRegistry(
        storedDocumentPath(`c/${SHARP.spelling}.md`),
        storedDocumentPath('c/y.md'),
      );

    const passes = [await projector.drain(), await projector.drain(), await passAfterRestart()];

    expect({
      conflicts: passes.flatMap((pass) => pass.conflicts),
      held: passes.map((pass) => pass.heldNames),
      pending: await pending(),
      files: filesInC(),
    }).toEqual({
      conflicts: [],
      held: [
        diskFolds(SHARP.spelling, SHARP.occupant)
          ? heldAt(SHARP.occupant, SHARP.spelling)
          : undefined,
        undefined,
        undefined,
      ],
      pending: [],
      files: {
        [`${SHARP.occupant}.md`]: texts.other,
        ...(change === 'renamed away' ? { 'y.md': texts.page } : {}),
      },
    });
  },
);

test.each([{ text: 'the same' }, { text: 'different' }] as const)(
  'a save of strasse waiting beside a published Straße is retired, not held, once strasse is renamed away while Straße is deleted, when the texts are $text',
  async ({ text }) => {
    const texts = TEXTS[text];
    await storedPage(SHARP.spelling, texts.page);
    expect((await projector.drain()).conflicts).toEqual([]);
    await storedPage(SHARP.occupant, texts.other);
    expect((await projector.drain()).heldNames).toEqual(heldAt(SHARP.occupant, SHARP.spelling));
    expect(
      await (await registry()).delete({
        scope: 'doc',
        path: storedDocumentPath(`c/${SHARP.spelling}.md`),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    await renameThroughRegistry(
      storedDocumentPath(`c/${SHARP.occupant}.md`),
      storedDocumentPath('c/z.md'),
    );

    const passes = [await projector.drain(), await passAfterRestart()];

    expect({
      conflicts: passes.flatMap((pass) => pass.conflicts),
      held: passes.map((pass) => pass.heldNames),
      pending: await pending(),
      files: filesInC(),
    }).toEqual({
      conflicts: [],
      held: [undefined, undefined],
      pending: [],
      files: { 'z.md': texts.other },
    });
  },
);

test('the write recorder these rows read sees a publication the test knows happened', async () => {
  await storedPage('x', 'a page\n');
  touched.length = 0;

  expect((await projector.drain()).conflicts).toEqual([]);

  expect(filesInC()).toEqual({ 'x.md': 'a page\n' });
  expect(touchedAt('x.md')).not.toEqual([]);
  expect(touched.some((path) => isPublicationArtifactOf(path, join(root, 'c', 'x.md')))).toBe(true);
});

test.runIf(diskFolds(SHARP.spelling, SHARP.occupant) && diskFolds(LONG.spelling, LONG.occupant))(
  'on a disk that folds Straße onto strasse and noteſ onto notes, the native real path the guard in these rows reads names the file on disk',
  () => {
    for (const { occupant, spelling } of [SHARP, LONG]) {
      writeFileSync(join(root, `${occupant}.md`), '');
      expect(realpathSync.native(join(root, `${spelling}.md`))).toBe(join(root, `${occupant}.md`));
    }
  },
);

const custodyKey = (docId: DocId) => ({ workspaceId: `${binding}:${generation}:1`, docId });

async function mappedPath(docId: DocId): Promise<string | undefined> {
  const rows = await db.query<{ rel_path: string }>(
    'SELECT rel_path FROM doc_mapping WHERE doc_id = ?',
    [docId],
  );
  return rows.rows[0]?.rel_path;
}

async function mapOntoTheOthersFile(page: DocId, text: string): Promise<void> {
  const { spelling, occupant } = SHARP;
  await storeNamedBeforeTheRefusal(page, spelling);
  await db.query('UPDATE doc_mapping SET rel_path = ?, rel_path_fold = ? WHERE doc_id = ?', [
    `c/${spelling}.md`,
    `c/${spelling}.md`.normalize('NFC'),
    page,
  ]);
  rmSync(join(root, 'c', 'x.md'));
  if (!diskFolds(spelling, occupant)) writeFileSync(join(root, 'c', `${spelling}.md`), text);
}

const STATE_TEXT = 'the same text\n';

test.each([
  { change: 'deleted' },
  { change: 'renamed away and deleted' },
  { change: 'renamed away' },
] as const)(
  'a page left mapped as Straße onto the file of strasse by a stopped pass leaves that file and its page in place when it is $change, and removes only a file of its own',
  async ({ change }) => {
    const other = await storedPage(SHARP.occupant, STATE_TEXT);
    const page = await storedPage('x', STATE_TEXT);
    expect((await projector.drain()).conflicts).toEqual([]);
    await mapOntoTheOthersFile(page, STATE_TEXT);
    expect(existsSync(join(root, 'c', `${SHARP.spelling}.md`))).toBe(true);
    if (change !== 'deleted')
      await renameThroughRegistry(
        storedDocumentPath(`c/${SHARP.spelling}.md`),
        storedDocumentPath('c/y.md'),
      );
    if (change !== 'renamed away')
      expect(
        await (await registry()).delete({
          scope: 'doc',
          path: storedDocumentPath(change === 'deleted' ? `c/${SHARP.spelling}.md` : 'c/y.md'),
          attribution,
        }),
      ).toMatchObject({ ok: true });

    const passes = [await projector.drain(), await projector.drain(), await passAfterRestart()];

    expect({
      conflicts: passes.flatMap((pass) => pass.conflicts),
      pending: await pending(),
      files: filesInC(),
      otherMappedAt: await mappedPath(other),
    }).toEqual({
      conflicts: [],
      pending: [],
      files: {
        [`${SHARP.occupant}.md`]: STATE_TEXT,
        ...(change === 'renamed away' ? { 'y.md': STATE_TEXT } : {}),
      },
      otherMappedAt: `c/${SHARP.occupant}.md`,
    });
  },
);

test('a stopped publication left for Straße on the file of strasse is retired at a restart without removing that file, and removes only a file of its own', async () => {
  const other = await storedPage(SHARP.occupant, STATE_TEXT);
  const page = await storedPage('x', STATE_TEXT);
  expect((await projector.drain()).conflicts).toEqual([]);
  if (!diskFolds(SHARP.spelling, SHARP.occupant))
    writeFileSync(join(root, 'c', `${SHARP.spelling}.md`), STATE_TEXT);
  const seq = await db.query<{ seq: number }>('SELECT seq FROM doc_mapping WHERE doc_id = ?', [
    page,
  ]);
  const mapped = seq.rows[0]?.seq;
  if (mapped === undefined) throw new Error('the page has no mapping');
  const published = lstatSync(join(root, 'c', `${SHARP.spelling}.md`), { bigint: true });
  await db.transaction((tx) =>
    CustodyStore.fromTransaction(tx).writePublication(custodyKey(page), {
      version: 2,
      id: randomUUID(),
      seq: mapped - 1,
      relPath: `c/${SHARP.spelling}.md`,
      accountedBytes: null,
      incomingBytes: Buffer.from(STATE_TEXT),
      displacedBytes: null,
      localBytes: null,
      stagedIdentity: `${published.dev}:${published.ino}`,
      publicationSucceeded: true,
      acknowledgedDestination: null,
      displacedIdentity: null,
      sourceRemoval: null,
      phase: 'published',
      holdReason: null,
    }),
  );

  const restarted = await passAfterRestart();

  expect({
    conflicts: restarted.conflicts,
    files: filesInC(),
    otherMappedAt: await mappedPath(other),
    pageMappedAt: await mappedPath(page),
  }).toEqual({
    conflicts: [],
    files: { [`${SHARP.occupant}.md`]: STATE_TEXT, 'x.md': STATE_TEXT },
    otherMappedAt: `c/${SHARP.occupant}.md`,
    pageMappedAt: 'c/x.md',
  });
});
