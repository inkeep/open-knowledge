import type { DesktopRecentBrainEntry } from '@/lib/desktop-bridge-types';

export interface CloudRecentEntry {
  readonly projectUrl: string;
  readonly name: string;
}

export function cloudRecentOf(entry: DesktopRecentBrainEntry): CloudRecentEntry | null {
  if (entry.kind !== 'cloud') return null;
  const brainUrl = entry.projectUrl;
  if (brainUrl === undefined || brainUrl.length === 0) return null;
  return { projectUrl: brainUrl, name: entry.name.length > 0 ? entry.name : brainUrl };
}

export function recentEntryKey(entry: DesktopRecentBrainEntry): string {
  return cloudRecentOf(entry)?.projectUrl ?? entry.path;
}
