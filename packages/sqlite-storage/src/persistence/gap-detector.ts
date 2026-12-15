import {
  type DocId,
  getLogger,
  incrementReplayGapDetected,
  incrementReplayGapPhantoms,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import { CLOUD_LOAD_ORIGIN } from './replay.ts';

const log = getLogger('sqlite-storage:gap-detector');

interface GapExtent {
  readonly client: number;
  readonly have: number;
  readonly need: number;
}

export type GapDetection =
  | { readonly kind: 'clean' }
  | { readonly kind: 'phantom' }
  | { readonly kind: 'hole'; readonly extents: readonly GapExtent[] };

export const LOAD_GAP_ATTR = 'persistence.cloud.load.gap';
export const LOAD_GAP_CLIENTS_ATTR = 'persistence.cloud.load.gap_clients';

type PendingRecord = { readonly missing: Map<number, number>; readonly update: Uint8Array };

function readPending(doc: Y.Doc): PendingRecord | null {
  return doc.store.pendingStructs;
}

export function classifyPendingStructs(doc: Y.Doc): GapDetection {
  const parked = readPending(doc);
  if (!parked) return { kind: 'clean' };

  doc.store.pendingStructs = null;
  Y.applyUpdateV2(doc, parked.update, CLOUD_LOAD_ORIGIN);

  const residue = readPending(doc);
  if (!residue) return { kind: 'phantom' };

  const extents: GapExtent[] = [];
  for (const [client, need] of residue.missing) {
    const have = Y.getState(doc.store, client);
    if (have <= need) extents.push({ client, have, need });
  }
  return extents.length > 0 ? { kind: 'hole', extents } : { kind: 'phantom' };
}

export interface GapDetectorContext {
  readonly docId: DocId;
  readonly epoch: string;
}

export function runGapDetector(doc: Y.Doc, ctx: GapDetectorContext): GapDetection {
  const detection = classifyPendingStructs(doc);
  switch (detection.kind) {
    case 'clean':
      break;
    case 'phantom':
      incrementReplayGapPhantoms();
      log.debug(
        { doc: ctx.docId },
        'cloud load: a pending record was ruled a phantom by the forced-retry check; no gap',
      );
      break;
    case 'hole':
      incrementReplayGapDetected();
      log.error(
        { doc: ctx.docId, epoch: ctx.epoch, extents: detection.extents },
        'cloud load: durable log replayed to a causal gap; investigate before restart',
      );
      break;
    default:
      assertNeverDetection(detection);
  }
  return detection;
}

export function gapSpanAttributes(
  detection: GapDetection,
): Record<string, number | boolean> | undefined {
  if (detection.kind !== 'hole') return undefined;
  return {
    [LOAD_GAP_ATTR]: true,
    [LOAD_GAP_CLIENTS_ATTR]: detection.extents.length,
  };
}

function assertNeverDetection(detection: never): never {
  throw new Error(`unhandled gap detection: ${JSON.stringify(detection)}`);
}
