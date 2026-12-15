import type { MessageDescriptor } from '@lingui/core';
import { rankCommandQuery } from '@/components/command-palette-search';

export interface SearchableText {
  readonly label: MessageDescriptor;
  readonly description?: MessageDescriptor;
  readonly keywords?: readonly MessageDescriptor[];
}

export type Translate = (message: MessageDescriptor) => string;

export function isSettingsSearchQuery(query: string): boolean {
  return query.trim() !== '';
}

export function matchesSettingsSearch(
  query: string,
  entry: SearchableText,
  translate: Translate,
): boolean {
  if (!isSettingsSearchQuery(query)) return false;
  const extra = [
    ...(entry.description === undefined ? [] : [entry.description]),
    ...(entry.keywords ?? []),
  ].map(translate);
  return rankCommandQuery(translate(entry.label), query, extra) !== null;
}
