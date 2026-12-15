import { type beforeSyncPayload, type Extension, OutgoingMessage } from '@hocuspocus/server';
import {
  documentSourceBytes,
  growsPastPageLine,
  isDocumentOverOpenByteLimit,
} from '@inkeep/openknowledge-core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { AsyncMutex } from './async-mutex.ts';
import { type DocumentKindFacts, isReservedForUserTree, isTextOnlyDoc } from './cc1-broadcast.ts';
import { acquireDocumentMutation } from './document-mutation.ts';
import { mdManager, schema } from './md-manager.ts';
import {
  ResidentLimitError,
  ResidentPageSizeLimitError,
  type ResidentSlots,
} from './resident-limit.ts';
import { getLogger } from './runtime-logger.ts';
import { withSpan } from './telemetry-api.ts';
import { isYjsUpdateIntegrated } from './yjs-update-integrated.ts';

interface SourceGrowth {
  readonly before: number;
  readonly after: number;
}

const MAX_ESTIMATED_FRAME_BYTES = 1024;

function newlineCount(text: string): number {
  let count = 0;
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) count++;
  return count;
}

function editorBodyMarkdown(fragment: Y.XmlFragment): string {
  return mdManager.serialize(yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON());
}

function previewGrowth(
  textOnly: boolean,
  document: Y.Doc,
  update: Uint8Array,
  current: string,
  currentBytes: number,
  releasesHeldBack: boolean,
): number {
  const preview = new Y.Doc();
  try {
    Y.applyUpdate(preview, Y.encodeStateAsUpdate(document));
    let fragmentChanged = false;
    preview.getXmlFragment('default').observeDeep(() => {
      fragmentChanged = true;
    });
    Y.applyUpdate(preview, update);
    let growth = documentSourceBytes(preview.getText('source').toString()) - currentBytes;
    if ((fragmentChanged || releasesHeldBack) && !textOnly) {
      const before = editorBodyMarkdown(document.getXmlFragment('default'));
      const after = editorBodyMarkdown(preview.getXmlFragment('default'));
      growth += documentSourceBytes(after) - documentSourceBytes(before);
      if (current.includes('\r\n')) growth += newlineCount(after) - newlineCount(before);
    }
    return growth;
  } finally {
    preview.destroy();
  }
}

const RICH_TEXT_BYTES_PER_FRAME_BYTE = 2;

class EstimatedPageGrowthRefusal extends ResidentPageSizeLimitError {
  readonly estimatedSize: number;

  constructor(documentName: string, size: number, estimatedSize: number) {
    super(documentName, size, true);
    this.estimatedSize = estimatedSize;
  }
}

type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;

function releasesPendingStructs(document: Y.Doc, decoded: DecodedUpdate): boolean {
  const pending = document.store.pendingStructs;
  if (pending === null) return false;
  for (const [client, clock] of pending.missing)
    if (clock < Y.getState(document.store, client)) return true;
  return decoded.structs.some((struct) => {
    const missing = pending.missing.get(struct.id.client);
    return (
      missing !== undefined &&
      struct.id.clock <= missing &&
      missing < struct.id.clock + struct.length
    );
  });
}

interface AssessedGrowth {
  readonly growth: SourceGrowth;
  readonly measure: (() => SourceGrowth) | undefined;
}

function assertUpdateSize(
  docExtensions: DocumentKindFacts,
  documentName: string,
  document: Y.Doc,
  update: Uint8Array,
  decoded: DecodedUpdate,
): AssessedGrowth | undefined {
  const releasesHeldBack = releasesPendingStructs(document, decoded);
  if (!releasesHeldBack && !decoded.structs.some((struct) => struct instanceof Y.Item))
    return undefined;
  const textOnly = isTextOnlyDoc(docExtensions, documentName);
  const current = document.getText('source').toString();
  const before = documentSourceBytes(current);
  const measure = (): SourceGrowth => {
    const after =
      before + previewGrowth(textOnly, document, update, current, before, releasesHeldBack);
    if (growsPastPageLine(before, after))
      throw new ResidentPageSizeLimitError(documentName, after, true);
    return { before, after };
  };
  if (
    update.byteLength > MAX_ESTIMATED_FRAME_BYTES ||
    isDocumentOverOpenByteLimit(before) ||
    releasesHeldBack
  )
    return { growth: measure(), measure: undefined };
  const estimated = before + update.byteLength * (textOnly ? 1 : RICH_TEXT_BYTES_PER_FRAME_BYTE);
  if (growsPastPageLine(before, estimated))
    throw new EstimatedPageGrowthRefusal(documentName, before, estimated);
  return {
    growth: { before, after: estimated },
    measure: decoded.ds.clients.size > 0 ? measure : undefined,
  };
}

export type ReclaimResidentDocuments = (
  satisfied: () => boolean,
  documentName: string,
) => Promise<boolean>;

async function admitGrowth(
  documentName: string,
  assessed: AssessedGrowth | undefined,
  residentSlots: ResidentSlots | undefined,
  reclaim: ReclaimResidentDocuments | undefined,
): Promise<void> {
  if (residentSlots === undefined || assessed === undefined) return;
  let growth = assessed.growth;
  const fits = () => residentSlots.growthFits(documentName, growth.before, growth.after);
  if (fits()) return;
  if (assessed.measure !== undefined) {
    growth = assessed.measure();
    if (fits()) return;
  }
  if (reclaim !== undefined && (await reclaim(fits, documentName))) return;
  throw new ResidentLimitError();
}

const log = getLogger('collaboration-size-guard');

export function createCollaborationSizeGuard(
  docExtensions: DocumentKindFacts,
  residentSlots?: () => ResidentSlots,
  admitSync?: (frame: beforeSyncPayload) => Promise<boolean>,
  reclaim?: ReclaimResidentDocuments,
): Extension {
  const brainMutation = new AsyncMutex();
  const releases = new WeakMap<beforeSyncPayload['connection'], () => void>();
  return {
    async beforeSync(frame) {
      const { documentName, document, connection, type, payload } = frame;
      if (
        isReservedForUserTree(documentName) ||
        (type !== messageYjsSyncStep2 && type !== messageYjsUpdate)
      )
        return;
      if (admitSync !== undefined && !(await admitSync(frame))) return;
      const releaseDocument = await withSpan(
        'collaboration.document_lock_wait',
        { attributes: { 'doc.name': documentName } },
        () => acquireDocumentMutation(document),
      );
      let releaseBrain: (() => void) | undefined;
      let decoded: ReturnType<typeof Y.decodeUpdate>;
      try {
        decoded = Y.decodeUpdate(payload);
        if (
          isYjsUpdateIntegrated(document, decoded) &&
          !releasesPendingStructs(document, decoded)
        ) {
          releaseDocument();
          return;
        }
        releaseBrain = await withSpan(
          'collaboration.brain_lock_wait',
          { attributes: { 'doc.name': documentName } },
          () => brainMutation.acquire(),
        );
      } catch (error) {
        releaseDocument();
        throw error;
      }
      const release = () => {
        releaseBrain?.();
        releaseDocument();
      };
      releases.set(connection, release);
      try {
        const growth = assertUpdateSize(docExtensions, documentName, document, payload, decoded);
        await admitGrowth(documentName, growth, residentSlots?.(), reclaim);
      } catch (error) {
        releases.delete(connection);
        release();
        if (error instanceof ResidentPageSizeLimitError || error instanceof ResidentLimitError) {
          log.warn(
            {
              documentName,
              reason: error.reason,
              ...(error instanceof ResidentPageSizeLimitError
                ? { size: error.size, limit: error.limit }
                : {}),
              ...(error instanceof EstimatedPageGrowthRefusal
                ? { estimatedSize: error.estimatedSize }
                : {}),
            },
            'Live collaboration growth exceeds the resident limit',
          );
          connection.send(
            new OutgoingMessage(connection.messageAddress)
              .writePermissionDenied(error.reason)
              .toUint8Array(),
          );
        }
        throw error;
      }
    },
    async afterHandleMessage({ connection }) {
      const release = releases.get(connection);
      releases.delete(connection);
      release?.();
    },
  };
}
