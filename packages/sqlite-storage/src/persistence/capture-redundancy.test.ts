import { randomUUID } from 'node:crypto';
import {
  parseDocId,
  UnregisteredDocumentEditError,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from './append.ts';
import { createSocketCaptureHook, resolveSocketActorFromContext } from './capture.ts';
import { SOCKET_EDITOR_CONTEXT, socketEditorContext } from './socket-context.test-helper.ts';

vi.mock('yjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('yjs')>();
  return { ...actual, snapshot: vi.fn(actual.snapshot) };
});

const SYNC_STEP_2 = 1;
const YJS_UPDATE = 2;

const brain = randomUUID();
const doc = parseDocId(randomUUID());
const epoch = randomUUID();

let db: NodeBrainDb;
let appender: UpdateAppender;
let hook: ReturnType<typeof createSocketCaptureHook>;

beforeEach(async () => {
  vi.mocked(Y.snapshot).mockClear();
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      doc,
      brain,
      'notes.md',
      epoch,
    ]);
  });
  hook = createSocketCaptureHook({
    appender,
    registry: { lookupForLoad: () => ({ id: doc, epoch }) },
    brainId: brain,
    capacity: db.capacity,
  });
});

afterEach(() => {
  appender.destroy();
  db.close();
});

async function storedRows(): Promise<number> {
  return db.transaction(
    (tx) =>
      tx.query<{ n: number }>('SELECT COUNT(*) AS n FROM doc_updates WHERE doc_id = ?', [doc])
        .rows[0]?.n ?? 0,
  );
}

async function offer(
  document: Y.Doc,
  payload: Uint8Array,
  type: number = SYNC_STEP_2,
): Promise<'appended' | 'skipped'> {
  const before = await storedRows();
  await hook({ type, payload, documentName: 'notes.md', context: SOCKET_EDITOR_CONTEXT, document });
  return (await storedRows()) > before ? 'appended' : 'skipped';
}

function peer(clientID: number, from?: Y.Doc): Y.Doc {
  const created = new Y.Doc();
  created.clientID = clientID;
  if (from) Y.applyUpdate(created, Y.encodeStateAsUpdate(from));
  return created;
}

function syncStep2(from: Y.Doc, to: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(from, Y.encodeStateVector(to));
}

function deleteSetOnly(from: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(from, Y.encodeStateVector(from));
}

function containedPerSnapshot(document: Y.Doc, update: Uint8Array): boolean {
  const snapshot = Y.createSnapshot(
    Y.createDeleteSetFromStructStore(document.store),
    Y.decodeStateVector(Y.encodeStateVector(document)),
  );
  return Y.snapshotContainsUpdate(snapshot, update);
}

function pendingUnits(document: Y.Doc): string {
  const units = new Set<string>();
  const collect = (update: Uint8Array) => {
    const { structs, ds } = Y.decodeUpdateV2(update);
    for (const struct of structs) {
      if (struct instanceof Y.Skip) continue;
      for (let clock = struct.id.clock; clock < struct.id.clock + struct.length; clock++)
        units.add(`struct ${struct.id.client} ${clock}`);
    }
    for (const [client, deletions] of ds.clients)
      for (const { clock, len } of deletions)
        for (let at = clock; at < clock + len; at++) units.add(`delete ${client} ${at}`);
  };
  if (document.store.pendingStructs) collect(document.store.pendingStructs.update);
  if (document.store.pendingDs) collect(document.store.pendingDs);
  return [...units].sort().join('\n');
}

function heldAsPending(document: Y.Doc, update: Uint8Array): boolean {
  if (!document.store.pendingStructs && !document.store.pendingDs) return false;
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(document));
  const integrated = Y.encodeStateVector(copy);
  const pending = pendingUnits(copy);
  let changed = false;
  copy.on('update', () => {
    changed = true;
  });
  Y.applyUpdate(copy, update);
  const unchanged =
    !changed &&
    Buffer.from(Y.encodeStateVector(copy)).equals(Buffer.from(integrated)) &&
    pendingUnits(copy) === pending;
  copy.destroy();
  return unchanged;
}

function cacheHydrationEcho(document: Y.Doc, cached: Uint8Array): Uint8Array {
  const echoed: Uint8Array[] = [];
  const capture = (update: Uint8Array) => echoed.push(update);
  document.on('update', capture);
  Y.applyUpdate(document, cached, 'indexeddb-cache');
  document.off('update', capture);
  const [echo] = echoed;
  if (echoed.length !== 1 || !echo)
    throw new Error(`expected one echoed update, saw ${echoed.length}`);
  return echo;
}

function documentWithLongHistory(): Y.Doc {
  const server = busyDocument();
  const writer = peer(5, server);
  const text = writer.getText('content');
  for (let row = 0; row < 400; row++) {
    const link = row % 5 === 0 ? { link: { href: `https://example.com/${row}` } } : undefined;
    text.insert(text.length, `${'tracker row '.repeat(8)}${row}\n`, link);
    if (row % 2 === 1) text.delete(text.length - 40, 30);
  }
  Y.applyUpdate(server, Y.encodeStateAsUpdate(writer, Y.encodeStateVector(server)));
  return server;
}

function busyDocument(): Y.Doc {
  const server = peer(1);
  const writers = [peer(2), peer(3), peer(4)];
  for (let round = 0; round < 200; round++) {
    const writer = writers[round % writers.length];
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(server));
    const text = writer.getText('content');
    text.insert(text.length, `line ${round}\n`, round % 3 === 0 ? { bold: true } : undefined);
    if (round % 4 === 0 && text.length > 8) text.delete(round % 7, 3);
    writer.getMap('meta').set(`k${round % 10}`, round);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(writer));
  }
  return server;
}

describe('a frame for a page name the registry does not hold yet', () => {
  const unregistered = () =>
    createSocketCaptureHook({
      appender,
      registry: { lookupForLoad: () => undefined },
      brainId: brain,
      capacity: db.capacity,
      resolveActor: resolveSocketActorFromContext,
    });

  test("a viewer's empty SyncStep2 is skipped instead of closing its connection", async () => {
    const server = new Y.Doc();
    await expect(
      unregistered()({
        type: SYNC_STEP_2,
        payload: syncStep2(peer(9), server),
        documentName: 'missing',
        context: SOCKET_EDITOR_CONTEXT,
        document: server,
      }),
    ).resolves.toBeUndefined();
  });

  test('a typed edit is refused naming the writer its content would be attributed to, appending nothing', async () => {
    const server = new Y.Doc();
    const writer = peer(9);
    writer.getText('source').insert(0, 'typed');
    const refusal = await unregistered()({
      type: YJS_UPDATE,
      payload: Y.encodeStateAsUpdate(writer),
      documentName: 'missing',
      context: socketEditorContext('principal-editor', 'tab-1'),
      document: server,
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(UnregisteredDocumentEditError);
    expect(refusal).toMatchObject({
      documentName: 'missing',
      writer: { actor: 'principal-editor', session: 'tab-1' },
    });
    expect((await db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  });
});

describe('the socket gate judges redundant frames against the live document', () => {
  test("an idle client's resync heartbeat is skipped without snapshotting the whole document", async () => {
    const server = busyDocument();
    const idleClient = peer(9, server);
    const heartbeat = syncStep2(idleClient, server);
    expect(containedPerSnapshot(server, heartbeat)).toBe(true);
    vi.mocked(Y.snapshot).mockClear();

    for (let tick = 0; tick < 12; tick++) {
      expect(await offer(server, heartbeat)).toBe('skipped');
    }

    expect(Y.snapshot).not.toHaveBeenCalled();
  });

  test('an empty SyncStep2 is skipped without snapshotting the document', async () => {
    const server = busyDocument();
    const empty = syncStep2(peer(9), server);
    expect(empty.byteLength).toBe(2);
    vi.mocked(Y.snapshot).mockClear();

    expect(await offer(server, empty)).toBe('skipped');
    expect(Y.snapshot).not.toHaveBeenCalled();
  });

  test('a SyncStep2 deleting text the server still shows is appended', async () => {
    const server = peer(1);
    server.getText('content').insert(0, 'hello world');
    const client = peer(2, server);
    client.getText('content').delete(5, 6);
    const step2 = syncStep2(client, server);
    expect(Y.decodeUpdate(step2).structs).toHaveLength(0);

    expect(await offer(server, step2)).toBe('appended');
  });

  test('a delete set reaching past the clock the server knows is appended', async () => {
    const author = peer(2);
    author.getText('content').insert(0, 'abc');
    const server = peer(1, author);
    author.getText('content').insert(3, 'def');
    author.getText('content').delete(3, 3);

    expect(await offer(server, deleteSetOnly(author))).toBe('appended');
  });

  test('a delete range the server has only partly deleted is appended', async () => {
    const author = peer(2);
    author.getText('content').insert(0, 'abcdef');
    const server = peer(1, author);
    const client = peer(3, author);
    server.getText('content').delete(0, 2);
    client.getText('content').delete(0, 4);

    expect(await offer(server, deleteSetOnly(client))).toBe('appended');
  });

  test('a hand-built delete set listed out of clock order is appended when it covers live text', async () => {
    const author = peer(2);
    author.getText('content').insert(0, 'abcdef');
    const server = peer(1, author);
    server.getText('content').delete(3, 3);
    const outOfOrder = Uint8Array.of(0, 1, 2, 2, 3, 3, 0, 2);
    expect(containedPerSnapshot(server, outOfOrder)).toBe(false);

    expect(await offer(server, outOfOrder)).toBe('appended');
  });

  test('a delete set the server already subsumes is skipped', async () => {
    const author = peer(2);
    author.getText('content').insert(0, 'abcdef');
    const server = peer(1, author);
    const client = peer(3, author);
    server.getText('content').delete(0, 4);
    client.getText('content').delete(1, 2);

    expect(await offer(server, deleteSetOnly(client))).toBe('skipped');
  });

  test('an update carrying known structs alongside new ones is appended', async () => {
    const client = peer(2);
    client.getText('content').insert(0, 'abc');
    const server = peer(1, client);
    client.getText('content').insert(3, 'def');

    expect(await offer(server, Y.encodeStateAsUpdate(client))).toBe('appended');
  });

  test('a replayed edit the server already holds, insert and delete together, is skipped', async () => {
    const server = peer(1);
    server.getText('content').insert(0, 'hello world');
    const client = peer(2, server);
    const edits: Uint8Array[] = [];
    client.on('update', (update: Uint8Array) => edits.push(update));
    client.transact(() => {
      client.getText('content').insert(0, 'say ');
      client.getText('content').delete(9, 6);
    });
    const [edit] = edits;
    if (!edit) throw new Error('no edit captured');
    Y.applyUpdate(server, edit);

    expect(await offer(server, edit, YJS_UPDATE)).toBe('skipped');
  });

  test("a reopened tab's cached copy of the whole document, echoed as one Update, is skipped", async () => {
    const server = documentWithLongHistory();
    const reopened = peer(9);
    const echo = cacheHydrationEcho(reopened, Y.encodeStateAsUpdate(server));
    expect(echo.byteLength).toBeGreaterThan(32 * 1024);
    expect(Y.decodeUpdate(echo).ds.clients.size).toBeGreaterThan(0);
    expect(containedPerSnapshot(server, echo)).toBe(true);

    expect(await offer(server, echo, YJS_UPDATE)).toBe('skipped');
    expect(await storedRows()).toBe(0);
  });

  test('a cached copy echoed as one Update is appended when it carries an edit the server lacks', async () => {
    const server = documentWithLongHistory();
    const offline = peer(8, server);
    offline.getText('content').insert(0, 'typed while offline ');
    const reopened = peer(9);
    const echo = cacheHydrationEcho(reopened, Y.encodeStateAsUpdate(offline));
    expect(echo.byteLength).toBeGreaterThan(32 * 1024);

    expect(await offer(server, echo, YJS_UPDATE)).toBe('appended');
  });

  test('a frame the document already holds as pending state is skipped, and one that resolves it is appended', async () => {
    const base = peer(2);
    base.getText('content').insert(0, 'never delivered');
    const later = peer(3, base);
    const before = Y.encodeStateVector(later);
    later.getText('content').insert(0, 'depends on it ');
    const hole = Y.encodeStateAsUpdate(later, before);
    const server = peer(1);

    expect(await offer(server, hole, YJS_UPDATE)).toBe('appended');
    Y.applyUpdate(server, hole);
    expect(server.store.pendingStructs).not.toBeNull();
    expect(await offer(server, hole, YJS_UPDATE)).toBe('skipped');
    expect(await offer(server, syncStep2(later, server))).toBe('appended');
  });

  test('agrees with the snapshot containment verdict across random edit histories, counting bytes already held as pending state', async () => {
    const verdicts = { appended: 0, skipped: 0 };
    for (let seed = 1; seed <= 120; seed++) {
      const history = randomHistory(seed);
      for (const [label, update] of history.candidates) {
        const expected =
          containedPerSnapshot(history.server, update) || heldAsPending(history.server, update)
            ? 'skipped'
            : 'appended';
        const actual = await offer(history.server, update);
        verdicts[actual] += 1;
        expect(actual, `seed ${seed}, ${label}`).toBe(expected);
      }
    }
    expect(verdicts.appended).toBeGreaterThan(100);
    expect(verdicts.skipped).toBeGreaterThan(100);
  });
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomHistory(seed: number): {
  server: Y.Doc;
  candidates: Array<[string, Uint8Array]>;
} {
  const random = mulberry32(seed);
  const below = (n: number): number => Math.floor(random() * n);
  const server = peer(1);
  const peers = [peer(2), peer(3), peer(4)];
  const captured: Array<[string, Uint8Array]> = [];
  for (const [index, each] of peers.entries()) {
    each.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== 'sync') captured.push([`peer ${index} edit ${captured.length}`, update]);
    });
  }
  const everyone = [server, ...peers];

  for (let step = 0; step < 40; step++) {
    const actor = everyone[below(everyone.length)];
    const roll = random();
    const text = actor.getText('content');
    if (roll < 0.3) {
      text.insert(below(text.length + 1), 'xyz'.slice(0, 1 + below(3)));
    } else if (roll < 0.5) {
      if (text.length > 0) {
        const at = below(text.length);
        text.delete(at, 1 + below(Math.min(4, text.length - at)));
      }
    } else if (roll < 0.6) {
      const map = actor.getMap('meta');
      if (random() < 0.5) map.set(`k${below(4)}`, below(100));
      else map.delete(`k${below(4)}`);
    } else if (roll < 0.7) {
      const list = actor.getArray<number>('items');
      if (list.length > 0 && random() < 0.4) list.delete(below(list.length), 1);
      else list.insert(below(list.length + 1), [below(100)]);
    } else {
      const other = peers[below(peers.length)];
      const direction = random();
      if (direction < 0.5) {
        Y.applyUpdate(other, syncStep2(server, other), 'sync');
      } else if (captured.length > 0 && direction < 0.75) {
        Y.applyUpdate(server, captured[below(captured.length)][1], 'sync');
      } else {
        Y.applyUpdate(server, syncStep2(other, server), 'sync');
      }
    }
  }

  const candidates: Array<[string, Uint8Array]> = [];
  for (const [index, each] of peers.entries()) {
    candidates.push([`peer ${index} step2`, syncStep2(each, server)]);
    candidates.push([`peer ${index} full state`, Y.encodeStateAsUpdate(each)]);
    candidates.push([`peer ${index} delete set`, deleteSetOnly(each)]);
  }
  candidates.push(['server delete set', deleteSetOnly(server)]);
  for (let pick = 0; pick < 4 && captured.length > 0; pick++) {
    candidates.push(captured[below(captured.length)]);
  }
  if (captured.length > 1) {
    const from = below(captured.length - 1);
    candidates.push([
      `merged edits ${from}..`,
      Y.mergeUpdates(captured.slice(from, from + 1 + below(4)).map(([, update]) => update)),
    ]);
  }
  return { server, candidates };
}
