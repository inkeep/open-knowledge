import type { HeldSave } from './agent-write-outcome.ts';
import { heldSaveDetail } from './held-save-detail.ts';

// @ts-expect-error — a hold at the page's path must say whether a file, a folder or folders hold it.
const _pathHoldWithoutKind: HeldSave = { reason: 'pending-held-path' };
// @ts-expect-error — only a hold at the page's path or a failed write names what holds it.
const _conflictWithKind: HeldSave = { reason: 'pending-conflict', heldKind: 'file' };
// @ts-expect-error — a failed write must say whether the file or a folder failed.
const _writeErrorWithoutKind: HeldSave = { reason: 'pending-write-error' };
// @ts-expect-error — a failed write is to one file or one folder, never a set of folders.
const _writeErrorOnFolders: HeldSave = { reason: 'pending-write-error', heldKind: 'folders' };
// @ts-expect-error — a reason alone does not say what holds the page.
const _reasonOnly = heldSaveDetail(undefined, 'pending-held-path');
const _folderHold = heldSaveDetail(undefined, { reason: 'pending-held-path', heldKind: 'folders' });
const _conflict = heldSaveDetail(undefined, { reason: 'pending-conflict' });
void _pathHoldWithoutKind;
void _conflictWithKind;
void _writeErrorWithoutKind;
void _writeErrorOnFolders;
void _reasonOnly;
void _folderHold;
void _conflict;
