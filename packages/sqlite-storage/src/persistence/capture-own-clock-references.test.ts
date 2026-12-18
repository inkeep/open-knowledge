import { randomUUID } from 'node:crypto';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from './append.ts';
import { createSocketCaptureHook, UnresolvableItemReferenceError } from './capture.ts';
import { type FramedItem, frameHoldingItem } from './item-frame.test-helper.ts';
import { replayDocState } from './replay.ts';
import { SOCKET_EDITOR_CONTEXT } from './socket-context.test-helper.ts';

const SYNC_STEP_2 = 1;
const YJS_UPDATE = 2;

const CLIENT = 707_070;

const brain = randomUUID();
const doc = parseDocId(randomUUID());
const epoch = randomUUID();

let db: NodeBrainDb;
let appender: UpdateAppender;
let hook: ReturnType<typeof createSocketCaptureHook>;

beforeEach(async () => {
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

function offer(document: Y.Doc, payload: Uint8Array, type: number = YJS_UPDATE): Promise<void> {
  return hook({
    type,
    payload,
    documentName: 'notes.md',
    context: SOCKET_EDITOR_CONTEXT,
    document,
  });
}

async function offerAndApply(server: Y.Doc, frames: readonly Uint8Array[]): Promise<void> {
  for (const frame of frames) {
    await expect(offer(server, frame, SYNC_STEP_2)).resolves.toBeUndefined();
    Y.applyUpdate(server, frame);
  }
}

async function replayedFromStore(): Promise<Y.Doc> {
  const replayed = new Y.Doc();
  await replayDocState(db, replayed, doc, epoch);
  return replayed;
}

type ReferenceKind = 'origin' | 'rightOrigin' | 'parent';

interface ItemReference {
  readonly kind: ReferenceKind;
  readonly item: Y.ID;
  readonly reference: Y.ID;
}

function itemReferences(frames: readonly Uint8Array[]): ItemReference[] {
  const found: ItemReference[] = [];
  for (const frame of frames) {
    for (const struct of Y.decodeUpdate(frame).structs) {
      if (!(struct instanceof Y.Item)) continue;
      const candidates: ReadonlyArray<readonly [ReferenceKind, unknown]> = [
        ['origin', struct.origin],
        ['rightOrigin', struct.rightOrigin],
        ['parent', struct.parent],
      ];
      for (const [kind, reference] of candidates)
        if (reference instanceof Y.ID) found.push({ kind, item: struct.id, reference });
    }
  }
  return found;
}

function mulberry32(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}

const at = (clock: number) => Y.createID(CLIENT, clock);

const SEED_CLIENT = CLIENT + 90;
const EDITOR_CLIENT = CLIENT + 91;
const MISSING_CLIENT = CLIENT + 50;

function pageHoldingPendingItem(): Y.Doc {
  const server = new Y.Doc();
  server.clientID = SEED_CLIENT;
  server.getText('source').insert(0, 'existing text');
  Y.applyUpdate(
    server,
    frameHoldingItem({
      id: at(0),
      origin: Y.createID(MISSING_CLIENT, 0),
      rightOrigin: at(7),
      text: 'z',
    }),
  );
  return server;
}

test.for<{ readonly where: string; readonly item: FramedItem }>([
  { where: 'origin at its own clock', item: { id: at(3), origin: at(3), text: 'abc' } },
  { where: 'origin inside its own span', item: { id: at(3), origin: at(4), text: 'abc' } },
  { where: 'origin past its own span', item: { id: at(3), origin: at(9), text: 'abc' } },
  { where: 'right origin at its own clock', item: { id: at(3), rightOrigin: at(3), text: 'abc' } },
  {
    where: 'right origin inside its own span',
    item: { id: at(3), rightOrigin: at(5), text: 'abc' },
  },
  { where: 'right origin past its own span', item: { id: at(3), rightOrigin: at(9), text: 'abc' } },
  { where: 'parent at its own clock', item: { id: at(3), parent: at(3), text: 'abc' } },
  { where: 'parent inside its own span', item: { id: at(3), parent: at(4), text: 'abc' } },
  { where: 'parent past its own span', item: { id: at(3), parent: at(9), text: 'abc' } },
])('refuses, storing nothing, an item whose $where', async ({ item }) => {
  const server = new Y.Doc();
  server.getText('source').insert(0, 'existing text');

  await expect(offer(server, frameHoldingItem(item))).rejects.toBeInstanceOf(
    UnresolvableItemReferenceError,
  );

  expect(await storedRows()).toBe(0);
  expect(server.getText('source').toString()).toBe('existing text');
});

test('stores frames whose items point back at the clock just before their own, for every kind of reference', async () => {
  const server = new Y.Doc();
  const peer = new Y.Doc();
  peer.clientID = CLIENT;
  const frames: Uint8Array[] = [];
  peer.on('update', (update: Uint8Array) => frames.push(update));
  const source = peer.getText('source');
  source.insert(0, 'abc');
  source.insert(3, 'd');
  source.insert(1, 'x');
  source.insert(1, 'y');
  const paragraph = new Y.XmlElement('paragraph');
  peer.getXmlFragment('content').insert(0, [paragraph]);
  paragraph.insert(0, [new Y.XmlText('para')]);

  const justBehind = itemReferences(frames).filter(
    ({ item, reference }) => reference.client === item.client && reference.clock === item.clock - 1,
  );
  expect(new Set(justBehind.map(({ kind }) => kind))).toEqual(
    new Set(['origin', 'rightOrigin', 'parent']),
  );

  await offerAndApply(server, frames);

  expect(await storedRows()).toBe(frames.length);
  const replayed = await replayedFromStore();
  expect(replayed.getText('source').toString()).toBe('ayxbcd');
  expect(replayed.getXmlFragment('content').toString()).toBe(
    peer.getXmlFragment('content').toString(),
  );
});

test('accepts every frame that randomized three-client editing produces, and the stored rows replay to the same text, content, map and list as the live document', async () => {
  const random = mulberry32(13_420);
  const server = new Y.Doc();
  const peers = ['a', 'bbb', 'cccccccccccc'].map((typing, index) => {
    const doc = new Y.Doc();
    doc.clientID = CLIENT + index + 1;
    return { doc, typing };
  });
  const frames: Uint8Array[] = [];
  for (const { doc } of peers) doc.on('update', (update: Uint8Array) => frames.push(update));
  const pick = () => {
    const peer = peers[random(peers.length)];
    if (peer === undefined) throw new Error('no peer at the drawn index');
    return peer;
  };

  for (let step = 0; step < 600; step++) {
    const { doc: peer, typing } = pick();
    const source = peer.getText('source');
    const content = peer.getXmlFragment('content');
    const list = peer.getArray<Y.Map<string>>('list');
    switch (random(7)) {
      case 0:
        source.insert(random(source.length + 1), typing);
        break;
      case 1:
        if (source.length > 0)
          source.delete(random(source.length), 1 + random(Math.min(3, source.length)));
        break;
      case 2:
        peer.getMap('meta').set(`key-${random(4)}`, `value-${random(5)}`);
        break;
      case 3: {
        const paragraph = new Y.XmlElement('paragraph');
        content.insert(random(content.length + 1), [paragraph]);
        paragraph.insert(0, [new Y.XmlText('para')]);
        break;
      }
      case 4: {
        const paragraph = content.length > 0 ? content.get(random(content.length)) : undefined;
        const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
        if (text instanceof Y.XmlText) text.insert(random(text.length + 1), 'q');
        break;
      }
      case 5:
        if (list.length === 0 || random(3) === 0)
          list.insert(random(list.length + 1), [new Y.Map()]);
        else list.get(random(list.length)).set(`entry-${step}`, `typed at step ${step}`);
        break;
      default: {
        const from = pick().doc;
        const to = pick().doc;
        if (from !== to) Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
      }
    }
  }
  frames.push(Y.mergeUpdates(frames), ...peers.map(({ doc }) => Y.encodeStateAsUpdate(doc)));

  const references = itemReferences(frames);
  const ownClientBehind = references.filter(
    ({ item, reference }) => reference.client === item.client && reference.clock < item.clock,
  );
  const otherClientAtOrAhead = references.filter(
    ({ item, reference }) => reference.client !== item.client && reference.clock >= item.clock,
  );
  expect(new Set(ownClientBehind.map(({ kind }) => kind))).toEqual(
    new Set(['origin', 'rightOrigin', 'parent']),
  );
  expect(new Set(otherClientAtOrAhead.map(({ kind }) => kind))).toEqual(
    new Set(['origin', 'rightOrigin', 'parent']),
  );

  await offerAndApply(server, frames);

  expect(await storedRows()).toBeGreaterThan(0);
  const replayed = await replayedFromStore();
  expect(replayed.getText('source').toString()).toBe(server.getText('source').toString());
  expect(replayed.getXmlFragment('content').toString()).toBe(
    server.getXmlFragment('content').toString(),
  );
  expect(replayed.getMap('meta').toJSON()).toEqual(server.getMap('meta').toJSON());
  expect(replayed.getArray('list').toJSON()).toEqual(server.getArray('list').toJSON());
});

test('lets an editor echo back an unresolvable item the page already holds as pending, storing nothing, while a new one is still refused', async () => {
  const server = pageHoldingPendingItem();
  expect(server.store.pendingStructs).not.toBeNull();

  const editor = new Y.Doc();
  Y.applyUpdate(editor, Y.encodeStateAsUpdate(server));
  const echo = Y.encodeStateAsUpdate(editor, Y.encodeStateVector(server));
  expect(
    itemReferences([echo]).some(
      ({ item, reference }) =>
        item.client === CLIENT && reference.client === CLIENT && reference.clock >= item.clock,
    ),
  ).toBe(true);

  await expect(offer(server, echo, SYNC_STEP_2)).resolves.toBeUndefined();
  expect(await storedRows()).toBe(0);

  const fresh = frameHoldingItem({ id: at(20), rightOrigin: at(25), text: 'w' });
  await expect(offer(server, fresh, SYNC_STEP_2)).rejects.toBeInstanceOf(
    UnresolvableItemReferenceError,
  );
  expect(await storedRows()).toBe(0);
});

test('stores an offline edit that reaches the page in one reconnect frame with a pending item the page already holds', async () => {
  const server = pageHoldingPendingItem();
  expect(server.store.pendingStructs).not.toBeNull();
  const editor = new Y.Doc();
  editor.clientID = EDITOR_CLIENT;
  Y.applyUpdate(editor, Y.encodeStateAsUpdate(server));
  editor.getMap('meta').set('written', 'while detached');

  const reconnect = Y.encodeStateAsUpdate(editor, Y.encodeStateVector(server));
  const clients = new Set(Y.decodeUpdate(reconnect).structs.map((struct) => struct.id.client));
  expect(clients).toEqual(new Set([CLIENT, EDITOR_CLIENT]));

  await expect(offer(server, reconnect, SYNC_STEP_2)).resolves.toBeUndefined();
  Y.applyUpdate(server, reconnect);

  expect(await storedRows()).toBe(1);
  expect((await replayedFromStore()).getMap('meta').toJSON()).toEqual({
    written: 'while detached',
  });
});

test('refuses, storing nothing, an item at a clock the page already holds that names a later clock than the page has', async () => {
  const server = new Y.Doc();
  server.clientID = CLIENT;
  server.getText('source').insert(0, 'typed by the item client');
  const covered = frameHoldingItem({ id: at(2), rightOrigin: at(40), text: 'x' });
  const live = new Y.Doc();
  Y.applyUpdate(live, Y.encodeStateAsUpdate(server));
  expect(() => Y.applyUpdate(live, covered)).toThrow();

  await expect(offer(server, covered, SYNC_STEP_2)).rejects.toBeInstanceOf(
    UnresolvableItemReferenceError,
  );
  expect(await storedRows()).toBe(0);
});

test('refuses, storing nothing, an item at a pending clock the page holds whose references differ from the held item', async () => {
  const server = pageHoldingPendingItem();
  const altered = frameHoldingItem({
    id: at(0),
    origin: Y.createID(MISSING_CLIENT, 0),
    rightOrigin: at(9),
    text: 'z',
  });

  await expect(offer(server, altered, SYNC_STEP_2)).rejects.toBeInstanceOf(
    UnresolvableItemReferenceError,
  );
  expect(await storedRows()).toBe(0);
});
