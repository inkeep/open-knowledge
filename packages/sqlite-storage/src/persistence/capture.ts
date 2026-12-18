import { createHash } from 'node:crypto';
import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { documentSourceBytes } from '@inkeep/openknowledge-core/cloud-constants';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type AgentDirectWrite,
  type AgentLiveRoute,
  type AgentWriteAuthorization,
  type AgentWriteContext,
  acquireDocumentMutation,
  assertBrainMutationAuthority,
  CommittedWriteBookkeepingError,
  CommittedWriteReplayError,
  type DocId,
  type DocLifetime,
  decodedUpdateIsRepresented,
  getLogger,
  incrementLedgerAppendRedundantSkip,
  incrementLedgerRedundancyCheckError,
  isSystemDoc,
  recoveryRefusalForStorage,
  type SocketEditWriter,
  StaleResidentEditError,
  StateMeasurementRequiredError,
  StorageFullRefusedError,
  type StoredAppend,
  UnregisteredDocumentEditError,
  type WorkspaceUpdateActorMetadata,
  type WriterActor,
  withDocumentMutation,
  withLiveAgentClientId,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainDbCapacity } from '../db/capacity.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import { assertLiveSessionSize } from '../doclog/append.ts';
import {
  type AppendResult,
  classifyAppendFailure,
  isAuthorityFailure,
  type MutationOutcome,
  SegmentRefusedError,
  StaleLineageAppendError,
  type UpdateAppender,
} from './append.ts';
import { type AgentAppendRoute, type AgentStageReason, instrumentAppend } from './instrument.ts';
import { committedReplayTransactions } from './residual.ts';
import {
  assertDocWithinLimit,
  assertPageGrowthWithinLine,
  assertSourceAdmitted,
} from './size-limit.ts';
import { recordMeasuredState, type StateCeiling, stateCeiling } from './state-size.ts';

const log = getLogger('sqlite-storage:capture');

const SYNC_STEP_2 = 1;
const YJS_UPDATE = 2;

export function isContentSyncFrame(type: number): boolean {
  return type === SYNC_STEP_2 || type === YJS_UPDATE;
}

export function isUpdateSyncFrame(type: number): boolean {
  return type === YJS_UPDATE;
}

function transactCapturingUpdate(
  doc: Y.Doc,
  origin: unknown,
  mutate: (doc: Y.Doc) => void,
): Uint8Array | null {
  const captured: Uint8Array[] = [];
  const handler = (update: Uint8Array): void => {
    captured.push(update);
  };
  doc.on('update', handler);
  try {
    doc.transact(() => mutate(doc), origin);
  } finally {
    doc.off('update', handler);
  }
  if (captured.length === 0) return null;
  return captured.length === 1 ? captured[0] : Y.mergeUpdates(captured);
}

export class MalformedUpdateError extends Error {
  constructor(cause: unknown) {
    super('received an undecodable Yjs update frame');
    this.name = 'MalformedUpdateError';
    this.cause = cause;
  }
}

export interface UnresolvableItemReference {
  readonly item: Y.ID;
  readonly field: 'origin' | 'rightOrigin' | 'parent';
  readonly reference: Y.ID;
}

export class UnresolvableItemReferenceError extends Error {
  constructor(cause: UnresolvableItemReference) {
    super(
      'received a Yjs update whose item refers to its own clock or a later clock of its own client',
    );
    this.name = 'UnresolvableItemReferenceError';
    this.cause = cause;
  }
}

export interface DocLineageResolver {
  lookupForLoad(name: DocumentPath): { readonly id: DocId; readonly epoch: string } | undefined;
}

export interface SocketSyncFrame {
  readonly type: number;
  readonly payload: Uint8Array;
  readonly documentName: string;
  readonly context: unknown;
  readonly document: Y.Doc;
  readonly connection?: object;
  readonly readOnly?: boolean;
  readonly authority?: { assertCurrent(): void };
}

export interface SocketCaptureOptions {
  readonly appender: UpdateAppender;
  readonly capacity: BrainDbCapacity;
  readonly registry: DocLineageResolver;
  readonly brainId: string;
  readonly resolveActor?: (context: unknown) => SocketEditWriter;
  readonly onAppended?: (docId: DocId, epoch: string, count: number, bytes: number) => void;
  readonly onCaptured?: (
    frame: SocketSyncFrame,
    lineage: { readonly id: DocId; readonly epoch: string },
    seq: number,
  ) => void;
  readonly admitCapture?: (frame: SocketSyncFrame) => Promise<void> | undefined;
  readonly socketEditTracer?: SocketEditTracer;
  readonly lifetimes?: {
    writable(document: Y.Doc, name: DocumentPath): DocLifetime | undefined;
  };
}

export interface SocketEditTracer {
  trace<T>(operation: () => Promise<T>): Promise<T>;
}

export class UnattributedSocketEditError extends Error {
  constructor() {
    super('A socket edit needs an authenticated principal and its matching writer.');
    this.name = 'UnattributedSocketEditError';
  }
}

function connectionWriter(writer: unknown, principalId: string): WriterActor | undefined {
  if (typeof writer !== 'object' || writer === null) return undefined;
  return (writer as Partial<WriterActor>).principalId === principalId
    ? (writer as WriterActor)
    : undefined;
}

export function resolveSocketActorFromContext(context: unknown): SocketEditWriter {
  const ctx = context as
    | { principalId?: unknown; tabSessionId?: unknown; runId?: unknown; writer?: unknown }
    | null
    | undefined;
  const principalId = typeof ctx?.principalId === 'string' ? ctx.principalId : '';
  const writer = connectionWriter(ctx?.writer, principalId);
  if (principalId.length === 0 || writer === undefined) throw new UnattributedSocketEditError();
  const runId = typeof ctx?.runId === 'string' ? ctx.runId : '';
  const tabSessionId = typeof ctx?.tabSessionId === 'string' ? ctx.tabSessionId : '';
  const session = runId.length > 0 ? runId : tabSessionId.length > 0 ? tabSessionId : 'socket';
  return { actor: principalId, session, writer };
}

type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;

type ItemReferenceValue = Y.Item['origin'] | Y.Item['rightOrigin'] | Y.Item['parent'];

function ownLaterReference(item: Y.Item): UnresolvableItemReference | undefined {
  const references = [
    ['origin', item.origin],
    ['rightOrigin', item.rightOrigin],
    ['parent', item.parent],
  ] as const;
  for (const [field, reference] of references) {
    if (
      reference instanceof Y.ID &&
      reference.client === item.id.client &&
      reference.clock >= item.id.clock
    )
      return { item: item.id, field, reference };
  }
  return undefined;
}

function sameReference(left: ItemReferenceValue, right: ItemReferenceValue): boolean {
  if (left instanceof Y.ID && right instanceof Y.ID) return Y.compareIDs(left, right);
  return left === right;
}

function heldPendingItems(document: Y.Doc): readonly Y.Item[] {
  const pending = document.store.pendingStructs;
  if (pending === null) return [];
  return Y.decodeUpdateV2(pending.update).structs.filter(
    (struct): struct is Y.Item => struct instanceof Y.Item,
  );
}

function isHeldPending(held: readonly Y.Item[], item: Y.Item): boolean {
  return held.some(
    (pending) =>
      pending.id.client === item.id.client &&
      pending.id.clock === item.id.clock &&
      pending.length >= item.length &&
      sameReference(pending.origin, item.origin) &&
      sameReference(pending.rightOrigin, item.rightOrigin) &&
      sameReference(pending.parent, item.parent),
  );
}

function unresolvableItemReference(
  document: Y.Doc,
  update: DecodedUpdate,
): UnresolvableItemReference | undefined {
  let held: readonly Y.Item[] | undefined;
  for (const struct of update.structs) {
    if (!(struct instanceof Y.Item)) continue;
    const found = ownLaterReference(struct);
    if (found === undefined) continue;
    held ??= heldPendingItems(document);
    if (!isHeldPending(held, struct)) return found;
  }
  return undefined;
}

function decodeFrame(bytes: Uint8Array): DecodedUpdate {
  try {
    return Y.decodeUpdate(bytes);
  } catch (cause) {
    throw new MalformedUpdateError(cause);
  }
}

function isProvablyRedundant(
  document: Y.Doc,
  update: DecodedUpdate,
  logFields: { readonly doc: DocId } | { readonly documentName: string },
): boolean {
  try {
    return decodedUpdateIsRepresented(document, update);
  } catch (err) {
    incrementLedgerRedundancyCheckError();
    log.warn({ err, ...logFields }, 'redundancy check failed on a decodable frame; appending it');
    return false;
  }
}

export function createSocketCaptureHook(
  options: SocketCaptureOptions,
): (frame: SocketSyncFrame) => Promise<void> {
  const {
    appender,
    capacity,
    registry,
    brainId,
    resolveActor = resolveSocketActorFromContext,
    onAppended,
    onCaptured,
    admitCapture,
    socketEditTracer,
    lifetimes,
  } = options;
  const refusedForStorage = new Set<string>();
  const forget = (doc: DocId, epoch: string): void => {
    refusedForStorage.delete(`${doc}\u0000${epoch}`);
  };
  appender.onWriteLanded(forget);
  appender.onSegmentCleared(forget);
  const refusedForStorageFull = (
    refusal: StorageFullRefusedError,
    doc: DocId,
    epoch: string,
  ): StorageFullRefusedError => {
    const key = `${doc}\u0000${epoch}`;
    if (!refusedForStorage.has(key)) {
      refusedForStorage.add(key);
      log.warn(
        { err: dbErrorFields(refusal.cause), doc, epoch },
        'storage is full, so socket frames for this document are refused until one lands',
      );
    }
    return refusal;
  };
  return async (frame) => {
    const acceptedAt = Date.now();
    if (isSystemDoc(frame.documentName)) return;
    const name = storedDocumentPath(frame.documentName);
    if (!isContentSyncFrame(frame.type)) return;
    const bound = lifetimes?.writable(frame.document, name);
    const update = decodeFrame(frame.payload);

    const lineage =
      bound !== undefined
        ? { id: bound.docId, epoch: bound.epoch }
        : residentLineage(frame.document, registry.lookupForLoad(name));
    const logFields = lineage ? { doc: lineage.id } : { documentName: name };
    const unresolvable = unresolvableItemReference(frame.document, update);
    if (unresolvable !== undefined) throw new UnresolvableItemReferenceError(unresolvable);
    if (isProvablyRedundant(frame.document, update, logFields)) {
      incrementLedgerAppendRedundantSkip();
      log.debug(logFields, 'skipped a redundant socket frame the document already contains');
      return;
    }
    if (!lineage)
      throw new UnregisteredDocumentEditError(name, resolveActor(frame.context), frame.authority);
    if (frame.readOnly === true) return;
    const socketWriter = resolveActor(frame.context);

    try {
      await admitCapture?.(frame);
    } catch (err) {
      const refusal = recoveryRefusalForStorage(
        err,
        appender.refusalCause(lineage.id, lineage.epoch),
      );
      if (refusal) throw refusedForStorageFull(refusal, lineage.id, lineage.epoch);
      throw err;
    }
    const rebound = lifetimes?.writable(frame.document, name);
    if (rebound !== undefined && (rebound.docId !== lineage.id || rebound.epoch !== lineage.epoch))
      throw new StaleResidentEditError(name);
    capacity.assertGrowthAllowed('collab-edit');
    const metadata: WorkspaceUpdateActorMetadata = {
      ...socketWriter,
      workspace: brainId,
      doc: lineage.id,
      timestamp: Date.now(),
      summary: undefined,
    };
    let result: AppendResult;
    try {
      const append = () =>
        instrumentAppend('socket', acceptedAt, () => {
          const input = {
            epoch: lineage.epoch,
            bytes: frame.payload,
            metadata,
          };
          return frame.authority
            ? appender.appendAuthorized(input, frame.authority, 'fail-fast')
            : appender.append(input, 'fail-fast');
        });
      result = socketEditTracer ? await socketEditTracer.trace(append) : await append();
    } catch (err) {
      if (lifetimes !== undefined && err instanceof StaleLineageAppendError)
        throw new StaleResidentEditError(name);
      if (
        classifyAppendFailure(err) === 'capacity' ||
        (err instanceof SegmentRefusedError &&
          appender.refusalCause(lineage.id, lineage.epoch) === 'capacity')
      )
        throw refusedForStorageFull(new StorageFullRefusedError(err), lineage.id, lineage.epoch);
      if (!isAuthorityFailure(err) && !(err instanceof StaleLineageAppendError))
        log.error({ err, documentName: name }, 'cloud socket append failed; closing connection');
      throw err;
    }
    if (result.lastSeq !== null) onCaptured?.(frame, lineage, result.lastSeq);
    onAppended?.(lineage.id, lineage.epoch, result.rows, result.bytes);
  };
}

function residentLineage(
  document: Y.Doc,
  registered: { readonly id: DocId; readonly epoch: string } | undefined,
): { readonly id: DocId; readonly epoch: string } | undefined {
  const lifecycle = document.getMap(LIFECYCLE_ROOT);
  const stampedId = lifecycle.get(LINEAGE_DOC_ID_KEY);
  const stampedEpoch = lifecycle.get(LINEAGE_EPOCH_KEY);
  if (typeof stampedId !== 'string' || typeof stampedEpoch !== 'string') return registered;
  if (registered?.id !== stampedId || registered.epoch !== stampedEpoch)
    throw new StaleLineageAppendError(stampedId as DocId, stampedEpoch);
  return registered;
}

export type AgentWriteCapture = AgentWriteAuthorization & {
  readonly appender: UpdateAppender;
  readonly doc: Y.Doc;
  readonly origin: unknown;
  readonly epoch: string;
  readonly attribution: Omit<WorkspaceUpdateActorMetadata, 'timestamp'>;
  readonly maxDocBytes?: number;
  readonly pageGrowthLimit?: number;
  readonly onCommitted?: AgentDirectWrite['onCommitted'];
  readonly assertWritable?: () => void;
  readonly liveRoute?: AgentLiveRoute;
  readonly onLiveEdited?: () => void;
  readonly settlement?: {
    represented(seq: number): void;
    unsettled(): void;
  };
};

export class UnadmittedAgentWriteError extends Error {
  readonly doc: DocId;

  constructor(doc: DocId) {
    super('an agent write changed the document before admitting its source');
    this.name = 'UnadmittedAgentWriteError';
    this.doc = doc;
  }
}

function storedAppend(result: AppendResult): StoredAppend {
  return { rows: result.rows, bytes: result.bytes };
}

function finishCommittedWrite(
  capture: AgentWriteCapture,
  result: AppendResult,
  committedFailure: CommittedWriteReplayError | undefined,
): AppendResult {
  const { attribution, epoch } = capture;
  if (committedFailure) capture.settlement?.unsettled();
  else if (result.lastSeq !== null) capture.settlement?.represented(result.lastSeq);
  try {
    if (result.lastSeq === null) capture.onCommitted?.();
    else capture.onCommitted?.({ id: attribution.doc, epoch, seq: result.lastSeq });
  } catch (cause) {
    if (committedFailure)
      throw new CommittedWriteReplayError(
        new AggregateError(
          [committedFailure.cause, cause],
          'committed write replay and bookkeeping both failed',
        ),
        attribution.doc,
        epoch,
        storedAppend(result),
      );
    throw new CommittedWriteBookkeepingError(cause, attribution.doc, epoch, storedAppend(result));
  }
  if (committedFailure) throw committedFailure;
  return result;
}

const UNBOUND_AUTHORITY = { assertCurrent() {} };

function agentStageClientId(doc: DocId, epoch: string): number {
  return (
    createHash('sha256').update(`agent-stage:${doc}:${epoch}`).digest().readUIntBE(0, 6) + 2 ** 48
  );
}

function admission(
  sourceBytesBefore: number,
  capture: AgentWriteCapture,
  ceiling: StateCeiling | undefined,
): { readonly write: AgentWriteContext; readonly admitted: () => boolean } {
  let admitted = false;
  return {
    write: {
      admit(nextSource, stateGrowth) {
        assertSourceAdmitted(sourceBytesBefore, documentSourceBytes(nextSource), capture);
        if (ceiling !== undefined) {
          if (stateGrowth === 'unbounded') throw new StateMeasurementRequiredError('unbounded');
          if (!ceiling.admitsGrowth(stateGrowth))
            throw new StateMeasurementRequiredError('over-bound');
        }
        admitted = true;
      },
    },
    admitted: () => admitted,
  };
}

async function captureAdmittedWrite(
  capture: AgentWriteCapture,
  mutate: (doc: Y.Doc, write?: AgentWriteContext) => void,
): Promise<AppendResult | null | AgentStageReason> {
  const { appender, doc, origin, epoch, attribution, maxDocBytes } = capture;
  const ceiling = maxDocBytes === undefined ? undefined : stateCeiling(doc);
  if (maxDocBytes !== undefined && ceiling === undefined) return 'unmeasured';
  const release = await acquireDocumentMutation(doc);
  try {
    capture.authority?.assertCurrent();
    capture.assertWritable?.();
    let edited = false;
    let editedAt: number | undefined;
    let editError: unknown;
    const edit = (): MutationOutcome => {
      const { write, admitted } = admission(
        documentSourceBytes(doc.getText('source').toString()),
        capture,
        ceiling,
      );
      const captured: Uint8Array[] = [];
      const collect = (update: Uint8Array): void => {
        captured.push(update);
      };
      const markReplay = (transaction: Y.Transaction): void => {
        committedReplayTransactions.add(transaction);
      };
      let thrown: { readonly error: unknown } | undefined;
      doc.on('beforeTransaction', markReplay);
      doc.on('update', collect);
      try {
        doc.transact(() => {
          withLiveAgentClientId(doc, () => mutate(doc, write));
        }, origin);
      } catch (error) {
        thrown = { error };
      } finally {
        doc.off('update', collect);
        doc.off('beforeTransaction', markReplay);
      }
      editedAt = Date.now();
      if (captured.length === 0)
        return thrown
          ? { kind: 'failed', bytes: undefined, error: thrown.error }
          : { kind: 'applied', bytes: undefined };
      edited = true;
      capture.onLiveEdited?.();
      const bytes = captured.length === 1 ? captured[0] : Y.mergeUpdates(captured);
      if (thrown && !(thrown.error instanceof StateMeasurementRequiredError))
        editError = thrown.error;
      else if (thrown || !admitted()) editError = new UnadmittedAgentWriteError(attribution.doc);
      return editError === undefined
        ? { kind: 'applied', bytes }
        : { kind: 'failed', bytes, error: editError };
    };
    const metadata: WorkspaceUpdateActorMetadata = { ...attribution, timestamp: Date.now() };
    let outcomeFailure: { readonly error: unknown } | undefined;
    let result: AppendResult;
    try {
      const startedAt = Date.now();
      result = await instrumentAppend(
        'agent',
        () => editedAt ?? startedAt,
        async () => {
          const mutation = await appender.appendAuthorizedMutation(
            { epoch, metadata },
            capture.authority ?? UNBOUND_AUTHORITY,
            edit,
          );
          outcomeFailure = mutation.failure;
          return mutation.append;
        },
        'live',
      );
    } catch (error) {
      if (edited) {
        capture.settlement?.unsettled();
        if (editError !== undefined)
          log.error(
            { err: dbErrorFields(error), error: editError, doc: attribution.doc },
            'agent edit failed after changing the document, and its changes could not be persisted',
          );
      }
      throw error;
    }
    const failure: { readonly error: unknown } | undefined = outcomeFailure;
    if (!edited) {
      if (failure?.error instanceof StateMeasurementRequiredError) return failure.error.reason;
      if (failure) throw failure.error;
      return null;
    }
    return finishCommittedWrite(
      capture,
      result,
      failure
        ? new CommittedWriteReplayError(failure.error, attribution.doc, epoch, storedAppend(result))
        : undefined,
    );
  } finally {
    release();
  }
}

export async function captureAgentWrite(
  capture: AgentWriteCapture,
  mutate: (doc: Y.Doc, write?: AgentWriteContext) => void,
): Promise<AppendResult | null> {
  const { appender, doc, origin, epoch, attribution, maxDocBytes, pageGrowthLimit } = capture;
  assertLiveSessionSize(attribution.session);
  if (!capture.authority) assertBrainMutationAuthority(undefined);
  if (capture.authority || maxDocBytes !== undefined || pageGrowthLimit !== undefined) {
    let route: AgentAppendRoute = 'staged';
    if (capture.liveRoute === 'now') {
      const written = await captureAdmittedWrite(capture, mutate);
      if (typeof written !== 'string') return written;
      route = `staged-${written}`;
    }
    const authority = capture.authority;
    const clientId = agentStageClientId(attribution.doc, epoch);
    const release = await acquireDocumentMutation(doc);
    let staged: Y.Doc | undefined;
    try {
      authority?.assertCurrent();
      capture.assertWritable?.();
      staged = capture.createStage?.() ?? new Y.Doc();
      Y.applyUpdateV2(staged, Y.encodeStateAsUpdateV2(doc));
      staged.clientID = clientId;
      const sourceBytesBefore = documentSourceBytes(staged.getText('source').toString());
      const bytes = transactCapturingUpdate(staged, origin, mutate);
      if (maxDocBytes !== undefined) {
        const stateBytes = assertDocWithinLimit(staged, maxDocBytes);
        if (capture.liveRoute !== undefined) recordMeasuredState(doc, stateBytes);
      }
      if (pageGrowthLimit !== undefined)
        assertPageGrowthWithinLine(sourceBytesBefore, staged, pageGrowthLimit);
      if (bytes === null) return null;
      const metadata: WorkspaceUpdateActorMetadata = { ...attribution, timestamp: Date.now() };
      const result = await instrumentAppend(
        'agent',
        Date.now(),
        () =>
          authority
            ? appender.appendAuthorized({ epoch, bytes, metadata }, authority)
            : appender.append({ epoch, bytes, metadata }, 'fail-fast'),
        route,
      );
      let replayFailure: CommittedWriteReplayError | undefined;
      try {
        doc.transact((transaction) => {
          committedReplayTransactions.add(transaction);
          Y.applyUpdate(doc, bytes, origin);
        }, origin);
      } catch (cause) {
        replayFailure = new CommittedWriteReplayError(
          cause,
          attribution.doc,
          epoch,
          storedAppend(result),
        );
      }
      return finishCommittedWrite(capture, result, replayFailure);
    } finally {
      staged?.destroy();
      release();
    }
  }
  const acceptedAt = Date.now();
  capture.assertWritable?.();
  const bytes = transactCapturingUpdate(doc, origin, mutate);
  if (bytes === null) return null;
  capture.onLiveEdited?.();
  const metadata: WorkspaceUpdateActorMetadata = { ...attribution, timestamp: Date.now() };
  let result: AppendResult;
  try {
    result = await instrumentAppend(
      'agent',
      acceptedAt,
      () => appender.append({ epoch, bytes, metadata }),
      'live',
    );
  } catch (error) {
    capture.settlement?.unsettled();
    throw error;
  }
  return finishCommittedWrite(capture, result, undefined);
}

export interface UndoWriteCapture {
  readonly authority?: { assertCurrent(): void };
  readonly appender: UpdateAppender;
  readonly doc: Y.Doc;
  readonly epoch: string;
  readonly attribution: Omit<WorkspaceUpdateActorMetadata, 'timestamp'>;
  readonly assertWritable?: () => void;
}

export async function captureUndoWrite(
  capture: UndoWriteCapture,
  runUndo: () => boolean,
): Promise<{
  undone: boolean;
  append: AppendResult | null;
  failure: { readonly error: unknown } | undefined;
}> {
  assertLiveSessionSize(capture.attribution.session);
  return withDocumentMutation(capture.doc, () => captureLockedUndoWrite(capture, runUndo));
}

async function captureLockedUndoWrite(
  capture: UndoWriteCapture,
  runUndo: () => boolean,
): Promise<{
  undone: boolean;
  append: AppendResult | null;
  failure: { readonly error: unknown } | undefined;
}> {
  const { appender, doc, epoch, attribution } = capture;
  capture.assertWritable?.();
  const acceptedAt = Date.now();
  let undone = false;
  let undoFailure: { readonly error: unknown; readonly changed: boolean } | undefined;
  const persistChanged = async (persist: () => Promise<AppendResult>): Promise<AppendResult> => {
    try {
      return await instrumentAppend('agent', acceptedAt, persist);
    } catch (error) {
      if (undoFailure)
        log.error(
          { err: dbErrorFields(error), error: undoFailure.error, doc: capture.attribution.doc },
          undoFailure.changed
            ? 'agent undo failed after changing the document, and its changes could not be persisted'
            : 'agent undo failed without changing the document, and its append transaction also failed',
        );
      throw error;
    }
  };
  const applyUndo = (): MutationOutcome => {
    const captured: Uint8Array[] = [];
    const handler = (update: Uint8Array): void => {
      captured.push(update);
    };
    let failure: { readonly error: unknown } | undefined;
    doc.on('update', handler);
    try {
      undone = runUndo();
    } catch (error) {
      failure = { error };
    } finally {
      doc.off('update', handler);
    }
    const bytes =
      captured.length === 0
        ? undefined
        : captured.length === 1
          ? captured[0]
          : Y.mergeUpdates(captured);
    if (failure) undoFailure = { error: failure.error, changed: bytes !== undefined };
    return failure ? { kind: 'failed', bytes, error: failure.error } : { kind: 'applied', bytes };
  };
  const metadata: WorkspaceUpdateActorMetadata = { ...attribution, timestamp: Date.now() };
  if (capture.authority) {
    const authority = capture.authority;
    let failure: { readonly error: unknown } | undefined;
    const append = await persistChanged(async () => {
      const mutation = await appender.appendAuthorizedMutation(
        { epoch, metadata },
        authority,
        applyUndo,
      );
      failure = mutation.failure;
      return mutation.append;
    });
    return { undone, append: append.rows > 0 ? append : null, failure };
  }
  assertBrainMutationAuthority(undefined);
  const outcome = applyUndo();
  const bytes = outcome.bytes;
  const append = bytes
    ? await persistChanged(() => appender.append({ epoch, bytes, metadata }))
    : null;
  return { undone, append, failure: outcome.kind === 'failed' ? outcome : undefined };
}
