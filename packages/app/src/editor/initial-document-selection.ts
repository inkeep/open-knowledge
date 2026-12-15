import type { HistoryLocation } from '@tanstack/react-router';
import { createContext } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';

export const InitialDocumentSelectionPendingContext = createContext(false);

interface HistoryEntry {
  readonly href: string;
  readonly key: unknown;
}

let automaticSelections:
  | { readonly origins: Map<unknown, string>; readonly last: HistoryEntry }
  | undefined;

export function forgetAutomaticSelections(): void {
  automaticSelections = undefined;
}

registerBrainScopeReset(forgetAutomaticSelections);

function currentEntry(): HistoryEntry {
  const { pathname, search, hash } = window.location;
  return { href: `${pathname}${search}${hash}`, key: window.history.state?.__TSR_key };
}

export function recordAutomaticDocumentSelection(select: () => void): void {
  const from = currentEntry();
  select();
  const to = currentEntry();
  if (sameEntry(from, to) || typeof from.key !== 'string' || typeof to.key !== 'string') return;
  const origins =
    automaticSelections !== undefined && sameEntry(automaticSelections.last, from)
      ? automaticSelections.origins
      : new Map<unknown, string>();
  origins.set(from.key, from.href);
  automaticSelections = { origins, last: to };
}

function sameEntry(left: HistoryEntry, right: HistoryEntry): boolean {
  return left.key === right.key && left.href === right.href;
}

export function wasAutomaticDocumentSelection(from: HistoryLocation, to: HistoryLocation): boolean {
  return (
    automaticSelections !== undefined &&
    automaticSelections.origins.get(from.state.__TSR_key) === from.href &&
    sameEntry(automaticSelections.last, { href: to.href, key: to.state.__TSR_key })
  );
}
