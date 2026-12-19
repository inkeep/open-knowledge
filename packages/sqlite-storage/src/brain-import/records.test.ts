import { createHash, randomUUID } from 'node:crypto';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CATALOG_EVENT_OPERATIONS,
  IMPORT_RECORD_KINDS,
  IMPORT_RECORD_SCHEMAS,
  IMPORT_WRITER_FIELD_MAX_LENGTH,
} from '@inkeep/openknowledge-core/public-api/import-records';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { SYMLINK_TARGET_KINDS } from '@inkeep/openknowledge-core/schemas/api';
import { getTableColumns } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, assert, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { createBrainStorageProviders } from '../brain-storage.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import * as schema from '../db/schema.ts';
import { attributionColumnsOf } from '../db/writer-attribution.test-helper.ts';
import {
  UNATTRIBUTED,
  WRITER_ATTRIBUTION_FIELDS,
  writerAttributionRow,
} from '../db/writer-attribution.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { applyBrainImportBatch } from './apply.ts';
import { computeExpectedImportReceipt } from './expected-receipt.ts';
import { buildBrainImportManifest } from './export.ts';
import {
  BRAIN_IMPORT_TABLES,
  type BrainImportBatch,
  type BrainImportRow,
  type BrainImportTable,
} from './format.ts';
import { computeBrainImportReceipt } from './receipt.ts';
import {
  bytesValue,
  CATALOG_EVENT_OPERATION_OF_STORED,
  IMPORT_RECORD_STORAGE,
  ImportBatchCodec,
  ImportManifestCodec,
  LINK_TARGET_KIND_OF_STORED,
  timeValue,
} from './records.ts';

const WRITER_FIELDS: readonly string[] = WRITER_ATTRIBUTION_FIELDS;
const OWNER_LOCAL = 'local-11111111-1111-4111-8111-111111111111';
const OTHER_LOCAL = 'local-22222222-2222-4222-8222-222222222222';
const OWNER_SUBJECT = 'CloudOwner000000000000000000AbCd';

const TABLES: Readonly<Record<BrainImportTable, SQLiteTable>> = {
  principals: schema.principals,
  folders: schema.folders,
  directory_revisions: schema.directoryRevisions,
  docs: schema.docs,
  symlinks: schema.symlinks,
  catalog_events: schema.catalogEvents,
  doc_updates: schema.docUpdates,
  doc_update_chunks: schema.docUpdateChunks,
  comment_threads: schema.commentThreads,
  comment_messages: schema.commentMessages,
  skill_imports: schema.skillImports,
  skill_baselines: schema.skillBaselines,
  skill_baseline_chunks: schema.skillBaselineChunks,
};

function sqlColumns(table: BrainImportTable) {
  return new Map(
    Object.values(getTableColumns(TABLES[table])).map((column) => [column.name, column]),
  );
}

const opened: NodeBrainDb[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

function textUpdate(doc: Y.Doc, text: string): Uint8Array {
  const before = Y.encodeStateVector(doc);
  doc.getText('source').insert(doc.getText('source').length, text);
  return Y.encodeStateAsUpdate(doc, before);
}

async function exportedFixtureBrain() {
  const db = openNodeSqliteDb(':memory:');
  opened.push(db);
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  const lease = await storage.lease.acquire();
  try {
    const attribution = { actor: 'agent-import', session: 'import-source', summary: undefined };
    const notes = await storage.docRegistry.create(storedDocumentPath('notes.md'), attribution);
    const install = await storage.docRegistry.create(
      storedDocumentPath('guides/setup/install.mdx'),
      attribution,
    );
    if (!notes.ok || !install.ok) throw new Error('fixture create failed');
    const link = await storage.docRegistry.createSymlink({
      path: 'guides/start.md',
      target: 'setup/install.mdx',
      attribution,
    });
    if (!link.ok) throw new Error('fixture link failed');
    const notesDoc = new Y.Doc();
    const largeDoc = new Y.Doc();
    largeDoc.getText('source').insert(0, '# Install\n');
    largeDoc.getMap('metadata').set('payload', 'y'.repeat(700 * 1024));
    for (const [docId, path, seq, bytes, principal, connectionType] of [
      [notes.id, notes.path, 1, textUpdate(notesDoc, '# Notes\n'), OWNER_LOCAL, 'desktop'],
      [
        notes.id,
        notes.path,
        2,
        textUpdate(notesDoc, 'Agent line.\n'),
        OWNER_LOCAL,
        'desktop_acp_mcp',
      ],
      [install.id, install.path, 1, Y.encodeStateAsUpdate(largeDoc), OTHER_LOCAL, 'desktop'],
    ] as const) {
      const epoch = storage.docRegistry.currentEpochForPath(path);
      if (epoch === undefined) throw new Error(`fixture epoch of ${path} missing`);
      await storage.transactCanonical((tx) =>
        insertUpdateFixture(tx, {
          docId,
          epoch,
          seq,
          bytes,
          principal,
          session: `s-${seq}`,
          brainId,
          actorTimestamp: 1_796_117_400_000 + seq,
          summary: seq === 2 ? 'second edit' : null,
          attribution: {
            principalId: principal,
            actorClientId: null,
            actorConnectionType: connectionType,
            actorSessionId: null,
            actorSessionName: null,
          },
        }),
      );
    }
    notesDoc.destroy();
    largeDoc.destroy();
    const baseline = await storage.historyStore.recordArtifactVersion({
      subjectKey: 'skill-baseline:.agents/skills/pdf',
      path: '.agents/skills/pdf',
      createdBy: OWNER_LOCAL,
      files: [
        { path: 'SKILL.md', bytes: new TextEncoder().encode('---\nname: pdf\n---\n# PDF\n') },
        { path: 'assets/logo.bin', bytes: new Uint8Array(600 * 1024).map((_, i) => i % 251) },
      ],
    });
    if (!baseline.ok) throw new Error('fixture baseline failed');
    await storage.skillImports.change(
      () => ({
        pdf: {
          source: 'acme/skills',
          skill: 'pdf',
          contentHash: 'c'.repeat(64),
          importedAt: '2026-11-01T00:00:00.000Z',
          importedBy: OWNER_LOCAL,
          baselineRef: baseline.version,
        },
      }),
      undefined,
    );
    await storage.collaborationPersistence.drain?.(5000);
  } finally {
    await lease.release();
  }
  await db.query(
    "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, 'Me', 'me@example.com', 'git-config'), (?, 'Teammate', NULL, 'git-config')",
    [OWNER_LOCAL, OTHER_LOCAL],
  );
  await db.query(
    `INSERT INTO symlinks (symlink_id, brain_id, parent_folder_id, name, name_fold, target, target_kind)
     VALUES (?, ?, NULL, 'logo.png', 'logo.png', 'assets/logo.png', 'file')`,
    [generateResourceId('symlink'), brainId],
  );
  const threadId = generateResourceId('commentThread');
  await db.query(
    `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at, updated_at)
     VALUES (?, (SELECT doc_id FROM docs WHERE name = 'notes.md'), '{"kind":"document"}', 'shared', ?, 'resolved', 10, 12)`,
    [threadId, OTHER_LOCAL],
  );
  await db.query(
    `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at, updated_at)
     VALUES (?, ?, ?, 'Looks good', 11, NULL)`,
    [generateResourceId('commentMessage'), threadId, OTHER_LOCAL],
  );
  return buildBrainImportManifest(db, { ownerLocalIds: [OWNER_LOCAL], batchBytes: 256 * 1024 });
}

function withoutColumnsOutsideTheRecord(batch: BrainImportBatch): BrainImportRow[] {
  const kept = new Set(
    IMPORT_RECORD_STORAGE[
      IMPORT_RECORD_KINDS.find((kind) => IMPORT_RECORD_STORAGE[kind].table === batch.table) ??
        'principal'
    ].columns
      .filter(({ role }) => role.role === 'field')
      .map(({ column }) => column),
  );
  return batch.rows.map((row) =>
    Object.fromEntries(Object.entries(row).filter(([column]) => kept.has(column))),
  );
}

interface Unencodable {
  readonly label: string;
  readonly table: BrainImportTable;
  readonly change: BrainImportRow;
  readonly issue: object;
}

const UNENCODABLE: readonly Unencodable[] = [
  {
    label: 'a deleted folder',
    table: 'folders',
    change: { deleted_at: 5 },
    issue: { path: ['records', 0], message: expect.stringContaining('deleted_at') },
  },
  {
    label: 'a creation time after the year 9999',
    table: 'docs',
    change: { created_at: Date.parse('9999-12-31T23:59:59.999Z') + 1 },
    issue: { path: ['records', 0, 'createdAt'], message: expect.stringContaining('9999') },
  },
  {
    label: 'a link target kind the published list has no name for',
    table: 'symlinks',
    change: { target_kind: 'shortcut' },
    issue: { path: ['records', 0, 'targetKind'], message: expect.stringContaining('shortcut') },
  },
];

describe('the import record mapping', () => {
  test('gives every column of every import table one role, every record field one column, and every table one kind', () => {
    expect(IMPORT_RECORD_KINDS.map((kind) => IMPORT_RECORD_STORAGE[kind].table)).toEqual(
      BRAIN_IMPORT_TABLES,
    );
    for (const kind of IMPORT_RECORD_KINDS) {
      const storage = IMPORT_RECORD_STORAGE[kind];
      expect(storage.columns.map(({ column }) => column).sort(), kind).toEqual(
        [...sqlColumns(storage.table).keys()].sort(),
      );
      expect(
        storage.columns.flatMap(({ role }) => (role.role === 'field' ? [role.field] : [])).sort(),
        kind,
      ).toEqual(Object.keys(IMPORT_RECORD_SCHEMAS[kind].shape).sort());
    }
  });

  test('lets a field be null exactly when its column may be, and converts each value as its column stores it', () => {
    for (const kind of IMPORT_RECORD_KINDS) {
      const storage = IMPORT_RECORD_STORAGE[kind];
      const columns = sqlColumns(storage.table);
      const shape: Readonly<
        Record<string, { safeParse: (value: unknown) => { success: boolean } }>
      > = IMPORT_RECORD_SCHEMAS[kind].shape;
      for (const { column, role } of storage.columns) {
        if (role.role !== 'field') continue;
        const stored = columns.get(column);
        const where = `${kind}.${role.field}`;
        if (stored === undefined) throw new Error(`${where} has no column`);
        const rootSentinel = kind === 'directory_revision' && role.field === 'folderId';
        expect(shape[role.field]?.safeParse(null).success, where).toBe(
          rootSentinel || !stored.notNull,
        );
        expect(role.value === bytesValue, where).toBe(stored.dataType === 'buffer');
        expect(stored.dataType, where).not.toBe('boolean');
        expect(role.value === timeValue, where).toBe(role.field.endsWith('At'));
        if (stored.dataType === 'date') expect(role.value, where).toBe(timeValue);
        if (role.value === timeValue) expect(stored.getSQLType(), where).toBe('integer');
      }
    }
  });

  test.each([
    {
      field: 'symlink.targetKind',
      publishedOfStored: LINK_TARGET_KIND_OF_STORED,
      stored: schema.SYMLINK_TARGET_KINDS,
      published: SYMLINK_TARGET_KINDS,
    },
    {
      field: 'catalog_event.operation',
      publishedOfStored: CATALOG_EVENT_OPERATION_OF_STORED,
      stored: Object.keys(CATALOG_EVENT_OPERATION_OF_STORED),
      published: CATALOG_EVENT_OPERATIONS,
    },
  ])(
    'pairs each stored value of $field with exactly one published value',
    ({ publishedOfStored, stored, published }) => {
      expect(Object.keys(publishedOfStored).sort()).toEqual([...stored].sort());
      expect(Object.values(publishedOfStored).sort()).toEqual([...published].sort());
    },
  );
});

describe('the import record codecs', () => {
  test('carry an exported brain of every record kind through JSON and back to the same rows and the same receipt', async () => {
    const { manifest, batches } = await exportedFixtureBrain();
    expect([...new Set(batches.map((batch) => batch.table))].sort()).toEqual(
      [...BRAIN_IMPORT_TABLES].sort(),
    );

    const sentManifest: unknown = JSON.parse(JSON.stringify(ImportManifestCodec.encode(manifest)));
    expect(sentManifest).toMatchObject({ formatVersion: 4, counts: { document_update_chunk: 1 } });
    expect(
      ImportManifestCodec.safeParse({ ...(sentManifest as object), formatVersion: 2 }).success,
    ).toBe(false);
    const readManifest = ImportManifestCodec.parse(sentManifest);
    expect(readManifest).toEqual(manifest);

    const sent: unknown[] = batches.map((batch) =>
      JSON.parse(JSON.stringify(ImportBatchCodec.encode(batch))),
    );
    expect(sent.map((batch) => (batch as { kind: string }).kind)).toEqual(
      batches.map((batch) =>
        IMPORT_RECORD_KINDS.find((kind) => IMPORT_RECORD_STORAGE[kind].table === batch.table),
      ),
    );
    expect(
      sent
        .flatMap((batch) => {
          const { kind, records } = batch as { kind: string; records: { targetKind?: unknown }[] };
          return kind === 'symlink' ? records.map((record) => record.targetKind) : [];
        })
        .sort(),
    ).toEqual(['asset', 'document']);
    const read = sent.map((batch) => ImportBatchCodec.parse(batch));
    expect(read).toEqual(
      batches.map((batch) => ({ ...batch, rows: withoutColumnsOutsideTheRecord(batch) })),
    );

    const options = { ownerSubject: OWNER_SUBJECT, now: 1_796_117_500_000 };
    const [exported, received] = await Promise.all([
      computeExpectedImportReceipt(manifest, batches, options),
      computeExpectedImportReceipt(readManifest, read, options),
    ]);
    expect(received.counts).toMatchObject({
      folders: 2,
      docs: 2,
      symlinks: 2,
      threads: 1,
      messages: 1,
    });
    expect(received).toEqual(exported);
  }, 60_000);

  test('reads a time with a numeric offset as the instant its Z form names, and refuses a fourth fractional digit', async () => {
    const { batches } = await exportedFixtureBrain();
    const batch = batches.find((candidate) => candidate.table === 'folders');
    if (batch === undefined) throw new Error('fixture has no folders batch');
    const sent = JSON.parse(JSON.stringify(ImportBatchCodec.encode(batch))) as {
      records: Record<string, unknown>[];
    };
    const withCreatedAt = (createdAt: string) => ({
      ...sent,
      records: sent.records.map((record, index) =>
        index === 0 ? { ...record, createdAt } : record,
      ),
    });
    const storedCreatedAt = (createdAt: string) =>
      ImportBatchCodec.parse(withCreatedAt(createdAt)).rows[0]?.created_at;

    expect(storedCreatedAt('2026-12-01T09:30:00.250Z')).toBe(1_796_117_400_250);
    expect(storedCreatedAt('2026-12-01T09:30:00.250+00:00')).toBe(1_796_117_400_250);
    expect(storedCreatedAt('2026-12-01T04:30:00.250-05:00')).toBe(1_796_117_400_250);
    expect(storedCreatedAt('2026-12-01T09:30:00Z')).toBe(1_796_117_400_000);

    const refused = ImportBatchCodec.safeParse(withCreatedAt('2026-12-01T09:30:00.2501Z'));
    expect(refused.error?.issues).toEqual([
      expect.objectContaining({
        path: ['records', 0, 'createdAt'],
        message: expect.stringContaining('whole milliseconds'),
      }),
    ]);
  }, 60_000);

  test('accepts times at the two ends of the years 0000 through 9999 and refuses an offset time whose instant falls outside them', async () => {
    const { batches } = await exportedFixtureBrain();
    const batch = batches.find((candidate) => candidate.table === 'folders');
    if (batch === undefined) throw new Error('fixture has no folders batch');
    const sent = JSON.parse(JSON.stringify(ImportBatchCodec.encode(batch))) as {
      records: Record<string, unknown>[];
    };
    const withCreatedAt = (createdAt: string) => ({
      ...sent,
      records: sent.records.map((record, index) =>
        index === 0 ? { ...record, createdAt } : record,
      ),
    });

    expect(
      ImportBatchCodec.parse(withCreatedAt('0000-01-01T00:00:00.000Z')).rows[0]?.created_at,
    ).toBe(Date.parse('0000-01-01T00:00:00.000Z'));
    expect(
      ImportBatchCodec.parse(withCreatedAt('9999-12-31T23:59:59.999Z')).rows[0]?.created_at,
    ).toBe(Date.parse('9999-12-31T23:59:59.999Z'));

    for (const outside of ['9999-12-31T23:30:00-01:00', '0000-01-01T00:30:00+01:00']) {
      expect(ImportBatchCodec.safeParse(withCreatedAt(outside)).error?.issues).toEqual([
        expect.objectContaining({
          path: ['records', 0, 'createdAt'],
          message:
            'Invalid time: times fall from 0000-01-01T00:00:00.000Z through 9999-12-31T23:59:59.999Z',
        }),
      ]);
    }
  }, 60_000);

  test('omits execute permission from exported documents and stores both as non-executable', async () => {
    const source = openNodeSqliteDb(':memory:');
    opened.push(source);
    await applyLocalBrainMigrations(source);
    await source.query("INSERT INTO brains (brain_id, name) VALUES ('local', 'Local')");
    await source.query(
      `INSERT INTO docs (doc_id, brain_id, name, current_epoch, executable) VALUES
        ('a', 'local', 'a.md', ?, 1), ('b', 'local', 'b.md', ?, 0)`,
      [randomUUID(), randomUUID()],
    );
    const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [] });
    const batch = batches.find((candidate) => candidate.table === 'docs');
    assert.isDefined(batch);
    expect(batch.rows.map((row) => row.executable)).toEqual([1, 0]);

    const sent = ImportBatchCodec.encode(batch);
    expect(sent).toMatchObject({ kind: 'document', records: [{ id: 'a' }, { id: 'b' }] });
    for (const record of sent.records) expect(record).not.toHaveProperty('executable');

    const decoded = ImportBatchCodec.parse(sent);
    const destination = openNodeSqliteDb(':memory:');
    opened.push(destination);
    await applyLocalBrainMigrations(destination);
    await destination.query("INSERT INTO brains (brain_id, name) VALUES ('cloud', 'Cloud')");
    await destination.transaction((tx) =>
      applyBrainImportBatch(tx, decoded, {
        brainId: 'cloud',
        principals: { ownerSubject: OWNER_SUBJECT, ownerLocalIds: new Set() },
      }),
    );
    const stored = await destination.query('SELECT doc_id, executable FROM docs ORDER BY doc_id');
    expect(stored.rows).toEqual([
      { doc_id: 'a', executable: 0 },
      { doc_id: 'b', executable: 0 },
    ]);
  });

  test.each(['notes.md', 'install.mdx', 'beta.md.md', 'config.yaml'])(
    'sends a document named %s under its full file name with no extension field, and reads it back as stored',
    async (stored) => {
      const { batches } = await exportedFixtureBrain();
      const batch = batches.find((candidate) => candidate.table === 'docs');
      if (batch === undefined) throw new Error('fixture has no docs batch');
      const [first, ...rest] = batch.rows;
      const renamed = { ...batch, rows: [{ ...first, name: stored, name_fold: stored }, ...rest] };

      const sent = JSON.parse(JSON.stringify(ImportBatchCodec.encode(renamed))) as {
        records: Record<string, unknown>[];
      };

      expect(sent.records[0]).toMatchObject({ name: stored, nameFold: stored });
      expect(sent.records[0]).not.toHaveProperty('extension');
      expect(ImportBatchCodec.parse(sent).rows[0]).toMatchObject({
        name: stored,
        name_fold: stored,
      });
    },
    60_000,
  );

  test.each(['setup.mdx', 'beta.md.md', 'config.yaml'])(
    'hashes a document named %s into the receipt under its full file name',
    async (stored) => {
      const db = openNodeSqliteDb(':memory:');
      opened.push(db);
      await applyLocalBrainMigrations(db);
      const brainId = randomUUID();
      const docId = generateResourceId('document');
      await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Receipt']);
      await db.query(
        "INSERT INTO docs (doc_id, brain_id, name, name_fold, current_epoch) VALUES (?, ?, ?, ?, 'e')",
        [docId, brainId, stored, stored],
      );

      const receipt = await db.transaction((tx) => computeBrainImportReceipt(tx));

      const emptySource = createHash('sha256').update('').digest('hex');
      expect(receipt.documents).toEqual([
        {
          documentId: docId,
          digest: createHash('sha256')
            .update(
              `D|${JSON.stringify(docId)}|∅|${JSON.stringify(stored)}|"e"\nX|"${emptySource}"\n`,
            )
            .digest('hex'),
        },
      ]);
    },
  );

  test.each(['catalog_events', 'doc_updates', 'comment_threads', 'comment_messages'] as const)(
    'reads a %s record sent without the five writer fields as one with none recorded',
    async (table) => {
      const { batches } = await exportedFixtureBrain();
      const batch = batches.find((candidate) => candidate.table === table);
      if (batch === undefined) throw new Error(`fixture has no ${table} batch`);
      const sent = JSON.parse(JSON.stringify(ImportBatchCodec.encode(batch))) as {
        records: Record<string, unknown>[];
      };
      const older = {
        ...sent,
        records: sent.records.map((record) =>
          Object.fromEntries(
            Object.entries(record).filter(([field]) => !WRITER_FIELDS.includes(field)),
          ),
        ),
      };

      const rows = ImportBatchCodec.parse(older).rows;

      expect(rows.map(attributionColumnsOf)).toEqual(
        rows.map(() => writerAttributionRow(UNATTRIBUTED)),
      );
    },
    60_000,
  );

  test('sends the writer fields under their published names and refuses one past the length bound', async () => {
    const { batches } = await exportedFixtureBrain();
    const batch = batches.find((candidate) => candidate.table === 'doc_updates');
    if (batch === undefined) throw new Error('fixture has no doc_updates batch');
    const [first, ...rest] = batch.rows;
    const stamped: BrainImportRow = {
      ...first,
      principal_id: 'person-p',
      actor_client_id: 'client-c',
      actor_connection_type: 'local_mcp',
      actor_session_id: 'session-s',
      actor_session_name: 'Tool N',
    };

    const sent = JSON.parse(
      JSON.stringify(ImportBatchCodec.encode({ ...batch, rows: [stamped, ...rest] })),
    ) as { kind: string; records: Record<string, unknown>[] };

    expect(sent.records[0]).toMatchObject({
      principalId: 'person-p',
      actorClientId: 'client-c',
      actorConnectionType: 'local_mcp',
      actorSessionId: 'session-s',
      actorSessionName: 'Tool N',
    });
    const tooLong = {
      ...sent,
      records: [
        { ...sent.records[0], actorSessionName: 'n'.repeat(IMPORT_WRITER_FIELD_MAX_LENGTH + 1) },
      ],
    };
    expect(ImportBatchCodec.safeParse(tooLong).success).toBe(false);
    expect(
      ImportBatchCodec.safeParse({
        ...sent,
        records: [
          { ...sent.records[0], actorSessionName: 'n'.repeat(IMPORT_WRITER_FIELD_MAX_LENGTH) },
        ],
      }).success,
    ).toBe(true);
  }, 60_000);

  test('hashes an update into the receipt with the writer fields in published order', async () => {
    const db = openNodeSqliteDb(':memory:');
    opened.push(db);
    await applyLocalBrainMigrations(db);
    const brainId = randomUUID();
    const docId = generateResourceId('document');
    await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Receipt']);
    await db.query(
      "INSERT INTO docs (doc_id, brain_id, name, name_fold, current_epoch) VALUES (?, ?, 'Notes', 'notes', 'epoch-1')",
      [docId, brainId],
    );
    const doc = new Y.Doc();
    const bytes = textUpdate(doc, 'Hello');
    doc.destroy();
    await db.transaction((tx) =>
      insertUpdateFixture(tx, {
        docId,
        brainId,
        epoch: 'epoch-1',
        seq: 1,
        bytes,
        principal: 'person-p',
        session: 'command-1',
        actorTimestamp: 5,
        summary: 'Greeting',
        attribution: {
          principalId: 'person-p',
          actorClientId: 'client-c',
          actorConnectionType: 'cli',
          actorSessionId: 'session-s',
          actorSessionName: 'Tool N',
        },
      }),
    );

    const receipt = await db.transaction((tx) => computeBrainImportReceipt(tx));
    const updateHash = createHash('sha256').update(bytes).digest('hex');
    const sourceHash = createHash('sha256').update('Hello').digest('hex');
    const digest = createHash('sha256')
      .update(`D|"${docId}"|∅|"Notes"|"epoch-1"\n`)
      .update(
        `U|"epoch-1"|1|"${updateHash}"|"command-1"|5|"Greeting"|"person-p"|"client-c"|"cli"|"session-s"|"Tool N"\n`,
      )
      .update(`X|"${sourceHash}"\n`)
      .digest('hex');
    expect(receipt.documents).toEqual([{ documentId: docId, digest }]);
  });

  test('hashes a catalog event into the receipt with the writer fields last, in their published order', async () => {
    const db = openNodeSqliteDb(':memory:');
    opened.push(db);
    await applyLocalBrainMigrations(db);
    const brainId = randomUUID();
    await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Receipt']);
    await db.query(
      `INSERT INTO catalog_events (event_id, brain_id, op, to_name, session, actor_timestamp,
         principal_id, actor_client_id, actor_connection_type, actor_session_id, actor_session_name)
       VALUES ('event-1', ?, 'create', 'Notes', 's-1', 5, 'person-p', 'client-c', 'cli', 'session-s', 'Tool N')`,
      [brainId],
    );

    const receipt = await db.transaction((tx) => computeBrainImportReceipt(tx));

    expect(receipt.digest).toBe(
      createHash('sha256')
        .update(
          'E|"event-1"|∅|∅|∅|"create"|∅|"Notes"|"s-1"|5|∅|"person-p"|"client-c"|"cli"|"session-s"|"Tool N"\n',
        )
        .digest('hex'),
    );
  });

  test.each(UNENCODABLE)(
    'refuses to encode $label, naming the record and field',
    async ({ table, change, issue }) => {
      const { batches } = await exportedFixtureBrain();
      const batch = batches.find((candidate) => candidate.table === table);
      if (batch === undefined) throw new Error(`fixture has no ${table} batch`);
      const [first, ...rest] = batch.rows;
      const changed: BrainImportRow = { ...first, ...change };
      const encoded = ImportBatchCodec.safeEncode({ ...batch, rows: [changed, ...rest] });
      expect(encoded.success).toBe(false);
      expect(encoded.error?.issues).toEqual([expect.objectContaining(issue)]);
    },
    60_000,
  );
});
