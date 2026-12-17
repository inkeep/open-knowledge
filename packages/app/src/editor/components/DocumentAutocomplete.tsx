import { isMarkdownDocFile } from '@inkeep/openknowledge-core/constants/upload';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useOptionalPageList } from '@/components/PageListContext';
import { assetFileName } from '@/lib/asset-file-name';
import { useMirrorSourceFiles } from './mirror-source-pages.ts';
import { pathSuggestions, pathTyped } from './path-suggestions.ts';
import { type SuggestionFieldProps, SuggestionInput } from './SuggestionInput.tsx';

export function DocumentAutocomplete({
  value,
  onChange,
  ...fieldProps
}: SuggestionFieldProps): ReactNode {
  const { t } = useLingui();
  const pageList = useOptionalPageList();
  const mirrorSourceFiles = useMirrorSourceFiles();

  const holdsMarkdown = (documentPath: string) => {
    const docExt = pageList?.pageMeta.get(documentPath)?.docExt;
    return docExt === undefined ? isMarkdownDocFile(documentPath) : docExt !== '';
  };
  const offered = (documentPath: string) =>
    holdsMarkdown(documentPath) &&
    (mirrorSourceFiles === null || mirrorSourceFiles.has(documentPath) || documentPath === value);
  const listedName = (text: string): string | undefined =>
    pageList === null ? undefined : resolveName(pageList.pages, pathTyped(text));

  return (
    <SuggestionInput
      {...fieldProps}
      value={value}
      onChange={(next) => onChange(listedName(next) ?? next)}
      suggestionsFor={(query) => {
        const typedPage = listedName(query);
        return pathSuggestions(
          [...(pageList?.pages ?? [])].filter(
            (documentPath) =>
              offered(documentPath) || (documentPath === typedPage && holdsMarkdown(documentPath)),
          ),
          query,
          {
            toTitle: (documentPath) =>
              pageList?.pageTitles.get(documentPath) ?? assetFileName(documentPath),
          },
        );
      }}
      valueOfText={listedName}
      acceptsText={(text) =>
        text.trim() === '' || pageList === null || listedName(text) !== undefined
      }
      listLabel={t`Document suggestions`}
      emptyMessageFor={(query) =>
        mirrorSourceFiles?.size === 0 && query.trim() === ''
          ? t`No page has a Mirror Source block.`
          : t`No matching pages.`
      }
      placeholder={t`Pick a page or type its path`}
    />
  );
}
