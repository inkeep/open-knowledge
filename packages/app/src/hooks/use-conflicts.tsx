import type { CloudFolderPhase, CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import type { ConflictEntryWire } from '@inkeep/openknowledge-core/schemas/api';
import { createContext, type ReactNode, use } from 'react';
import type { ConflictReading, HeldConflict } from '@/editor/conflict-held-removal';
import { brainCapabilities, getCloudBrain } from '@/lib/brain-capabilities';
import {
  cloudFolderStateIsRead,
  getCloudFolderState,
  subscribeCloudFolderState,
  useCloudFolderState,
} from '@/lib/cloud-folder-state';
import { toIsoString } from '@/lib/time';

interface ConflictsSnapshot {
  conflicts: ConflictEntryWire[];
  loading: boolean;
}

interface ConflictsState extends ConflictsSnapshot {
  byPath: ReadonlyMap<string, ConflictEntryWire>;
}

export class ConflictsProviderMissingError extends Error {
  constructor(hookName: string) {
    super(`${hookName} must be rendered inside <ConflictsProvider />`);
    this.name = 'ConflictsProviderMissingError';
  }
}

const ConflictsContext = createContext<ConflictsState | null>(null);

const UNPROVIDED_CONFLICTS: ConflictsSnapshot = {
  conflicts: [],
  loading: false,
};

function indexByPath(
  conflicts: readonly ConflictEntryWire[],
): ReadonlyMap<string, ConflictEntryWire> {
  const index = new Map<string, ConflictEntryWire>();
  for (const entry of conflicts) {
    if (typeof entry.documentPath === 'string' && entry.documentPath.length > 0) {
      index.set(entry.documentPath, entry);
    }
  }
  return index;
}

function entrySignature(entry: ConflictEntryWire): string {
  const fields = entry as Record<string, unknown>;
  return JSON.stringify(
    Object.keys(fields)
      .sort()
      .map((key) => [key, fields[key]]),
  );
}

function reuseUnchangedEntries(
  previous: readonly ConflictEntryWire[],
  next: readonly ConflictEntryWire[],
): { entries: ConflictEntryWire[]; changed: boolean } {
  const priorByFile = new Map<string, ConflictEntryWire>();
  for (const entry of previous) priorByFile.set(entry.file, entry);

  let changed = previous.length !== next.length;
  const entries = next.map((entry, index) => {
    const prior = priorByFile.get(entry.file);
    const reused =
      prior !== undefined && entrySignature(prior) === entrySignature(entry) ? prior : entry;
    if (reused !== previous[index]) changed = true;
    return reused;
  });
  return { entries, changed };
}

const INITIAL_VALUE: ConflictsState = {
  conflicts: [],
  loading: true,
  byPath: new Map(),
};

function nextValue(previous: ConflictsState, conflicts: ConflictEntryWire[]): ConflictsState {
  const { entries, changed } = reuseUnchangedEntries(previous.conflicts, conflicts);
  if (!changed && !previous.loading) return previous;
  return {
    conflicts: entries,
    loading: false,
    byPath: indexByPath(entries),
  };
}

function cloudConflictEntries(state: CloudFolderState | null): ConflictEntryWire[] {
  if (state === null) return [];
  return state.stuck
    .filter((doc) => doc.reason === 'conflict')
    .map((doc) => ({
      file: doc.relPath,
      detectedAt: toIsoString(doc.since) ?? `unreadable (${doc.since})`,
      conflict: 'reconcile' as const,
      documentPath: doc.documentPath,
    }));
}

function cloudConflictBrainUrl(): string | null {
  if (!brainCapabilities().cloudFolderMirror) return null;
  return getCloudBrain()?.projectUrl ?? null;
}

function stuckConflict(state: CloudFolderState, documentPath: string) {
  return state.stuck.find((doc) => doc.documentPath === documentPath && doc.reason === 'conflict');
}

const STUCK_LIST_IS_AUTHORITATIVE: Record<CloudFolderPhase, boolean> = {
  'up-to-date': true,
  syncing: true,
  offline: true,
  repairing: true,
  'needs-attention': true,
  starting: false,
  downloading: false,
  paused: false,
  error: false,
};

export function readCloudConflict(
  documentPath: string,
  held: HeldConflict | null,
): ConflictReading {
  const projectUrl = cloudConflictBrainUrl();
  if (projectUrl === null) return { kind: 'clear', resolved: false };
  const state = getCloudFolderState(projectUrl);
  if (state === undefined) return { kind: 'unknown', why: 'unseeded' };
  if (!cloudFolderStateIsRead(projectUrl)) return { kind: 'unknown', why: 'unread' };
  if (state === null) return { kind: 'unbound' };
  const conflict = stuckConflict(state, documentPath);
  if (conflict !== undefined) {
    return { kind: 'conflict', relPath: conflict.relPath, sinceMs: conflict.since };
  }
  const resolved =
    held !== null &&
    state.activity.some(
      (row) => row.kind === 'unstuck' && row.path === held.relPath && row.at >= held.sinceMs,
    );
  if (resolved || STUCK_LIST_IS_AUTHORITATIVE[state.phase]) return { kind: 'clear', resolved };
  return { kind: 'unknown', why: state.phase };
}

export function subscribeCloudConflicts(listener: () => void): () => void {
  return subscribeCloudFolderState(cloudConflictBrainUrl(), listener);
}

let cloudKeyed = false;
let cloudStateKey: CloudFolderState | null | undefined;
let cloudValue: ConflictsState = INITIAL_VALUE;

function cloudConflictsValue(state: CloudFolderState | null | undefined): ConflictsState {
  if (cloudKeyed && cloudStateKey === state) return cloudValue;
  cloudKeyed = true;
  cloudStateKey = state;
  cloudValue =
    state === undefined ? INITIAL_VALUE : nextValue(cloudValue, cloudConflictEntries(state));
  return cloudValue;
}

function CloudConflictsProvider({ children }: { children: ReactNode }) {
  const projectUrl = getCloudBrain()?.projectUrl ?? null;
  const value = cloudConflictsValue(useCloudFolderState(projectUrl));
  return <ConflictsContext value={value}>{children}</ConflictsContext>;
}

export function ConflictsProvider({
  children,
  enabled = true,
}: {
  children: ReactNode;
  enabled?: boolean;
}) {
  if (enabled && brainCapabilities().cloudFolderMirror)
    return <CloudConflictsProvider>{children}</CloudConflictsProvider>;
  return (
    <ConflictsContext value={{ ...INITIAL_VALUE, loading: false }}>{children}</ConflictsContext>
  );
}

export function useConflicts(): ConflictsSnapshot {
  const value = use(ConflictsContext);
  if (value === null) return UNPROVIDED_CONFLICTS;
  return {
    conflicts: value.conflicts,
    loading: value.loading,
  };
}

export function useDocConflict(documentPath: string | null): ConflictEntryWire | null {
  const value = use(ConflictsContext);
  if (value === null) throw new ConflictsProviderMissingError('useDocConflict');
  if (documentPath === null) return null;
  return value.byPath.get(documentPath) ?? null;
}
