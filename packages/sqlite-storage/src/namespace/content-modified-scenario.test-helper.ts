import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainDb } from '../db/contract.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { UpdateAppender } from '../persistence/append.ts';
import { RESIDUAL_ACTOR, RESIDUAL_DERIVE_SESSION, RESIDUAL_SESSION } from '../writer-sessions.ts';

export const CONTENT_MODIFIED_SCENARIO_START = 1_000_000;

const BRAIN = 'project-content-modified';
const DOC = parseDocId('doc-content-modified');
const LIVE_EPOCH = 'epoch-live';

export interface ContentModifiedObservation {
  readonly modifiedAt: number;
  readonly namespaceRevision: number;
}

export interface ContentModifiedObservations {
  readonly created: ContentModifiedObservation;
  readonly afterEcho: ContentModifiedObservation;
  readonly afterSupersededEpoch: ContentModifiedObservation;
  readonly afterEdit: ContentModifiedObservation;
}

export async function runContentModifiedScenario(
  db: BrainDb,
): Promise<ContentModifiedObservations> {
  const start = CONTENT_MODIFIED_SCENARIO_START;
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [BRAIN, BRAIN]);
  await db.query(
    `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch, created_at, content_modified_at)
     VALUES (?, ?, NULL, 'echoed.md', ?, ?, ?)`,
    [DOC, BRAIN, LIVE_EPOCH, start, start],
  );
  const source = new Y.Doc();
  const next = (text: string): Uint8Array => {
    const before = Y.encodeStateVector(source);
    source.getText('source').insert(source.getText('source').length, text);
    return Y.encodeStateAsUpdate(source, before);
  };
  const observe = async (): Promise<ContentModifiedObservation> => {
    const row = (
      await db.query<{ modified_at: number; namespace_revision: number }>(
        `SELECT d.content_modified_at AS modified_at, p.namespace_revision AS namespace_revision
         FROM docs d JOIN brains p ON p.brain_id = d.brain_id WHERE d.doc_id = ?`,
        [DOC],
      )
    ).rows[0];
    if (row === undefined) throw new Error('scenario document is missing');
    return {
      modifiedAt: Number(row.modified_at),
      namespaceRevision: Number(row.namespace_revision),
    };
  };
  const appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  try {
    const created = await observe();
    await appender.append({
      epoch: LIVE_EPOCH,
      bytes: next('loaded '),
      metadata: {
        actor: RESIDUAL_ACTOR,
        onBehalfOf: null,
        session: RESIDUAL_SESSION,
        workspace: BRAIN,
        doc: DOC,
        timestamp: start + 60_000,
        summary: undefined,
      },
    });
    await db.transaction((tx) =>
      insertUpdateFixture(tx, {
        docId: DOC,
        epoch: LIVE_EPOCH,
        seq: 2,
        bytes: next('derived '),
        principal: RESIDUAL_ACTOR,
        session: RESIDUAL_DERIVE_SESSION,
        brainId: BRAIN,
        actorTimestamp: start + 70_000,
      }),
    );
    const afterEcho = await observe();
    await db.transaction((tx) =>
      insertUpdateFixture(tx, {
        docId: DOC,
        epoch: 'epoch-retired',
        seq: 1,
        bytes: next('retired '),
        principal: 'principal-writer',
        session: 'writer',
        brainId: BRAIN,
        actorTimestamp: start + 80_000,
      }),
    );
    const afterSupersededEpoch = await observe();
    await appender.append({
      epoch: LIVE_EPOCH,
      bytes: next('edited'),
      metadata: {
        actor: 'agent-writer',
        onBehalfOf: 'principal-writer',
        session: 'writer',
        workspace: BRAIN,
        doc: DOC,
        timestamp: start + 90_000,
        summary: undefined,
      },
    });
    return { created, afterEcho, afterSupersededEpoch, afterEdit: await observe() };
  } finally {
    appender.destroy();
    source.destroy();
  }
}
