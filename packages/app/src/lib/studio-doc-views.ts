import { parseManagedArtifactName } from '@inkeep/openknowledge-core/constants/cc1';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { parseBrainSkillContentPath } from '@/lib/managed-artifact-doc-name';

const NONE: ReadonlySet<string> = new Set();

let studioPaths: ReadonlySet<string> = NONE;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): ReadonlySet<string> {
  return studioPaths;
}

export function publishStudioPaths(next: ReadonlySet<string>): void {
  if (next.size === studioPaths.size && [...next].every((name) => studioPaths.has(name))) return;
  studioPaths = new Set(next);
  for (const listener of listeners) listener();
}

export function isStudioDoc(documentPath: string): boolean {
  return studioPaths.has(documentPath);
}

export function useStudioPaths(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useDocumentSkill(documentPath: string | null) {
  const studioDocs = useStudioPaths();
  if (documentPath === null) return null;
  const managed = parseManagedArtifactName(documentPath);
  if (managed?.kind === 'skill') return managed;
  const name = studioDocs.has(documentPath) ? parseBrainSkillContentPath(documentPath) : null;
  return name === null ? null : { scope: 'project' as const, name };
}

registerBrainScopeReset(() => publishStudioPaths(NONE));
