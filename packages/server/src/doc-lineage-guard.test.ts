import { type beforeSyncPayload, IncomingMessage, MessageType } from '@hocuspocus/server';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { HocuspocusAuthRejection, LINEAGE_EPOCH_KEY } from './auth-token-schema.ts';
import {
  createDocLineageFrameGuard,
  type DocLineage,
  type DocLineageGuardDeps,
  lineageOfLoadedDoc,
  runDocLineageGuard,
} from './doc-lineage-guard.ts';
import { encodeEpochCarrier } from './epoch-carrier.ts';
import {
  anchoredStampWriteFrame,
  editFrame,
  restatedStampFrame,
  stampDeletionFrame,
  stampWriteFrame,
  textUnderStampClientFrame,
  wholeCacheEchoFrame,
} from './lineage-stamp-frames.test-helper.ts';
import { getMetrics, resetMetrics } from './metrics.ts';
import { parseRoomName } from './room-name.ts';

const NOTES_ROOM = parseRoomName('notes/a.md');
const SYSTEM_ROOM = parseRoomName('__system__');
const docs: Y.Doc[] = [];

function liveDoc(epoch?: unknown): Y.Doc {
  const doc = new Y.Doc();
  docs.push(doc);
  if (epoch !== undefined) {
    doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, epoch);
  }
  return doc;
}

function depsFor(doc: Y.Doc | undefined): DocLineageGuardDeps {
  return { getLoadedDoc: () => doc };
}

function expectRejection(fn: () => void): HocuspocusAuthRejection {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(HocuspocusAuthRejection);
  return caught as HocuspocusAuthRejection;
}

beforeEach(() => {
  resetMetrics();
});

afterEach(() => {
  while (docs.length > 0) {
    docs.pop()?.destroy();
  }
  resetMetrics();
});

describe('runDocLineageGuard', () => {
  test('admits absent and empty claims unconditionally, even for unloaded docs', () => {
    expect(() => runDocLineageGuard(NOTES_ROOM, undefined, depsFor(undefined))).not.toThrow();
    expect(() => runDocLineageGuard(NOTES_ROOM, '', depsFor(undefined))).not.toThrow();
  });

  test('short-circuits the system document before any document lookup', () => {
    const deps: DocLineageGuardDeps = {
      getLoadedDoc: () => {
        throw new Error('must not be consulted for synthetic docs');
      },
    };
    expect(() => runDocLineageGuard(SYSTEM_ROOM, 'epoch-1', deps)).not.toThrow();
  });

  test('rejects a claim against an unloaded doc (stale by construction)', () => {
    const err = expectRejection(() =>
      runDocLineageGuard(NOTES_ROOM, 'epoch-1', depsFor(undefined)),
    );
    expect(err.kind).toBe('doc-lineage-mismatch');
    expect(err.payload).toBeUndefined();
    expect(err.reason).toBe('doc-lineage-mismatch');
  });

  test('rejects when the live doc carries no epoch', () => {
    const err = expectRejection(() =>
      runDocLineageGuard(NOTES_ROOM, 'epoch-1', depsFor(liveDoc())),
    );
    expect(err.kind).toBe('doc-lineage-mismatch');
  });

  test('rejects when the live epoch is the empty string and a claim is present', () => {
    const err = expectRejection(() =>
      runDocLineageGuard(NOTES_ROOM, 'epoch-1', depsFor(liveDoc(''))),
    );
    expect(err.kind).toBe('doc-lineage-mismatch');
  });

  test('rejects when the live epoch differs from the claim', () => {
    const err = expectRejection(() =>
      runDocLineageGuard(NOTES_ROOM, 'epoch-old', depsFor(liveDoc('epoch-new'))),
    );
    expect(err.kind).toBe('doc-lineage-mismatch');
  });

  test('rejects when the live epoch is present but not a string', () => {
    const err = expectRejection(() => runDocLineageGuard(NOTES_ROOM, '42', depsFor(liveDoc(42))));
    expect(err.kind).toBe('doc-lineage-mismatch');
  });

  test('admits when the claim matches the live epoch exactly', () => {
    expect(() =>
      runDocLineageGuard(NOTES_ROOM, 'epoch-1', depsFor(liveDoc('epoch-1'))),
    ).not.toThrow();
  });

  test('admits a claim against an unloaded doc when the durable epoch matches', () => {
    const deps: DocLineageGuardDeps = {
      getLoadedDoc: () => undefined,
      getDurableEpoch: () => 'epoch-durable',
    };
    expect(() => runDocLineageGuard(NOTES_ROOM, 'epoch-durable', deps)).not.toThrow();
    expect(getMetrics().authDocLineageMismatchCount).toBe(0);
  });

  test('rejects a claim against an unloaded doc when the durable epoch differs', () => {
    const deps: DocLineageGuardDeps = {
      getLoadedDoc: () => undefined,
      getDurableEpoch: () => 'epoch-durable',
    };
    const err = expectRejection(() => runDocLineageGuard(NOTES_ROOM, 'epoch-stale', deps));
    expect(err.kind).toBe('doc-lineage-mismatch');
    expect(getMetrics().authDocLineageMismatchCount).toBe(1);
  });

  test('rejects a claim against an unloaded doc the oracle does not know', () => {
    const deps: DocLineageGuardDeps = {
      getLoadedDoc: () => undefined,
      getDurableEpoch: () => undefined,
    };
    const err = expectRejection(() => runDocLineageGuard(NOTES_ROOM, 'epoch-1', deps));
    expect(err.kind).toBe('doc-lineage-mismatch');
  });

  test('rejects an unloaded claim against an empty-string durable epoch', () => {
    const deps: DocLineageGuardDeps = {
      getLoadedDoc: () => undefined,
      getDurableEpoch: () => '',
    };
    expectRejection(() => runDocLineageGuard(NOTES_ROOM, 'epoch-1', deps));
  });

  test('consults the live epoch, not the oracle, once a doc is loaded', () => {
    const deps: DocLineageGuardDeps = {
      getLoadedDoc: () => liveDoc('epoch-live'),
      getDurableEpoch: () => 'epoch-claim',
    };
    expectRejection(() => runDocLineageGuard(NOTES_ROOM, 'epoch-claim', deps));
  });

  test('admits (fail-open) when the dependency throws unexpectedly', () => {
    const deps: DocLineageGuardDeps = {
      getLoadedDoc: () => {
        throw new Error('synthetic registry failure');
      },
    };
    expect(() => runDocLineageGuard(NOTES_ROOM, 'epoch-1', deps)).not.toThrow();
  });

  test('increments the mismatch counter on each rejection arm', () => {
    expectRejection(() => runDocLineageGuard(NOTES_ROOM, 'epoch-1', depsFor(undefined)));
    expect(getMetrics().authDocLineageMismatchCount).toBe(1);
    expectRejection(() =>
      runDocLineageGuard(NOTES_ROOM, 'epoch-old', depsFor(liveDoc('epoch-new'))),
    );
    expect(getMetrics().authDocLineageMismatchCount).toBe(2);
    expect(getMetrics().authDocLineageGuardErrors).toBe(0);
  });

  test('does not increment any counter on admits (absent claim, synthetic doc, exact match)', () => {
    runDocLineageGuard(NOTES_ROOM, undefined, depsFor(undefined));
    runDocLineageGuard(SYSTEM_ROOM, 'epoch-1', depsFor(undefined));
    runDocLineageGuard(NOTES_ROOM, 'epoch-1', depsFor(liveDoc('epoch-1')));
    expect(getMetrics().authDocLineageMismatchCount).toBe(0);
    expect(getMetrics().authDocLineageGuardErrors).toBe(0);
  });

  test('increments the guard-error counter on fail-open, not the mismatch counter', () => {
    const deps: DocLineageGuardDeps = {
      getLoadedDoc: () => {
        throw new Error('synthetic registry failure');
      },
    };
    runDocLineageGuard(NOTES_ROOM, 'epoch-1', deps);
    expect(getMetrics().authDocLineageGuardErrors).toBe(1);
    expect(getMetrics().authDocLineageMismatchCount).toBe(0);
  });

  test('HocuspocusAuthRejection rethrow path does NOT increment the guard-error counter', () => {
    expectRejection(() => runDocLineageGuard(NOTES_ROOM, 'epoch-1', depsFor(undefined)));
    expect(getMetrics().authDocLineageGuardErrors).toBe(0);
  });
});

test('LINEAGE_EPOCH_KEY wire value is stable', () => {
  expect(LINEAGE_EPOCH_KEY).toBe('epoch');
});

function lineageDoc(lineage: DocLineage, carrierClient: number, text = ''): Y.Doc {
  const carrier = new Y.Doc();
  carrier.clientID = carrierClient;
  carrier.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, lineage.epoch);
  if (lineage.docId !== undefined)
    carrier.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, lineage.docId);
  const doc = new Y.Doc();
  docs.push(doc);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(carrier));
  carrier.destroy();
  if (text.length > 0) doc.getText('source').insert(0, text);
  return doc;
}

function syncStep2From(client: Y.Doc, server: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(client, Y.encodeStateVector(server));
}

const current: DocLineage = { epoch: 'epoch-current', docId: 'doc-current' };
const replaced: DocLineage = { epoch: 'epoch-replaced', docId: 'doc-replaced' };

function frame(
  documentName: string,
  document: Y.Doc,
  type: number,
  payload: Uint8Array,
): { payload: beforeSyncPayload; sent: Uint8Array[] } {
  const sent: Uint8Array[] = [];
  const connection = {
    messageAddress: documentName,
    send: (message: Uint8Array) => sent.push(message),
  };
  return {
    payload: {
      documentName,
      document,
      type,
      payload,
      connection,
    } as unknown as beforeSyncPayload,
    sent,
  };
}

async function offerUpdate(lineage: DocLineage, server: Y.Doc, update: Uint8Array) {
  const guard = createDocLineageFrameGuard({ lineageOf: () => lineage });
  const { payload, sent } = frame('notes/a', server, messageYjsUpdate, update);
  const outcome = await Promise.resolve(guard.beforeSync?.(payload)).then(
    () => 'admitted',
    (error: unknown) =>
      error instanceof HocuspocusAuthRejection ? `refused: ${error.reason}` : String(error),
  );
  return { outcome, sent: sent.length };
}

describe('foreign lineage state at the frame guard', () => {
  async function offered(server: Y.Doc, payload: Uint8Array, lineage: DocLineage) {
    const { outcome } = await offerUpdate(lineage, server, payload);
    return { outcome, foreignFrames: getMetrics().docLineageForeignFrameCount };
  }

  test("a stale tab's state for a replaced document is refused as foreign to the document now at that path", async () => {
    const server = lineageDoc(current, 11, '# Current\n');
    const staleTab = lineageDoc(replaced, 22, '# Replaced tracker\n');
    expect(await offered(server, syncStep2From(staleTab, server), current)).toEqual({
      outcome: 'refused: doc-lineage-mismatch',
      foreignFrames: 1,
    });
    expect(await offered(server, Y.encodeStateAsUpdate(staleTab), current)).toEqual({
      outcome: 'refused: doc-lineage-mismatch',
      foreignFrames: 2,
    });
  });

  test('a tab of the same document is admitted, whether it sends edits or echoes its whole cache', async () => {
    const server = lineageDoc(current, 11, '# Current\n');
    const tab = new Y.Doc();
    docs.push(tab);
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(server));
    tab.getText('source').insert(0, 'Typed offline. ');
    expect(await offered(server, syncStep2From(tab, server), current)).toEqual({
      outcome: 'admitted',
      foreignFrames: 0,
    });
    expect(await offered(server, Y.encodeStateAsUpdate(tab), current)).toEqual({
      outcome: 'admitted',
      foreignFrames: 0,
    });
  });

  test('a lineage entry the document already holds is not refused again', async () => {
    const server = lineageDoc(current, 11, '# Current\n');
    const staleTab = lineageDoc(replaced, 22, '# Replaced tracker\n');
    Y.applyUpdate(server, Y.encodeStateAsUpdate(staleTab));
    const tab = new Y.Doc();
    docs.push(tab);
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(server));
    tab.getText('source').insert(0, 'Edit on an already merged document. ');
    expect(await offered(server, Y.encodeStateAsUpdate(tab), current)).toEqual({
      outcome: 'admitted',
      foreignFrames: 0,
    });
  });

  test('the same epoch under another document id is foreign when the document id is known, and a stamp rewrite when it is not', async () => {
    const server = lineageDoc(current, 11);
    const other = lineageDoc({ epoch: current.epoch, docId: 'doc-other' }, 33);
    expect(await offered(server, syncStep2From(other, server), current)).toEqual({
      outcome: 'refused: doc-lineage-mismatch',
      foreignFrames: 1,
    });
    expect(
      await offered(server, syncStep2From(other, server), {
        epoch: current.epoch,
        docId: undefined,
      }),
    ).toEqual({ outcome: 'refused: doc-lineage-mismatch', foreignFrames: 1 });
    expect(getMetrics().docLineageStampRewriteCount).toBe(1);
  });

  test('a replaced lineage whose epoch was later overwritten is still foreign', async () => {
    const server = lineageDoc(current, 11);
    const staleTab = lineageDoc(replaced, 22);
    staleTab.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, current.epoch);
    staleTab.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, current.docId);
    expect(await offered(server, syncStep2From(staleTab, server), current)).toEqual({
      outcome: 'refused: doc-lineage-mismatch',
      foreignFrames: 1,
    });
  });

  test('frames with no lineage entries and undecodable frames pass the guard to the rest of the pipeline', async () => {
    const server = lineageDoc(current, 11);
    const typist = new Y.Doc();
    docs.push(typist);
    typist.getText('source').insert(0, 'notes about the lifecycle of a launch');
    expect(await offered(server, Y.encodeStateAsUpdate(typist), current)).toEqual({
      outcome: 'admitted',
      foreignFrames: 0,
    });
    const garbage = new TextEncoder().encode('\u00ff\u00fflifecycle\u00ff');
    expect(await offered(server, garbage, current)).toEqual({
      outcome: 'admitted',
      foreignFrames: 0,
    });
  });
});

describe('createDocLineageFrameGuard', () => {
  function permissionDeniedReason(message: Uint8Array): { address: string; reason: string } {
    const incoming = new IncomingMessage(message);
    const address = incoming.readVarString();
    expect(incoming.readVarUint()).toBe(MessageType.Auth);
    expect(incoming.readVarUint()).toBe(1);
    return { address, reason: incoming.readVarString() };
  }

  test("refuses a stale tab's foreign state and tells it to reload", async () => {
    const server = lineageDoc(current, 11, '# Current\n');
    const staleTab = lineageDoc(replaced, 22, '# Replaced tracker\n');
    const guard = createDocLineageFrameGuard({ lineageOf: () => current });
    for (const type of [messageYjsSyncStep2, messageYjsUpdate]) {
      const { payload, sent } = frame(
        'projects/launch-tracker',
        server,
        type,
        syncStep2From(staleTab, server),
      );
      let caught: unknown;
      try {
        await guard.beforeSync?.(payload);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HocuspocusAuthRejection);
      expect((caught as HocuspocusAuthRejection).reason).toBe('doc-lineage-mismatch');
      expect(sent).toHaveLength(1);
      expect(permissionDeniedReason(sent[0] as Uint8Array)).toEqual({
        address: 'projects/launch-tracker',
        reason: 'doc-lineage-mismatch',
      });
    }
    expect(getMetrics().docLineageForeignFrameCount).toBe(2);
    expect(server.getText('source').toString()).toBe('# Current\n');
  });

  test('admits same-document frames, sync step 1, synthetic docs and unregistered names', async () => {
    const server = lineageDoc(current, 11, '# Current\n');
    const staleTab = lineageDoc(replaced, 22, '# Replaced tracker\n');
    const foreign = syncStep2From(staleTab, server);
    const tab = new Y.Doc();
    docs.push(tab);
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(server));
    tab.getText('source').insert(0, 'Typed. ');
    const consulted: string[] = [];
    const guard = createDocLineageFrameGuard({
      lineageOf: (name) => {
        consulted.push(name);
        return name === 'unregistered' ? undefined : current;
      },
    });
    const admitted = [
      frame('notes/a', server, messageYjsUpdate, syncStep2From(tab, server)),
      frame('notes/a', server, messageYjsSyncStep1, foreign),
      frame('__system__', server, messageYjsSyncStep2, foreign),
      frame('unregistered', server, messageYjsSyncStep2, foreign),
    ];
    for (const { payload, sent } of admitted) {
      await expect(guard.beforeSync?.(payload)).resolves.toBeUndefined();
      expect(sent).toHaveLength(0);
    }
    expect(consulted).toEqual(['notes/a', 'unregistered']);
    expect(getMetrics().docLineageForeignFrameCount).toBe(0);
  });

  async function refusal(
    guard: ReturnType<typeof createDocLineageFrameGuard>,
    attempt: { payload: beforeSyncPayload; sent: Uint8Array[] },
  ): Promise<unknown> {
    try {
      await guard.beforeSync?.(attempt.payload);
    } catch (error) {
      return error;
    }
    return undefined;
  }

  test('a client that already sent foreign state is refused at its next sync step 1, before either side sends a document', async () => {
    const server = lineageDoc(current, 11, '# Current\n');
    const staleDaemon = lineageDoc(replaced, 22, '# Replaced tracker\n');
    const guard = createDocLineageFrameGuard({ lineageOf: () => current });

    const firstHello = frame(
      'projects/launch-tracker',
      server,
      messageYjsSyncStep1,
      Y.encodeStateVector(staleDaemon),
    );
    expect(await refusal(guard, firstHello)).toBeUndefined();
    const upload = frame(
      'projects/launch-tracker',
      server,
      messageYjsSyncStep2,
      syncStep2From(staleDaemon, server),
    );
    expect(await refusal(guard, upload)).toBeInstanceOf(HocuspocusAuthRejection);
    Y.applyUpdate(staleDaemon, Y.encodeStateAsUpdate(server));

    const reconnect = frame(
      'projects/launch-tracker',
      server,
      messageYjsSyncStep1,
      Y.encodeStateVector(staleDaemon),
    );
    const refused = await refusal(guard, reconnect);
    expect(refused).toBeInstanceOf(HocuspocusAuthRejection);
    expect((refused as HocuspocusAuthRejection).reason).toBe('doc-lineage-mismatch');
    expect(reconnect.sent).toHaveLength(1);
    expect(permissionDeniedReason(reconnect.sent[0] as Uint8Array)).toEqual({
      address: 'projects/launch-tracker',
      reason: 'doc-lineage-mismatch',
    });
    expect(getMetrics().docLineageForeignFrameCount).toBe(2);

    const elsewhere = frame(
      'projects/log',
      lineageDoc(current, 33, '# Log\n'),
      messageYjsSyncStep1,
      Y.encodeStateVector(staleDaemon),
    );
    expect(await refusal(guard, elsewhere)).toBeUndefined();
    expect(server.getText('source').toString()).toBe('# Current\n');
  });

  test('after refusing a stale client, sync step 1 from clients of the current document is still admitted', async () => {
    const server = lineageDoc(current, 11, '# Current\n');
    const staleDaemon = lineageDoc(replaced, 22, '# Replaced tracker\n');
    const guard = createDocLineageFrameGuard({ lineageOf: () => current });
    await refusal(
      guard,
      frame('notes/a', server, messageYjsSyncStep2, syncStep2From(staleDaemon, server)),
    );

    const offlineTab = new Y.Doc();
    docs.push(offlineTab);
    Y.applyUpdate(offlineTab, Y.encodeStateAsUpdate(server));
    offlineTab.getText('source').insert(0, 'Typed offline. ');
    const freshTab = new Y.Doc();
    docs.push(freshTab);
    const hellos = [
      frame('notes/a', server, messageYjsSyncStep1, Y.encodeStateVector(offlineTab)),
      frame('notes/a', server, messageYjsSyncStep1, Y.encodeStateVector(freshTab)),
      frame('notes/a', server, messageYjsSyncStep1, new Uint8Array([0xff, 0xff, 0xff])),
    ];
    for (const hello of hellos) {
      expect(await refusal(guard, hello)).toBeUndefined();
      expect(hello.sent).toHaveLength(0);
    }
    expect(getMetrics().docLineageForeignFrameCount).toBe(1);
  });

  test("a server with no durable lineage refuses a tab holding an earlier load's state and admits tabs of the loaded document", async () => {
    const firstLoad = lineageDoc({ epoch: 'load-1', docId: undefined }, 11, '# Tracker\n');
    const staleTab = new Y.Doc();
    docs.push(staleTab);
    Y.applyUpdate(staleTab, Y.encodeStateAsUpdate(firstLoad));
    const secondLoad = lineageDoc({ epoch: 'load-2', docId: undefined }, 44, '# Tracker\n');
    const tab = new Y.Doc();
    docs.push(tab);
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(secondLoad));
    tab.getText('source').insert(0, 'Typed. ');
    const guard = createDocLineageFrameGuard({
      lineageOf: (_name, document) => lineageOfLoadedDoc(document),
    });

    const refused = frame(
      'notes/a',
      secondLoad,
      messageYjsSyncStep2,
      syncStep2From(staleTab, secondLoad),
    );
    await expect(guard.beforeSync?.(refused.payload)).rejects.toBeInstanceOf(
      HocuspocusAuthRejection,
    );
    expect(refused.sent).toHaveLength(1);

    const admitted = frame('notes/a', secondLoad, messageYjsUpdate, syncStep2From(tab, secondLoad));
    await expect(guard.beforeSync?.(admitted.payload)).resolves.toBeUndefined();
    const unminted = frame(
      'notes/a',
      liveDoc(),
      messageYjsSyncStep2,
      Y.encodeStateAsUpdate(staleTab),
    );
    await expect(guard.beforeSync?.(unminted.payload)).resolves.toBeUndefined();
    expect(getMetrics().docLineageForeignFrameCount).toBe(1);
    expect(secondLoad.getText('source').toString()).toBe('# Tracker\n');
  });
});

describe('the lineage stamp', () => {
  function stampedDoc(lineage: { epoch: string; docId: string }, text: string): Y.Doc {
    const doc = new Y.Doc();
    docs.push(doc);
    Y.applyUpdate(doc, encodeEpochCarrier(lineage.docId, lineage.epoch));
    doc.getText('source').insert(0, text);
    return doc;
  }

  const stamp = { epoch: 'epoch-current', docId: 'doc-current' };

  function offer(server: Y.Doc, payload: Uint8Array) {
    return offerUpdate(stamp, server, payload);
  }

  function restatedByNewClient(doc: Y.Doc): Uint8Array {
    const restating = new Y.Doc();
    restating.clientID = 9090;
    restating.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, stamp.epoch);
    restating.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, stamp.docId);
    const frame = Y.mergeUpdates([Y.encodeStateAsUpdate(restating), editFrame(doc, 'Typed. ')]);
    restating.destroy();
    return frame;
  }

  const rewrites: readonly (readonly [string, (doc: Y.Doc) => Uint8Array])[] = [
    ['restates the stamp at its own ids', (doc) => restatedStampFrame(doc, replaced, 'Typed. ')],
    [
      'types under the stamp client past the stamp',
      (doc) => textUnderStampClientFrame(doc, 'TYPED'),
    ],
    [
      'sets the epoch in a client transaction',
      (doc) => stampWriteFrame(doc, LINEAGE_EPOCH_KEY, 'rewritten', 'Typed. '),
    ],
    [
      'sets the document id in a client transaction',
      (doc) => stampWriteFrame(doc, LINEAGE_DOC_ID_KEY, 'doc-rewritten', 'Typed. '),
    ],
    [
      'anchors a value after the epoch',
      (doc) =>
        anchoredStampWriteFrame(doc, LINEAGE_EPOCH_KEY, 'anchored', {
          client: 9090,
          anchor: 'origin',
        }),
    ],
    [
      'anchors a value before the epoch',
      (doc) =>
        anchoredStampWriteFrame(doc, LINEAGE_EPOCH_KEY, 'anchored', {
          client: 9090,
          anchor: 'right-origin',
        }),
    ],
    ['deletes the epoch', (doc) => stampDeletionFrame(doc, LINEAGE_EPOCH_KEY)],
    ['deletes the document id', (doc) => stampDeletionFrame(doc, LINEAGE_DOC_ID_KEY)],
    ['restates the current values from a new client', restatedByNewClient],
  ];

  test.for(rewrites)(
    'a frame that %s is refused and counted apart from foreign state',
    async ([, frameOf]) => {
      const server = stampedDoc(stamp, '# Current\n');

      expect(await offer(server, frameOf(server))).toEqual({
        outcome: 'refused: doc-lineage-mismatch',
        sent: 1,
      });
      expect(getMetrics().docLineageStampRewriteCount).toBe(1);
      expect(getMetrics().docLineageForeignFrameCount).toBe(0);
    },
  );

  test('a struct that runs past a stamp entry merged from earlier history is refused', async () => {
    const server = stampedDoc(stamp, '# Current\n');
    Y.applyUpdate(server, Y.encodeStateAsUpdate(lineageDoc(replaced, 22)));
    const typist = new Y.Doc();
    docs.push(typist);
    typist.clientID = 22;
    typist.getText('source').insert(0, 'run past the entry');

    expect(await offer(server, Y.encodeStateAsUpdate(typist))).toEqual({
      outcome: 'refused: doc-lineage-mismatch',
      sent: 1,
    });
    expect(getMetrics().docLineageStampRewriteCount).toBe(1);
  });

  test('edits, whole-cache echoes and echoes of earlier merged history are admitted', async () => {
    const server = stampedDoc(stamp, '# Current\n');
    const merged = stampedDoc(stamp, '# Merged\n');
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(lineageDoc(replaced, 22)));

    expect(await offer(server, editFrame(server, 'Typed. '))).toEqual({
      outcome: 'admitted',
      sent: 0,
    });
    expect(await offer(server, wholeCacheEchoFrame(server, 'Typed offline. '))).toEqual({
      outcome: 'admitted',
      sent: 0,
    });
    expect(await offer(merged, wholeCacheEchoFrame(merged, 'Typed after a merge. '))).toEqual({
      outcome: 'admitted',
      sent: 0,
    });
    expect(getMetrics().docLineageStampRewriteCount).toBe(0);
    expect(getMetrics().docLineageForeignFrameCount).toBe(0);
  });
});

describe('lineageOfLoadedDoc', () => {
  test('reads the epoch the loaded document carries, with no document id', () => {
    expect(lineageOfLoadedDoc(liveDoc('epoch-1'))).toEqual({ epoch: 'epoch-1', docId: undefined });
  });

  test('a document with no usable epoch has no lineage', () => {
    expect(lineageOfLoadedDoc(liveDoc())).toBeUndefined();
    expect(lineageOfLoadedDoc(liveDoc(''))).toBeUndefined();
    expect(lineageOfLoadedDoc(liveDoc(7))).toBeUndefined();
  });
});
