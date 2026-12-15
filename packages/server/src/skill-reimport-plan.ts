import type { SkillLockEntry } from '@inkeep/openknowledge-core/skills-catalog';

export type RecordedFolderUpdate =
  | { readonly kind: 'set'; readonly subpath: string }
  | { readonly kind: 'clear' };

export function withRecordedFolder(
  entry: SkillLockEntry,
  folder: RecordedFolderUpdate | undefined,
): SkillLockEntry {
  if (folder === undefined) return entry;
  const { subpath: _replaced, ...rest } = entry;
  return folder.kind === 'set' ? { ...rest, subpath: folder.subpath } : rest;
}

export function planReimportDiff(input: {
  upstreamHash: string;
  upstreamFiles: readonly string[];
  entry: Pick<SkillLockEntry, 'contentHash' | 'files' | 'localHash'>;
  local: { contentHash: string; files: readonly string[] } | null;
}): { upToDate: boolean; removedUpstream: string[] } {
  const upstreamPaths = new Set(input.upstreamFiles);
  const localPaths = new Set(input.local?.files ?? []);
  const priorUpstreamPaths =
    input.entry.files ??
    (input.entry.localHash !== undefined && input.local?.contentHash === input.entry.localHash
      ? [...localPaths]
      : []);
  const removedUpstream = priorUpstreamPaths
    .filter((path) => !upstreamPaths.has(path))
    .filter((path) => localPaths.has(path));
  return {
    upToDate: input.upstreamHash === input.entry.contentHash && removedUpstream.length === 0,
    removedUpstream,
  };
}

export function groupReimportNamesBySource(
  names: readonly string[],
  entryFor: (name: string) => SkillLockEntry | null,
): { bySource: { source: string; names: string[] }[]; unrecorded: string[] } {
  const bySource = new Map<string, string[]>();
  const unrecorded: string[] = [];
  for (const name of new Set(names)) {
    const entry = entryFor(name);
    if (!entry) {
      unrecorded.push(name);
      continue;
    }
    const bucket = bySource.get(entry.source);
    if (bucket) bucket.push(name);
    else bySource.set(entry.source, [name]);
  }
  return {
    bySource: [...bySource].map(([source, sourceNames]) => ({ source, names: sourceNames })),
    unrecorded,
  };
}
