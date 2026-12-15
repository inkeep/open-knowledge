import { useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import {
  createContext,
  Fragment,
  type ReactElement,
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { SettingsSection } from '@/cloud-web/settings-sections';
import {
  COMMAND_RANK_LABEL_WORD_START,
  rankCommandQuery,
  splitTextByQueryMatches,
} from '@/components/command-palette-search';
import {
  SETTINGS_SEARCH_ENTRIES,
  type SettingsSearchEntry,
  type SettingsSearchEntryId,
} from './settings-search-entries';
import { isSettingsSearchQuery, matchesSettingsSearch } from './settings-search-match';
import {
  type SettingsSearchPageKey,
  type SettingsSearchPageMeta,
  SettingsSearchStore,
} from './settings-search-store';

export interface SettingsSearchResultPage extends SettingsSearchPageMeta {
  readonly section: SettingsSection;
  readonly link: ReactElement;
}

export type SettingsSearch = SettingsSearchStore<SettingsSearchEntryId, SettingsSearchResultPage>;

export function createSettingsSearch(): SettingsSearch {
  return new SettingsSearchStore<SettingsSearchEntryId, SettingsSearchResultPage>();
}

const StoreContext = createContext<SettingsSearch | null>(null);

interface SearchScope {
  readonly store: SettingsSearch;
  readonly query: string;
  readonly page: SettingsSearchPageKey;
  readonly section: object | null;
  readonly whole: boolean;
  readonly counted: boolean;
}

const ScopeContext = createContext<SearchScope | null>(null);

const ResultsContext = createContext(false);

export function SettingsSearchResults({ children }: { readonly children: ReactNode }) {
  return <ResultsContext value>{children}</ResultsContext>;
}

interface EntryPlace {
  readonly entry: SettingsSearchEntryId;
  readonly reveal: RevealRef | undefined;
  readonly absent?: () => () => void;
}

type RevealRef = (element: HTMLElement | null) => void;

const EntryContext = createContext<EntryPlace | null>(null);

const NO_STORE_SUBSCRIBE = () => () => {};

export function settingsSearchPageKey(section: SettingsSection): SettingsSearchPageKey {
  return `${section.layer}/${section.id}`;
}

export function settingsSearchEntry(id: SettingsSearchEntryId): SettingsSearchEntry {
  return SETTINGS_SEARCH_ENTRIES[id];
}

export function SettingsSearchProvider({
  active,
  children,
}: {
  readonly active: boolean;
  readonly children: ReactNode;
}) {
  const [store] = useState(createSettingsSearch);
  const router = useRouter();
  useEffect(() => {
    if (!active) store.closeField();
  }, [active, store]);
  useEffect(() => {
    const unsubscribeResolved = router.subscribe('onResolved', (event) =>
      store.arrived(event.toLocation.href),
    );
    const unsubscribeNavigate = router.subscribe('onBeforeNavigate', (event) =>
      store.navigating(
        new URL(event.toLocation.publicHref, window.location.origin).pathname,
        event.hrefChanged,
      ),
    );
    return () => {
      unsubscribeResolved();
      unsubscribeNavigate();
    };
  }, [router, store]);
  return <StoreContext value={store}>{children}</StoreContext>;
}

export function useSettingsSearch(): SettingsSearch | null {
  return use(StoreContext);
}

export function useSettingsSearchQuery(): string {
  const store = use(StoreContext);
  return useSyncExternalStore(
    store?.subscribe ?? NO_STORE_SUBSCRIBE,
    () => store?.query() ?? '',
    () => store?.query() ?? '',
  );
}

export function useSettingsSearching(): boolean {
  return isSettingsSearchQuery(useSettingsSearchQuery());
}

export function useSettingsSearchValue<T>(read: (store: SettingsSearch) => T, fallback: T): T {
  const store = use(StoreContext);
  return useSyncExternalStore(
    store?.subscribe ?? NO_STORE_SUBSCRIBE,
    () => (store === null ? fallback : read(store)),
    () => (store === null ? fallback : read(store)),
  );
}

export function useSettingsSearchPageCount(section: SettingsSection): number | null {
  const key = settingsSearchPageKey(section);
  const searching = useSettingsSearching();
  const hits = useSettingsSearchValue((store) => store.pageHits(key), 0);
  return searching ? hits : null;
}

export function useSettingsSearchPagePending(section: SettingsSection): boolean {
  const key = settingsSearchPageKey(section);
  return useSettingsSearchValue((store) => store.pagePending(key), false);
}

function useSearchMatch(): (entry: SettingsSearchEntryId) => boolean {
  const { t } = useLingui();
  const scope = use(ScopeContext);
  return (entry) =>
    scope !== null && matchesSettingsSearch(scope.query, settingsSearchEntry(entry), t);
}

export function SettingsSearchPage({
  section,
  meta,
  children,
}: {
  readonly section: SettingsSection;
  readonly meta: Omit<SettingsSearchResultPage, 'key' | 'section'>;
  readonly children: ReactNode;
}) {
  const store = use(StoreContext);
  if (store === null) throw new Error('A settings search page renders inside a search provider.');
  return (
    <SearchedPage store={store} section={section} meta={meta}>
      {children}
    </SearchedPage>
  );
}

function SearchedPage({
  store,
  section,
  meta,
  children,
}: {
  readonly store: SettingsSearch;
  readonly section: SettingsSection;
  readonly meta: Omit<SettingsSearchResultPage, 'key' | 'section'>;
  readonly children: ReactNode;
}) {
  const { t } = useLingui();
  const page = settingsSearchPageKey(section);
  const query = useSyncExternalStore(store.subscribe, () => store.query());
  const hits = useSyncExternalStore(store.subscribe, () => store.pageHits(page));
  const pending = useSyncExternalStore(store.subscribe, () => store.pagePending(page));
  const failed = useSyncExternalStore(store.subscribe, () => store.pageFailed(page));
  const entries = useSyncExternalStore(store.subscribe, () => store.pageEntries(page));
  const { level, label, open, link } = meta;
  const latest = useRef({ open, section, link });
  useLayoutEffect(() => {
    latest.current = { open, section, link };
  });
  useLayoutEffect(
    () =>
      store.addPage({
        key: page,
        section: latest.current.section,
        link: latest.current.link,
        level,
        label,
        open: () => latest.current.open(),
      }),
    [store, page, level, label],
  );
  const shown = hits > 0 || pending || failed;
  const named =
    isSettingsSearchQuery(query) &&
    rankCommandQuery(label, query) === COMMAND_RANK_LABEL_WORD_START;
  return (
    <div
      hidden={!shown}
      data-slot="settings-search-page"
      data-settings-page={page}
      data-settings-entries={entries}
      className="flex flex-col gap-4"
      aria-busy={pending || undefined}
    >
      {shown ? (
        <p className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
          {t`${level} › ${label}`}
        </p>
      ) : null}
      <ScopeContext value={{ store, query, page, section: null, whole: named, counted: true }}>
        <div className="flex flex-col gap-10">{children}</div>
      </ScopeContext>
      {pending ? (
        <p role="status" className="text-1sm text-muted-foreground">
          {t`Still loading ${label}`}
        </p>
      ) : null}
    </div>
  );
}

export interface SearchedSection {
  readonly shown: boolean;
  readonly hidden: boolean;
  readonly hideTitle: boolean;
  readonly whole: boolean;
  readonly wrap: (children: ReactNode) => ReactNode;
}

export function useSearchedSection(
  entry: SettingsSearchEntryId,
  unit: 'rows' | 'whole',
): SearchedSection {
  const scope = use(ScopeContext);
  const matches = useSearchMatch();
  const [token] = useState(() => ({}));
  const store = scope?.store ?? null;
  const read =
    <T,>(fallback: T, value: (found: SettingsSearch, page: string) => T) =>
    () =>
      store === null || scope === null ? fallback : value(store, scope.page);
  const subscribe = store?.subscribe ?? NO_STORE_SUBSCRIBE;
  const hits = useSyncExternalStore(
    subscribe,
    read(0, (found) => found.sectionHits(token)),
    read(0, (found) => found.sectionHits(token)),
  );
  const failed = useSyncExternalStore(
    subscribe,
    read(false, (found) => found.sectionFailed(token)),
    read(false, (found) => found.sectionFailed(token)),
  );
  const pageSections = useSyncExternalStore(
    subscribe,
    read(0, (found, page) => found.pageSections(page)),
    read(0, (found, page) => found.pageSections(page)),
  );
  const whole = scope !== null && (scope.whole || matches(entry));
  const unitCounted = scope !== null && unit === 'whole' && whole && scope.counted;
  const page = scope?.page ?? null;
  useLayoutEffect(() => {
    if (!unitCounted || store === null || page === null) return;
    return store.addHit({ entry, page, section: token });
  }, [unitCounted, store, page, entry, token]);
  if (scope === null)
    return {
      shown: true,
      hidden: false,
      hideTitle: false,
      whole: false,
      wrap: (children) => children,
    };
  const sectionScope: SearchScope =
    unit === 'whole'
      ? { ...scope, section: token, whole: true, counted: false }
      : { ...scope, section: token, whole };
  return {
    shown: unit === 'rows' || whole,
    hidden: hits === 0 && !failed,
    hideTitle: pageSections <= 1,
    whole,
    wrap: (children) => <ScopeContext value={sectionScope}>{children}</ScopeContext>,
  };
}

export function SettingsSearchRow({
  entry,
  children,
}: {
  readonly entry: SettingsSearchEntryId | null;
  readonly children: ReactNode;
}) {
  const outer = use(EntryContext);
  const scope = use(ScopeContext);
  const matches = useSearchMatch();
  if (outer !== null) return children;
  if (scope === null)
    return entry === null ? (
      children
    ) : (
      <SettingsEntryPlace entry={entry}>{children}</SettingsEntryPlace>
    );
  if (!scope.whole && (entry === null || !matches(entry))) return null;
  if (entry === null) return children;
  return (
    <CountedEntry scope={scope} entry={entry}>
      {children}
    </CountedEntry>
  );
}

function CountedEntry({
  scope,
  entry,
  children,
}: {
  readonly scope: SearchScope;
  readonly entry: SettingsSearchEntryId;
  readonly children: ReactNode;
}) {
  const { store, page, section, counted } = scope;
  const [absentRows, setAbsentRows] = useState(0);
  const [absent] = useState(() => () => {
    setAbsentRows((rows) => rows + 1);
    return () => setAbsentRows((rows) => rows - 1);
  });
  const drawn = absentRows === 0;
  useLayoutEffect(() => {
    if (!counted || !drawn) return;
    return store.addHit({ entry, page, section });
  }, [store, entry, page, section, counted, drawn]);
  return <EntryContext value={{ entry, reveal: undefined, absent }}>{children}</EntryContext>;
}

function SettingsEntryPlace({
  entry,
  children,
}: {
  readonly entry: SettingsSearchEntryId;
  readonly children: ReactNode;
}) {
  const reveal = useSettingsRevealTarget(entry);
  return <EntryContext value={{ entry, reveal }}>{children}</EntryContext>;
}

function boxOf(element: HTMLElement): Element {
  return getComputedStyle(element).display === 'contents'
    ? (element.firstElementChild ?? element)
    : element;
}

export function useSettingsRevealTarget(
  entry: SettingsSearchEntryId,
  block: 'center' | 'start' = 'center',
): RevealRef | undefined {
  const store = use(StoreContext);
  if (store === null) return undefined;
  return (element) => {
    if (element === null || !store.takeReveal(entry)) return;
    boxOf(element).scrollIntoView({ block });
  };
}

export function useSettingsSearchFailed(): void {
  const store = use(StoreContext);
  const scope = use(ScopeContext);
  const inResults = use(ResultsContext);
  const searching = useSettingsSearching();
  const page = scope?.page ?? null;
  const section = scope?.section ?? null;
  useLayoutEffect(() => {
    if (store === null || !searching || !inResults) return;
    return store.addFailed(page, section);
  }, [store, searching, inResults, page, section]);
}

export function SettingsSearchFailure() {
  useSettingsSearchFailed();
  return null;
}

export function SettingsSearchAbsent() {
  const absent = use(EntryContext)?.absent;
  useLayoutEffect(() => absent?.(), [absent]);
  return null;
}

export function SettingsSearchLoading({ children }: { readonly children: ReactNode }) {
  const scope = use(ScopeContext);
  if (scope === null) return children;
  return <PendingPage scope={scope} />;
}

function PendingPage({ scope }: { readonly scope: SearchScope }) {
  const { store, page } = scope;
  useLayoutEffect(() => store.addPending(page), [store, page]);
  return null;
}

export function useSettingsSearchScoped(): boolean {
  return use(ScopeContext) !== null;
}

export function useSettingsEntry(): SettingsSearchEntryId | null {
  return use(EntryContext)?.entry ?? null;
}

export function useSettingsRevealRef(): RevealRef | undefined {
  return use(EntryContext)?.reveal;
}

export function useSettingsEntryText(entry: SettingsSearchEntryId): {
  readonly label: string;
  readonly description: string | undefined;
} {
  const { t } = useLingui();
  const found = settingsSearchEntry(entry);
  return {
    label: t(found.label),
    description: found.description === undefined ? undefined : t(found.description),
  };
}

export function SettingsSearchText({ text }: { readonly text: string }) {
  const scope = use(ScopeContext);
  if (scope === null || !isSettingsSearchQuery(scope.query)) return text;
  return (
    <span data-slot="settings-search-text">
      {splitTextByQueryMatches(text, scope.query).map((segment) =>
        segment.match ? (
          <mark
            key={`${segment.start}:match`}
            data-slot="settings-search-match"
            className="rounded-xs bg-chart-4/15 text-foreground"
          >
            {segment.text}
          </mark>
        ) : (
          <Fragment key={`${segment.start}:plain`}>{segment.text}</Fragment>
        ),
      )}
    </span>
  );
}

export function SettingsSearchOmitted({ children }: { readonly children: ReactNode }) {
  return use(ScopeContext) === null ? children : null;
}

export type SettingsRowName =
  | { readonly entry: SettingsSearchEntryId; readonly label?: undefined }
  | { readonly entry: null; readonly label: string };

export function useSettingsRowName(name: SettingsRowName): {
  readonly label: string;
  readonly description: string | undefined;
} {
  const { t } = useLingui();
  if (name.entry === null) return { label: name.label, description: undefined };
  const found = settingsSearchEntry(name.entry);
  return {
    label: t(found.label),
    description: found.description === undefined ? undefined : t(found.description),
  };
}

export function SettingsSearchBlock({
  entry,
  children,
}: {
  readonly entry: SettingsSearchEntryId;
  readonly children: ReactNode;
}) {
  if (use(ScopeContext) === null) return <RevealedBlock entry={entry}>{children}</RevealedBlock>;
  return <SearchedBlock entry={entry}>{children}</SearchedBlock>;
}

function RevealedBlock({
  entry,
  children,
}: {
  readonly entry: SettingsSearchEntryId;
  readonly children: ReactNode;
}) {
  return (
    <div ref={useSettingsRevealTarget(entry, 'start')} className="contents">
      {children}
    </div>
  );
}

function SearchedBlock({
  entry,
  children,
}: {
  readonly entry: SettingsSearchEntryId;
  readonly children: ReactNode;
}) {
  const { shown, wrap } = useSearchedSection(entry, 'whole');
  return shown ? wrap(children) : null;
}

export function SettingsSearchWaiting() {
  const store = use(StoreContext);
  const searching = useSettingsSearching();
  useLayoutEffect(() => {
    if (store === null || !searching) return;
    return store.addPending(null);
  }, [store, searching]);
  return null;
}
