import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useOptionalPageList } from '@/components/PageListContext';
import { buttonVariants } from '@/components/ui/base-button';
import { routeHref } from '@/lib/app-route';
import { hashFromDocOrArtifactName } from '@/lib/doc-hash';
import { cn } from '@/lib/utils';
import { useMirrorSourceNames } from './mirror-source-names.ts';
import { mirrorSourcePath } from './mirror-source-pages.ts';
import { type Suggestion, type SuggestionFieldProps, SuggestionInput } from './SuggestionInput.tsx';

interface MirrorSourceAutocompleteProps extends SuggestionFieldProps {
  docName: string;
}

export function MirrorSourceAutocomplete({
  docName,
  onChange,
  ...fieldProps
}: MirrorSourceAutocompleteProps): ReactNode {
  const { t } = useLingui();
  const sourceNames = useMirrorSourceNames(docName);
  const entries = sourceNames.kind === 'ready' ? sourceNames.entries : [];
  const pageHasNoSources = sourceNames.kind === 'ready' && entries.length === 0;
  const sourcePath = mirrorSourcePath(docName, useOptionalPageList()?.pages);
  const pageHash = sourcePath === undefined ? null : hashFromDocOrArtifactName(sourcePath);

  const listedName = (text: string): string | undefined =>
    [text, text.trim()].find((name) => entries.some((entry) => entry.name === name));

  const suggestionsFor = (typed: string): readonly Suggestion[] => {
    const query = typed.trim().toLowerCase();
    return entries
      .filter(
        (entry) =>
          entry.name.toLowerCase().includes(query) || entry.preview.toLowerCase().includes(query),
      )
      .map((entry) => ({
        value: entry.name,
        label: entry.name,
        detail: entry.preview === '' ? undefined : entry.preview,
      }));
  };

  const emptyMessage = (): string | undefined => {
    if (sourceNames.kind === 'loading') return t`Loading Mirror Source names…`;
    if (entries.length === 0) return undefined;
    return t`No Mirror Source block in ${docName} matches the text in this field. Clear it to see them all.`;
  };

  return (
    <div className="flex flex-col gap-1.5">
      <SuggestionInput
        {...fieldProps}
        onChange={(next) => onChange(listedName(next) ?? next)}
        suggestionsFor={suggestionsFor}
        acceptsText={(text) =>
          text.trim() === '' || sourceNames.kind === 'unavailable' || listedName(text) !== undefined
        }
        listLabel={t`Mirror source names`}
        hasChoices={sourceNames.kind === 'loading' || entries.length > 0}
        emptyMessageFor={emptyMessage}
      />
      <p role="status" className="text-xs text-muted-foreground wrap-anywhere empty:hidden">
        {pageHasNoSources ? t`No Mirror Source blocks in ${docName}` : null}
      </p>
      {pageHasNoSources && pageHash !== null ? (
        <a
          href={routeHref(pageHash)}
          className={cn(
            buttonVariants({ variant: 'outline', size: 'sm' }),
            'h-7 w-full justify-center px-2 text-xs',
          )}
        >
          <Trans>Open page</Trans>
        </a>
      ) : null}
    </div>
  );
}
