import { Hocuspocus } from '@hocuspocus/server';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  type FrameSegmentRefusalCause,
  installCollaborationAdmission,
} from './collaboration-admission.ts';
import type { DocumentAdmission } from './document-admission.ts';
import type { CollaborationPersistence } from './storage/providers.ts';
import { installSyncStep1Guard } from './sync-step1-guard.ts';

export class DocumentOpenFailedError extends Error {
  readonly reason = COLLABORATION_REJECTION.documentOpenFailed;

  constructor(cause: unknown) {
    super("The server couldn't open this page.", { cause });
    this.name = 'DocumentOpenFailedError';
  }
}

export interface BrainCollaborationOptions {
  readonly persistence: Pick<CollaborationPersistence, 'extension'>;
  readonly quiet?: boolean;
  readonly debounce?: number;
  readonly maxDebounce?: number;
  readonly admission?: DocumentAdmission;
  readonly segmentRefusalCause?: FrameSegmentRefusalCause;
}

export function createBrainCollaboration(options: BrainCollaborationOptions): Hocuspocus {
  const hocuspocus = new Hocuspocus({
    quiet: options.quiet,
    debounce: options.debounce,
    maxDebounce: options.maxDebounce,
    flushDelay: false,
    extensions: [options.persistence.extension],
  });
  if (options.admission)
    installCollaborationAdmission(hocuspocus, options.admission, options.segmentRefusalCause);
  installSyncStep1Guard(hocuspocus);
  const open = hocuspocus.openDirectConnection.bind(hocuspocus);
  hocuspocus.openDirectConnection = (name, context) =>
    open(name, context).catch((error: unknown) => {
      if (error instanceof DocumentOpenFailedError) throw error.cause;
      throw error;
    });
  return hocuspocus;
}
