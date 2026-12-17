import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { assetFileName } from '@/lib/asset-file-name';
import { filterPages, type PageItem } from '../extensions/wiki-link-suggestion.ts';
import { SUGGESTIONS_SOUGHT, type Suggestion } from './SuggestionInput.tsx';

export function pathTyped(text: string): string {
  return text.trim().replace(/^\/+/, '');
}

export function sortedPaths(
  paths: Iterable<string>,
  isOffered: (path: string) => boolean,
): string[] {
  return [...new Set(paths)].filter(isOffered).sort((a, b) => a.localeCompare(b));
}

export function pathSuggestions(
  paths: Iterable<string>,
  query: string,
  {
    kind = 'page',
    toTitle = assetFileName,
    toValue = (path) => path,
  }: {
    kind?: 'page' | 'asset';
    toTitle?: (path: string) => string;
    toValue?: (path: string) => string;
  } = {},
): readonly Suggestion[] {
  const items = Array.from(
    paths,
    (path): PageItem => ({ kind, documentPath: path, title: toTitle(path) }),
  );
  const found = filterPages(items, pathTyped(query), undefined, SUGGESTIONS_SOUGHT);
  return found.map(({ documentPath, title }) => ({
    value: toValue(documentPath),
    label: escapeNameForDisplay(title),
    detail: title === documentPath ? undefined : escapeNameForDisplay(documentPath),
  }));
}
