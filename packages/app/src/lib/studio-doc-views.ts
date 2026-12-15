import { parseManagedArtifactName } from '@inkeep/openknowledge-core/constants/cc1';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { parseBrainSkillContentDocName } from '@/lib/managed-artifact-doc-name';

const NONE: ReadonlySet<string> = new Set();

let studioDocNames: ReadonlySet<string> = NONE;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): ReadonlySet<string> {
  return studioDocNames;
}

export function publishStudioDocNames(next: ReadonlySet<string>): void {
  if (next.size === studioDocNames.size && [...next].every((name) => studioDocNames.has(name)))
    return;
  studioDocNames = new Set(next);
  for (const listener of listeners) listener();
}

export function isStudioDoc(docName: string): boolean {
  return studioDocNames.has(docName);
}

export function useStudioDocNames(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useDocumentSkill(docName: string | null) {
  const studioDocs = useStudioDocNames();
  if (docName === null) return null;
  const managed = parseManagedArtifactName(docName);
  if (managed?.kind === 'skill') return managed;
  const name = studioDocs.has(docName) ? parseBrainSkillContentDocName(docName) : null;
  return name === null ? null : { scope: 'project' as const, name };
}

registerBrainScopeReset(() => publishStudioDocNames(NONE));
