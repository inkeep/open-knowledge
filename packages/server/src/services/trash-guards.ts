import type { BrainOperationError } from '../brain-operation-error.ts';
import {
  createCanonicalTargetReservation,
  resolveUncheckedFolderEntryPath,
} from '../content-entry-path.ts';
import { isLinkLoop } from '../content-scope-refusal.ts';
import { isContainmentRejection } from '../fs-safety.ts';
import { getLogger } from '../logger.ts';
import type { ContentScope } from '../server-authority.ts';
import {
  admitsSourceUnderFile,
  assertServerContentFolder,
  refuseEntryUnderFile,
} from '../server-content-policy.ts';
import {
  deleteSourceEscapes,
  reservedStateRefusal,
  restoreTargetEscapes,
} from './trash-answers.ts';

function refusingEscapes(
  check: (path: string) => void,
  refusal: (cause: unknown) => BrainOperationError,
): (path: string) => void {
  return (path) => {
    try {
      check(path);
    } catch (error) {
      if (isLinkLoop(error)) throw error;
      if (isContainmentRejection(error)) throw refusal(error);
      throw error;
    }
  };
}

function contentFolder(
  scope: ContentScope,
  contentDir: string,
  walk: boolean,
): (path: string) => void {
  return (path) =>
    assertServerContentFolder(
      scope,
      contentDir,
      resolveUncheckedFolderEntryPath(contentDir, path),
      walk,
    );
}

export function scopedRestoreTarget(
  scope: ContentScope,
  contentDir: string,
): (path: string) => void {
  const contained = contentFolder(scope, contentDir, false);
  return refusingEscapes((path) => {
    refuseEntryUnderFile(scope, contentDir, path);
    contained(path);
  }, restoreTargetEscapes);
}

export function scopedDeleteSource(
  scope: ContentScope,
  contentDir: string,
): (path: string) => void {
  const canonicalTargetIsReserved = createCanonicalTargetReservation({
    contentDir,
    resolveContentEntryPath: (contentDir, _kind, path) =>
      resolveUncheckedFolderEntryPath(contentDir, path),
    log: getLogger('trash-guards'),
  });
  const contained = contentFolder(scope, contentDir, true);
  const admitted = refusingEscapes((path) => {
    if (!admitsSourceUnderFile(scope, contentDir, path)) contained(path);
  }, deleteSourceEscapes);
  return (path) => {
    if (canonicalTargetIsReserved(path)) throw reservedStateRefusal();
    admitted(path);
  };
}

export function scopedDeleteSourceAtMove(
  scope: ContentScope,
  contentDir: string,
): (path: string) => void {
  return refusingEscapes(contentFolder(scope, contentDir, false), deleteSourceEscapes);
}
