import { type beforeSyncPayload, type Extension, OutgoingMessage } from '@hocuspocus/server';
import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { HocuspocusAuthRejection, LINEAGE_EPOCH_KEY } from './auth-token-schema.ts';
import { refuseExpectedPage } from './expected-page-refusal.ts';
import {
  incrementAuthDocLineageGuardError,
  incrementAuthDocLineageMismatch,
  incrementDocLineageForeignFrame,
  incrementStaleResidentFrame,
} from './metrics.ts';
import { documentPathOfRoom, type Room } from './room-name.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';

export interface DocLineageGuardDeps {
  getLoadedDoc: (documentName: string) => Y.Doc | undefined;
  getDurableEpoch?: (path: DocumentPath) => string | undefined;
}

export function runDocLineageGuard(
  room: Room,
  claimedEpoch: string | undefined,
  deps: DocLineageGuardDeps,
): void {
  const documentName = room.name;
  try {
    if (!claimedEpoch) return;
    if (room.kind === 'system') return;

    const doc = deps.getLoadedDoc(documentName);
    const durableEpoch = room.kind === 'document' ? deps.getDurableEpoch?.(room.name) : undefined;
    const currentEpoch = doc === undefined ? durableEpoch : lineageOfLoadedDoc(doc)?.epoch;
    if (currentEpoch === claimedEpoch) return;
    incrementAuthDocLineageMismatch();
    setActiveSpanAttributes({ 'auth.reason': 'doc-lineage-mismatch' });
    if (doc !== undefined && currentEpoch === undefined) {
      throw new HocuspocusAuthRejection(
        'doc-lineage-mismatch',
        `doc lineage mismatch for ${documentName}: claimed epoch does not match the live lineage`,
      );
    }
  } catch (err) {
    if (err instanceof HocuspocusAuthRejection) throw err;
    incrementAuthDocLineageGuardError();
    console.warn(
      JSON.stringify({
        event: 'doc-lineage-guard-error',
        documentName,
        errorName: err instanceof Error ? err.name : typeof err,
        message: err instanceof Error ? err.message : String(err),
      }),
    );
    return;
  }
  refuseExpectedPage('doc-lineage-mismatch');
}

export interface DocLineage {
  readonly epoch: string;
  readonly docId: string | undefined;
}

export type IdentifiedDocLineage = DocLineage & { readonly docId: string };

const LIFECYCLE_ROOT_BYTES = new TextEncoder().encode(LIFECYCLE_ROOT);

function namesLifecycleRoot(update: Uint8Array): boolean {
  const [first] = LIFECYCLE_ROOT_BYTES;
  for (
    let start = update.indexOf(first);
    start !== -1 && start + LIFECYCLE_ROOT_BYTES.length <= update.length;
    start = update.indexOf(first, start + 1)
  ) {
    if (LIFECYCLE_ROOT_BYTES.every((byte, offset) => update[start + offset] === byte)) return true;
  }
  return false;
}

export function lineageOfLoadedDoc(document: Y.Doc): DocLineage | undefined {
  const epoch = document.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
  return typeof epoch === 'string' && epoch.length > 0 ? { epoch, docId: undefined } : undefined;
}

export function identifiedLineageOfLoadedDoc(document: Y.Doc): IdentifiedDocLineage | undefined {
  const lineage = lineageOfLoadedDoc(document);
  const docId = document.getMap(LIFECYCLE_ROOT).get(LINEAGE_DOC_ID_KEY);
  return lineage && typeof docId === 'string' ? { ...lineage, docId } : undefined;
}

export function namesDocumentLineage(update: Uint8Array): boolean {
  if (!namesLifecycleRoot(update)) return false;
  let structs: ReturnType<typeof Y.decodeUpdate>['structs'];
  try {
    structs = Y.decodeUpdate(update).structs;
  } catch {
    return false;
  }
  return structs.some(
    (struct) =>
      struct instanceof Y.Item &&
      (struct.parent as unknown) === LIFECYCLE_ROOT &&
      (struct.parentSub === LINEAGE_EPOCH_KEY || struct.parentSub === LINEAGE_DOC_ID_KEY),
  );
}

export function foreignLineageItem(
  document: Y.Doc,
  update: Uint8Array,
  lineage: DocLineage,
): Y.ID | undefined {
  if (!namesLifecycleRoot(update)) return undefined;
  let structs: ReturnType<typeof Y.decodeUpdate>['structs'];
  try {
    structs = Y.decodeUpdate(update).structs;
  } catch {
    return undefined;
  }
  for (const struct of structs) {
    if (!(struct instanceof Y.Item)) continue;
    const parent: unknown = struct.parent;
    if (parent !== LIFECYCLE_ROOT) continue;
    const expected =
      struct.parentSub === LINEAGE_EPOCH_KEY
        ? lineage.epoch
        : struct.parentSub === LINEAGE_DOC_ID_KEY
          ? lineage.docId
          : undefined;
    if (expected === undefined) continue;
    if (Y.getState(document.store, struct.id.client) > struct.id.clock) continue;
    if (struct.content.getContent()[0] !== expected) return struct.id;
  }
  return undefined;
}

function holdsForeignItem(
  document: Y.Doc,
  stateVector: Uint8Array,
  foreignItems: readonly Y.ID[],
): boolean {
  let held: Map<number, number>;
  try {
    held = Y.decodeStateVector(stateVector);
  } catch {
    return false;
  }
  return foreignItems.some(
    ({ client, clock }) =>
      (held.get(client) ?? 0) > clock && Y.getState(document.store, client) <= clock,
  );
}

const FRAME_TYPES: Readonly<Record<number, string>> = {
  [messageYjsSyncStep1]: 'sync-step-1',
  [messageYjsSyncStep2]: 'sync-step-2',
  [messageYjsUpdate]: 'update',
};

const FOREIGN_ITEMS_PER_DOCUMENT = 8;
const DOCUMENTS_WITH_FOREIGN_ITEMS = 256;

export function refuseForeignFrame(
  documentName: string,
  connection: beforeSyncPayload['connection'],
  type: number,
  payload: Uint8Array,
): never {
  incrementDocLineageForeignFrame();
  console.warn(
    JSON.stringify({
      event: 'doc-lineage-foreign-frame',
      documentName,
      frameType: FRAME_TYPES[type],
      frameBytes: payload.byteLength,
    }),
  );
  rejectFrame(
    connection,
    `doc lineage mismatch for ${documentName}: the client holds another document's state`,
  );
}

export function refuseStaleResidentFrame(
  documentName: string,
  connection: beforeSyncPayload['connection'],
  type: number,
  payload: Uint8Array,
): never {
  incrementStaleResidentFrame();
  console.warn(
    JSON.stringify({
      event: 'stale-resident-frame',
      documentName,
      frameType: FRAME_TYPES[type],
      frameBytes: payload.byteLength,
    }),
  );
  rejectFrame(
    connection,
    `doc lineage mismatch for ${documentName}: the client holds an ended lifetime of this document`,
  );
}

function rejectFrame(connection: beforeSyncPayload['connection'], message: string): never {
  const rejection = new HocuspocusAuthRejection('doc-lineage-mismatch', message);
  connection.send(
    new OutgoingMessage(connection.messageAddress)
      .writePermissionDenied(rejection.reason)
      .toUint8Array(),
  );
  throw rejection;
}

export function createDocLineageFrameGuard(deps: {
  lineageOf: (path: DocumentPath, document: Y.Doc) => DocLineage | undefined;
}): Extension {
  const refusedItems = new Map<string, Y.ID[]>();

  const remember = (documentName: string, item: Y.ID): void => {
    const known = refusedItems.get(documentName) ?? [];
    refusedItems.delete(documentName);
    if (!known.some(({ client, clock }) => client === item.client && clock === item.clock)) {
      known.push(item);
    }
    refusedItems.set(documentName, known.slice(-FOREIGN_ITEMS_PER_DOCUMENT));
    for (const oldest of refusedItems.keys()) {
      if (refusedItems.size <= DOCUMENTS_WITH_FOREIGN_ITEMS) break;
      refusedItems.delete(oldest);
    }
  };

  return {
    async beforeSync({ documentName, document, connection, type, payload }) {
      if (type === messageYjsSyncStep1) {
        const known = refusedItems.get(documentName);
        if (known !== undefined && holdsForeignItem(document, payload, known)) {
          refuseForeignFrame(documentName, connection, type, payload);
        }
        return;
      }
      if (type !== messageYjsSyncStep2 && type !== messageYjsUpdate) return;
      const path = documentPathOfRoom(documentName);
      if (path === undefined) return;
      const lineage = deps.lineageOf(path, document);
      if (lineage === undefined) return;
      const foreign = foreignLineageItem(document, payload, lineage);
      if (foreign === undefined) return;
      remember(documentName, foreign);
      refuseForeignFrame(documentName, connection, type, payload);
    },
  };
}
