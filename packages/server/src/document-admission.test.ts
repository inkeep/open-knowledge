import { Document } from '@hocuspocus/server';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { createBridgeRaceRig } from './bridge-race-rig.test-helper.ts';
import {
  type ConditionalDocumentsHost,
  withConditionalDocuments,
} from './conditional-documents.ts';
import {
  type AdmissionTimers,
  type BridgeSettlementState,
  DocumentAdmission,
  DocumentAdmissionRefusedError,
  type DocumentWitnessResult,
  namespaceAdmissionKey,
} from './document-admission.ts';
import { setRuntimeLoggerFactory } from './runtime-logger.ts';
import { readObservedBridgeState } from './server-observers.ts';
import { type DocId, parseDocId } from './storage/doc-id.ts';
import type { ResidentReconciliation } from './storage/providers.ts';

const DOC = parseDocId('doc-page');
const OTHER = parseDocId('doc-other');
const PAGE = storedDocumentPath('page.md');
const OTHER_PAGE = storedDocumentPath('other.md');
const WITNESS_PAGE = storedDocumentPath('witness-defer.md');
const lineage = { id: DOC, epoch: 'epoch-1' };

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
    fireAll() {
      const due = [...pending.values()];
      pending.clear();
      for (const { run } of due) run();
    },
    delays() {
      return [...pending.values()].map(({ ms }) => ms);
    },
    get pending() {
      return pending.size;
    },
  };
}

async function turns(count = 5): Promise<void> {
  for (let index = 0; index < count; index++) await new Promise((resolve) => setImmediate(resolve));
}

function tracked<T>(promise: Promise<T>) {
  const state = { settled: false, value: undefined as T | undefined, error: undefined as unknown };
  promise.then(
    (value) => {
      state.settled = true;
      state.value = value;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

function createHarness(
  options: {
    bridge?: () => BridgeSettlementState;
    reconcile?: () => ResidentReconciliation | Promise<ResidentReconciliation>;
    refusing?: () => boolean;
    settle?: (retryParked: boolean) => boolean;
    clearFailure?: () => boolean;
  } = {},
) {
  const clock = manualTimers();
  const ids = new Map<DocumentPath, DocId>([
    [PAGE, DOC],
    [OTHER_PAGE, OTHER],
  ]);
  const admission = new DocumentAdmission({
    registry: {
      idForPath: (name) => ids.get(name),
      pathForId: (id) => [...ids].find(([, value]) => value === id)?.[0],
      list: () => [...ids.keys()],
      currentEpochForPath: (name) => (ids.has(name) ? lineage.epoch : undefined),
    },
    persistence: {
      settleDocument: async (_lineage, _timeoutMs, settleOptions) =>
        options.settle?.(settleOptions?.retryParked === true) ?? true,
      segmentRefusing: () => options.refusing?.() ?? false,
      reconcileResident: async () => (await options.reconcile?.()) ?? { ok: true, seq: 7 },
    },
    bridge: {
      state: () => options.bridge?.() ?? 'clean',
      clearFailure: () => options.clearFailure?.() ?? true,
    },
    timers: clock.timers,
  });
  const document = new Document(PAGE);
  admission.loaded(document, lineage, 3);
  return { admission, document, clock, keys: admission.keysForName(PAGE) };
}

async function inspectExclusively(
  admission: DocumentAdmission,
  docId: DocId,
): Promise<DocumentWitnessResult> {
  return admission.exclusive(admission.keysForDocument(docId, PAGE), async () =>
    admission.inspect(docId),
  );
}

describe('document admission', () => {
  test('an owned unload closes agent sessions and connections before retiring the exact resident', async () => {
    const { admission, document } = createHarness();
    const order: string[] = [];
    const documents = new Map<string, Document>([[PAGE, document]]);
    const hocuspocus = {
      documents,
      loadingDocuments: new Map(),
      unloadingDocuments: new Map(),
      closeConnections: vi.fn(() => order.push('connections')),
      shouldUnloadDocument: vi.fn(() => false),
      unloadDocument: vi.fn(async (target: Document) => {
        order.push('resident');
        documents.delete(target.name);
        admission.forgetResident(target);
      }),
    } as unknown as ConditionalDocumentsHost['hocuspocus'];
    const closeSessions = vi.fn(async () => {
      order.push('sessions');
    });

    await expect(
      withConditionalDocuments(
        { admission, hocuspocus, closeSessions },
        { docs: [{ id: DOC, name: PAGE }] },
        async (owned) => {
          await owned.unload(DOC);
        },
      ),
    ).resolves.toEqual({ ok: true, value: undefined });

    expect(order).toEqual(['sessions', 'connections', 'resident']);
    expect(documents.has(PAGE)).toBe(false);
    expect(admission.residentRecord(DOC)).toBeUndefined();
  });

  test('an exclusive command waits for an admitted owner and holds later mutations until it finishes', async () => {
    const { admission, keys } = createHarness();
    const free = await admission.exclusive(keys, async () => 'entered');
    expect(free).toBe('entered');

    const owner = await admission.admit(keys, 'mutation');
    const hold = Promise.withResolvers<void>();
    let entered = false;
    const command = tracked(
      admission.exclusive(keys, async () => {
        entered = true;
        await hold.promise;
      }),
    );
    await turns();
    expect(entered).toBe(false);
    const later = tracked(admission.admit(keys, 'mutation'));
    await turns();
    expect(later.settled).toBe(false);

    await owner.finish();
    await turns();
    expect(entered).toBe(true);
    expect(later.settled).toBe(false);

    hold.resolve();
    await turns();
    expect(command.settled).toBe(true);
    expect(later.settled).toBe(true);
    await later.value?.finish();
  });

  test('an owner releases only after the persistence tasks registered against its document', async () => {
    const { admission, keys } = createHarness();
    const owner = await admission.admit(keys, 'mutation');
    const residual = Promise.withResolvers<void>();
    admission.task(lineage, residual.promise);
    expect(admission.uncoveredIngress).toBe(0);
    expect(admission.pendingTasks(DOC)).toBe(1);

    const finishing = tracked(owner.finish());
    let entered = false;
    const command = admission.exclusive(keys, async () => {
      entered = true;
    });
    await turns();
    expect(finishing.settled).toBe(false);
    expect(entered).toBe(false);

    residual.resolve();
    await command;
    expect(finishing.settled).toBe(true);
    expect(entered).toBe(true);
    expect(admission.pendingTasks(DOC)).toBe(0);

    admission.task(lineage, Promise.resolve());
    expect(admission.uncoveredIngress).toBe(1);
  });

  test('a resident change outside every owner is counted as uncovered and refuses the witness', async () => {
    const { admission, document, keys } = createHarness();
    await admission.run(keys, 'mutation', async () => {
      document.getText('source').insert(0, 'owned');
    });
    expect(admission.uncoveredIngress).toBe(0);
    expect((await inspectExclusively(admission, DOC)).ok).toBe(true);

    document.getText('source').insert(0, 'stray ');
    expect(admission.uncoveredIngress).toBe(1);
    expect(await inspectExclusively(admission, DOC)).toMatchObject({ ok: false, reason: 'dirty' });
  });

  test('a resident keeps the lineage it was loaded with until it is forgotten', () => {
    const { admission, document } = createHarness();
    expect(admission.residentLineage(document)).toMatchObject({ id: DOC, epoch: 'epoch-1' });
    expect(admission.residentLineage(new Document(PAGE))).toBeUndefined();
    admission.forgetResident(document);
    expect(admission.residentLineage(document)).toBeUndefined();
  });

  test('loads and unloads may enter while a command is closing but not while it holds the document', async () => {
    const { admission, keys } = createHarness();
    const owner = await admission.admit(keys, 'mutation');
    const hold = Promise.withResolvers<void>();
    let entered = false;
    const command = admission.exclusive(keys, async () => {
      entered = true;
      await hold.promise;
    });
    await turns();
    const load = await admission.admit(keys, 'load');
    const mutation = tracked(admission.admit(keys, 'mutation'));
    await turns();
    expect(mutation.settled).toBe(false);

    await load.finish();
    await owner.finish();
    await turns();
    expect(entered).toBe(true);
    const heldLoad = tracked(admission.admit(keys, 'unload'));
    await turns();
    expect(heldLoad.settled).toBe(false);

    hold.resolve();
    await command;
    await turns();
    expect(heldLoad.settled).toBe(true);
    expect(mutation.settled).toBe(true);
    await heldLoad.value?.finish();
    await mutation.value?.finish();
  });

  test('a command excluding its own owner does not wait for itself, and one that cannot acquire is refused busy', async () => {
    const { admission, keys, clock } = createHarness();
    const owner = await admission.admit(keys, 'mutation');
    owner.track(Promise.withResolvers<void>().promise);
    await expect(
      admission.exclusive(keys, async () => 'self-excluded', { exclude: owner }),
    ).resolves.toBe('self-excluded');

    const blocked = tracked(admission.exclusive(keys, async () => 'never'));
    await turns();
    expect(blocked.settled).toBe(false);
    clock.fireAll();
    await turns();
    expect(blocked.error).toBeInstanceOf(DocumentAdmissionRefusedError);
    expect((blocked.error as DocumentAdmissionRefusedError).reason).toBe('busy');

    const next = await admission.admit(keys, 'load');
    await next.finish();
  });

  test('a mutation or load waiting behind a held claim is refused busy once its bound passes, while an unload keeps waiting', async () => {
    const { admission, keys, clock } = createHarness();
    const release = Promise.withResolvers<void>();
    const holding = admission.exclusive(keys, () => release.promise);
    await vi.waitFor(() => expect(clock.pending).toBe(0));

    const mutation = tracked(admission.admit(keys, 'mutation'));
    const load = tracked(admission.admit(keys, 'load'));
    const unload = tracked(admission.admit(keys, 'unload'));
    await turns();
    expect(clock.delays()).toEqual([30_000, 30_000]);
    clock.fireAll();
    await vi.waitFor(() => expect(mutation.settled && load.settled).toBe(true));
    expect(mutation.error).toMatchObject({ name: 'DocumentAdmissionRefusedError', reason: 'busy' });
    expect(load.error).toMatchObject({ name: 'DocumentAdmissionRefusedError', reason: 'busy' });
    expect(unload.settled).toBe(false);

    const patient = tracked(admission.admit(keys, 'mutation'));
    await turns();
    expect(clock.delays()).toEqual([30_000]);
    release.resolve();
    await holding;
    await vi.waitFor(() => expect(patient.settled && unload.settled).toBe(true));
    expect(patient.error).toBeUndefined();
    expect(unload.error).toBeUndefined();
    expect(clock.pending).toBe(0);
    await patient.value?.finish();
    await unload.value?.finish();
  });

  test('a request refused busy logs the document ids it waited on, never a page or folder name', async () => {
    const { admission, keys, clock } = createHarness();
    const held = [...keys, namespaceAdmissionKey('Customers/Acme')];
    const warnings: unknown[] = [];
    const previous = setRuntimeLoggerFactory(() => ({
      error: () => {},
      warn: (data) => warnings.push(data),
      info: () => {},
      debug: () => {},
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });

    const release = Promise.withResolvers<void>();
    const holding = admission.exclusive(held, () => release.promise);
    await vi.waitFor(() => expect(clock.pending).toBe(0));
    const mutation = tracked(admission.admit(held, 'mutation'));
    await turns();
    clock.fireAll();
    await vi.waitFor(() => expect(mutation.settled).toBe(true));
    expect(mutation.error).toMatchObject({ reason: 'busy' });
    release.resolve();
    await holding;

    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ keys: expect.arrayContaining([`doc:${DOC}`]) }),
      ]),
    );
    expect(JSON.stringify(warnings)).not.toMatch(/customers|acme|page\.md/i);
  });

  test('exclusive commands over overlapping sets acquire in sorted order without deadlock', async () => {
    const { admission } = createHarness();
    const both = [...admission.keysForName(PAGE), ...admission.keysForName(OTHER_PAGE)];
    const reversed = [...both].reverse();
    const order: string[] = [];
    const first = Promise.withResolvers<void>();
    const a = admission.exclusive(both, async () => {
      order.push('a');
      await first.promise;
    });
    const b = admission.exclusive(reversed, async () => {
      order.push('b');
    });
    await turns();
    expect(order).toEqual(['a']);
    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(['a', 'b']);
  });

  test('inherited ownership must cover its targets and a borrowed owner never releases the lender', async () => {
    const { admission, keys } = createHarness();
    const owner = await admission.admit(keys, 'mutation');
    expect(() => admission.inherit(owner, admission.keysForName(OTHER_PAGE), 'mutation')).toThrow(
      'does not cover',
    );
    expect(() => admission.inherit(owner, admission.keysForName(OTHER_PAGE), 'mutation')).toThrow(
      DocumentAdmissionRefusedError,
    );
    const borrowed = await admission.acquire(owner, keys, 'mutation');
    await borrowed.finish();
    expect(owner.released).toBe(false);
    const command = tracked(admission.exclusive(keys, async () => 'entered'));
    await turns();
    expect(command.settled).toBe(false);
    await owner.finish();
    await turns();
    expect(command.value).toBe('entered');
  });

  test('a dirty or deferred bridge refuses conditional work while an ordinary edit stays admissible', async () => {
    let bridge: BridgeSettlementState = 'deferred';
    const { admission, keys } = createHarness({ bridge: () => bridge });
    expect(await inspectExclusively(admission, DOC)).toMatchObject({ ok: false, reason: 'dirty' });
    bridge = 'dirty';
    expect(await inspectExclusively(admission, DOC)).toMatchObject({ ok: false, reason: 'dirty' });

    const ordinary = await admission.admit(keys, 'mutation');
    await ordinary.finish();
    expect(admission.isRecovering(DOC)).toBe(false);

    bridge = 'clean';
    expect(await inspectExclusively(admission, DOC)).toMatchObject({
      ok: true,
      witness: { docId: DOC, epoch: 'epoch-1', bridge: 'clean', head: { seq: 3 } },
    });
  });

  test('a failed settlement blocks conditional work and later mutations until owned recovery proves the resident', async () => {
    let reconciliation: ResidentReconciliation = { ok: false, reason: 'unproven' };
    const { admission, document, keys, clock } = createHarness({
      reconcile: () => reconciliation,
    });
    const owner = await admission.admit(keys, 'mutation');
    admission.failed(document, lineage, 'residual-append-failed');
    await owner.finish();

    expect(admission.isRecovering(DOC)).toBe(true);
    await expect(admission.admit(keys, 'mutation')).rejects.toMatchObject({
      reason: 'recovery-required',
    });
    expect(await inspectExclusively(admission, DOC)).toMatchObject({
      ok: false,
      reason: 'recovery-required',
    });

    clock.fireAll();
    await turns();
    expect(admission.isRecovering(DOC)).toBe(true);

    reconciliation = { ok: true, seq: 9 };
    clock.fireAll();
    await vi.waitFor(() => expect(admission.isRecovering(DOC)).toBe(false));
    const resumed = await admission.admit(keys, 'mutation');
    await resumed.finish();
    expect(await inspectExclusively(admission, DOC)).toMatchObject({
      ok: true,
      witness: { head: { seq: 9 } },
    });
  });

  test('durable bytes the resident does not represent are recovery-required, not clean', async () => {
    const { admission, document } = createHarness();
    admission.appended(lineage, 4, undefined);
    expect(admission.inspect(DOC)).toMatchObject({ ok: false, reason: 'recovery-required' });
    expect(admission.isRecovering(DOC)).toBe(false);
    expect(await inspectExclusively(admission, DOC)).toMatchObject({
      ok: false,
      reason: 'recovery-required',
    });
    expect(admission.isRecovering(DOC)).toBe(true);

    const fresh = createHarness();
    fresh.admission.appended(lineage, 4, undefined);
    fresh.admission.represented(fresh.document, lineage, 4);
    expect(await inspectExclusively(fresh.admission, DOC)).toMatchObject({
      ok: true,
      witness: { head: { seq: 4 } },
    });
    expect(document.name).toBe(PAGE);
  });

  test('a parked segment refuses the witness as recovery-required', async () => {
    const { admission } = createHarness({ refusing: () => true });
    expect(await inspectExclusively(admission, DOC)).toMatchObject({
      ok: false,
      reason: 'recovery-required',
    });
  });

  test('inspecting a failed bridge or a parked segment refuses the witness without locking out ordinary edits', async () => {
    let bridge: BridgeSettlementState = 'failed';
    let refusing = false;
    const { admission, keys } = createHarness({
      bridge: () => bridge,
      refusing: () => refusing,
      clearFailure: () => false,
    });
    expect(await inspectExclusively(admission, DOC)).toMatchObject({
      ok: false,
      reason: 'recovery-required',
    });
    expect(admission.isRecovering(DOC)).toBe(false);
    await (await admission.admit(keys, 'mutation')).finish();

    bridge = 'clean';
    refusing = true;
    expect(admission.inspect(DOC)).toMatchObject({ ok: false, reason: 'recovery-required' });
    expect(admission.isRecovering(DOC)).toBe(false);
    await (await admission.admit(keys, 'mutation')).finish();

    refusing = false;
    expect(await inspectExclusively(admission, DOC)).toMatchObject({ ok: true });
  });

  test('a captured frame whose structs wait on missing dependencies settles as represented, leaving the witness dirty rather than recovery-required', async () => {
    const { admission, document, keys } = createHarness();
    const base = new Y.Doc();
    base.getText('source').insert(0, 'never delivered');
    const later = new Y.Doc();
    Y.applyUpdate(later, Y.encodeStateAsUpdate(base));
    const before = Y.encodeStateVector(later);
    later.getText('source').insert(0, 'depends on it ');
    const hole = Y.encodeStateAsUpdate(later, before);
    const connection = {};

    const owner = await admission.admit(keys, 'mutation');
    admission.bindFrame(connection, owner, document);
    admission.captured(document, connection, lineage, 4, hole);
    Y.applyUpdate(document, hole, { source: 'connection', connection });
    await admission.completeFrame(connection);
    expect(document.store.pendingStructs).not.toBeNull();
    expect(admission.isRecovering(DOC)).toBe(false);
    expect(await inspectExclusively(admission, DOC)).toMatchObject({ ok: false, reason: 'dirty' });

    const keystroke = new Y.Doc();
    keystroke.getText('source').insert(0, 'an ordinary keystroke');
    const typed = Y.encodeStateAsUpdate(keystroke);
    const next = await admission.admit(keys, 'mutation');
    admission.bindFrame(connection, next, document);
    admission.captured(document, connection, lineage, 5, typed);
    Y.applyUpdate(document, typed, { source: 'connection', connection });
    await admission.completeFrame(connection);
    expect(admission.isRecovering(DOC)).toBe(false);

    const unapplied = new Y.Doc();
    unapplied.getText('source').insert(0, 'captured but never applied');
    const refused = await admission.admit(keys, 'mutation');
    admission.bindFrame(connection, refused, document);
    admission.captured(document, connection, lineage, 6, Y.encodeStateAsUpdate(unapplied));
    await admission.completeFrame(connection);
    expect(admission.isRecovering(DOC)).toBe(true);
  });

  test('a landed retained head re-runs recovery at once, even while a backoff timer or an attempt is pending', async () => {
    let reconciliation: ResidentReconciliation = { ok: false, reason: 'segment-refusing' };
    let attempt: PromiseWithResolvers<ResidentReconciliation> | undefined;
    const { admission, document, clock } = createHarness({
      reconcile: () => attempt?.promise ?? reconciliation,
    });
    admission.failed(document, lineage, 'residual-append-failed');
    expect(clock.delays()).toEqual([0]);
    clock.fireAll();
    await vi.waitFor(() => expect(clock.delays()).toEqual([1_000]));
    expect(admission.isRecovering(DOC)).toBe(true);

    admission.retainedLanded(lineage);
    expect(clock.delays()).toEqual([0]);
    attempt = Promise.withResolvers<ResidentReconciliation>();
    clock.fireAll();
    await turns();
    admission.retainedLanded(lineage);
    expect(clock.delays()).toEqual([]);
    attempt.resolve({ ok: false, reason: 'segment-refusing' });
    attempt = undefined;
    await vi.waitFor(() => expect(clock.delays()).toEqual([0]));

    reconciliation = { ok: true, seq: 8 };
    clock.fireAll();
    await vi.waitFor(() => expect(admission.isRecovering(DOC)).toBe(false));
  });

  test('observers that never attached put the document into recovery until recovery attaches them', async () => {
    let attachable = false;
    const { admission, document, keys, clock } = createHarness({
      bridge: () => (attachable ? 'clean' : 'attaching'),
      clearFailure: () => attachable,
    });
    admission.bridgeFailed(document);
    expect(admission.recoveryStatus(DOC)).toMatchObject({ cause: 'bridge-failed' });
    await expect(admission.admit(keys, 'mutation')).rejects.toMatchObject({
      reason: 'recovery-required',
    });
    expect(await inspectExclusively(admission, DOC)).toMatchObject({
      ok: false,
      reason: 'recovery-required',
    });

    await vi.waitFor(() => expect(clock.delays()).toHaveLength(1));
    clock.fireAll();
    await vi.waitFor(() => expect(admission.recoveryStatus(DOC)?.attempts).toBe(1));
    await vi.waitFor(() => expect(clock.delays()).toHaveLength(1));
    expect(admission.isRecovering(DOC)).toBe(true);

    attachable = true;
    clock.fireAll();
    await vi.waitFor(() => expect(admission.isRecovering(DOC)).toBe(false));
    const resumed = await admission.admit(keys, 'mutation');
    await resumed.finish();
  });

  test('a recovery opened for another cause stays open while the observers are still unattached', async () => {
    let attachable = false;
    const { admission, document, clock } = createHarness({
      bridge: () => (attachable ? 'clean' : 'attaching'),
      clearFailure: () => attachable,
    });
    admission.failed(document, lineage, 'residual-append-failed');
    admission.bridgeFailed(document);
    expect(admission.recoveryStatus(DOC)).toMatchObject({ cause: 'residual-append-failed' });
    await vi.waitFor(() => expect(clock.delays()).toHaveLength(1));
    clock.fireAll();
    await vi.waitFor(() => expect(admission.recoveryStatus(DOC)?.attempts).toBe(1));
    await vi.waitFor(() => expect(clock.delays()).toHaveLength(1));
    expect(admission.isRecovering(DOC)).toBe(true);

    attachable = true;
    clock.fireAll();
    await vi.waitFor(() => expect(admission.isRecovering(DOC)).toBe(false));
  });

  test('a settlement failure recovers once its resident is proven even while a bridge failure stays uncleared', async () => {
    const { admission, document, clock } = createHarness({ clearFailure: () => false });
    admission.failed(document, lineage, 'residual-append-failed');
    await vi.waitFor(() => expect(clock.delays()).toHaveLength(1));
    clock.fireAll();
    await vi.waitFor(() => expect(admission.isRecovering(DOC)).toBe(false));
  });

  test('a recovery that keeps failing becomes an observable stuck state on the slowest cadence and clears once it succeeds', async () => {
    let reconciliation: ResidentReconciliation = { ok: false, reason: 'segment-refusing' };
    const { admission, document, clock } = createHarness({ reconcile: () => reconciliation });
    admission.failed(document, lineage, 'residual-append-failed');
    for (let attempt = 1; attempt <= 4; attempt++) {
      await vi.waitFor(() => expect(clock.delays()).toHaveLength(1));
      clock.fireAll();
      await vi.waitFor(() => expect(admission.recoveryStatus(DOC)?.attempts).toBe(attempt));
    }
    await vi.waitFor(() => expect(admission.recoveryStatus(DOC)?.stuck).toBe(true));
    await vi.waitFor(() => expect(clock.delays()).toHaveLength(1));
    expect(admission.recoveryStatus(DOC)).toEqual({
      cause: 'residual-append-failed',
      attempts: 4,
      stuck: true,
    });
    expect(clock.delays()).toEqual([30_000]);

    reconciliation = { ok: true, seq: 9 };
    clock.fireAll();
    await vi.waitFor(() => expect(admission.isRecovering(DOC)).toBe(false));
    expect(admission.recoveryStatus(DOC)).toBeUndefined();
  });

  test('a failure reported after its resident was forgotten still records recovery, and a non-resident witness reports the parked segment', async () => {
    let refusing = true;
    const settled: boolean[] = [];
    const { admission, document, clock } = createHarness({
      refusing: () => refusing,
      settle: (retryParked) => {
        settled.push(retryParked);
        return !refusing;
      },
    });
    admission.forgetResident(document);
    expect(admission.inspect(DOC)).toMatchObject({ ok: false, reason: 'recovery-required' });
    expect(admission.isRecovering(DOC)).toBe(false);

    admission.failed(document, lineage, 'residual-append-failed');
    expect(admission.isRecovering(DOC)).toBe(true);
    clock.fireAll();
    await vi.waitFor(() => expect(settled).toEqual([true]));
    await vi.waitFor(() => expect(clock.delays()).toHaveLength(1));
    expect(admission.isRecovering(DOC)).toBe(true);

    refusing = false;
    clock.fireAll();
    await vi.waitFor(() => expect(admission.isRecovering(DOC)).toBe(false));
    expect(admission.inspect(DOC)).toMatchObject({ ok: true, witness: { head: undefined } });
  });

  test.each([
    { segment: 'accepts appends', refusing: false, recovering: false },
    { segment: 'still refuses appends', refusing: true, recovering: true },
  ])(
    'unloading the stale page of a skipped-replay recovery whose segment $segment leaves the document recovering: $recovering',
    ({ refusing, recovering }) => {
      const { admission, document } = createHarness({ refusing: () => refusing });
      admission.failed(undefined, lineage, 'committed-replay-skipped');
      expect(admission.isRecovering(DOC)).toBe(true);

      admission.forgetResident(document);
      expect(admission.isRecovering(DOC)).toBe(recovering);
    },
  );

  test('a recovery recorded after its stale page was unloaded outlives the earlier recovery that was still running', async () => {
    const reconciling = Promise.withResolvers<void>();
    const reconciled = Promise.withResolvers<ResidentReconciliation>();
    const { admission, document, clock } = createHarness({
      reconcile: () => {
        reconciling.resolve();
        return reconciled.promise;
      },
    });
    admission.failed(undefined, lineage, 'committed-replay-skipped');
    clock.fireAll();
    await reconciling.promise;

    admission.forgetResident(document);
    expect(admission.isRecovering(DOC)).toBe(false);
    admission.failed(document, lineage, 'residual-append-failed');

    reconciled.resolve({ ok: true, seq: 9 });
    await admission.exclusive(admission.keysForDocument(DOC, PAGE), async () => {});
    expect(admission.recoveryStatus(DOC)).toMatchObject({ cause: 'residual-append-failed' });

    clock.fireAll();
    await vi.waitFor(() => expect(admission.isRecovering(DOC)).toBe(false));
  });

  test('state for idle documents is released: refused waiters leave no listeners and generations prune without repeating a value', async () => {
    const { admission, document, keys } = createHarness();
    await admission.run(keys, 'mutation', async () => {});
    const seen = admission.generation(DOC);
    expect(admission.retainedState()).toEqual({ keys: 0, generations: 1 });
    admission.forgetResident(document);
    expect(admission.retainedState()).toEqual({ keys: 0, generations: 0 });
    expect(admission.generation(DOC)).toBeGreaterThanOrEqual(seen);
    await admission.run(keys, 'mutation', async () => {});
    expect(admission.generation(DOC)).toBeGreaterThan(seen);

    const hold = Promise.withResolvers<void>();
    const command = admission.exclusive(admission.keysForDocument(DOC, undefined), async () => {
      await hold.promise;
    });
    await turns();
    const waiting = tracked(admission.admit(keys, 'mutation'));
    await turns();
    admission.failed(undefined, lineage, 'residual-append-failed');
    hold.resolve();
    await command;
    await turns();
    expect(waiting.error).toBeInstanceOf(DocumentAdmissionRefusedError);
    expect(admission.retainedState().keys).toBe(0);
  });
});

const GEN1 =
  '## Guide\n\nIntro paragraph.\n\n<Tabs>\n\n<Tab>\n\nStep one bod\n\n</Tab>\n\n</Tabs>\n';

describe('document admission over real bridge observers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('a deferred bridge refuses the witness until a later ordinary edit converges it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const rig = createBridgeRaceRig({ documentPath: 'witness-defer.md' });
    try {
      const document = rig.doc;
      const admission = new DocumentAdmission({
        registry: {
          idForPath: () => DOC,
          pathForId: () => WITNESS_PAGE,
          list: () => [WITNESS_PAGE],
        },
        bridge: {
          state: (doc) => readObservedBridgeState(doc) ?? 'attaching',
          clearFailure: () => true,
        },
        timers: manualTimers().timers,
      });
      admission.loaded(document, lineage, 0);
      const keys = admission.keysForDocument(DOC, WITNESS_PAGE);
      const owned = <T>(work: () => T) => admission.run(keys, 'mutation', async () => work());
      const inspect = () => admission.exclusive(keys, async () => admission.inspect(DOC));

      await owned(() => {
        rig.editFragment(GEN1);
        rig.settle(1);
      });
      expect(readObservedBridgeState(document)).toBe('clean');
      expect((await inspect()).ok).toBe(true);

      await owned(() => {
        rig.externalYtextEdit('poke', (yt) => yt.insert(yt.length, '\nTrailing.\n'));
        rig.echoFragmentEdit(rig.ytext.toString(), 'Step one bod', 'Step one body.', {
          advanceFreshness: false,
        });
        rig.externalYtextEdit(
          'source-write',
          (yt) => yt.insert(yt.length, '\nAnother source line.\n'),
          { advanceFreshness: false },
        );
      });
      expect(readObservedBridgeState(document)).toBe('deferred');
      expect(await inspect()).toMatchObject({ ok: false, reason: 'dirty' });
      expect(admission.isRecovering(DOC)).toBe(false);

      await owned(() => {
        const typed = rig.serializeFragment().replace('Intro paragraph.', 'Intro paragraph typed.');
        rig.editFragment(typed);
      });
      expect(readObservedBridgeState(document)).toBe('clean');
      expect(rig.ytext.toString()).toContain('Step one body.');
      expect(await inspect()).toMatchObject({ ok: true, witness: { bridge: 'clean' } });
      expect(admission.uncoveredIngress).toBe(0);
    } finally {
      rig.cleanup();
    }
  });
});
