import {
  type DocId,
  type DocumentSettlementSink,
  EMPTY_FRAGMENT_SEED_ORIGIN,
  getLogger,
  SYSTEM_ACTOR,
  type WorkspaceUpdateActorMetadata,
} from '@inkeep/openknowledge-server/storage-runtime';
import type * as Y from 'yjs';
import { dbErrorFields } from '../db/error-fields.ts';
import { RESIDUAL_ACTOR, RESIDUAL_DERIVE_SESSION, RESIDUAL_SESSION } from '../writer-sessions.ts';
import { SegmentRefusedError, StaleLineageAppendError, type UpdateAppender } from './append.ts';
import { instrumentAppend } from './instrument.ts';
import { CLOUD_LOAD_ORIGIN } from './replay.ts';

const log = getLogger('sqlite-storage:residual');

export const committedReplayTransactions = new WeakSet<Y.Transaction>();

function isConnectionOrigin(origin: unknown): boolean {
  return (
    typeof origin === 'object' &&
    origin !== null &&
    (origin as { source?: unknown }).source === 'connection'
  );
}

function hasContextOrigin(origin: unknown, name: string): boolean {
  if (typeof origin !== 'object' || origin === null) return false;
  const context = (origin as { context?: unknown }).context;
  return (
    typeof context === 'object' &&
    context !== null &&
    (context as { origin?: unknown }).origin === name
  );
}

export class CaptureWindowRegistry {
  private readonly open = new Set<Y.Doc>();

  has(doc: Y.Doc): boolean {
    return this.open.has(doc);
  }

  hold<T>(doc: Y.Doc, run: () => T): T {
    if (this.open.has(doc)) return run();
    this.open.add(doc);
    try {
      return run();
    } finally {
      this.open.delete(doc);
    }
  }

  async bracket<T>(doc: Y.Doc, capture: () => Promise<T>): Promise<T> {
    if (this.open.has(doc)) {
      throw new Error('a capture window is already open for this document');
    }
    this.open.add(doc);
    let pending: Promise<T>;
    try {
      pending = capture();
    } finally {
      this.open.delete(doc);
    }
    return pending;
  }
}

export interface ResidualCaptureOptions {
  readonly doc: Y.Doc;
  readonly appender: UpdateAppender;
  readonly captureWindows: CaptureWindowRegistry;
  readonly lineage: { readonly id: DocId; readonly epoch: string };
  readonly brainId: string;
  readonly onAppended?: (docId: DocId, epoch: string, count: number, bytes: number) => void;
  readonly settlement?: () => DocumentSettlementSink | undefined;
}

export function appendResidualUpdate(
  options: Omit<ResidualCaptureOptions, 'captureWindows'>,
  update: Uint8Array,
  session: typeof RESIDUAL_SESSION | typeof RESIDUAL_DERIVE_SESSION,
): Promise<void> {
  const { doc, appender, lineage, brainId, onAppended, settlement } = options;
  const acceptedAt = Date.now();
  const metadata: WorkspaceUpdateActorMetadata = {
    actor: RESIDUAL_ACTOR,
    onBehalfOf: null,
    session,
    writer: SYSTEM_ACTOR,
    workspace: brainId,
    doc: lineage.id,
    timestamp: acceptedAt,
    summary: undefined,
  };
  const sink = settlement?.();
  const persisted = (async () => {
    const result = await instrumentAppend('residual', acceptedAt, () =>
      appender.append({ epoch: lineage.epoch, bytes: update, metadata }),
    );
    if (result.lastSeq !== null) sink?.appended(lineage, result.lastSeq, doc);
    onAppended?.(lineage.id, lineage.epoch, result.rows, result.bytes);
  })().catch((err: unknown) => {
    if (!(err instanceof StaleLineageAppendError))
      sink?.failed(doc, lineage, 'residual-append-failed');
    throw err;
  });
  sink?.task(lineage, persisted);
  return persisted;
}

export function attachResidualListener(options: ResidualCaptureOptions): () => void {
  const { doc, appender, captureWindows, lineage } = options;

  const handler = (
    update: Uint8Array,
    origin: unknown,
    _doc: Y.Doc,
    transaction: Y.Transaction,
  ): void => {
    if (committedReplayTransactions.has(transaction)) return;
    if (origin === CLOUD_LOAD_ORIGIN) return;
    if (hasContextOrigin(origin, EMPTY_FRAGMENT_SEED_ORIGIN.context.origin)) {
      appender.holdForFirstWrite(lineage.id, lineage.epoch, doc, update);
      return;
    }
    if (isConnectionOrigin(origin)) return;
    if (captureWindows.has(doc)) return;

    void appendResidualUpdate(
      options,
      update,
      hasContextOrigin(origin, 'observer-sync') ? RESIDUAL_DERIVE_SESSION : RESIDUAL_SESSION,
    ).catch((err: unknown) => {
      if (err instanceof StaleLineageAppendError) {
        log.debug(
          { doc: lineage.id, epoch: lineage.epoch },
          'residual update dropped: its document lineage was deleted or replaced',
        );
        return;
      }
      if (err instanceof SegmentRefusedError) {
        log.debug(
          { doc: lineage.id, epoch: lineage.epoch },
          'residual update refused by a parked segment; the appender decides its fate by park cause',
        );
        return;
      }
      if (appender.isRefusing(lineage.id, lineage.epoch)) {
        log.warn(
          { err: dbErrorFields(err), doc: lineage.id, epoch: lineage.epoch },
          'residual append failed and parked the segment; bytes retained, appender logged the refusal',
        );
        return;
      }
      log.error(
        { err: dbErrorFields(err), doc: lineage.id, epoch: lineage.epoch },
        'cloud residual append failed',
      );
    });
  };

  const release = (): void => {
    void appender.releaseHeld(lineage.id, lineage.epoch, doc);
  };
  doc.on('update', handler);
  doc.on('destroy', release);
  return () => {
    doc.off('update', handler);
    doc.off('destroy', release);
  };
}
