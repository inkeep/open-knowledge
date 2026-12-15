import { Trans, useLingui } from '@lingui/react/macro';
import { AtSign, Brain, Hash } from 'lucide-react';
import { use, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import {
  CommandPaletteBrainMentionResults,
  CommandPaletteTagList,
  usePaletteBrainTags,
} from '@/components/CommandPaletteBrainFilterResults';
import {
  CommandPaletteBrainDiscoveryStatus,
  CommandPaletteBrainResults,
} from '@/components/CommandPaletteBrainResults';
import {
  CommandPaletteBrainBadge,
  CommandPaletteQueryBadge,
} from '@/components/CommandPaletteFilterBadge';
import { PaletteFilterChip } from '@/components/CommandPaletteFilterChip';
import {
  CommandPaletteBrainPickGroup,
  CommandPaletteSettingsGroup,
  rankPaletteSettings,
} from '@/components/CommandPaletteScopeGroups';
import {
  brainsInScope,
  type PaletteBrainScope,
  settingsInBrainScope,
  splitPaletteQuery,
  typedTagPick,
} from '@/components/command-palette-filters';
import {
  activateFocusedControlOnEnter,
  backspaceAtInputStart,
  keepCaretKeysInInput,
} from '@/components/command-palette-keyboard';
import {
  MENTION_QUERY_PREFIX,
  parseMentionPaletteQuery,
} from '@/components/command-palette-mention-search';
import {
  type BrainSearchEntry,
  brainSearchQuery,
  rankRows,
} from '@/components/command-palette-search';
import { parseTagPaletteQuery, TAG_QUERY_PREFIX } from '@/components/command-palette-tag-search';
import { HeaderSearchBar } from '@/components/HeaderSearchBar';
import { PaletteBrainSwitchContext } from '@/components/palette-brain-switch';
import { UserText } from '@/components/UserText';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  useSelectFirstItemOn,
} from '@/components/ui/command';
import { usePaletteBadges } from '@/components/use-palette-badges';
import { useSettledBrainsSearch } from '@/components/use-settled-brains-search';
import { announceSearchOpen } from '@/lib/cloud-search-open';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';

const BRAIN_ROWS_SHOWN = 10;
const EVERY_BRAIN: PaletteBrainScope = { kind: 'all' };

export function ShellSearchPalette() {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const changeOpen = (next: boolean) => {
    if (next && !open) announceSearchOpen('command-palette');
    if (next) setMounted(true);
    setOpen(next);
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!matchesKeyboardShortcut(event, 'command-palette')) return;
    if (!open && isOverlayLayerOpen()) return;
    event.preventDefault();
    changeOpen(!open);
  });

  useLayoutEffect(() => {
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <>
      <HeaderSearchBar onClick={() => changeOpen(true)} />
      {mounted ? (
        <ShellSearchDialog
          open={open}
          onClose={() => changeOpen(false)}
          onClosed={() => setMounted(false)}
        />
      ) : null}
    </>
  );
}

function ShellSearchDialog({
  open,
  onClose,
  onClosed,
}: {
  open: boolean;
  onClose: () => void;
  onClosed: () => void;
}) {
  const { t } = useLingui();
  const palette = use(PaletteBrainSwitchContext);
  const brainSearch = palette?.brainSearch ?? null;
  const discovery = palette?.brainDiscovery ?? null;
  const [query, setQuery] = useState('');
  const workspaceKey = palette?.workspaceKey ?? null;
  const [searchedWorkspace, setSearchedWorkspace] = useState(workspaceKey);
  const workspaceConfirmed = workspaceKey !== null || searchedWorkspace === null;
  const badges = usePaletteBadges(open, query, setQuery, searchedWorkspace);
  const { pickScope, chosenTag, pickedMention, plainText, startQueryFilter } = badges;
  const scope = badges.chosenScope ?? EVERY_BRAIN;
  if (workspaceKey !== null && workspaceKey !== searchedWorkspace) {
    setSearchedWorkspace(workspaceKey);
    if (searchedWorkspace !== null) {
      setQuery('');
      badges.reset();
    }
  }
  const [capNoticeSlot, setCapNoticeSlot] = useState<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useSelectFirstItemOn(listRef, query);

  const picking = brainSearch !== null && scope.kind === 'picking';
  const openableBrains =
    palette?.openBrain === undefined
      ? (palette?.brains ?? [])
      : [palette.openBrain, ...palette.brains];
  const searchedBrains = brainSearch === null ? null : brainsInScope(scope, brainSearch.brains);
  const brainFilters = picking ? null : (brainSearch?.filters ?? null);
  const filtersApply = brainFilters !== null && !plainText;
  const brainTags = usePaletteBrainTags(
    brainFilters,
    searchedBrains ?? [],
    open && filtersApply && chosenTag === null && query.toLowerCase().startsWith(TAG_QUERY_PREFIX),
  );
  const knownTagNames = new Set(brainTags.tags.map((tag) => tag.name));
  const pickedTag = chosenTag ?? typedTagPick(query, knownTagNames);
  const tagMode = filtersApply
    ? parseTagPaletteQuery(query, knownTagNames, pickedTag)
    : ({ kind: 'normal', query } as const);
  const mentionQuery = filtersApply ? parseMentionPaletteQuery(query) : null;
  const filtering = tagMode.kind !== 'normal' || mentionQuery !== null;
  const queryParts = splitPaletteQuery(query, {
    filters: filtersApply,
    mentions: true,
    comments: false,
    pickedTag,
    pickedMention,
  });
  const trimmedQuery = brainSearchQuery(queryParts.text);
  const settledSearch = useSettledBrainsSearch(scope, trimmedQuery);
  const rankedBrains =
    picking || filtering
      ? []
      : rankRows(openableBrains, query, (row) => ({
          label: row.name,
          keywords: ['open brain'],
        })).slice(0, BRAIN_ROWS_SHOWN);
  const rankedSettings =
    picking || filtering
      ? []
      : rankPaletteSettings(settingsInBrainScope(palette?.settings ?? [], scope), query);
  const wantsBrainResults =
    !filtering &&
    searchedBrains !== null &&
    trimmedQuery !== '' &&
    (scope.kind === 'brain' || searchedBrains.length > 0);
  const showDiscovery =
    discovery !== null &&
    !picking &&
    (filtering || trimmedQuery !== '') &&
    (discovery.status !== 'ready' || discovery.settingUp > 0) &&
    (discovery.status !== 'outdated' || scope.kind === 'all');
  const hasRows =
    picking ||
    filtering ||
    rankedBrains.length > 0 ||
    rankedSettings.length > 0 ||
    wantsBrainResults ||
    showDiscovery;

  const placeholder = () => {
    if (picking) return t`Find a brain`;
    if (tagMode.kind === 'tag-list') return t`Find a tag`;
    if (mentionQuery !== null && pickedMention === null) return t`Find a mention`;
    return brainSearch === null && discovery === null
      ? t`Search settings`
      : t`Search brains, pages, or settings`;
  };
  const { changeText, removeQueryBadge, searchEveryBrain, removeLastBadge } = badges.actions(
    queryParts,
    scope,
    brainSearch !== null,
  );
  const openBrainResult = (brainKey: string, entry: BrainSearchEntry) => {
    onClose();
    brainSearch?.open(brainKey, entry);
  };
  const scopeName = scope.kind === 'brain' ? scope.name : null;

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed();
      }}
      title={t`Search`}
      description={t`Search brains, pages, and settings.`}
      className="sm:max-w-2xl"
      commandProps={{
        label: t`Search`,
        shouldFilter: false,
        vimBindings: false,
        onKeyDown: activateFocusedControlOnEnter,
        className:
          '[&_[cmdk-input-wrapper]_svg]:h-4 [&_[cmdk-input-wrapper]_svg]:w-4 [&_[cmdk-item]_svg]:h-4 [&_[cmdk-item]_svg]:w-4',
      }}
    >
      <CommandInput
        ref={inputRef}
        value={queryParts.text}
        onValueChange={changeText}
        onKeyDown={(event) => {
          keepCaretKeysInInput(event);
          if (workspaceConfirmed) badges.undoRemoval(event);
          if (backspaceAtInputStart(event) && removeLastBadge()) event.preventDefault();
        }}
        placeholder={placeholder()}
        leading={
          <>
            {brainSearch === null ? null : (
              <CommandPaletteBrainBadge
                scope={scope}
                brains={brainSearch.brains}
                onRemove={() => {
                  searchEveryBrain();
                  inputRef.current?.focus();
                }}
              />
            )}
            {queryParts.badge === null ? null : (
              <CommandPaletteQueryBadge
                badge={queryParts.badge}
                onRemove={() => {
                  removeQueryBadge();
                  inputRef.current?.focus();
                }}
              />
            )}
          </>
        }
      />
      {brainSearch !== null && !picking ? (
        <div className="flex flex-wrap gap-1.5 border-b px-3 py-2">
          <PaletteFilterChip
            icon={Brain}
            testId="command-palette-filter-brain"
            onToggle={() => {
              startQueryFilter('');
              pickScope({ kind: 'picking' });
              inputRef.current?.focus();
            }}
          >
            <Trans>In a brain</Trans>
          </PaletteFilterChip>
          {brainFilters === null ? null : (
            <>
              <PaletteFilterChip
                icon={Hash}
                active={tagMode.kind !== 'normal'}
                testId="command-palette-filter-tag"
                onToggle={() => {
                  startQueryFilter(tagMode.kind === 'normal' ? TAG_QUERY_PREFIX : '');
                  inputRef.current?.focus();
                }}
              >
                <Trans>By tag</Trans>
              </PaletteFilterChip>
              <PaletteFilterChip
                icon={AtSign}
                active={mentionQuery !== null}
                testId="command-palette-filter-mention"
                onToggle={() => {
                  startQueryFilter(mentionQuery === null ? MENTION_QUERY_PREFIX : '');
                  inputRef.current?.focus();
                }}
              >
                <Trans>By mention</Trans>
              </PaletteFilterChip>
            </>
          )}
        </div>
      ) : null}
      <p
        ref={setCapNoticeSlot}
        role="status"
        className="border-b px-4 py-1.5 text-muted-foreground text-xs empty:sr-only empty:border-0 empty:p-0"
        data-testid="command-palette-brains-cap"
      />
      <p role="status" className="sr-only">
        {hasRows || trimmedQuery === '' ? null : t`No matches.`}
      </p>
      <CommandList ref={listRef}>
        {hasRows ? null : (
          <CommandEmpty>
            {trimmedQuery === '' ? <Trans>Type to search.</Trans> : <Trans>No matches.</Trans>}
          </CommandEmpty>
        )}
        {picking ? (
          <CommandPaletteBrainPickGroup
            brains={brainSearch.brains}
            query={query}
            onPick={(brain) => {
              pickScope({ kind: 'brain', key: brain.key, name: brain.name });
              setQuery('');
              inputRef.current?.focus();
            }}
          />
        ) : null}
        {tagMode.kind === 'tag-list' ? (
          <CommandPaletteTagList
            query={tagMode.query}
            tags={brainTags.tags}
            status={brainTags.status}
            incomplete={brainTags.incomplete}
            truncated={brainTags.truncated}
            noBrain={searchedBrains?.length === 0 && scopeName !== null}
            onPick={(tagName) => {
              badges.pickTag(tagName);
              inputRef.current?.focus();
            }}
          />
        ) : null}
        {tagMode.kind === 'tag-docs' && brainSearch !== null ? (
          <CommandPaletteBrainResults
            query=""
            brains={searchedBrains ?? []}
            scopeName={scopeName}
            stale={false}
            closing={!open}
            capNoticeSlot={capNoticeSlot}
            brainSearch={brainSearch}
            filter={{ kind: 'tag', name: tagMode.tagName, text: tagMode.filter }}
            onOpen={openBrainResult}
          />
        ) : null}
        {mentionQuery !== null && brainSearch !== null && brainFilters !== null ? (
          <CommandPaletteBrainMentionResults
            query={mentionQuery}
            brains={searchedBrains ?? []}
            scopeName={scopeName}
            closing={!open}
            capNoticeSlot={capNoticeSlot}
            brainSearch={brainSearch}
            filters={brainFilters}
            picked={badges.pickedPerson}
            onPickPerson={(person) => {
              badges.pickPerson(person);
              inputRef.current?.focus();
            }}
            onOpen={openBrainResult}
          />
        ) : null}
        {rankedBrains.length > 0 ? (
          <CommandGroup heading={t`Open brain`}>
            {rankedBrains.map(({ row }) => (
              <CommandItem
                key={row.key}
                value={`open-brain ${row.key}`}
                onSelect={() => {
                  onClose();
                  row.switchTo();
                }}
              >
                {row.icon}
                <UserText className="truncate">{row.name}</UserText>
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}
        <CommandPaletteSettingsGroup
          rows={rankedSettings.map(({ row }) => row)}
          onOpen={(row) => {
            onClose();
            row.open();
          }}
        />
        {wantsBrainResults && brainSearch !== null && searchedBrains !== null ? (
          <CommandPaletteBrainResults
            query={settledSearch.query}
            brains={searchedBrains}
            scopeName={scopeName}
            stale={settledSearch.stale}
            closing={!open}
            capNoticeSlot={capNoticeSlot}
            brainSearch={brainSearch}
            onOpen={openBrainResult}
          />
        ) : null}
        {discovery !== null && showDiscovery ? (
          <CommandPaletteBrainDiscoveryStatus
            status={discovery.status}
            settingUp={discovery.settingUp}
          />
        ) : null}
      </CommandList>
    </CommandDialog>
  );
}
