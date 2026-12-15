import { linkIndexKeys } from '@inkeep/openknowledge-server/storage-runtime';

export type RenameCandidateKey = `r:${string}`;

export function renameLookupKey(key: string): RenameCandidateKey {
  return `r:${key}`;
}

export function isRenameCandidateKey(key: string): key is RenameCandidateKey {
  return key.startsWith('r:');
}

export function pageRenameKeys(markdown: string): RenameCandidateKey[] {
  return [...linkIndexKeys(markdown)].map(renameLookupKey).sort();
}

export function withStoredRenameKeys<K extends string>(
  resolution: readonly K[],
  stored: readonly string[],
): (K | RenameCandidateKey)[] {
  return [...resolution, ...stored.filter(isRenameCandidateKey)];
}
