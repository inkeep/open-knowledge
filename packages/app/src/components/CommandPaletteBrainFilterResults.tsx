import type { CommentMentionCandidate } from '@inkeep/openknowledge-core/comments-api';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useQueries } from '@tanstack/react-query';
import { AtSign, Hash } from 'lucide-react';
import type { ReactNode } from 'react';
import { CommandPaletteBrainResults } from '@/components/CommandPaletteBrainResults';
import { paletteBrainReadQuery } from '@/components/command-palette-brain-search';
import {
  mergeBrainPeople,
  mergeBrainTags,
  type PaletteSearchBrain,
  pickedValueFilter,
} from '@/components/command-palette-filters';
import { mentionPersonQuery } from '@/components/command-palette-mention-search';
import type { BrainSearchEntry } from '@/components/command-palette-search';
import { filterTagList } from '@/components/command-palette-tag-search';
import type {
  PaletteBrainFilters,
  PaletteBrainSearch,
  PaletteBrainTag,
} from '@/components/palette-brain-switch';
import { UserText } from '@/components/UserText';
import { CommandEmpty, CommandGroup, CommandItem } from '@/components/ui/command';
import { Kbd } from '@/components/ui/kbd';
import { useCancelIdleReads } from '@/components/use-cancel-idle-reads';
import { mentionPersonMatches } from '@/editor/mentions/mention-discovery';
import { queryClient } from '@/lib/data/query-client';
import { hasDistinctPersonDetail } from '@/lib/person-detail';

export type PaletteListStatus = 'idle' | 'loading' | 'success' | 'error';

interface BrainListAnswer<Item> {
  readonly data: readonly Item[] | undefined;
  readonly isPending: boolean;
  readonly isError: boolean;
}

interface BrainLists<Item> {
  readonly lists: readonly (readonly Item[])[];
  readonly status: PaletteListStatus;
  readonly incomplete: boolean;
}

function summarizeBrainLists<Item>(
  asked: boolean,
  answers: readonly BrainListAnswer<Item>[],
): BrainLists<Item> {
  const lists = answers.flatMap((answer) => (answer.data === undefined ? [] : [answer.data]));
  const failed = answers.filter((answer) => answer.isError).length;
  if (!asked) return { lists, status: 'idle', incomplete: false };
  if (answers.some((answer) => answer.isPending && !answer.isError))
    return { lists, status: 'loading', incomplete: false };
  if (failed > 0 && lists.length === 0) return { lists, status: 'error', incomplete: false };
  return { lists, status: 'success', incomplete: failed > 0 };
}

export interface PaletteBrainTagList {
  readonly tags: readonly PaletteBrainTag[];
  readonly status: PaletteListStatus;
  readonly incomplete: boolean;
  readonly truncated: boolean;
}

export function usePaletteBrainTags(
  filters: PaletteBrainFilters | null,
  brains: readonly PaletteSearchBrain[],
  enabled: boolean,
): PaletteBrainTagList {
  const asked = filters !== null && enabled;
  const queries =
    filters === null
      ? []
      : brains.map((brain) => paletteBrainReadQuery(filters.tags, brain.key, null, enabled));
  const answers = useQueries({ queries }, queryClient);
  useCancelIdleReads(
    queries.map((query) => query.queryKey),
    !enabled,
  );
  const { lists, status, incomplete } = summarizeBrainLists(
    asked,
    answers.map((answer) => ({
      data: answer.data?.tags,
      isPending: answer.isPending,
      isError: answer.isError,
    })),
  );
  return {
    tags: mergeBrainTags(lists),
    status,
    incomplete,
    truncated: answers.some((answer) => answer.data?.truncated === true),
  };
}

function PickerStatus({ lines }: { lines: readonly string[] }) {
  return (
    <div
      role="status"
      className="flex flex-col gap-1 px-2 py-1.5 text-muted-foreground text-xs empty:sr-only empty:p-0"
    >
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  );
}

export function CommandPaletteTagList({
  query,
  tags,
  status,
  unavailable = false,
  incomplete = false,
  truncated = false,
  noBrain = false,
  inactive = false,
  onPick,
}: {
  query: string;
  tags: readonly PaletteBrainTag[];
  status: PaletteListStatus;
  unavailable?: boolean;
  incomplete?: boolean;
  truncated?: boolean;
  noBrain?: boolean;
  inactive?: boolean;
  onPick: (tagName: string) => void;
}) {
  const { t } = useLingui();
  const tagListQuery = query;
  const shown = filterTagList(tags, query);
  let note: ReactNode = null;
  if (unavailable) note = null;
  else if (noBrain) note = t`This brain is not available for search. Pick another brain.`;
  else if (status === 'loading') note = <Trans>Loading tags</Trans>;
  else if (status === 'error')
    note = (
      <Trans>
        Failed to load tags. Press <Kbd aria-label={t`Escape`}>Esc</Kbd> and re-open to retry.
      </Trans>
    );
  else if (shown.length === 0)
    note = query
      ? t`No tags match "${tagListQuery}".`
      : t`No tags yet — author \`#tagname\` in any doc to populate the index.`;

  return (
    <CommandGroup heading={query ? t`Tags matching "${tagListQuery}"` : t`All tags`}>
      {note === null ? null : <CommandEmpty>{note}</CommandEmpty>}
      {shown.map((tag) => (
        <CommandItem
          key={`tag:${tag.name}`}
          value={`tag ${tag.name}`}
          disabled={inactive}
          onSelect={() => onPick(tag.name)}
          data-testid={`command-palette-tag-${tag.name}`}
        >
          <Hash />
          <UserText className="min-w-0 flex-1 truncate font-medium">{tag.name}</UserText>
          <span className="ms-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
            <Plural value={tag.count} one="# doc" other="# docs" />
          </span>
        </CommandItem>
      ))}
      <PickerStatus
        lines={
          unavailable
            ? []
            : [
                ...(status === 'loading' && shown.length > 0 ? [t`Loading tags`] : []),
                ...(incomplete ? [t`Some brains could not be searched. Try again later.`] : []),
                ...(truncated
                  ? [
                      t`This list can be incomplete, because a brain has more entries than one answer holds.`,
                    ]
                  : []),
              ]
        }
      />
    </CommandGroup>
  );
}

export function CommandPaletteBrainMentionResults({
  query,
  brains,
  scopeName,
  closing,
  inactive = false,
  capNoticeSlot,
  brainSearch,
  filters,
  picked,
  onPickPerson,
  onOpen,
}: {
  query: string;
  brains: readonly PaletteSearchBrain[];
  scopeName: string | null;
  closing: boolean;
  inactive?: boolean;
  capNoticeSlot: HTMLElement | null;
  brainSearch: PaletteBrainSearch;
  filters: PaletteBrainFilters;
  picked: CommentMentionCandidate | null;
  onPickPerson: (person: CommentMentionCandidate) => void;
  onOpen: (brainKey: string, entry: BrainSearchEntry) => void;
}) {
  const { t } = useLingui();
  const text = picked === null ? null : pickedValueFilter(query, mentionPersonQuery(picked));
  const listing = picked === null || text === null;
  const queries = brains.map((brain) =>
    paletteBrainReadQuery(filters.people, brain.key, null, listing && !closing),
  );
  const answers = useQueries({ queries }, queryClient);
  useCancelIdleReads(
    queries.map((query) => query.queryKey),
    !listing || closing,
  );

  if (picked !== null && text !== null) {
    return (
      <CommandPaletteBrainResults
        query=""
        brains={brains}
        scopeName={scopeName}
        stale={false}
        closing={closing}
        inactive={inactive}
        capNoticeSlot={capNoticeSlot}
        brainSearch={brainSearch}
        filter={{ kind: 'mention', userId: picked.userId, name: picked.displayName, text }}
        onOpen={onOpen}
      />
    );
  }

  const { lists, status, incomplete } = summarizeBrainLists(true, answers);
  const matching = mergeBrainPeople(lists).filter((person) => mentionPersonMatches(person, query));
  let note: ReactNode = null;
  if (brains.length === 0 && scopeName !== null)
    note = t`This brain is not available for search. Pick another brain.`;
  else if (status === 'loading') note = <Trans>Loading people</Trans>;
  else if (status === 'error')
    note = (
      <Trans>
        Failed to load people. Press <Kbd aria-label={t`Escape`}>Esc</Kbd> and re-open to retry.
      </Trans>
    );
  else if (matching.length === 0)
    note = query ? t`No people match "${query}".` : t`No people to mention yet.`;

  return (
    <CommandGroup heading={query ? t`People matching "${query}"` : t`All people`}>
      {note === null ? null : <CommandEmpty>{note}</CommandEmpty>}
      {matching.map((person) => (
        <CommandItem
          key={`mention:${person.userId}`}
          value={`mention ${person.userId}`}
          disabled={inactive}
          onSelect={() => onPickPerson(person)}
          data-testid={`command-palette-mention-${person.userId}`}
        >
          <AtSign />
          <UserText className="min-w-0 flex-1 truncate font-medium">{person.displayName}</UserText>
          {hasDistinctPersonDetail(person.displayName, person.email) ? (
            <UserText className="truncate text-muted-foreground text-xs">{person.email}</UserText>
          ) : null}
        </CommandItem>
      ))}
      <PickerStatus
        lines={[
          ...(status === 'loading' && matching.length > 0 ? [t`Loading people`] : []),
          ...(incomplete ? [t`Some brains could not be searched. Try again later.`] : []),
        ]}
      />
    </CommandGroup>
  );
}
