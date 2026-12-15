import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { brainStorageScope } from '@/lib/storage-scope';

export interface OmnibarRecentEntry {
  kind: 'file' | 'folder';
  path: string;
  lastOpenedAt: string;
}

const OMNIBAR_RECENTS_BASE = 'omnibar-recents-v1';
const OMNIBAR_RECENTS_LIMIT = 10;

function isRecentEntry(value: unknown): value is OmnibarRecentEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    ((value as { kind?: unknown }).kind === 'file' ||
      (value as { kind?: unknown }).kind === 'folder') &&
    typeof (value as { path?: unknown }).path === 'string' &&
    typeof (value as { lastOpenedAt?: unknown }).lastOpenedAt === 'string'
  );
}

function shownRecents(): StoredItem | undefined {
  const scope = brainStorageScope();
  return scope === undefined ? undefined : localItem(OMNIBAR_RECENTS_BASE, scope);
}

export function makeOmnibarRecentKey(kind: 'file' | 'folder', path: string): string {
  return `${kind}:${path}`;
}

export function loadOmnibarRecents(): OmnibarRecentEntry[] {
  const raw = shownRecents()?.read();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRecentEntry).slice(0, OMNIBAR_RECENTS_LIMIT);
  } catch {
    return [];
  }
}

export function saveOmnibarRecents(entries: readonly OmnibarRecentEntry[]): void {
  const recents = shownRecents();
  if (recents === undefined) return;
  if (!recents.write(JSON.stringify(entries.slice(0, OMNIBAR_RECENTS_LIMIT)))) {
    console.warn('[omnibar] Failed to save recent entries');
  }
}

export function rememberOmnibarRecent(
  entries: readonly OmnibarRecentEntry[],
  next: OmnibarRecentEntry,
): OmnibarRecentEntry[] {
  const deduped = entries.filter((entry) => entry.kind !== next.kind || entry.path !== next.path);
  return [next, ...deduped].slice(0, OMNIBAR_RECENTS_LIMIT);
}

export function filterOmnibarRecents(
  entries: readonly OmnibarRecentEntry[],
  validKeys: ReadonlySet<string>,
): OmnibarRecentEntry[] {
  return entries.filter((entry) => validKeys.has(makeOmnibarRecentKey(entry.kind, entry.path)));
}
