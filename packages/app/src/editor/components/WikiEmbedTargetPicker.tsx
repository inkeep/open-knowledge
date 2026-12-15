import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useOptionalPageList } from '@/components/PageListContext';
import { getEditorDocName } from '../extensions/doc-context.ts';
import { type WikiEmbedFileKind, wikiEmbedTargetHolds } from '../image-upload/index.ts';
import { listedFileTargets } from '../listed-file-targets';
import { useJsxComponentHost } from './jsx-host-context.tsx';
import { pathSuggestions, pathTyped, sortedPaths } from './path-suggestions.ts';
import { type SuggestionFieldProps, SuggestionInput } from './SuggestionInput.tsx';

interface WikiEmbedTargetPickerProps extends SuggestionFieldProps {
  fileKind: WikiEmbedFileKind;
}

export function WikiEmbedTargetPicker({
  fileKind,
  onChange,
  ...fieldProps
}: WikiEmbedTargetPickerProps): ReactNode {
  const { t } = useLingui();
  const host = useJsxComponentHost();
  const pageList = useOptionalPageList();
  const pagePath = (host === null ? null : getEditorDocName(host.editor)) ?? '';

  const holds = (path: string) => wikiEmbedTargetHolds(fileKind, path, pagePath);
  const isListed = (path: string) =>
    pageList?.assetPaths.has(path) === true || listedFileTargets(pageList)?.has(path) === true;
  const targets = () =>
    sortedPaths([...(pageList?.assetPaths ?? []), ...(listedFileTargets(pageList) ?? [])], holds);

  return (
    <SuggestionInput
      {...fieldProps}
      onChange={(next) => onChange(pathTyped(next))}
      suggestionsFor={(query) => pathSuggestions(targets(), query, { kind: 'asset' })}
      acceptsText={(text) => isListed(pathTyped(text)) && holds(pathTyped(text))}
      listLabel={t`Asset suggestions`}
      emptyMessageFor={() => t`No matching files.`}
      placeholder={t`Pick a file or type its path`}
    />
  );
}
