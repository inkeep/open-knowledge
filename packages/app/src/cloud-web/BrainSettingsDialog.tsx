import { Plural, useLingui } from '@lingui/react/macro';
import { SearchIcon } from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/base-dialog';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { cn } from '@/lib/utils';
import { useWithholdEditorMenu } from '@/lib/view-menu-state-store';
import { SettingsSectionStack } from '@/settings/kit/settings-section-layout';
import {
  type SettingsSearch,
  settingsSearchPageKey,
  useSettingsSearch,
  useSettingsSearching,
  useSettingsSearchPageCount,
  useSettingsSearchPagePending,
  useSettingsSearchQuery,
  useSettingsSearchValue,
} from '@/settings/search/settings-search';
import { isPlainActivation } from './brain-switch';
import { SettingsSearchCount, SettingsSearchResultsList } from './SettingsSearch';
import type { SettingsSection } from './settings-sections';

export interface BrainSettingsDialogProps {
  readonly open: boolean;
  readonly brainName: string;
  readonly sections: readonly SettingsSection[];
  readonly section: SettingsSection;
  readonly sectionHref: (sectionId: string) => string;
  readonly onSelect: (sectionId: string) => void;
  readonly onClose: () => void;
  readonly onClosed: () => void;
  readonly searchResults: ReactNode;
  readonly children: ReactNode;
}

const NAV_LINK_CLASS =
  'flex h-8 items-center gap-2 rounded-md px-2 text-sm whitespace-nowrap text-sidebar-inactive-foreground outline-none ring-desk-ring focus-visible:outline-hidden hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 pointer-coarse:h-11 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground';

function pauseStandaloneMedia(): void {
  const players = document.querySelectorAll<HTMLMediaElement>(
    '[data-app-shell] [data-standalone-asset-preview] :is(audio, video)',
  );
  for (const player of players) {
    if (!player.paused) player.pause();
  }
}

function MatchCount({ section }: { readonly section: SettingsSection }) {
  const count = useSettingsSearchPageCount(section);
  if (count === null || count === 0) return null;
  return (
    <span className="ms-auto ps-2 text-muted-foreground text-xs tabular-nums">
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">
        {' '}
        <Plural value={count} one="# match" other="# matches" />
      </span>
    </span>
  );
}

function useUnmatched(section: SettingsSection): boolean {
  const count = useSettingsSearchPageCount(section);
  const pending = useSettingsSearchPagePending(section);
  const failed = useSettingsSearchValue(
    (search) => search.pageFailed(settingsSearchPageKey(section)),
    false,
  );
  return count === 0 && !pending && !failed;
}

function SectionLink({
  section,
  current,
  href,
  onSelect,
}: {
  readonly section: SettingsSection;
  readonly current: boolean;
  readonly href: string;
  readonly onSelect: () => void;
}) {
  const { t } = useLingui();
  const unmatched = useUnmatched(section);
  const Icon = section.icon;
  return (
    <a
      href={href}
      aria-current={current ? 'page' : undefined}
      className={cn(
        NAV_LINK_CLASS,
        current &&
          'bg-popover-current font-medium text-popover-current-foreground hover:bg-popover-current hover:text-popover-current-foreground [&>svg]:text-popover-current-foreground',
        unmatched && 'text-muted-foreground',
      )}
      onClick={(event) => {
        if (!isPlainActivation(event)) return;
        event.preventDefault();
        onSelect();
      }}
    >
      <Icon aria-hidden="true" />
      <span className="truncate">{t(section.label)}</span>
      <MatchCount section={section} />
    </a>
  );
}

function BrainSettingsSearchField({ store }: { readonly store: SettingsSearch }) {
  const { t } = useLingui();
  const query = useSettingsSearchQuery();
  const label = t`Search settings`;
  return (
    <InputGroup className="h-7">
      <InputGroupInput
        type="search"
        aria-label={label}
        placeholder={label}
        value={query}
        onChange={(event) => store.setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || isImeCompositionKey(event) || query === '') return;
          event.preventDefault();
          event.stopPropagation();
          store.closeField();
        }}
      />
      <InputGroupAddon>
        <SearchIcon aria-hidden="true" />
      </InputGroupAddon>
    </InputGroup>
  );
}

export function BrainSettingsDialog({
  open,
  brainName,
  sections,
  section,
  sectionHref,
  onSelect,
  onClose,
  onClosed,
  searchResults,
  children,
}: BrainSettingsDialogProps) {
  const { t } = useLingui();
  const label = t`Brain settings`;
  const store = useSettingsSearch();
  const searching = useSettingsSearching();
  useWithholdEditorMenu(open);
  useLayoutEffect(() => {
    if (open) pauseStandaloneMedia();
  }, [open]);
  useEffect(() => {
    if (!open) store?.closeField();
  }, [open, store]);
  useEffect(() => () => store?.closeField(), [store]);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        store?.closeField();
        onClose();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed();
      }}
    >
      <DialogContent
        data-testid="brain-settings-dialog"
        className="h-[min(46rem,calc(100dvh-4rem))] sm:max-w-4xl"
      >
        <div className="-m-6 flex min-h-0 flex-1 flex-col overflow-y-auto subtle-scrollbar md:flex-row md:overflow-hidden">
          <div
            data-slot="brain-settings-sidebar"
            className="flex shrink-0 flex-col gap-3 border-b bg-muted/40 p-3 pe-12 md:w-56 md:overflow-y-auto md:border-e md:border-b-0 md:pe-3 subtle-scrollbar"
          >
            <div className="sr-only">
              <DialogDescription>
                <span>{label}</span> <span>{brainName}</span>
              </DialogDescription>
            </div>
            {store === null ? null : <BrainSettingsSearchField store={store} />}
            <p aria-hidden="true" className="section-label -mb-1 px-2">
              {label}
            </p>
            <nav aria-label={label} className="min-w-0">
              <ul className="flex gap-0.5 overflow-x-auto subtle-scrollbar md:flex-col md:overflow-x-visible">
                {sections.map((candidate) => {
                  const current = !searching && candidate.id === section.id;
                  return (
                    <li key={candidate.id} className="shrink-0">
                      <SectionLink
                        section={candidate}
                        current={current}
                        href={sectionHref(candidate.id)}
                        onSelect={() => {
                          store?.closeField();
                          if (candidate.id !== section.id) onSelect(candidate.id);
                        }}
                      />
                    </li>
                  );
                })}
              </ul>
            </nav>
          </div>
          <div
            key={searching ? 'search' : section.id}
            data-slot={searching ? 'settings-search-results' : undefined}
            className="flex min-w-0 flex-1 flex-col gap-6 px-6 py-6 subtle-scrollbar md:min-h-0 md:overflow-y-auto md:px-10 md:py-8"
          >
            <div className="flex flex-col gap-1">
              <DialogTitle
                tabIndex={-1}
                data-settings-heading=""
                // oxlint-disable-next-line shadcn/no-restyle -- The section heading keeps the size and focus treatment settings pages give their heading, since this dialog holds a whole settings page. DialogTitle has no page-heading variant.
                className="text-2xl tracking-tighter outline-none"
              >
                {searching ? t`Search results` : t(section.label)}
              </DialogTitle>
              {searching ? <SettingsSearchCount /> : null}
            </div>
            {searching ? (
              <SettingsSearchResultsList>{searchResults}</SettingsSearchResultsList>
            ) : (
              <SettingsSectionStack>{children}</SettingsSectionStack>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
