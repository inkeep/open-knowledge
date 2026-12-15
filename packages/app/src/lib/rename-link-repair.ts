import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import type { RenamePathReceipt } from '@/lib/rename-path-receipt';

interface RenameLinkReport {
  readonly id: number;
  readonly fromPath: string;
  readonly toPath: string;
  readonly pages: readonly string[];
  readonly unlisted: boolean;
}

let reports: readonly RenameLinkReport[] = [];
// precedent #project-scope-as-one-unit app-wide: React key allocator holds no brain data; IDs stay unique across notices.
let nextId = 0;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function dismissRenameLinkRepair() {
  reports = [];
  notify();
}

registerBrainScopeReset(dismissRenameLinkRepair);

export function recordRenameLinkRepair({
  fromPath,
  toPath,
  result,
}: {
  fromPath: string;
  toPath: string;
  result: RenamePathReceipt;
}) {
  const pages = (result.skippedDocs ?? []).map(({ docName }) => docName);
  const unlisted = result.linksNotRewritten != null;
  if (pages.length === 0 && !unlisted) return;
  reports = [...reports, { id: nextId++, fromPath, toPath, pages, unlisted }];
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot() {
  return reports;
}

export function useRenameLinkReports() {
  return useSyncExternalStore(subscribe, snapshot);
}
