import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import type { BrainOpenState } from './brain-open-store';
import { lockedBranchesOf } from './folder-sync-switch';

export type ImportNoticeStep =
  | { readonly kind: 'watching' }
  | { readonly kind: 'importing' }
  | { readonly kind: 'imported' }
  | { readonly kind: 'shown' }
  | { readonly kind: 'done' };

export const IMPORT_NOTICE_WATCHING: ImportNoticeStep = { kind: 'watching' };
export const IMPORT_NOTICE_DONE: ImportNoticeStep = { kind: 'done' };

export function nextImportNoticeStep(
  step: ImportNoticeStep,
  open: BrainOpenState,
  folderSync: FolderSync | null,
): ImportNoticeStep {
  switch (step.kind) {
    case 'watching':
      return open.phase === 'checking' ? { kind: 'importing' } : step;
    case 'importing':
      if (open.phase === 'failed') return IMPORT_NOTICE_DONE;
      return open.phase === 'open'
        ? nextImportNoticeStep({ kind: 'imported' }, open, folderSync)
        : step;
    case 'imported':
      if (folderSync === null) return step;
      return lockedBranchesOf(folderSync).length === 0 ? IMPORT_NOTICE_DONE : { kind: 'shown' };
    case 'shown':
    case 'done':
      return step;
  }
}
