import { FILE_ATTACHMENT_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import {
  type BrainSearchCorpus,
  createBrainSearchCorpus,
  createBrainSearchDocument,
  searchBrainCorpus,
} from '@inkeep/openknowledge-core/search/brain-search';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { isExternalHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useOptionalPageList } from '@/components/PageListContext';
import { assetFileName } from '@/lib/asset-file-name';
import { listedFileTargets } from '../listed-file-targets';
import { filterAssetsByAccept } from '../utils/filter-assets-by-accept';
import { mediaSrcOfAssetPath } from '../utils/media-src';
import {
  SUGGESTIONS_SOUGHT,
  type Suggestion,
  type SuggestionFieldProps,
  SuggestionInput,
} from './SuggestionInput.tsx';

const EMPTY_ASSET_SET: ReadonlySet<string> = new Set();

const EMPTY_ASSET_CLASSES: ReadonlyMap<string, string> = new Map();

interface SrcAutocompleteProps extends SuggestionFieldProps {
  accept: readonly string[];
}

interface AssetItem {
  path: string;
  basename: string;
}

interface AutocompleteCorpus {
  fingerprint: string;
  byPath: ReadonlyMap<string, AssetItem>;
  corpus: BrainSearchCorpus;
  itemsInOrder: readonly AssetItem[];
}

let cachedCorpus: AutocompleteCorpus | null = null;

function makeAssetItem(path: string): AssetItem {
  return { path, basename: assetFileName(path) };
}

function getCachedCorpus(items: readonly AssetItem[]): AutocompleteCorpus {
  const fingerprint = items.map((item) => item.path).join('');
  if (cachedCorpus?.fingerprint === fingerprint) return cachedCorpus;
  cachedCorpus = {
    fingerprint,
    byPath: new Map(items.map((item) => [item.path, item])),
    itemsInOrder: items,
    corpus: createBrainSearchCorpus(
      items.map((item) =>
        createBrainSearchDocument({
          kind: 'page',
          path: item.path,
          title: item.basename,
        }),
      ),
    ),
  };
  return cachedCorpus;
}

function normalizeQueryForSearch(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) return trimmed.slice(1);
  return trimmed;
}

function selectSuggestions(corpus: AutocompleteCorpus, rawQuery: string): readonly AssetItem[] {
  const query = normalizeQueryForSearch(rawQuery);
  if (!query) return corpus.itemsInOrder.slice(0, SUGGESTIONS_SOUGHT);
  return searchBrainCorpus(corpus.corpus, query, {
    intent: 'autocomplete',
    limit: SUGGESTIONS_SOUGHT,
  })
    .map((result) => corpus.byPath.get(result.document.path))
    .filter((item): item is AssetItem => Boolean(item));
}

function namesFileOrAddress(text: string): boolean {
  return text.trim() === '' || /[./:]/.test(text);
}

function holdsDownloadableText(path: string): boolean {
  return FILE_ATTACHMENT_EXTENSIONS.has(path.slice(path.lastIndexOf('.') + 1).toLowerCase());
}

export function SrcAutocomplete({ accept, ...inputProps }: SrcAutocompleteProps): ReactNode {
  const { t } = useLingui();
  const pageList = useOptionalPageList();
  const assetPaths: ReadonlySet<string> = pageList?.assetPaths ?? EMPTY_ASSET_SET;
  const assetClasses = pageList?.assetClasses ?? EMPTY_ASSET_CLASSES;

  const matchingPaths = (): string[] => {
    const assets = filterAssetsByAccept(assetPaths, accept, assetClasses);
    if (!accept.includes('*/*')) return assets;
    const files = [...(listedFileTargets(pageList) ?? EMPTY_ASSET_SET)].filter(
      (path) => pageList?.filePaths.has(path) === true || holdsDownloadableText(path),
    );
    return [...new Set([...assets, ...files])];
  };
  const suggestionsFor = (query: string): readonly Suggestion[] => {
    if (isExternalHref(query)) return [];
    const corpus = getCachedCorpus(matchingPaths().map(makeAssetItem));
    return selectSuggestions(corpus, query).map((item) => ({
      value: mediaSrcOfAssetPath(item.path),
      label: escapeNameForDisplay(item.basename),
      detail: item.basename !== item.path ? escapeNameForDisplay(item.path) : undefined,
    }));
  };

  const brainHasNone = pageList?.listed === true && matchingPaths().length === 0;
  const noneId = `${inputProps.id}-none`;

  return (
    <>
      <SuggestionInput
        {...inputProps}
        suggestionsFor={suggestionsFor}
        acceptsText={namesFileOrAddress}
        listLabel={t`Asset suggestions`}
        placeholder={t`Pick a file or paste a URL`}
        ariaDescribedBy={
          [brainHasNone ? noneId : undefined, inputProps.ariaDescribedBy]
            .filter((id) => id !== undefined)
            .join(' ') || undefined
        }
      />
      {brainHasNone ? (
        <p id={noneId} className="text-xs text-muted-foreground">
          <Trans>No matching files.</Trans>
        </p>
      ) : null}
    </>
  );
}
