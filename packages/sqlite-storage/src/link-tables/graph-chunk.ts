import { isExcalidrawDocFile } from '@inkeep/openknowledge-core';
import { leafKey } from '@inkeep/openknowledge-core/utils/target-identity';
import {
  type FolderFact,
  GRAPH_BATCH_BYTES,
  GRAPH_BATCH_ROWS,
  type GraphChunk,
  type GraphCursor,
  type GraphEdge,
  type GraphExternal,
  type GraphPage,
  type PageFact,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { jsonArrayBatches } from '../db/json-batches.ts';
import { ROOT_PARENT_SENTINEL } from '../db/schema.ts';
import { type SqlLinkTargetCatalog, textPageSql } from './catalog.ts';

type GraphWindow = Exclude<GraphCursor, number>;

interface EdgeRow extends GraphEdge {
  readonly form: string;
  readonly live: number;
  readonly name: string | null;
  readonly docId: string | null;
  readonly title: string | null;
  readonly meta: string | null;
}

function byteSize(...columns: string[]): string {
  return columns.map((column) => `coalesce(length(CAST(${column} AS BLOB)), 0)`).join(' + ');
}

const PAGE_BYTES = byteSize('d.name', 'd.title', 'd.meta', 'd.doc_id');
const EDGE_BYTES = byteSize(
  'e.target',
  'e.anchor',
  'e.form',
  't.name',
  't.doc_id',
  't.title',
  't.meta',
);
const EXTERNAL_BYTES = byteSize('x.url', 'x.label');

function linkRange(window: GraphWindow) {
  const [alias, key] = window.stream === 'edges' ? ['e', 'e.target'] : ['x', 'x.url'];
  const { start, end, after } = window;
  const source = `${alias}.source_id`;
  const lower = after === undefined ? `${source} > ?` : `(${source}, ${key}) > (?, ?)`;
  return {
    sql: `WHERE ${lower} AND ${source} <= ? ORDER BY ${source}, ${key}`,
    params: after === undefined ? [start, end] : [after.sourceId, after.key, end],
  };
}

const MAX_FOLDER_SEGMENTS = 1025;

export function readGraphFolders(
  tx: BrainTransaction,
  brainId: string,
  targets: readonly string[],
): FolderFact[] {
  if (targets.length === 0) return [];
  if (
    tx.query('SELECT 1 FROM folders WHERE brain_id = ? AND deleted_at IS NULL LIMIT 1', [brainId])
      .rowCount === 0
  )
    return [];
  const paths = targets.map((target) => {
    let end = target.length;
    while (end > 0 && target[end - 1] === '/') end--;
    const parts = target.slice(0, end).split('/', MAX_FOLDER_SEGMENTS + 1);
    const names: string[] = [];
    return { target, parts, names };
  });
  const folders: FolderFact[] = [];
  type Child = [index: number, parent: string, name: string];
  let level: Child[] = [];
  for (const [index, { parts }] of paths.entries()) {
    if (parts[0] && parts.length <= MAX_FOLDER_SEGMENTS)
      level.push([index, ROOT_PARENT_SENTINEL, leafKey('folder', parts[0])]);
  }
  while (level.length > 0) {
    const next: Child[] = [];
    for (const batch of jsonArrayBatches(level)) {
      const children = tx.query<{ idx: number; folder_id: string; name: string }>(
        `SELECT json_extract(j.value, '$[0]') AS idx, f.folder_id, f.name
         FROM json_each($1) j CROSS JOIN folders f
         WHERE f.brain_id = $2 AND f.deleted_at IS NULL
           AND coalesce(f.parent_folder_id, '${ROOT_PARENT_SENTINEL}') = json_extract(j.value, '$[1]')
           AND f.name_fold = json_extract(j.value, '$[2]')`,
        [batch, brainId],
      ).rows;
      for (const { idx, folder_id, name } of children) {
        const { target, parts, names } = paths[idx];
        names.push(name);
        if (names.length === parts.length) folders.push({ target, path: names.join('/') });
        else next.push([idx, folder_id, leafKey('folder', parts[names.length])]);
      }
    }
    level = next;
  }
  return folders;
}

export function readGraphChunk(
  tx: BrainTransaction,
  catalog: SqlLinkTargetCatalog,
  cursor: GraphCursor,
  pageLimit: number,
): GraphChunk {
  let rows = 0;
  let bytes = 0;
  function take<R>(
    columns: string,
    size: string,
    from: string,
    params: readonly unknown[],
    limit = GRAPH_BATCH_ROWS - rows,
  ) {
    if (limit === 0 || bytes >= GRAPH_BATCH_BYTES) return { values: [], more: true };
    let count = 0;
    let more = true;
    for (let probe = 1; more && count < limit; probe = Math.min(probe * 2, limit - count)) {
      const sizes = tx.query<{ bytes: number }>(
        `SELECT ${size} AS bytes ${from} LIMIT ? OFFSET ?`,
        [...params, probe, count],
      ).rows;
      let admitted = 0;
      for (const row of sizes) {
        if (rows > 0 && bytes + row.bytes > GRAPH_BATCH_BYTES) break;
        rows++;
        admitted++;
        bytes += row.bytes;
      }
      count += admitted;
      if (admitted < sizes.length) break;
      more = sizes.length === probe;
    }
    const values =
      count === 0 ? [] : tx.query<R>(`SELECT ${columns} ${from} LIMIT ?`, [...params, count]).rows;
    return { values, more };
  }

  const pages: GraphPage[] = [];
  const targetPages: PageFact[] = [];
  const folderTargets = new Set<string>();
  const edges: GraphEdge[] = [];
  const result = (
    cursor: GraphCursor,
    done: boolean,
    externals: GraphExternal[] = [],
  ): GraphChunk => ({
    cursor,
    done,
    pages,
    targetPages,
    edges,
    externals,
    folderTargets: [...folderTargets],
  });

  let window: GraphWindow;
  if (typeof cursor === 'number') {
    const batch = take<Omit<PageFact, 'path'> & { id: number }>(
      'd.id, d.name, d.title, d.meta, d.doc_id AS docId',
      PAGE_BYTES,
      `FROM lg_doc d WHERE d.id > ? AND NOT ${textPageSql('d')} ORDER BY d.id`,
      [cursor],
      Math.min(pageLimit, GRAPH_BATCH_ROWS),
    );
    const last = batch.values.at(-1);
    if (!last) return result(cursor, true);
    for (const { id, name, title, meta, docId } of batch.values)
      pages.push({ id, fact: { name, title, meta, docId, path: name } });
    window = {
      start: cursor,
      end: last.id,
      lastWindow: !batch.more,
      stream: 'edges',
      after: undefined,
    };
  } else window = cursor;

  if (window.stream === 'edges') {
    const range = linkRange(window);
    const batch = take<EdgeRow>(
      `e.source_id AS sourceId, e.target, e.anchor, e.form,
       EXISTS (SELECT 1 FROM lg_doc l WHERE l.id = e.target_id AND l.name = e.target) AS live,
       t.name, t.doc_id AS docId, t.title, t.meta`,
      EDGE_BYTES,
      `FROM lg_edge e
       LEFT JOIN lg_doc t ON t.id = e.target_id AND ${textPageSql('t')} ${range.sql}`,
      range.params,
    );
    for (const row of batch.values) {
      const { name, title, meta, docId, sourceId, target, anchor } = row;
      if (name !== null && docId !== null)
        targetPages.push({ name, title, meta, docId, path: name });
      if (!row.live) {
        if (row.form === 'jsx' && isExcalidrawDocFile(target) && catalog.hasFile(target)) continue;
        folderTargets.add(target);
      }
      edges.push({ sourceId, target, anchor });
    }
    if (batch.more) {
      const last = batch.values.at(-1);
      return result(
        { ...window, after: last ? { sourceId: last.sourceId, key: last.target } : window.after },
        false,
      );
    }
    window = { ...window, stream: 'externals', after: undefined };
  }

  const range = linkRange(window);
  const batch = take<GraphExternal>(
    'x.source_id AS sourceId, x.url, x.label',
    EXTERNAL_BYTES,
    `FROM lg_ext x ${range.sql}`,
    range.params,
  );
  if (batch.more) {
    const last = batch.values.at(-1);
    return result(
      { ...window, after: last ? { sourceId: last.sourceId, key: last.url } : window.after },
      false,
      batch.values,
    );
  }
  return result(window.end, window.lastWindow, batch.values);
}
