import {
  documentSavesRefusalClearedNotice,
  documentSavesRefusedNotice,
} from '@inkeep/openknowledge-core/document-save-notices';
import { expect, test } from 'vitest';
import { createDocumentSaveNotices } from './document-save-notices.ts';
import type { DocId } from './storage/doc-id.ts';
import type {
  DocumentLineage,
  SegmentRefusalCause,
  WriteRefusalEvent,
} from './storage/providers.ts';

const REFUSED = documentSavesRefusedNotice('storage-full');
const CLEARED = documentSavesRefusalClearedNotice();

function rig() {
  const lineage: DocumentLineage = { id: 'doc-1' as DocId, epoch: 'epoch-1' };
  const broadcasts: string[] = [];
  const document = {
    lineage: lineage as DocumentLineage | undefined,
    broadcastStateless: (notice: string) => broadcasts.push(notice),
  };
  const held = new Map<string, SegmentRefusalCause>();
  let emit: (lineage: DocumentLineage, event: WriteRefusalEvent) => void = () => {};
  const notices = createDocumentSaveNotices({
    hocuspocus: { documents: new Map([['plan', document]]) as never },
    admission: { residentLineage: (doc) => (doc as unknown as typeof document).lineage },
    registry: { nameForId: (id) => (id === lineage.id ? ('plan' as never) : undefined) },
    persistence: {
      segmentRefusalCause: (l) => held.get(`${l.id}/${l.epoch}`),
      onWriteRefusal: (listener) => {
        emit = listener;
        return () => {
          emit = () => {};
        };
      },
    },
  });
  const connect = async (): Promise<string[]> => {
    const sent: string[] = [];
    await notices.extension.connected?.({
      connection: { document, sendStateless: (notice: string) => sent.push(notice) },
    } as never);
    return sent;
  };
  return {
    lineage,
    document,
    broadcasts,
    notices,
    connect,
    hold: (cause: SegmentRefusalCause) => held.set(`${lineage.id}/${lineage.epoch}`, cause),
    release: () => held.clear(),
    emit: (event: WriteRefusalEvent, at: DocumentLineage = lineage) => emit(at, event),
    unload: () => notices.extension.beforeUnloadDocument?.({ document } as never),
  };
}

test('a write refused for storage tells the open page once, and a landed write clears it', () => {
  const r = rig();

  r.emit({ kind: 'refused', cause: 'capacity' });
  r.emit({ kind: 'refused', cause: 'capacity' });
  r.emit({ kind: 'cleared' });
  r.emit({ kind: 'cleared' });

  expect(r.broadcasts).toEqual([REFUSED, CLEARED]);
});

test('a refusal for another epoch of the page reaches no open editor', () => {
  const r = rig();

  r.emit({ kind: 'refused', cause: 'capacity' }, { ...r.lineage, epoch: 'epoch-0' });

  expect(r.broadcasts).toEqual([]);
});

test('a refusal that is not about storage raises nothing', () => {
  const r = rig();

  r.emit({ kind: 'refused', cause: 'transient' });

  expect(r.broadcasts).toEqual([]);
});

test('a segment held for storage that turns to another cause withdraws the storage notice', async () => {
  const r = rig();
  r.hold('capacity');
  r.emit({ kind: 'refused', cause: 'capacity' });

  r.hold('fence');
  r.emit({ kind: 'refused', cause: 'fence' });
  r.emit({ kind: 'refused', cause: 'fence' });
  expect(r.broadcasts).toEqual([REFUSED, CLEARED]);
  expect(await r.connect()).toEqual([CLEARED]);

  r.release();
  r.emit({ kind: 'cleared' });
  expect(r.broadcasts).toEqual([REFUSED, CLEARED]);
});

test('an editor that connects while writes are held for storage is told saves are refused', async () => {
  const r = rig();
  r.hold('capacity');

  expect(await r.connect()).toEqual([REFUSED]);

  r.release();
  r.emit({ kind: 'cleared' });
  expect(r.broadcasts).toEqual([CLEARED]);
});

test('an editor that connects after a live refusal ended, with nothing held, gets no false notice', async () => {
  const r = rig();
  r.emit({ kind: 'refused', cause: 'capacity' });

  expect(await r.connect()).toEqual([]);

  r.emit({ kind: 'cleared' });
  expect(await r.connect()).toEqual([CLEARED]);
});

test('unloading the page forgets an unfinished live refusal', async () => {
  const r = rig();
  r.emit({ kind: 'refused', cause: 'capacity' });

  await r.unload();
  r.emit({ kind: 'cleared' });

  expect(r.broadcasts).toEqual([REFUSED]);
  expect(await r.connect()).toEqual([]);
});

test('an editor connecting to a page unloaded while still held is told from the held state', async () => {
  const r = rig();
  r.hold('capacity');
  r.emit({ kind: 'refused', cause: 'capacity' });

  await r.unload();

  expect(await r.connect()).toEqual([REFUSED]);
  r.release();
  r.emit({ kind: 'cleared' });
  expect(r.broadcasts).toEqual([REFUSED, CLEARED]);
});

test('destroy stops listening', () => {
  const r = rig();
  r.notices.destroy();

  r.emit({ kind: 'refused', cause: 'capacity' });

  expect(r.broadcasts).toEqual([]);
});
