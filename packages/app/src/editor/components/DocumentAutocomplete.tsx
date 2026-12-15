import { isMarkdownDocFile } from '@inkeep/openknowledge-core/constants/upload';
import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { stripExt } from '@/components/extension-picker-utils';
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

  const holdsMarkdown = (docName: string) => {
    const docExt = pageList?.pageMeta.get(docName)?.docExt;
    return docExt === undefined ? isMarkdownDocFile(docName) : docExt !== '';
  };
  const fileOf = (docName: string): string =>
    `${docName}${pageList?.pageMeta.get(docName)?.docExt ?? ''}`;
  const offered = (docName: string) =>
    holdsMarkdown(docName) &&
    (mirrorSourceFiles === null || mirrorSourceFiles.has(fileOf(docName)) || docName === value);
  const listedName = (text: string): string | undefined => {
    const path = pathTyped(text);
    return [path, stripExt(path)].find((name) => pageList?.pages.has(name));
  };

  return (
    <SuggestionInput
      {...fieldProps}
      value={value}
      onChange={(next) => onChange(listedName(next) ?? next)}
      suggestionsFor={(query) => {
        const typedPage = listedName(query);
        return pathSuggestions(
          [...(pageList?.pages ?? [])].filter(
            (docName) => offered(docName) || (docName === typedPage && holdsMarkdown(docName)),
          ),
          query,
          { toTitle: (docName) => pageList?.pageTitles.get(docName) ?? assetFileName(docName) },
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
