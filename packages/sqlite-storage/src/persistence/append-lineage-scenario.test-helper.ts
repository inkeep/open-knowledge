import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { SqliteLease } from '../lease/lease.ts';
import { type AppendInput, UpdateAppender } from './append.ts';

export interface AppendLineageObservations {
  readonly liveRows: number;
  readonly deleted: { readonly refusal: string; readonly rows: number };
  readonly replaced: { readonly refusal: string; readonly rows: number };
  readonly erased: { readonly refusal: string; readonly rows: number };
  readonly atomicErased: { readonly refusal: string; readonly rows: number };
  readonly expectedOnly: { readonly ranBeforeChainSettled: boolean; readonly outcome: string };
  readonly catalogOnly: { readonly ranBeforeChainSettled: boolean; readonly outcome: string };
}

function updateBytes(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('source').insert(0, text);
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return bytes;
}

const LOG_TABLE = 'doc_updates';

function insertsLogRows(text: string): boolean {
  return text.startsWith('INSERT INTO ') && text.split(/\s+/)[2] === LOG_TABLE;
}

function heldResults(db: BrainDb) {
  let watched: { doc: string; reached: () => void; gate: Promise<void> } | undefined;
  const transaction: BrainDb['transaction'] = async (fn, options) => {
    const armed = watched;
    let touched = false;
    const value = await db.transaction(
      (tx: BrainTransaction) =>
        fn({
          query(text, params) {
            if (armed && insertsLogRows(text) && params?.[0] === armed.doc) touched = true;
            return tx.query(text, params);
          },
          wrote: (entity) => tx.wrote(entity),
          nested: (body) => tx.nested(body),
        }),
      options,
    );
    if (armed && touched && watched === armed) {
      watched = undefined;
      armed.reached();
      await armed.gate;
    }
    return value;
  };
  const held = new Proxy(db, {
    get(target, property) {
      if (property === 'transaction') return transaction;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    db: held,
    hold(doc: string) {
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      watched = { doc, reached: reached.resolve, gate: gate.promise };
      return { reached: reached.promise, release: gate.resolve };
    },
  };
}

async function turns(count = 5): Promise<void> {
  for (let index = 0; index < count; index++)
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function outcomeOf(error: unknown): string {
  return error instanceof Error ? error.name : String(error);
}

export async function runAppendLineageScenario(
  db: BrainDb,
  brainId: string,
): Promise<AppendLineageObservations> {
  const doc = (name: string) => `${brainId}-${name}` as DocId;
  const epoch = 'epoch-1';
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'lineage']);
    for (const name of ['live', 'deleted', 'replaced', 'erased', 'held'])
      tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
        doc(name),
        brainId,
        `${name}.md`,
        epoch,
      ]);
  });
  const fence = await new SqliteLease({
    db,
    leaseKey: brainId,
    holderId: 'lineage-scenario',
    ttlMs: 60_000,
  }).acquire();
  const results = heldResults(db);
  const appender = new UpdateAppender({ db: results.db, fence });
  const input = (name: string, text: string, inputEpoch = epoch): AppendInput => ({
    epoch: inputEpoch,
    bytes: updateBytes(text),
    metadata: {
      actor: 'openknowledge-service',
      session: 'residual',
      onBehalfOf: null,
      workspace: brainId,
      doc: doc(name),
      timestamp: 1,
      summary: undefined,
    },
  });
  const rows = async (name: string) =>
    Number(
      (
        await db.query<{ count: number }>(
          'SELECT COUNT(*) AS count FROM doc_updates WHERE doc_id = ?',
          [doc(name)],
        )
      ).rows[0]?.count ?? 0,
    );
  const refusalOf = async (name: string, inputEpoch = epoch) => {
    try {
      await appender.append(input(name, 'late update', inputEpoch), 'retain');
      return 'committed';
    } catch (error) {
      return outcomeOf(error);
    }
  };

  await appender.append(input('live', 'live update'));
  await db.query('UPDATE docs SET deleted_at = 1 WHERE doc_id = ?', [doc('deleted')]);
  const deletedRefusal = await refusalOf('deleted');
  await db.query('UPDATE docs SET current_epoch = ? WHERE doc_id = ?', [
    'epoch-2',
    doc('replaced'),
  ]);
  const replacedRefusal = await refusalOf('replaced');
  await db.query('DELETE FROM docs WHERE doc_id = ?', [doc('erased')]);
  const erasedRefusal = await refusalOf('erased');
  let atomicErasedRefusal = 'committed';
  try {
    await appender.appendAtomic([input('erased', 'late staged update')]);
  } catch (error) {
    atomicErasedRefusal = outcomeOf(error);
  }

  const guarded = async (writes: readonly AppendInput[], expectedSeq: number) => {
    const held = results.hold(doc('held'));
    const inFlight = appender.append(input('held', `held update ${expectedSeq}`));
    await held.reached;
    let ran = false;
    const atomic = appender.appendAtomic(
      writes,
      undefined,
      () => {
        ran = true;
      },
      [{ doc: doc('held'), epoch, seq: expectedSeq }],
    );
    await turns();
    const ranBeforeChainSettled = ran;
    held.release();
    await inFlight;
    let outcome = 'committed';
    try {
      await atomic;
    } catch (error) {
      outcome = outcomeOf(error);
    }
    return { ranBeforeChainSettled, outcome };
  };
  const expectedOnly = await guarded([input('live', 'atomic update')], 1);
  const catalogOnly = await guarded([], 2);

  return {
    liveRows: await rows('live'),
    deleted: { refusal: deletedRefusal, rows: await rows('deleted') },
    replaced: { refusal: replacedRefusal, rows: await rows('replaced') },
    erased: { refusal: erasedRefusal, rows: await rows('erased') },
    atomicErased: { refusal: atomicErasedRefusal, rows: await rows('erased') },
    expectedOnly,
    catalogOnly,
  };
}

export const EXPECTED_APPEND_LINEAGE_OBSERVATIONS: AppendLineageObservations = {
  liveRows: 2,
  deleted: { refusal: 'StaleLineageAppendError', rows: 0 },
  replaced: { refusal: 'StaleLineageAppendError', rows: 0 },
  erased: { refusal: 'StaleLineageAppendError', rows: 0 },
  atomicErased: { refusal: 'StaleLineageAppendError', rows: 0 },
  expectedOnly: { ranBeforeChainSettled: false, outcome: 'committed' },
  catalogOnly: { ranBeforeChainSettled: false, outcome: 'committed' },
};
