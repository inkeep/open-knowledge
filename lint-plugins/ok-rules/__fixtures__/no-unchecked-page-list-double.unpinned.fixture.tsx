// FIXTURE — drives `no-unchecked-page-list-double.uncached.test.mjs` via shell-out to oxlint.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rules for the test.
//
// Planted positive: the page-list mock `asset-local-render.dom.test.tsx` had before its double
// was built with pageListDouble, a hoisted mock returning a hand-written listing that omits
// declared fields, in a file with no conformance pin. The rule must fire exactly once, on the
// mock call.

declare const vi: { mock(path: string, factory: () => unknown): void };

const listing = {
  assetPaths: new Set<string>(),
  filePaths: new Set<string>(),
  uploadStates: new Map<string, string>(),
  assetVersions: new Map<string, string>(),
  loading: false,
};

vi.mock('../../components/PageListContext', () => ({
  useOptionalPageList: () => listing,
}));
