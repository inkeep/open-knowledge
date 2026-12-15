// FIXTURE — drives `no-unchecked-page-list-double.uncached.test.mjs` via shell-out to oxlint.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rules for the test.
//
// This file pins only useOptionalPageList. Positive cases (prefixed `p`) are PageListContext
// mocks that double usePageList, which no pin names. Negative cases (prefixed `n`) are the
// adjacent shapes the rule must NOT match: a mock doubling only the pinned hook, mocks of other
// modules that define usePageList, a mock defining only PageListProvider, and a vi call that is
// not a mock.

declare const vi: {
  mock(path: unknown, factory?: unknown): void;
  doMock(path: unknown, factory?: unknown): void;
  importActual(path: string): Promise<unknown>;
};
declare const vitest: typeof vi;
declare const value: unknown;
declare const pageListModule: () => unknown;
declare function expectPageListDoublesToConform(...hooks: string[]): void;

expectPageListDoublesToConform('useOptionalPageList');

// p the strict hook, unpinned
vi.doMock('./PageListContext', () => ({ usePageList: () => value }));
// p two hooks doubled, one unpinned
vi.mock(import('@/components/PageListContext'), () => ({
  useOptionalPageList: () => value,
  usePageList: () => value,
}));
// p a factory that is not inline doubles both hooks
vitest.doMock('@/components/PageListContext.tsx', pageListModule);

// n only the pinned hook
vi.mock('@/components/PageListContext', () => ({ useOptionalPageList: () => value }));
// n a sibling module whose name extends PageListContext
vi.mock('@/components/PageListContextMenu', () => ({ usePageList: () => value }));
// n another module's usePageList
vi.mock('@/editor/page-list-cache', () => ({ usePageList: () => value }));
// n only the provider
vi.doMock('../../components/PageListContext', () => ({ PageListProvider: () => null }));
// n the same object and module, not a mock
vi.importActual('@/components/PageListContext');
