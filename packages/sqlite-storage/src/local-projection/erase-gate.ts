import type { EraseGate } from '../doclog/cleanup-pass.ts';
import { eraseLocalAssetTraces, eraseLocalPageTraces } from './erase-step.ts';

export const CUSTODY_PUBLICATION_OP_IDS = [
  'ok:publication:v1',
  'ok:publication-absence:v1',
] as const;

export const PAGE_SETTLED_SQL = `NOT EXISTS (SELECT 1 FROM local_projection_obligations o
    JOIN local_projection_bindings b ON b.binding_id = o.binding_id
     AND b.generation = o.generation AND b.binding_epoch = o.binding_epoch
   WHERE o.doc_id = d.doc_id AND o.settled_at IS NULL AND o.superseded_by IS NULL)
  AND NOT EXISTS (SELECT 1 FROM pending_op p WHERE p.doc_id = d.doc_id
    AND p.op_id IN (${CUSTODY_PUBLICATION_OP_IDS.map((id) => `'${id}'`).join(', ')}))
  AND NOT EXISTS (SELECT 1 FROM doc_mapping m WHERE m.doc_id = d.doc_id)`;

export const ASSET_SETTLED_SQL =
  'NOT EXISTS (SELECT 1 FROM asset_custody c WHERE c.asset_id = a.asset_id)';

export const LOCAL_ERASE_GATE: EraseGate = {
  page: {
    settledSql: PAGE_SETTLED_SQL,
    onErased: (tx, docId) => {
      eraseLocalPageTraces(tx, docId);
    },
  },
  asset: { settledSql: ASSET_SETTLED_SQL, onErased: eraseLocalAssetTraces },
};
