import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import type { BrainListing } from './brain-listing';
import { ResourceError } from './data/resource-error';

export function listingOf(entries: readonly unknown[]): BrainListing {
  return { entries: entries as readonly DocumentListEntry[] };
}

export function symlinkRow(path: string, symlinkTarget: string) {
  return {
    kind: 'symlink',
    path,
    docExt: '',
    isSymlink: true,
    canonicalDocName: null,
    targetPath: null,
    symlinkTarget,
    symlinkTargetKind: 'folder',
    symlinkBroken: false,
  } as const satisfies DocumentListEntry;
}

export function listingRefused(message: string, status = 500): ResourceError {
  return new ResourceError(message, { status, source: 'api' });
}

export function listingUnreachable(message = 'Failed to fetch'): ResourceError {
  const cause = new TypeError(message);
  return new ResourceError(message, { status: null, source: 'transport' }, { cause });
}

export function listingUnreadable(message = 'Response did not match the contract'): ResourceError {
  return new ResourceError(message, { status: 200, source: 'response' });
}
