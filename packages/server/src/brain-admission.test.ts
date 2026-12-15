import { Document } from '@hocuspocus/server';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { admissionRefusalOf, admitResidentDocument } from './brain-admission.ts';
import { BrainBusyError } from './brain-work-budget.ts';
import {
  type AdmissionTimers,
  DocumentAdmission,
  RebuildBusyError,
  StaleDocumentLoadError,
} from './document-admission.ts';
import { parseDocId } from './storage/doc-id.ts';
import { DocumentClosingError } from './storage/providers.ts';

const NOTES = storedDocumentPath('notes.md');
const DOC = parseDocId('doc-notes');
const LINEAGE = { id: DOC, epoch: 'epoch-1' };
const ADMISSION_WAIT_MS = 1_000;

function manualTimers() {
  const pending = new Map<number, { readonly run: () => void; readonly ms: number }>();
  let next = 1;
  const timers: AdmissionTimers = {
    setTimeout(run, ms) {
      const handle = next++;
      pending.set(handle, { run, ms });
      return handle;
    },
    clearTimeout(handle) {
      pending.delete(handle as number);
    },
  };
  return {
    timers,
    fire(ms: number) {
      const due = [...pending].filter(([, timer]) => timer.ms === ms);
      for (const [handle] of due) pending.delete(handle);
      for (const [, { run }] of due) run();
      return due.length;
    },
  };
}

function rig() {
  const clock = manualTimers();
  const admission = new DocumentAdmission({
    registry: {
      idForPath: (name) => (name === NOTES ? DOC : undefined),
      pathForId: (id) => (id === DOC ? NOTES : undefined),
      list: () => [NOTES],
      currentEpochForPath: (name) => (name === NOTES ? LINEAGE.epoch : undefined),
    },
    persistence: {
      settleDocument: async () => true,
      segmentRefusing: () => false,
      reconcileResident: async () => ({ ok: true, seq: 1 }),
    },
    bridge: { state: () => 'clean', clearFailure: () => true },
    timers: clock.timers,
    admissionWaitMs: ADMISSION_WAIT_MS,
  });
  const document = new Document(NOTES);
  admission.loaded(document, LINEAGE, 1);
  const hocuspocus = { documents: new Map<string, Document>([[NOTES, document]]) };
  const retired: [string, Document][] = [];
  const retire = async (name: string, resident: Document) => {
    retired.push([name, resident]);
  };
  return {
    admission,
    clock,
    document,
    hocuspocus,
    retire,
    retired,
    keys: admission.keysForResident(document, NOTES),
  };
}

function holdExclusively(admission: DocumentAdmission, keys: ReturnType<typeof rig>['keys']) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = admission.exclusive(keys, async () => {
    entered.resolve();
    await release.promise;
  });
  return { entered: entered.promise, release: () => release.resolve(), done };
}

async function settles(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
  return settled;
}

test('a resident whose page ended while its admission waited is refused as closing once admitted, and leaves the admission free', async () => {
  const { admission, document, hocuspocus, keys, retire, retired } = rig();
  let ended = false;
  const held = holdExclusively(admission, keys);
  await held.entered;

  const admitting = admitResidentDocument(
    admission,
    hocuspocus,
    NOTES,
    document,
    retire,
    undefined,
    () => ended,
  );
  expect(await settles(admitting)).toBe(false);
  ended = true;
  held.release();
  await held.done;

  await expect(admitting).rejects.toEqual(new DocumentClosingError(NOTES));
  expect(await admission.exclusive(keys, async () => 'entered')).toBe('entered');
  expect(retired).toEqual([[NOTES, document]]);
});

test('a resident that left the map while its admission waited is refused as settling, not closing', async () => {
  const { admission, document, hocuspocus, keys, retire, retired } = rig();
  const held = holdExclusively(admission, keys);
  await held.entered;

  const admitting = admitResidentDocument(
    admission,
    hocuspocus,
    NOTES,
    document,
    retire,
    undefined,
    () => false,
  );
  expect(await settles(admitting)).toBe(false);
  hocuspocus.documents.delete(NOTES);
  held.release();
  await held.done;

  await expect(admitting).rejects.toEqual(expect.any(BrainBusyError));
  await expect(admitting).rejects.toMatchObject({ reason: 'document-settling' });
  expect(retired).toEqual([[NOTES, document]]);
});

test('admission contention past its bound and a recovering document both stay settling', async () => {
  const { admission, clock, document, hocuspocus, keys, retire, retired } = rig();
  const held = holdExclusively(admission, keys);
  await held.entered;
  const contended = admitResidentDocument(
    admission,
    hocuspocus,
    NOTES,
    document,
    retire,
    undefined,
    () => false,
  );
  expect(await settles(contended)).toBe(false);
  expect(clock.fire(ADMISSION_WAIT_MS)).toBe(1);
  await expect(contended).rejects.toMatchObject({ reason: 'document-settling' });
  held.release();
  await held.done;

  admission.failed(document, LINEAGE, 'resident-write-unsettled');
  expect(admission.isRecovering(DOC)).toBe(true);
  await expect(
    admitResidentDocument(admission, hocuspocus, NOTES, document, retire, undefined, () => false),
  ).rejects.toMatchObject({ reason: 'document-settling' });
  expect(retired).toEqual([]);
});

test('a current resident is admitted and holds its admission until it finishes', async () => {
  const { admission, document, hocuspocus, keys, retire, retired } = rig();

  const owner = await admitResidentDocument(
    admission,
    hocuspocus,
    NOTES,
    document,
    retire,
    undefined,
    () => false,
  );
  const exclusive = admission.exclusive(keys, async () => 'entered');
  expect(await settles(exclusive)).toBe(false);
  await owner.finish();

  expect(await exclusive).toBe('entered');
  expect(retired).toEqual([]);
});

test.each([
  ['an earlier lifetime of its name', () => new StaleDocumentLoadError()],
  ['another large page loading', () => new RebuildBusyError('heavy')],
] as const)(
  'a page load refused for %s is a settling refusal, and an unrelated error is not',
  (_why, refuse) => {
    expect(admissionRefusalOf(refuse())).toBeInstanceOf(BrainBusyError);
    expect(admissionRefusalOf(new Error('disk failed'))).toBeUndefined();
  },
);
