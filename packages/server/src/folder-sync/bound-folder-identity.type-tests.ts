import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { FolderSyncIdentity } from '@inkeep/openknowledge-core/public-api';
import type { createBrainPage } from '../brain-pages/create.ts';
import type {
  DocExecutableRequest,
  ExecDocExecutable,
  FolderSyncExecutableBit,
} from '../storage/providers.ts';
import type { BoundFolderIdentity } from './admission.ts';

declare const createPage: typeof createBrainPage;
declare const write: Parameters<typeof createBrainPage>[0];
declare const boundFolder: BoundFolderIdentity;
const script = storedDocumentPath('run.sh');

// @ts-expect-error a created page becomes executable only with a bound folder's identity
void createPage(write, { path: 'run.sh', boundFolder: true });

void createPage(write, { path: 'run.sh', boundFolder });

// @ts-expect-error a document's executable bit changes only with a bound folder's identity
export const unidentified: DocExecutableRequest = { name: script, executable: true };

export const identified: DocExecutableRequest = { name: script, executable: true, boundFolder };

// @ts-expect-error a folder sync attachment operation's executable bit applies only with a bound folder's identity
export const unidentifiedAttachmentBit: FolderSyncExecutableBit = { executable: true };

export const identifiedAttachmentBit: FolderSyncExecutableBit = { executable: true, boundFolder };

// @ts-expect-error a document_mode operation's bit reaches the catalog only with a bound folder's identity
export const unidentifiedModeChange: ExecDocExecutable = { name: script, executable: true };

export const identifiedModeChange: ExecDocExecutable = {
  name: script,
  executable: true,
  boundFolder,
};

declare const readFromHeaders: FolderSyncIdentity;

// @ts-expect-error a folder sync identity read from headers is not yet a bound folder's identity
export const forged: BoundFolderIdentity = readFromHeaders;
