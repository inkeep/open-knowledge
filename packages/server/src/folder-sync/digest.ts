import { createHash } from 'node:crypto';
import {
  folderSyncCanonicalJson as canonicalJson,
  earlierSpelledFolderSyncSummary,
  type FolderSyncGuardResource,
  type FolderSyncTerminalSummary,
} from '@inkeep/openknowledge-core/public-api';

export {
  type FolderSyncTerminalOutcome,
  type FolderSyncTerminalSummary,
  folderSyncCanonicalJson as canonicalJson,
} from '@inkeep/openknowledge-core/public-api';

export function folderSyncCanonicalDigest(canonical: string): string {
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export function folderSyncDigest(value: unknown): string {
  return folderSyncCanonicalDigest(canonicalJson(value));
}

export function folderSyncResourceKey(resource: FolderSyncGuardResource): string {
  switch (resource.kind) {
    case 'document':
    case 'asset':
      return `${resource.kind}:${resource.itemId}`;
    case 'path':
      return `path:${resource.path}`;
    case 'references':
      return `references:${resource.target.kind}:${resource.target.itemId}`;
  }
}

export function folderSyncSummaryDigest(summary: FolderSyncTerminalSummary): string {
  return folderSyncDigest({ protocol: 1, summary: earlierSpelledFolderSyncSummary(summary) });
}
