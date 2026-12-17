import { randomUUID } from 'node:crypto';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { IMPORT_COMMENT_TARGET_MAX_BYTES } from '@inkeep/openknowledge-core/public-api/import-records';
import { MAX_DOCUMENT_STATE_BYTES, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { ImportBatchCodec } from '@inkeep/openknowledge-sqlite-storage/brain-import/records';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { insertUpdateFixture } from '../../sqlite-storage/src/doclog/append.test-helper.ts';
import {
  type LiveDocument,
  planCloudImport,
  preflightDocuments,
  unresolvedCustodyRows,
} from './cloud-database.ts';

const AT_THE_LINE = 'é'.repeat(DOCUMENT_OPEN_BYTE_LIMIT / 2);
const MOVE_LIMIT_BYTES = 2 * DOCUMENT_OPEN_BYTE_LIMIT;

test.each([
  {
    page: 'whose UTF-8 source is exactly the page line',
    source: AT_THE_LINE,
    metadata: '',
    lands: { documents: 1, readOnlyPages: [], tooLargePages: [], pagesWithOversizedHistory: [] },
  },
  {
    page: 'whose UTF-8 source is one byte over the page line',
    source: `${AT_THE_LINE}x`,
    metadata: '',
    lands: {
      documents: 0,
      readOnlyPages: ['notes.md'],
      tooLargePages: [],
      pagesWithOversizedHistory: [],
    },
  },
  {
    page: 'whose source fits but whose encoded history is over the state limit',
    source: 'small',
    metadata: 'x'.repeat(MAX_DOCUMENT_STATE_BYTES),
    lands: {
      documents: 1,
      readOnlyPages: [],
      tooLargePages: [],
      pagesWithOversizedHistory: ['notes.md'],
    },
  },
  {
    page: 'over the page line and exactly at the largest file the move carries',
    source: 'x'.repeat(MOVE_LIMIT_BYTES),
    metadata: '',
    lands: {
      documents: 0,
      readOnlyPages: ['notes.md'],
      tooLargePages: [],
      pagesWithOversizedHistory: [],
    },
  },
  {
    page: 'one byte over the largest file the move carries',
    source: 'x'.repeat(MOVE_LIMIT_BYTES + 1),
    metadata: '',
    lands: {
      documents: 0,
      readOnlyPages: [],
      tooLargePages: ['notes.md'],
      pagesWithOversizedHistory: [],
    },
  },
])('the cloud preflight sorts a page $page', async ({ source, metadata, lands }) => {
  const db = openNodeSqliteDb(':memory:');
  const doc = new Y.Doc();
  try {
    await applyLocalBrainMigrations(db);
    const brainId = randomUUID();
    const docId = parseDocId(randomUUID());
    const epoch = randomUUID();
    const document: LiveDocument = {
      docId,
      path: 'notes.md',
      parentFolderId: null,
      epoch,
      projectId: brainId,
      updatedAt: Date.now(),
    };
    doc.getText('source').insert(0, source);
    if (metadata) doc.getMap('metadata').set('payload', metadata);
    await db.transaction((tx) => {
      tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
      tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
        docId,
        brainId,
        'notes',
        epoch,
      ]);
      insertUpdateFixture(tx, {
        docId,
        epoch,
        seq: 1,
        bytes: Y.encodeStateAsUpdate(doc),
        principal: 'local-test',
        session: 'session',
        brainId,
        actorTimestamp: Date.now(),
      });
    });

    const preflight = await preflightDocuments(db, [document], new Set(), MOVE_LIMIT_BYTES);

    expect({
      documents: preflight.stats.documents,
      readOnlyPages: preflight.readOnlyPages,
      tooLargePages: preflight.tooLargePages,
      pagesWithOversizedHistory: preflight.pagesWithOversizedHistory,
    }).toEqual(lands);
    expect(preflight.stats.historyEntries).toBe(lands.documents === 1 && !metadata ? 1 : 0);
  } finally {
    doc.destroy();
    db.close();
  }
});

test('the cloud preflight counts only comment threads that were not deleted', async () => {
  const db = openNodeSqliteDb(':memory:');
  const doc = new Y.Doc();
  try {
    await applyLocalBrainMigrations(db);
    const brainId = randomUUID();
    const docId = parseDocId(randomUUID());
    const epoch = randomUUID();
    doc.getText('source').insert(0, 'notes');
    await db.transaction((tx) => {
      tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
      tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
        docId,
        brainId,
        'notes',
        epoch,
      ]);
      insertUpdateFixture(tx, {
        docId,
        epoch,
        seq: 1,
        bytes: Y.encodeStateAsUpdate(doc),
        principal: 'local-test',
        session: 'session',
        brainId,
        actorTimestamp: Date.now(),
      });
      tx.query('INSERT INTO principals (principal_id, display_name, source) VALUES (?, ?, ?)', [
        'local-other',
        'Other',
        'test',
      ]);
      for (const [visibility, deletedAt] of [
        ['private', null],
        ['private', 1],
        ['shared', 1],
      ] as const)
        tx.query(
          'INSERT INTO comment_threads (thread_id, doc_id, visibility, created_by, deleted_at, deleted_by) VALUES (?, ?, ?, ?, ?, ?)',
          [
            randomUUID(),
            docId,
            visibility,
            'local-other',
            deletedAt,
            deletedAt === null ? null : 'local-other',
          ],
        );
    });
    const document: LiveDocument = {
      docId,
      path: 'notes.md',
      parentFolderId: null,
      epoch,
      projectId: brainId,
      updatedAt: Date.now(),
    };

    const preflight = await preflightDocuments(db, [document], new Set(), MOVE_LIMIT_BYTES);

    expect({
      commentThreads: preflight.stats.commentThreads,
      privateThreadsFromOthers: preflight.stats.privateThreadsFromOthers,
    }).toEqual({ commentThreads: 1, privateThreadsFromOthers: 1 });
  } finally {
    doc.destroy();
    db.close();
  }
});

test('unresolved custody lists each held page once per reason at its own path, and says whether its file mapping is at that path', async () => {
  const db = openNodeSqliteDb(':memory:');
  try {
    await applyLocalBrainMigrations(db);
    const brainId = randomUUID();
    const workspaceId = `${brainId}:generation-1:1`;
    const [saved, twice, quarantined, settled, unmapped] = Array.from({ length: 5 }, () =>
      parseDocId(randomUUID()),
    );
    await db.transaction((tx) => {
      tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
      tx.query(
        `INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
         VALUES (?, ?, 'generation-1', 1, 'active', '/notes')`,
        [brainId, brainId],
      );
      for (const [docId, reason, resolvedAt] of [
        [saved, 'outside-write', null],
        [twice, 'outside-write', null],
        [twice, 'outside-write', null],
        [twice, 'agent-write', null],
        [settled, 'outside-write', 1],
        [unmapped, 'agent-write', null],
      ] as const)
        tx.query(
          `INSERT INTO conflict_record (workspace_id, doc_id, reason, base_text, ours_text, theirs_text, resolved_at)
           VALUES (?, ?, ?, '', '', '', ?)`,
          [workspaceId, docId, reason, resolvedAt],
        );
      tx.query('INSERT INTO quarantine (workspace_id, doc_id, reason) VALUES (?, ?, ?)', [
        workspaceId,
        quarantined,
        'unreadable',
      ]);
      for (const [docId, relPath] of [
        [quarantined, 'held/quarantined.md'],
        [saved, 'notes/saved.md'],
        [twice, 'notes/before-rename.md'],
      ] as const)
        tx.query(
          'INSERT INTO doc_mapping (workspace_id, doc_id, rel_path, seq) VALUES (?, ?, ?, 1)',
          [workspaceId, docId, relPath],
        );
    });
    const live = (docId: string, path: string): LiveDocument => ({
      docId: parseDocId(docId),
      path,
      parentFolderId: null,
      epoch: randomUUID(),
      projectId: brainId,
      updatedAt: Date.now(),
    });

    const rows = await unresolvedCustodyRows(db, brainId, [
      live(saved, 'notes/saved.md'),
      live(twice, 'notes/twice.md'),
      live(settled, 'notes/settled.md'),
    ]);

    expect(rows).toEqual(
      [
        {
          docId: quarantined,
          path: 'held/quarantined.md',
          reason: 'quarantine',
          mappedAtOwnPath: false,
        },
        { docId: saved, path: 'notes/saved.md', reason: 'outside-write', mappedAtOwnPath: true },
        { docId: twice, path: 'notes/twice.md', reason: 'agent-write', mappedAtOwnPath: false },
        { docId: twice, path: 'notes/twice.md', reason: 'outside-write', mappedAtOwnPath: false },
        { docId: unmapped, path: unmapped, reason: 'agent-write', mappedAtOwnPath: false },
      ].sort((a, b) => (a.path === b.path ? 0 : a.path < b.path ? -1 : 1)),
    );
  } finally {
    db.close();
  }
});

async function seedPageWithComments(
  db: ReturnType<typeof openNodeSqliteDb>,
  threads: readonly { readonly target?: string; readonly bodies: readonly string[] }[],
): Promise<{ document: LiveDocument; threadIds: string[] }> {
  const brainId = randomUUID();
  const docId = parseDocId(randomUUID());
  const epoch = randomUUID();
  const doc = new Y.Doc();
  doc.getText('source').insert(0, 'notes');
  const threadIds = threads.map(() => randomUUID());
  try {
    await db.transaction((tx) => {
      tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
      tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
        docId,
        brainId,
        'notes',
        epoch,
      ]);
      insertUpdateFixture(tx, {
        docId,
        epoch,
        seq: 1,
        bytes: Y.encodeStateAsUpdate(doc),
        principal: 'local-test',
        session: 'session',
        brainId,
        actorTimestamp: Date.now(),
      });
      tx.query(
        'INSERT OR IGNORE INTO principals (principal_id, display_name, source) VALUES (?, ?, ?)',
        ['local-writer', 'Writer', 'test'],
      );
      threads.forEach(({ target, bodies }, index) => {
        const threadId = threadIds[index] ?? '';
        tx.query(
          'INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by) VALUES (?, ?, ?, ?, ?)',
          [
            threadId,
            docId,
            target ?? JSON.stringify({ kind: 'document' }),
            'shared',
            'local-writer',
          ],
        );
        for (const body of bodies)
          tx.query(
            'INSERT INTO comment_messages (message_id, thread_id, created_by, body) VALUES (?, ?, ?, ?)',
            [randomUUID(), threadId, 'local-writer', body],
          );
      });
    });
  } finally {
    doc.destroy();
  }
  return {
    document: {
      docId,
      path: 'notes.md',
      parentFolderId: null,
      epoch,
      projectId: brainId,
      updatedAt: Date.now(),
    },
    threadIds,
  };
}

const TEXT_TARGET_OVER_IMPORT_LIMIT = JSON.stringify({
  kind: 'text',
  quote: 'q'.repeat(IMPORT_COMMENT_TARGET_MAX_BYTES),
});

test.each([
  {
    thread: 'with a 10,000-character message',
    target: undefined,
    body: 'a'.repeat(10_000),
    listed: [],
    moving: 1,
  },
  {
    thread: 'with a 6,000-character accented message, over 10,000 bytes but within the limit',
    target: undefined,
    body: 'é'.repeat(6_000),
    listed: [],
    moving: 1,
  },
  {
    thread: 'with a 10,001-character message',
    target: undefined,
    body: 'a'.repeat(10_001),
    listed: ['notes.md'],
    moving: 0,
  },
  {
    thread: 'with a NUL character early in a message over 10,000 characters',
    target: undefined,
    body: `a\u0000${'a'.repeat(10_000)}`,
    listed: ['notes.md'],
    moving: 0,
  },
  {
    thread: 'whose stored location is over 256 KiB',
    target: TEXT_TARGET_OVER_IMPORT_LIMIT,
    body: 'Looks good.',
    listed: ['notes.md'],
    moving: 0,
  },
])(
  'the cloud preflight reports a page with a comment thread $thread',
  async ({ target, body, listed, moving }) => {
    const db = openNodeSqliteDb(':memory:');
    try {
      await applyLocalBrainMigrations(db);
      const { document } = await seedPageWithComments(db, [{ target, bodies: [body] }]);

      const preflight = await preflightDocuments(db, [document], new Set(), MOVE_LIMIT_BYTES);

      expect(preflight.pagesWithOversizedComments).toEqual(listed);
      expect(preflight.stats.commentThreads).toBe(moving);
    } finally {
      db.close();
    }
  },
);

test('Move to Cloud leaves out a comment thread over the import limits and still encodes every batch', async () => {
  const db = openNodeSqliteDb(':memory:');
  try {
    await applyLocalBrainMigrations(db);
    const {
      document,
      threadIds: [kept],
    } = await seedPageWithComments(db, [
      { bodies: ['Looks good.', 'Agreed.'] },
      { bodies: ['Short question.', 'a'.repeat(10_001)] },
      { target: TEXT_TARGET_OVER_IMPORT_LIMIT, bodies: ['On this passage.'] },
    ]);

    const plan = await planCloudImport(db, {
      documents: [document],
      exclusions: {
        docIds: new Set(),
        folderIds: new Set(),
        childDecrements: new Map(),
        documentPaths: [],
      },
      ownerLocalIds: [],
      include: { history: true, comments: true },
    });

    const exportedThreads = (table: string) =>
      new Set(
        plan.batches
          .filter((batch) => batch.table === table)
          .flatMap((batch) => batch.rows.map((row) => row.thread_id)),
      );
    expect(exportedThreads('comment_threads')).toEqual(new Set([kept]));
    expect(exportedThreads('comment_messages')).toEqual(new Set([kept]));
    for (const batch of plan.batches) expect(() => ImportBatchCodec.encode(batch)).not.toThrow();
  } finally {
    db.close();
  }
});
