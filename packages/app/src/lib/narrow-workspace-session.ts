import { storageName } from '@inkeep/openknowledge-core/names';
import { useSyncExternalStore } from 'react';
import { type StoredItem, sessionItem } from '@/lib/browser-storage/web-storage';
import { hashNamesDocumentOrFolder } from '@/lib/doc-hash';
import {
  type HideablePaneId,
  isHideablePaneId,
  isPaneId,
  type PaneId,
} from '@/lib/pane-visibility-store';
import { brainStorageScope, subscribePageBrain } from '@/lib/storage-scope';

const NARROW_WORKSPACE_BASE = 'narrow-workspace-v1';

export interface NarrowWorkspaceSession {
  selected: PaneId;
  lastInteracted: PaneId | null;
  recent: PaneId[];
  hidden: HideablePaneId[];
}

function isPaneList<P extends PaneId>(
  value: unknown,
  isPane: (pane: unknown) => pane is P,
): value is P[] {
  return Array.isArray(value) && value.every(isPane) && new Set(value).size === value.length;
}

interface ShownNarrowWorkspace {
  readonly name: string;
  readonly item: StoredItem;
}

function shownNarrowWorkspace(): ShownNarrowWorkspace | undefined {
  const scope = brainStorageScope();
  if (scope === undefined) return undefined;
  const name = storageName(NARROW_WORKSPACE_BASE, scope);
  const item = sessionItem(NARROW_WORKSPACE_BASE, scope);
  return name === undefined || item === undefined ? undefined : { name, item };
}

function shownNarrowWorkspaceName(): string | null {
  return shownNarrowWorkspace()?.name ?? null;
}

export function useShownNarrowWorkspaceName(): string | null {
  return useSyncExternalStore(subscribePageBrain, shownNarrowWorkspaceName, () => null);
}

export function readShownNarrowWorkspaceSession(
  terminalAvailable: boolean,
): NarrowWorkspaceSession | undefined {
  try {
    const raw = shownNarrowWorkspace()?.item.read() ?? null;
    if (raw === null) return undefined;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null || !('version' in value)) return undefined;
    if (value.version !== 1 || !('selected' in value)) return undefined;
    if (!isPaneId(value.selected)) return undefined;
    if (value.selected === 'terminal' && !terminalAvailable) return undefined;
    const recent = 'recent' in value ? value.recent : [];
    const hidden = 'hidden' in value ? value.hidden : [];
    const lastInteracted = 'lastInteracted' in value ? value.lastInteracted : value.selected;
    if (!isPaneList(recent, isPaneId) || !isPaneList(hidden, isHideablePaneId)) return undefined;
    if (isHideablePaneId(value.selected) && hidden.includes(value.selected)) return undefined;
    if (lastInteracted !== null && !isPaneId(lastInteracted)) return undefined;
    return {
      selected: value.selected,
      lastInteracted: lastInteracted === 'terminal' && !terminalAvailable ? null : lastInteracted,
      recent: terminalAvailable ? recent : recent.filter((pane) => pane !== 'terminal'),
      hidden: terminalAvailable ? hidden : hidden.filter((pane) => pane !== 'terminal'),
    };
  } catch {
    return undefined;
  }
}

export function writeShownNarrowWorkspaceSession(session: NarrowWorkspaceSession): void {
  shownNarrowWorkspace()?.item.write(JSON.stringify({ version: 1, ...session }));
}

export function isExplicitInitialDocumentNavigation(): boolean {
  const navigation = window.performance.getEntriesByType('navigation')[0];
  return (
    navigation !== undefined &&
    'type' in navigation &&
    navigation.type === 'navigate' &&
    navigation.name !== '' &&
    hashNamesDocumentOrFolder(new URL(navigation.name).hash)
  );
}
