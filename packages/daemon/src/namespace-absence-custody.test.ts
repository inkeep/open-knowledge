import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { contentHash } from './content-hash.ts';
import { CustodyStore } from './custody-store.ts';
import { DeleteSync } from './delete-sync.ts';
import { createDaemonLogger } from './logger.ts';
import { NoticeRecorder } from './notices.ts';
import { PUBLICATION_ABSENCE_OP_ID } from './publication-absence.ts';
import { RenameSync } from './rename-sync.ts';
import { Trash } from './trash.ts';

for (const operation of [
  'local delete',
  'forced delete',
  'remote delete',
  'local rename',
  'remote rename',
] as const) {
  test(`${operation} validates absence custody before effects`, async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-namespace-absence-folder-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-namespace-absence-state-')));
    const path = join(stateDir, 'custody.db');
    const store = CustodyStore.open(path);
    const doc = new Y.Doc();
    const key = { workspaceId: 'namespace-absence-unit', docId: 'note' };
    const content = 'Published content\n';
    doc.getText('source').insert(0, content);
    const replicaUpdate = Y.encodeStateAsUpdate(doc);
    onTestFinished(() => {
      store.close();
      doc.destroy();
      rmSync(folder, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    });
    store.commit({
      key,
      seq: 3,
      replicaUpdate,
      baseBytes: new TextEncoder().encode(content),
      mapping: { relPath: 'note.md', contentHash: contentHash(content) },
    });
    const livePath = join(folder, operation === 'local rename' ? 'moved.md' : 'note.md');
    const liveContent =
      operation === 'local delete' || operation === 'forced delete' ? null : content;
    if (liveContent !== null) writeFileSync(livePath, liveContent, { flag: 'wx' });
    const db = new DatabaseSync(path);
    try {
      db.prepare(
        'INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) VALUES (?, ?, ?, ?, ?)',
      ).run(
        key.workspaceId,
        key.docId,
        PUBLICATION_ABSENCE_OP_ID,
        3,
        new TextEncoder().encode('{"version":0}'),
      );
    } finally {
      db.close();
    }
    expect(store.hasPublicationAbsence(key)).toBe(true);
    const before = {
      mapping: store.readMapping(key),
      base: store.readBase(key),
      replica: store.readReplica(key),
    };
    const calls: string[] = [];
    const deletion = new DeleteSync({
      workspaceId: key.workspaceId,
      boundFolder: folder,
      custody: store,
      server: {
        fetchServerSource: async () => {
          calls.push('read cloud');
          return content;
        },
        deletePath: async () => {
          calls.push('delete cloud');
        },
      },
      trash: new Trash({ boundFolder: folder, trashDir: join(stateDir, 'trash') }),
      notices: new NoticeRecorder(
        store,
        createDaemonLogger('namespace-absence-test', { level: 'silent' }),
      ),
    });
    const rename = new RenameSync({
      workspaceId: key.workspaceId,
      boundFolder: folder,
      custody: store,
      server: {
        renamePath: async (fromDocName, toDocName) => {
          calls.push('rename cloud');
          return { renamed: [{ fromDocName, toDocName }] };
        },
      },
    });
    const apply = () => {
      switch (operation) {
        case 'local delete':
          return deletion.resolveLocalDelete({ docId: key.docId, relPath: 'note.md' }, 4);
        case 'forced delete':
          return deletion.forceLocalDelete({ docId: key.docId, relPath: 'note.md' }, 4);
        case 'remote delete':
          return deletion.applyRemoteDelete({ key, relPath: 'note.md', seq: 4 });
        case 'local rename':
          return rename.propagateDiskRename(
            {
              docId: key.docId,
              fromPath: 'note.md',
              toPath: 'moved.md',
              contentHash: contentHash(content),
            },
            4,
          );
        case 'remote rename':
          return rename.applyServerRename({
            key,
            fromRelPath: 'note.md',
            toRelPath: 'moved.md',
            fromAbsPath: join(folder, 'note.md'),
            toAbsPath: join(folder, 'moved.md'),
            content,
            replicaUpdate,
            generation: 4,
          });
      }
    };
    await expect.soft(apply()).rejects.toThrow(key.docId);
    expect.soft(calls).toEqual([]);
    expect.soft(existsSync(livePath) ? readFileSync(livePath, 'utf8') : null).toBe(liveContent);
    expect.soft(existsSync(join(stateDir, 'trash'))).toBe(false);
    if (operation === 'remote rename')
      expect.soft(existsSync(join(folder, 'moved.md'))).toBe(false);
    expect
      .soft({
        mapping: store.readMapping(key),
        base: store.readBase(key),
        replica: store.readReplica(key),
      })
      .toEqual(before);
    expect.soft(store.hasPublicationAbsence(key)).toBe(true);
  });
}
