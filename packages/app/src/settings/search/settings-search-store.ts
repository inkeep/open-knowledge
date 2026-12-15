export type SettingsSearchPageKey = string;

export interface SettingsSearchHit<Entry extends string = string> {
  readonly entry: Entry;
  readonly page: SettingsSearchPageKey;
  readonly section: object | null;
}

export interface SettingsSearchPageMeta {
  readonly key: SettingsSearchPageKey;
  readonly level: string;
  readonly label: string;
  readonly open: () => void;
}

export interface SettingsSearchListedHit<
  Entry extends string = string,
  Page extends SettingsSearchPageMeta = SettingsSearchPageMeta,
> {
  readonly entry: Entry;
  readonly page: Page;
}

type Listener = () => void;

const NO_HITS: readonly never[] = [];

export class SettingsSearchStore<
  Entry extends string = string,
  Page extends SettingsSearchPageMeta = SettingsSearchPageMeta,
> {
  #query = '';
  #fieldOpen = false;
  #focusWanted = false;
  #focusRequests = 0;
  #reveal: Entry | null = null;
  #revealAt: string | null = null;
  #leavingFor: string | null = null;
  #hits = new Map<symbol, SettingsSearchHit<Entry>>();
  #pending = new Map<symbol, SettingsSearchPageKey | null>();
  #failed = new Map<
    symbol,
    { readonly page: SettingsSearchPageKey | null; readonly section: object | null }
  >();
  #pages = new Map<symbol, Page>();
  #listeners = new Set<Listener>();
  #listed: readonly SettingsSearchListedHit<Entry, Page>[] = NO_HITS;
  #listedStale = false;
  #shownPages: readonly Page[] = NO_HITS;
  #pagesStale = false;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #emit(): void {
    this.#listedStale = true;
    this.#pagesStale = true;
    for (const listener of this.#listeners) listener();
  }

  query(): string {
    return this.#query;
  }

  setQuery(query: string): void {
    if (query === this.#query) return;
    this.#query = query;
    this.#leavingFor = null;
    this.#reveal = null;
    this.#emit();
  }

  fieldOpen(): boolean {
    return this.#fieldOpen;
  }

  openField(): void {
    this.#focusWanted = true;
    this.#focusRequests += 1;
    this.#fieldOpen = true;
    this.#emit();
  }

  focusRequests(): number {
    return this.#focusRequests;
  }

  closeField(): void {
    if (!this.#fieldOpen && this.#query === '') return;
    this.#fieldOpen = false;
    this.#focusWanted = false;
    this.#query = '';
    this.#leavingFor = null;
    this.#emit();
  }

  leaveWithNavigationTo(pathname: string): void {
    this.#leavingFor = pathname;
  }

  navigating(pathname: string, hrefChanged: boolean): void {
    if (this.#leavingFor === null) return;
    if (pathname === this.#leavingFor) this.closeField();
    else if (hrefChanged) this.#leavingFor = null;
  }

  takeFocusRequest(): boolean {
    const wanted = this.#focusWanted;
    this.#focusWanted = false;
    return wanted;
  }

  showSetting(entry: Entry, page: SettingsSearchPageMeta): void {
    this.#reveal = entry;
    this.#revealAt = null;
    this.#fieldOpen = false;
    this.#query = '';
    this.#emit();
    page.open();
  }

  arrived(location: string): void {
    if (this.#reveal === null) return;
    if (this.#revealAt === null) {
      this.#revealAt = location;
      return;
    }
    if (location !== this.#revealAt) this.#reveal = null;
  }

  takeReveal(entry: Entry): boolean {
    if (this.#reveal !== entry) return false;
    this.#reveal = null;
    return true;
  }

  addHit(hit: SettingsSearchHit<Entry>): () => void {
    const id = Symbol('hit');
    this.#hits.set(id, hit);
    this.#emit();
    return () => {
      this.#hits.delete(id);
      this.#emit();
    };
  }

  addPending(page: SettingsSearchPageKey | null): () => void {
    const id = Symbol('pending');
    this.#pending.set(id, page);
    this.#emit();
    return () => {
      this.#pending.delete(id);
      this.#emit();
    };
  }

  addFailed(page: SettingsSearchPageKey | null, section: object | null = null): () => void {
    const id = Symbol('failed');
    this.#failed.set(id, { page, section });
    this.#emit();
    return () => {
      this.#failed.delete(id);
      this.#emit();
    };
  }

  addPage(meta: Page): () => void {
    const id = Symbol('page');
    this.#pages.set(id, meta);
    this.#emit();
    return () => {
      this.#pages.delete(id);
      this.#emit();
    };
  }

  total(): number {
    return this.#hits.size;
  }

  pageEntries(page: SettingsSearchPageKey): string {
    const entries = new Set<string>();
    for (const hit of this.#hits.values()) if (hit.page === page) entries.add(hit.entry);
    return [...entries].sort().join(' ');
  }

  pages(): readonly Page[] {
    if (!this.#pagesStale) return this.#shownPages;
    this.#pagesStale = false;
    const pages: Page[] = [];
    const seen = new Set<SettingsSearchPageKey>();
    for (const page of this.#pages.values()) {
      if (seen.has(page.key)) continue;
      seen.add(page.key);
      if (this.pageHits(page.key) > 0 || this.pagePending(page.key) || this.pageFailed(page.key))
        pages.push(page);
    }
    this.#shownPages = pages.length === 0 ? NO_HITS : pages;
    return this.#shownPages;
  }

  pageHits(page: SettingsSearchPageKey): number {
    let count = 0;
    for (const hit of this.#hits.values()) if (hit.page === page) count += 1;
    return count;
  }

  sectionHits(section: object): number {
    let count = 0;
    for (const hit of this.#hits.values()) if (hit.section === section) count += 1;
    return count;
  }

  pageSections(page: SettingsSearchPageKey): number {
    const sections = new Set<object | null>();
    for (const hit of this.#hits.values()) if (hit.page === page) sections.add(hit.section);
    return sections.size;
  }

  pagePending(page: SettingsSearchPageKey): boolean {
    for (const pending of this.#pending.values()) if (pending === page) return true;
    return false;
  }

  anyPending(): boolean {
    return this.#pending.size > 0;
  }

  pageFailed(page: SettingsSearchPageKey): boolean {
    for (const failed of this.#failed.values()) if (failed.page === page) return true;
    return false;
  }

  sectionFailed(section: object): boolean {
    for (const failed of this.#failed.values()) if (failed.section === section) return true;
    return false;
  }

  anyFailed(): boolean {
    return this.#failed.size > 0;
  }

  listed(): readonly SettingsSearchListedHit<Entry, Page>[] {
    if (!this.#listedStale) return this.#listed;
    this.#listedStale = false;
    const listed: SettingsSearchListedHit<Entry, Page>[] = [];
    const seen = new Set<string>();
    for (const page of this.#pages.values()) {
      for (const hit of this.#hits.values()) {
        const key = `${hit.page}\u0000${hit.entry}`;
        if (hit.page !== page.key || seen.has(key)) continue;
        seen.add(key);
        listed.push({ entry: hit.entry, page });
      }
    }
    this.#listed = listed.length === 0 ? NO_HITS : listed;
    return this.#listed;
  }
}
