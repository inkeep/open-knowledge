import { isExcalidrawDocFile } from '@inkeep/openknowledge-core/constants/upload';
import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useOptionalPageList } from '@/components/PageListContext';
import { mediaSrcOfAssetPath } from '../utils/media-src';
import { isLiveBoardSrc } from './board-src.ts';
import { NewBoardButton } from './NewBoardButton.tsx';
import { pathSuggestions, sortedPaths } from './path-suggestions.ts';
import { type SuggestionFieldProps, SuggestionInput } from './SuggestionInput.tsx';

export function BoardSrcPicker({ value, ...fieldProps }: SuggestionFieldProps): ReactNode {
  const { t } = useLingui();
  const pageList = useOptionalPageList();

  const boards = () => sortedPaths(pageList?.pages ?? [], isExcalidrawDocFile);

  return (
    <div className="flex flex-col gap-1.5">
      <SuggestionInput
        {...fieldProps}
        value={value}
        suggestionsFor={(query) =>
          pathSuggestions(boards(), query, { toValue: mediaSrcOfAssetPath })
        }
        acceptsText={(text) => text.trim() === '' || isLiveBoardSrc(text)}
        listLabel={t`Board suggestions`}
        emptyMessageFor={() => t`No matching boards.`}
        placeholder={t`Pick a board or type its path`}
      />
      <NewBoardButton currentSrc={value} className="h-7 w-full justify-center px-2 text-xs" />
    </div>
  );
}
