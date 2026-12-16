import { randomUUID } from 'node:crypto';
import { CLOUD_INTAKE_MAX_ASSET_BYTES, DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { MAX_DOCUMENT_STATE_BYTES, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { insertUpdateFixture } from '../../sqlite-storage/src/doclog/append.test-helper.ts';
import { type LiveDocument, preflightDocuments, unresolvedCustodyRows } from './cloud-database.ts';

const AT_THE_LINE = 'é'.repeat(DOCUMENT_OPEN_BYTE_LIMIT / 2);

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
    page: 'over the page line and too large to move as a file',
    source: 'x'.repeat(CLOUD_INTAKE_MAX_ASSET_BYTES + 1),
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

    const preflight = await preflightDocuments(db, [document], new Set());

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

    const preflight = await preflightDocuments(db, [document], new Set());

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
