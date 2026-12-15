import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { SearchIcon, XIcon } from 'lucide-react';
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
} from 'react';
import { Button } from '@/components/ui/base-button';
import {
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuItem,
} from '@/components/ui/base-sidebar';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Kbd } from '@/components/ui/kbd';
import { ShellSidebarMenuButton, useShellSidebar } from '@/components/ui/shell-sidebar';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { formatShortcut, matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import { SettingsSectionStack } from '@/settings/kit/settings-section-layout';
import {
  type SettingsSearch,
  SettingsSearchResults,
  settingsSearchEntry,
  useSettingsSearch,
  useSettingsSearchQuery,
  useSettingsSearchValue,
} from '@/settings/search/settings-search';
import { ShellPage, ShellPageColumn } from './ShellPage';

const NOTHING_LISTED: ReturnType<SettingsSearch['listed']> = [];

const EDITABLE_TARGET =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]';

function inSidebarOutsideText(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('[data-slot="shell-sidebar"]') !== null &&
    target.closest(EDITABLE_TARGET) === null
  );
}

export function SettingsSearchShortcut() {
  const store = useSettingsSearch();
  const { open, setOpen } = useShellSidebar();
  useEffect(() => {
    if (store === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (!matchesKeyboardShortcut(event, 'settings-search')) return;
      if (!inSidebarOutsideText(event.target)) return;
      event.preventDefault();
      store.openField();
      if (!open) setOpen(true);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [store, open, setOpen]);
  return null;
}

export function SettingsSidebarSearch({ back }: { readonly back: ReactNode }) {
  const { t } = useLingui();
  const store = useSettingsSearch();
  const query = useSettingsSearchQuery();
  const focusRequests = useSettingsSearchValue((search) => search.focusRequests(), 0);
  const field = useRef<HTMLInputElement>(null);
  const { state, open, setOpen } = useShellSidebar();
  const collapsed = state === 'collapsed';
  useEffect(() => {
    if (collapsed) return;
    if (focusRequests > 0 && store?.takeFocusRequest() === true) field.current?.focus();
  }, [focusRequests, store, collapsed]);
  if (store === null) return back;
  const label = t`Search settings`;
  return (
    <>
      {back}
      <InputGroup className="mt-1 h-7 overflow-hidden">
        <InputGroupInput
          ref={field}
          type="search"
          className="[&::-webkit-search-cancel-button]:hidden"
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
          onFocus={() => {
            if (!open) setOpen(true);
          }}
        />
        <InputGroupAddon>
          <SearchIcon aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupAddon align="inline-end">
          {query === '' || collapsed ? (
            <Kbd aria-hidden="true">{formatShortcut('settings-search')}</Kbd>
          ) : (
            <InputGroupButton
              size="icon-xs"
              aria-label={t`Clear`}
              onClick={() => {
                store.closeField();
                field.current?.focus();
              }}
            >
              <XIcon aria-hidden="true" />
            </InputGroupButton>
          )}
        </InputGroupAddon>
      </InputGroup>
    </>
  );
}

function pageLeftFor(event: ReactMouseEvent<HTMLElement>): string | null {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return null;
  const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!(link instanceof HTMLAnchorElement)) return null;
  if (link.target !== '' && link.target !== '_self') return null;
  const destination = new URL(link.href, window.location.href);
  return destination.origin === window.location.origin ? destination.pathname : null;
}

export function SettingsSearchCount() {
  const total = useSettingsSearchValue((search) => search.total(), 0);
  return (
    <p role="status" className="text-1sm text-muted-foreground">
      <Plural value={total} one="# setting found" other="# settings found" />
    </p>
  );
}

export function SettingsSearchResultsList({ children }: { readonly children: ReactNode }) {
  const { t } = useLingui();
  const query = useSettingsSearchQuery().trim();
  const total = useSettingsSearchValue((search) => search.total(), 0);
  const waiting = useSettingsSearchValue((search) => search.anyPending(), false);
  const failed = useSettingsSearchValue((search) => search.anyFailed(), false);
  const store = useSettingsSearch();
  return (
    <div
      className="flex flex-col gap-6"
      onClickCapture={(event) => {
        const destination = pageLeftFor(event);
        if (store !== null && destination !== null) store.leaveWithNavigationTo(destination);
      }}
    >
      {total === 0 && !waiting && !failed ? (
        <SettingsEmpty
          icon={SearchIcon}
          title={t`No settings match "${query}"`}
          description={t`Check the spelling, or try a broader word.`}
        />
      ) : null}
      <div aria-busy={waiting || undefined} data-slot="settings-search-pages">
        <SettingsSectionStack>
          <SettingsSearchResults>{children}</SettingsSearchResults>
        </SettingsSectionStack>
      </div>
    </div>
  );
}

export function SettingsSearchResultsPage({ children }: { readonly children: ReactNode }) {
  const { t } = useLingui();
  return (
    <ShellPage className="overflow-y-auto" data-slot="settings-search-results">
      <ShellPageColumn className="gap-6">
        <div className="flex flex-col gap-1">
          <h1 className="font-medium text-2xl tracking-tighter">{t`Search results`}</h1>
          <SettingsSearchCount />
        </div>
        <SettingsSearchResultsList>{children}</SettingsSearchResultsList>
      </ShellPageColumn>
    </ShellPage>
  );
}

export function SettingsSearchMenuResults() {
  const { t } = useLingui();
  const store = useSettingsSearch();
  const listed = useSettingsSearchValue((search) => search.listed(), NOTHING_LISTED);
  const total = useSettingsSearchValue((search) => search.total(), 0);
  const waiting = useSettingsSearchValue((search) => search.anyPending(), false);
  const failed = useSettingsSearchValue((search) => search.anyFailed(), false);
  const { dismissDrawer } = useShellSidebar();
  const idPrefix = useId();
  if (store === null) return null;
  const menuLabel = t`Matching settings`;
  const incomplete = failed && !waiting;
  return (
    <SidebarContent className="scroll-fade-mask">
      <SidebarGroup>
        <SidebarGroupContent>
          <div
            role="status"
            className="flex flex-col gap-1 px-2 py-1.5 text-1sm text-muted-foreground"
          >
            {total > 0 ? (
              <p>
                <Plural value={total} one="# setting found" other="# settings found" />
              </p>
            ) : incomplete ? null : (
              <p>{waiting ? <Trans>Searching</Trans> : <Trans>No settings match.</Trans>}</p>
            )}
            {incomplete ? (
              <p>
                <Trans>Some pages couldn't be loaded, so matches there aren't shown.</Trans>
              </p>
            ) : null}
          </div>
          {incomplete ? (
            <div className="px-2 pb-1.5">
              <Button size="sm" variant="outline-mono" onClick={dismissDrawer}>
                <Trans>Show all results</Trans>
              </Button>
            </div>
          ) : null}
          {total === 0 ? null : (
            <SidebarMenu aria-label={menuLabel}>
              {listed.map(({ entry, page }, index) => {
                const { level, label } = page;
                const rowId = `${idPrefix}-${index}`;
                return (
                  <SidebarMenuItem key={`${page.key}:${entry}`}>
                    <ShellSidebarMenuButton
                      // oxlint-disable-next-line shadcn/no-restyle -- Two-line result rows: the setting, then where it lives.
                      className="h-auto items-start py-1.5"
                      aria-labelledby={`${rowId}-setting`}
                      aria-describedby={`${rowId}-page`}
                      onClick={() => {
                        store.showSetting(entry, page);
                        dismissDrawer();
                      }}
                    >
                      <span className="flex min-w-0 flex-col">
                        <span id={`${rowId}-setting`} className="truncate">
                          {t(settingsSearchEntry(entry).label)}
                        </span>
                        <span
                          id={`${rowId}-page`}
                          className="truncate text-muted-foreground text-xs"
                        >
                          {t`${level} › ${label}`}
                        </span>
                      </span>
                    </ShellSidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          )}
        </SidebarGroupContent>
      </SidebarGroup>
    </SidebarContent>
  );
}
