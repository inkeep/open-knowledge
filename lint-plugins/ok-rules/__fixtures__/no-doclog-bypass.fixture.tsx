// FIXTURE: drives `lint-plugins/ok-rules/tests/no-doclog-bypass.uncached.test.mjs`. Not part of the
// main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rule.
//
// Eighteen positive cases (the rule MUST fire) and twenty-nine negative cases (it must NOT fire). The
// negatives are the precision boundary: other tables with a doc_ prefix, MAX or the newest row over
// another column or table, the seq reads replay and the timeline make, and DocLog's own API.
import {
  insertKeyframe as writeKeyframeRow,
  insertUpdate,
  readBinaryPayloadRange,
} from '../../../packages/sqlite-storage/src/persistence/payloads.ts';
import { insertBinaryChunks } from '@inkeep/openknowledge-sqlite-storage/persistence/payloads';
import { appendLogUpdate } from '../../../packages/sqlite-storage/src/doclog/append.ts';
import { insertUpdate as localInsert } from './payloads.ts';

interface Query {
  from(table: unknown): Query;
  orderBy(...order: unknown[]): Query;
  limit(count: number): unknown;
}
declare const db: {
  insert(table: unknown): { values(row: unknown): unknown };
  select(projection?: Record<string, unknown>): Query;
};
declare const schema: { docKeyframes: unknown; docMdHeads: unknown };
declare const docUpdates: { seq: number; actor: string; actorTimestamp: number };
declare const docUpdateChunks: unknown;
declare const searchJobs: { throughSeq: number };
declare const table: string;
declare function max(column: unknown): unknown;
declare function desc(column: unknown): unknown;
declare function asc(column: unknown): unknown;
declare function sql(strings: TemplateStringsArray, ...values: unknown[]): unknown;

function positives() {
  // P1: a literal row insert.
  const p1 = 'INSERT INTO doc_updates (doc_id, epoch, seq) VALUES (?, ?, ?)';
  // P2: a keyframe insert with a conflict clause, in a template literal.
  const p2 = `INSERT OR IGNORE INTO doc_keyframes (doc_id, epoch, upto_seq) VALUES (?, ?, ?)`;
  // P3: lower case and a quoted table name.
  const p3 = 'insert into "doc_update_chunks" (doc_id, epoch, seq, chunk_index) values (?, ?, ?, ?)';
  // P4: a keyframe chunk insert with a schema-qualified table.
  const p4 = `REPLACE INTO main.doc_keyframe_chunks (doc_id) VALUES (${table})`;
  // P5: an unqualified head read.
  const p5 = 'SELECT max(seq) AS n FROM doc_updates';
  // P6: an aliased head read inside COALESCE.
  const p6 = 'SELECT COALESCE(MAX(u.seq), 0) AS head FROM doc_updates u WHERE u.doc_id = ?';
  // P7: a head subquery whose outer query reads another table.
  const p7 = `SELECT d.doc_id, (SELECT MAX(seq) FROM doc_updates WHERE doc_id = d.doc_id) FROM docs d`;
  // P8: a drizzle sql template over the schema column.
  const p8 = sql`max(${docUpdates.seq})`;
  // P9: a drizzle insert into the update log.
  const p9 = db.insert(docUpdateChunks).values({});
  // P10: a drizzle insert through the schema namespace.
  const p10 = db.insert(schema.docKeyframes).values({});
  // P11: the drizzle max helper over the log's seq.
  const p11 = max(docUpdates.seq);
  // P12: the newest seq read as a head.
  const p12 = 'SELECT seq FROM doc_updates WHERE doc_id = ? AND epoch = ? ORDER BY seq DESC LIMIT 1';
  // P13: an aliased, quoted and renamed newest seq inside a subquery.
  const p13 = `SELECT d.doc_id, (SELECT u."seq" AS head FROM doc_updates AS u WHERE u.doc_id = d.doc_id ORDER BY u.seq DESC LIMIT 1) FROM docs d`;
  // P14: a drizzle sql template reading the newest seq.
  const p14 = sql`select ${docUpdates.seq} from ${docUpdates} order by ${docUpdates.seq} desc limit 1`;
  // P15: the drizzle query builder reading the newest seq.
  const p15 = db.select({ head: docUpdates.seq }).from(docUpdates).orderBy(desc(docUpdates.seq)).limit(1);
  return [
    p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11, p12, p13, p14, p15, writeKeyframeRow, insertUpdate,
  ];
}

function negatives() {
  // N1: MAX over another table's seq.
  const n1 = 'SELECT max(seq) AS n FROM search_documents';
  // N2: the seq-range read replay makes.
  const n2 = 'SELECT bytes0 FROM doc_updates WHERE doc_id = ? AND seq > ? AND seq <= ? ORDER BY seq';
  // N3: an insert into another doc_ table.
  const n3 = 'INSERT INTO doc_md_heads (doc_id, epoch, seq, total_bytes) VALUES (?, ?, ?, ?)';
  // N4: an insert into the stored head table.
  const n4 = 'INSERT INTO doc_log_state (doc_id, epoch, head_seq) VALUES (?, ?, ?)';
  // N5: MAX over another column of the log.
  const n5 = 'SELECT MAX(actor_timestamp) AS latest FROM doc_updates WHERE session = ?';
  // N6: MAX over a joined table's seq by its own alias.
  const n6 =
    'SELECT MAX(o.seq) FROM local_projection_obligations o JOIN doc_updates u ON u.doc_id = o.doc_id';
  // N7: MAX over a column that ends in seq.
  const n7 = 'SELECT MAX(through_seq) FROM doc_updates';
  // N8: a table whose name starts with the log's name.
  const n8 = 'INSERT INTO doc_updates_archive (doc_id) VALUES (?)';
  // N9: a dynamic table name, which the rule cannot resolve.
  const n9 = `INSERT INTO ${table} (doc_id) VALUES (?)`;
  // N10: a prune, which deletes rather than inserts.
  const n10 = 'DELETE FROM doc_updates WHERE doc_id = ? AND seq <= ?';
  // N11: a drizzle insert into another table.
  const n11 = db.insert(schema.docMdHeads).values({});
  // N12: a drizzle read of the log.
  const n12 = db.select().from(docUpdates);
  // N13: the drizzle max helper over another table's seq.
  const n13 = max(searchJobs.throughSeq);
  // N14: Math.max over a log column.
  const n14 = Math.max(docUpdates.seq, docUpdates.actorTimestamp);
  // N15: the newest row's attribution, which the latest-only conversions read.
  const n15 = 'SELECT principal, actor FROM doc_updates WHERE doc_id = ? AND epoch = ? ORDER BY seq DESC LIMIT 1';
  // N16: a timeline page, which selects attribution beside seq.
  const n16 = 'SELECT seq, actor, session FROM doc_updates WHERE doc_id = ? ORDER BY seq DESC LIMIT ?';
  // N17: the lowest seq.
  const n17 = 'SELECT seq FROM doc_updates WHERE doc_id = ? AND epoch = ? ORDER BY seq ASC LIMIT 1';
  // N18: every seq above a position, newest first.
  const n18 = 'SELECT seq FROM doc_updates WHERE doc_id = ? AND seq > ? ORDER BY seq DESC';
  // N19: the newest ten seqs.
  const n19 = 'SELECT seq FROM doc_updates WHERE doc_id = ? ORDER BY seq DESC LIMIT 10';
  // N20: a table whose name starts with the log's name.
  const n20 = 'SELECT seq FROM doc_updates_archive WHERE doc_id = ? ORDER BY seq DESC LIMIT 1';
  // N21: a log read filtered by a subquery that orders another table.
  const n21 = 'SELECT seq FROM doc_updates WHERE seq IN (SELECT seq FROM doc_md_heads ORDER BY seq DESC LIMIT 1)';
  // N22: the drizzle query builder reading the newest row's attribution.
  const n22 = db.select({ actor: docUpdates.actor }).from(docUpdates).orderBy(desc(docUpdates.seq)).limit(1);
  // N23: the drizzle query builder reading the lowest seq.
  const n23 = db.select({ seq: docUpdates.seq }).from(docUpdates).orderBy(asc(docUpdates.seq)).limit(1);
  // N24: the drizzle query builder reading every seq, newest first.
  const n24 = db.select({ seq: docUpdates.seq }).from(docUpdates).orderBy(desc(docUpdates.seq));
  // N25: the drizzle query builder reading another table's newest seq.
  const n25 = db.select({ seq: searchJobs.throughSeq }).from(searchJobs).orderBy(desc(searchJobs.throughSeq)).limit(1);
  // N26: the drizzle query builder reading the newest two seqs.
  const n26 = db.select({ seq: docUpdates.seq }).from(docUpdates).orderBy(desc(docUpdates.seq)).limit(2);
  return [
    n1, n2, n3, n4, n5, n6, n7, n8, n9, n10, n11, n12, n13, n14, n15, n16, n17, n18, n19, n20, n21, n22, n23, n24, n25, n26,
  ];
}

export const used = [
  positives,
  negatives,
  insertBinaryChunks,
  readBinaryPayloadRange,
  appendLogUpdate,
  localInsert,
];
