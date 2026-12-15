import { randomUUID } from 'node:crypto';
import { seedEmptyFragment } from '@inkeep/openknowledge-server';
import { type DocId, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { readLogHead } from '../doclog/log-state.ts';
import { type AppendInput, UpdateAppender } from './append.ts';
import { captureAgentWrite, createSocketCaptureHook } from './capture.ts';
import { replayDocState } from './replay.ts';
import { attachResidualListener, CaptureWindowRegistry } from './residual.ts';
import { SOCKET_EDITOR_CONTEXT } from './socket-context.test-helper.ts';

const SYNC_STEP_2 = 1;
const CONNECTION_ORIGIN = { source: 'connection' };
const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });

const brain = randomUUID();
const [otherUuid, idUuid] = [randomUUID(), randomUUID()].sort();
const id = parseDocId(idUuid);
const other = parseDocId(otherUuid);
const epoch = randomUUID();
const attribution = {
  actor: 'editor',
  session: 'session',
  workspace: brain,
  doc: id,
  summary: undefined,
};

let db: NodeBrainDb;
let appender: UpdateAppender;
let captureWindows: CaptureWindowRegistry;
let doc: Y.Doc;
let parkWakes: Array<() => void>;

async function load(): Promise<Y.Doc> {
  const loaded = new Y.Doc();
  await replayDocState(db, loaded, id, epoch, await head());
  attachResidualListener({
    doc: loaded,
    appender,
    captureWindows,
    lineage: { id, epoch },
    brainId: brain,
  });
  seedEmptyFragment(loaded, { docId: id, epoch });
  return loaded;
}

async function open(): Promise<void> {
  parkWakes = [];
  appender = new UpdateAppender({
    db,
    fence: { assertFenceTokenSync: () => undefined },
    retry: {
      hotAttempts: 1,
      parkSleep: () =>
        new Promise<void>((resolve) => {
          parkWakes.push(resolve);
        }),
    },
  });
  captureWindows = new CaptureWindowRegistry();
  doc = await load();
}

function close(): void {
  doc.destroy();
  appender.destroy();
}

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    for (const [docId, name] of [
      [id, 'notes.md'],
      [other, 'other.md'],
    ])
      tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
        docId,
        brain,
        name,
        epoch,
      ]);
  });
  await open();
});

afterEach(() => {
  vi.restoreAllMocks();
  close();
  db.close();
});

function typeInto(target: Y.Doc, text: string): void {
  (target.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [new Y.XmlText(text)]);
}

function typedFrame(target: Y.Doc, text: string): Uint8Array {
  const peer = new Y.Doc();
  try {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(target));
    typeInto(peer, text);
    return Y.encodeStateAsUpdate(peer, Y.encodeStateVector(target));
  } finally {
    peer.destroy();
  }
}

function pageWithParagraph(text: string): Uint8Array {
  const page = new Y.Doc();
  try {
    page.getText('source').insert(0, `${text}\n`);
    const paragraph = new Y.XmlElement('paragraph');
    page.getXmlFragment('default').insert(0, [paragraph]);
    paragraph.insert(0, [new Y.XmlText(text)]);
    return Y.encodeStateAsUpdate(page);
  } finally {
    page.destroy();
  }
}

function input(bytes: Uint8Array, docId: DocId = id): AppendInput {
  return { epoch, bytes, metadata: { ...attribution, doc: docId, timestamp: Date.now() } };
}

async function head(docId: DocId = id): Promise<number> {
  return db.transaction((tx) => readLogHead(tx, docId, epoch));
}

async function rows(): Promise<number> {
  return db.transaction(
    (tx) => tx.query<{ n: number }>('SELECT COUNT(*) AS n FROM doc_updates').rows[0]?.n ?? 0,
  );
}

async function revision(throughSeq: number, docId: DocId = id): Promise<Y.Doc> {
  const replayed = new Y.Doc();
  await replayDocState(db, replayed, docId, epoch, throughSeq);
  return replayed;
}

async function expectFirstRevision(text: string, throughSeq?: number): Promise<void> {
  const first = await revision(throughSeq ?? (await head()));
  expect(first.store.pendingStructs).toBeNull();
  expect(first.getXmlFragment('default').toJSON()).toBe(`<paragraph>${text}</paragraph>`);
}

async function idle(): Promise<boolean> {
  let flushed = false;
  void appender.flush().then(() => {
    flushed = true;
  });
  await Promise.resolve();
  return flushed;
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function agentWrite(text: string) {
  return captureAgentWrite(
    {
      appender,
      doc,
      origin: {},
      epoch,
      attribution,
      createStage: () => new Y.Doc(),
      authority: { assertCurrent() {} },
    },
    (draft) => typeInto(draft, text),
  );
}

test('a seeded page nobody writes in leaves the log empty', async () => {
  await appender.flush();
  expect(doc.getXmlFragment('default').toJSON()).toBe('<paragraph></paragraph>');
  expect(await rows()).toBe(0);
});

test('two loads of one page seed the same paragraph', async () => {
  const second = await load();
  try {
    const merged = new Y.Doc();
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(second));
    expect(merged.getXmlFragment('default').toJSON()).toBe('<paragraph></paragraph>');
  } finally {
    second.destroy();
  }
});

test('a socket frame typed into the seed commits with it, before the frame reaches the document', async () => {
  const frame = typedFrame(doc, 'hello');
  const hook = createSocketCaptureHook({
    appender,
    registry: { lookupForLoad: () => ({ id, epoch }) },
    brainId: brain,
    capacity: db.capacity,
  });
  await hook({
    type: SYNC_STEP_2,
    payload: frame,
    documentName: 'notes.md',
    context: SOCKET_EDITOR_CONTEXT,
    document: doc,
  });

  await expectFirstRevision('hello');

  Y.applyUpdate(doc, frame, CONNECTION_ORIGIN);
  await appender.flush();
  expect(await rows()).toBe(1);
});

test('a staged agent write into the seed returns a revision that already holds the seed', async () => {
  const result = await agentWrite('hello');
  expect(result?.lastSeq).not.toBeNull();
  await expectFirstRevision('hello', result?.lastSeq ?? 0);
});

test('a first write whose commit fails after taking the seed keeps it for the write that lands', async () => {
  const frame = typedFrame(doc, 'hello');
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementationOnce((run, options) =>
    transaction((tx) => {
      run(tx);
      throw busy;
    }, options),
  );
  await expect(appender.append(input(frame), 'fail-fast')).rejects.toBe(busy);
  expect(await rows()).toBe(0);

  await appender.append(input(frame), 'fail-fast');
  await expectFirstRevision('hello');
});

test('a first write parked by a transient failure lands with the seed after its document is destroyed', async () => {
  const frame = typedFrame(doc, 'hello');
  const fault = vi.spyOn(db, 'transaction').mockRejectedValue(busy);
  await expect(appender.append(input(frame))).rejects.toBe(busy);
  expect(appender.isRefusing(id, epoch)).toBe(true);

  doc.destroy();
  await appender.flush();
  fault.mockRestore();
  await appender.drain(5_000, { stop: false });

  expect(appender.isRefusing(id, epoch)).toBe(false);
  await expectFirstRevision('hello');
});

test("an older load's late destroy keeps the seed a newer load of the same page still holds", async () => {
  const newer = await load();
  try {
    doc.destroy();
    await appender.flush();
    await appender.append(input(typedFrame(newer, 'hello')));
    await expectFirstRevision('hello');
  } finally {
    newer.destroy();
  }
});

test('a destroyed load that never wrote leaves no seed behind for a later writer', async () => {
  doc.destroy();
  await appender.flush();
  await appender.append(input(pageWithParagraph('from disk')));
  await expectFirstRevision('from disk');
});

test('after a restart that lost the unwritten seed, the reload seeds again and the first write carries it', async () => {
  close();
  await open();
  expect(await rows()).toBe(0);
  const result = await agentWrite('after restart');
  await expectFirstRevision('after restart', result?.lastSeq ?? 0);
});

test("a seed lands only in its own page's log", async () => {
  await appender.append(input(pageWithParagraph('other page'), other));
  expect(await head()).toBe(0);
  const otherPage = await revision(await head(other), other);
  expect(otherPage.getXmlFragment('default').toJSON()).toBe('<paragraph>other page</paragraph>');

  await appender.append(input(typedFrame(doc, 'hello')));
  await expectFirstRevision('hello');
});

test("a staged commit across two pages carries the seed into its own page's row only", async () => {
  const results = await appender.appendAtomic([
    input(typedFrame(doc, 'hello')),
    input(pageWithParagraph('other page'), other),
  ]);
  const own = results.find((result) => result.doc === id);
  await expectFirstRevision('hello', own?.lastSeq ?? 0);
  const otherPage = await revision(await head(other), other);
  expect(otherPage.store.pendingStructs).toBeNull();
  expect(otherPage.getXmlFragment('default').toJSON()).toBe('<paragraph>other page</paragraph>');
});

test("a staged commit across two pages that carries the held seed keeps it when its document is destroyed while the commit waits on the other page's lock", async () => {
  expect(other < id).toBe(true);
  const { promise: blocking, resolve: entered } = Promise.withResolvers<void>();
  const { promise: gate, resolve: ungate } = Promise.withResolvers<void>();
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementationOnce(async (run, options) => {
    entered();
    await gate;
    return transaction(run, options);
  });
  const queued = appender.append(input(pageWithParagraph('other page'), other));
  await blocking;

  const seed = appender.heldSeed(id, epoch);
  if (!seed) throw new Error('the loaded page holds no seed');
  const committing = appender.appendAtomic([
    input(Y.mergeUpdates([seed, typedFrame(doc, 'hello')])),
    input(pageWithParagraph('other again'), other),
  ]);
  doc.destroy();
  await new Promise((resolve) => setTimeout(resolve, 0));
  ungate();
  await queued;

  const own = (await committing).find((result) => result.doc === id);
  expect(own?.lastSeq).toBeTypeOf('number');
  await expectFirstRevision('hello', own?.lastSeq ?? 0);
  expect((await revision(own?.lastSeq ?? 0)).store.pendingDs).toBeNull();
});

test('a page whose queued writes have settled in order leaves nothing in flight, and destroying its document then queues nothing', async () => {
  const { promise: gate, resolve: ungate } = Promise.withResolvers<void>();
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementationOnce(async (run, options) => {
    await gate;
    return transaction(run, options);
  });
  const first = appender.append(input(typedFrame(doc, 'hello')));
  const second = appender.append(input(pageWithParagraph('later')));
  expect(await idle()).toBe(false);

  ungate();
  const [landed, after] = await Promise.all([first, second]);
  expect(after.firstSeq).toBeGreaterThan(landed.lastSeq ?? Number.POSITIVE_INFINITY);
  await settle();
  expect(await idle()).toBe(true);

  doc.destroy();
  expect(await idle()).toBe(true);
});

test('the appender reports the seed a loaded page holds until its first write lands, and none after', async () => {
  expect(appender.heldSeed(id, epoch)).toEqual(Y.encodeStateAsUpdate(doc));
  expect(appender.heldSeed(other, epoch)).toBeUndefined();
  await appender.append(input(typedFrame(doc, 'hello')));
  expect(appender.heldSeed(id, epoch)).toBeUndefined();
});

test('the appender reports no seed once the only load holding it is destroyed', async () => {
  doc.destroy();
  await appender.flush();
  expect(appender.heldSeed(id, epoch)).toBeUndefined();
});
