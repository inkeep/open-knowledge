import type { beforeSyncPayload, Hocuspocus } from '@hocuspocus/server';
import { isSystemDoc } from './cc1-broadcast.ts';
import { type DocumentAdmission, DocumentAdmissionRefusedError } from './document-admission.ts';
import { recoveryRefusalForStorage, type SegmentRefusalCause } from './storage/providers.ts';
import { updateIsRepresented } from './update-representation.ts';

const SYNC_STEP_2 = 1;
const YJS_UPDATE = 2;

export type FrameSegmentRefusalCause = (
  document: beforeSyncPayload['document'],
) => SegmentRefusalCause | undefined;

function refusingForStorage<T>(
  admit: Promise<T>,
  document: beforeSyncPayload['document'],
  segmentRefusalCause: FrameSegmentRefusalCause | undefined,
): Promise<T> {
  return admit.catch((error: unknown) => {
    throw recoveryRefusalForStorage(error, segmentRefusalCause?.(document)) ?? error;
  });
}

function admitsFrame(payload: beforeSyncPayload): boolean {
  return (
    (payload.type === SYNC_STEP_2 || payload.type === YJS_UPDATE) &&
    !isSystemDoc(payload.documentName) &&
    !updateIsRepresented(payload.document, payload.payload)
  );
}

export function admitDeferredFrameBeforeLocks(
  hocuspocus: Pick<Hocuspocus, 'documents'>,
  admission: DocumentAdmission,
  authorize: ((frame: beforeSyncPayload) => Promise<boolean>) | undefined,
  segmentRefusalCause: FrameSegmentRefusalCause,
): (frame: beforeSyncPayload) => Promise<boolean> {
  return async (frame) => {
    if (authorize !== undefined && !(await authorize(frame))) return false;
    if (authorize !== undefined || !frame.connection.readOnly)
      await refusingForStorage(
        admission.admitDeferredFrame(
          frame.document,
          frame.connection,
          () => hocuspocus.documents.get(frame.documentName) === frame.document,
        ),
        frame.document,
        segmentRefusalCause,
      );
    return true;
  };
}

export function installCollaborationAdmission(
  hocuspocus: Hocuspocus,
  admission: DocumentAdmission,
  segmentRefusalCause?: FrameSegmentRefusalCause,
): void {
  const dispatch = hocuspocus.hooks.bind(hocuspocus);
  const admitted: Hocuspocus['hooks'] = async (name, payload, callback) => {
    if (name === 'beforeSync') {
      const frame = payload as beforeSyncPayload;
      if (!admitsFrame(frame)) return dispatch(name, payload, callback);
      const keys = admission.keysForResident(frame.document, frame.documentName);
      if (frame.connection.readOnly) {
        admission.deferFrame(frame.connection, frame.document, keys);
        return dispatch(name, payload, callback);
      }
      const owner = await refusingForStorage(
        admission.admit(keys, 'mutation'),
        frame.document,
        segmentRefusalCause,
      );
      if (hocuspocus.documents.get(frame.documentName) !== frame.document) {
        await owner.finish();
        throw new DocumentAdmissionRefusedError(
          'resident-changed',
          'This connection is attached to a document that is no longer resident.',
        );
      }
      admission.bindFrame(frame.connection, owner, frame.document);
      return dispatch(name, payload, callback);
    }
    if (name !== 'afterHandleMessage') return dispatch(name, payload, callback);
    const { connection } = payload as { readonly connection: object };
    try {
      return await dispatch(name, payload, callback);
    } finally {
      await admission.completeFrame(connection);
    }
  };
  hocuspocus.hooks = admitted;
}
