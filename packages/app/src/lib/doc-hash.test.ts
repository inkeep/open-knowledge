import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test, vi } from 'vitest';
import { documentIndexOf, UNLISTED_DOCUMENT_INDEX } from '@/editor/document-index';
import {
  anchorFromHash,
  assetPathFromHash,
  clearHashWithoutNavigation,
  docNameFromHash,
  docPathFromHash,
  encodeShareTargetForHash,
  encodeSkillPreviewSegments,
  filePathToDocName,
  hashAddressesPage,
  hashFromAssetPath,
  hashFromDocPath,
  hashFromFolderPath,
  hashFromListedDoc,
  hashFromListedDocOrNewPage,
  hashFromSkillFile,
  hashFromSkillPreview,
  hashFromStudioDocName,
  hashFromThreadId,
  hashNamesDocumentOrFolder,
  isContentRootHash,
  isManagedHashHistoryState,
  isSameHash,
  markCurrentHashHistoryEntry,
  pageNameFromHash,
  pathOfPageToCreate,
  pushHashWithoutNavigation,
  readManagedHashHistoryEntry,
  type SkillFileHashTarget,
  type SkillPreviewHashTarget,
  selectedPathForSkillPreview,
  skillFileFromHash,
  skillPreviewFromHash,
  skillsFromHash,
  studioDocNameFromHash,
  threadIdFromHash,
} from './doc-hash';
import { skillLiveDocName } from './managed-artifact-doc-name';

const at = storedDocumentPath;
const listing = documentIndexOf(
  new Map([
    ['guides/setup', at('guides/setup.md')],
    ['notes/draft', at('notes/draft.mdx')],
    ['beta.md', at('beta.md.md')],
    ['foo.md', at('foo.md')],
    ['foo.mdx', at('foo.mdx')],
    ['README', at('README')],
    ['.claude/skills/run tests/SKILL', at('.claude/skills/run tests/SKILL.md')],
  ]),
  true,
);

describe('docPathFromHash', () => {
  test('returns null for empty hash', () => {
    expect(docPathFromHash('')).toBeNull();
  });

  test('returns null for bare #/', () => {
    expect(docPathFromHash('#/')).toBeNull();
  });

  test('returns null for non-#/ hash', () => {
    expect(docPathFromHash('#heading')).toBeNull();
  });

  test('reads the file path the address names, extension included', () => {
    expect(docPathFromHash('#/README')).toBe('README');
    expect(docPathFromHash('#/guides/setup.md')).toBe('guides/setup.md');
    expect(docPathFromHash('#/beta.md.md')).toBe('beta.md.md');
  });

  test('parses nested path', () => {
    expect(docPathFromHash('#/folder/sub/page.mdx')).toBe('folder/sub/page.mdx');
  });

  test('a folder address names no file', () => {
    expect(docPathFromHash('#/folder/sub/')).toBeNull();
  });

  test('strips query string', () => {
    expect(docPathFromHash('#/doc.md?branch=feature')).toBe('doc.md');
  });

  test('strips browser-style anchor fragment', () => {
    expect(docPathFromHash('#/doc.md#heading')).toBe('doc.md');
  });

  test('strips query string from nested path', () => {
    expect(docPathFromHash('#/folder/doc.md?branch=feature&foo=bar')).toBe('folder/doc.md');
  });

  test('strips browser-style anchor fragment from nested path', () => {
    expect(docPathFromHash('#/folder/doc.md#heading')).toBe('folder/doc.md');
  });

  test('decodes percent-encoded spaces', () => {
    expect(docPathFromHash('#/My%20Notes/draft.md')).toBe('My Notes/draft.md');
  });

  test('decodes non-ASCII (em dash)', () => {
    expect(docPathFromHash('#/Ideas%20%E2%80%94%202026/draft.md')).toBe('Ideas — 2026/draft.md');
  });

  test('refuses a malformed escape instead of opening the raw text as a page', () => {
    expect(docPathFromHash('#/bad%ZZpath')).toBeNull();
  });

  test('a malformed segment refuses the whole address', () => {
    expect(docPathFromHash('#/good%20segment/%ZZ/other')).toBeNull();
  });

  test('an escaped attachment prefix is not a page', () => {
    expect(docPathFromHash('#/%5F%5Fasset%5F%5F/x.png')).toBeNull();
  });
});

describe('docNameFromHash', () => {
  test('names the document listed at the exact path the address carries', () => {
    expect(docNameFromHash('#/guides/setup.md', listing)).toBe('guides/setup');
    expect(docNameFromHash('#/notes/draft.mdx#intro', listing)).toBe('notes/draft');
    expect(docNameFromHash('#/beta.md.md', listing)).toBe('beta.md');
    expect(docNameFromHash('#/README', listing)).toBe('README');
  });

  test('each file of a same-stem pair is its own document', () => {
    expect(docNameFromHash('#/foo.md', listing)).toBe('foo.md');
    expect(docNameFromHash('#/foo.mdx', listing)).toBe('foo.mdx');
  });

  test('an address without the extension, or with another one, names no document', () => {
    expect(docNameFromHash('#/guides/setup', listing)).toBeNull();
    expect(docNameFromHash('#/guides/setup.mdx', listing)).toBeNull();
    expect(docNameFromHash('#/beta.md', listing)).toBeNull();
    expect(docNameFromHash('#/README.md', listing)).toBeNull();
  });

  test('a path nothing lists names no document', () => {
    expect(docNameFromHash('#/guides/setup.md', UNLISTED_DOCUMENT_INDEX)).toBeNull();
  });

  test('preserves trailing slash for folder intent', () => {
    expect(docNameFromHash('#/folder/sub/', listing)).toBe('folder/sub/');
  });

  test('returns null for an address that names no page', () => {
    expect(docNameFromHash('', listing)).toBeNull();
    expect(docNameFromHash('#/', listing)).toBeNull();
    expect(docNameFromHash('#heading', listing)).toBeNull();
    expect(docNameFromHash('#/bad%ZZpath', listing)).toBeNull();
  });
});

describe('hashNamesDocumentOrFolder', () => {
  test.each([
    '#/guides/setup.md',
    '#/unlisted',
    '#/notes/',
    '#/__skill__/global/run-tests',
    '#/__skills__/.claude/skills/triage/SKILL',
  ])('%s names a document or a folder', (hash) => {
    expect(hashNamesDocumentOrFolder(hash)).toBe(true);
  });

  test.each(['', '#/', '#/__skills__', '#/__asset__/x.png', '#/bad%ZZpath'])(
    '%j names neither',
    (hash) => {
      expect(hashNamesDocumentOrFolder(hash)).toBe(false);
    },
  );
});

describe('the Skills Studio address of a page', () => {
  const SKILL = '.claude/skills/run tests/SKILL';

  test('names the page under the skills route and reads back to it', () => {
    const hash = hashFromStudioDocName(SKILL);
    expect(hash).toBe('#/__skills__/.claude/skills/run%20tests/SKILL');
    expect(studioDocNameFromHash(hash)).toBe(SKILL);
  });

  test('is the same page to every reader of a hash page name', () => {
    expect(docNameFromHash(hashFromStudioDocName(SKILL), UNLISTED_DOCUMENT_INDEX)).toBe(SKILL);
  });

  test('is not the plain page address, and the plain address is not a Studio address', () => {
    const fileAddress = hashFromListedDoc(listing, SKILL);
    expect(fileAddress).toBe('#/.claude/skills/run%20tests/SKILL.md');
    expect(isSameHash(hashFromStudioDocName(SKILL), fileAddress ?? '')).toBe(false);
    expect(studioDocNameFromHash(fileAddress ?? '')).toBeNull();
  });

  test('names the same page the file address names, for an upload or a page load', () => {
    expect(pageNameFromHash(hashFromStudioDocName(SKILL), listing)).toBe(SKILL);
    expect(pageNameFromHash('#/.claude/skills/run%20tests/SKILL.md', listing)).toBe(SKILL);
    expect(pageNameFromHash('#/__skills__', listing)).toBeNull();
  });

  test('the bare skills route still opens the Files surface and names no page', () => {
    expect(skillsFromHash('#/__skills__')).toBe(true);
    expect(studioDocNameFromHash('#/__skills__')).toBeNull();
    expect(docNameFromHash('#/__skills__', listing)).toBeNull();
    expect(skillsFromHash(hashFromStudioDocName(SKILL))).toBe(false);
  });
});

describe('hashAddressesPage', () => {
  test.each([
    '#/notes/plan',
    '#/notes/',
    '#/notes//plan',
    '#/bad%ZZpath',
    '#/__skills__/.claude/skills/triage/SKILL',
    '#/__skills__/.claude/skills/triage/',
    '#/__skills__/../secrets',
    '#/__skills__/%2E%2E/secrets',
    '#/__skills__/..%2Fsecrets',
    '#/%5F%5Fskills%5F%5F/../secrets',
  ])('%s addresses a page', (hash) => {
    expect(hashAddressesPage(hash)).toBe(true);
  });

  test.each([
    '#/',
    '#/__asset__/x.png',
    '#/__asset__/../x',
    '#/%5F%5Fasset%5F%5F/x.png',
    '#/%5F%5Fasset%5F%5F/../x',
    '#/__skills__',
    '#/__skill-preview__/%ZZ',
    '#/__skill-file__//x',
  ])('%s does not address a page, whether or not the rest parses', (hash) => {
    expect(hashAddressesPage(hash)).toBe(false);
  });
});

describe('anchorFromHash', () => {
  test('returns null for hashes outside document routing', () => {
    expect(anchorFromHash('')).toBeNull();
    expect(anchorFromHash('#heading')).toBeNull();
    expect(anchorFromHash('#/doc')).toBeNull();
  });

  test('ignores query-param anchors', () => {
    expect(anchorFromHash('#/doc?anchor=heading')).toBeNull();
    expect(anchorFromHash('#/doc?foo=bar&anchor=heading')).toBeNull();
  });

  test('parses browser-style anchor fragment', () => {
    expect(anchorFromHash('#/ARCHITECTURE#the-problem')).toBe('the-problem');
  });

  test('decodes browser-style anchor fragment', () => {
    expect(anchorFromHash('#/doc#hello%20world')).toBe('hello world');
  });

  test('returns null for empty browser-style fragment', () => {
    expect(anchorFromHash('#/doc#')).toBeNull();
  });

  test('drops an anchor with a malformed escape', () => {
    expect(anchorFromHash('#/doc#bad%ZZencoding')).toBeNull();
  });

  test('uses fragment anchor when query params are also present', () => {
    expect(anchorFromHash('#/doc?anchor=query-anchor#fragment-anchor')).toBe('fragment-anchor');
  });

  test('asset hashes do not parse as anchor hashes', () => {
    expect(anchorFromHash(hashFromAssetPath('docs/photo.png'))).toBeNull();
  });
});

describe('hashFromDocPath', () => {
  test('no anchor', () => {
    expect(hashFromDocPath(at('README'))).toBe('#/README');
    expect(hashFromDocPath(at('guides/setup.md'))).toBe('#/guides/setup.md');
  });

  test('with anchor', () => {
    expect(hashFromDocPath(at('docs/guide.mdx'), 'install')).toBe('#/docs/guide.mdx#install');
  });

  test('encodes anchor with special characters', () => {
    expect(hashFromDocPath(at('doc.md'), 'hello world')).toBe('#/doc.md#hello%20world');
  });

  test('null anchor produces no fragment', () => {
    expect(hashFromDocPath(at('doc.md'), null)).toBe('#/doc.md');
  });
});

describe('hashFromListedDoc', () => {
  test('a listed page links to its file path', () => {
    expect(hashFromListedDoc(listing, 'guides/setup')).toBe('#/guides/setup.md');
    expect(hashFromListedDoc(listing, 'notes/draft', 'intro')).toBe('#/notes/draft.mdx#intro');
    expect(hashFromListedDoc(listing, 'README')).toBe('#/README');
  });

  test('a page whose name ends in .md links to the file that holds it', () => {
    expect(hashFromListedDoc(listing, 'beta.md')).toBe('#/beta.md.md');
  });

  test('each file of a same-stem pair links to itself', () => {
    expect(hashFromListedDoc(listing, 'foo.md')).toBe('#/foo.md');
    expect(hashFromListedDoc(listing, 'foo.mdx')).toBe('#/foo.mdx');
  });

  test('a name the listing does not hold has no link', () => {
    expect(hashFromListedDoc(listing, 'Untitled')).toBeNull();
    expect(hashFromListedDoc(listing, 'beta')).toBeNull();
    expect(hashFromListedDoc(UNLISTED_DOCUMENT_INDEX, 'guides/setup')).toBeNull();
  });

  test('a managed page keeps its own address, listed or not', () => {
    expect(hashFromListedDoc(UNLISTED_DOCUMENT_INDEX, '__skill__/global/run-tests')).toBe(
      '#/__skill__/global/run-tests',
    );
  });
});

const NO_PAGES: ReadonlySet<string> = new Set();

describe('hashFromListedDocOrNewPage', () => {
  test('a page that does not exist yet links to the .md file creating it would make', () => {
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'Untitled')).toBe('#/Untitled.md');
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'notes/New Page', 'intro')).toBe(
      '#/notes/New%20Page.md#intro',
    );
  });

  test('a name that is a file, not a page, never gets .md and links to the file route', () => {
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'src/tool.py')).toBe(
      '#/__asset__/src/tool.py',
    );
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'settings.json', 'intro')).toBe(
      '#/__asset__/settings.json',
    );
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'boards/plan.excalidraw')).toBe(
      '#/__asset__/boards/plan.excalidraw',
    );
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'flows/a.mmd')).toBe(
      '#/__asset__/flows/a.mmd',
    );
    expect(pathOfPageToCreate('src/tool.py')).toBeNull();
    expect(pathOfPageToCreate('__skill__/global/demo')).toBeNull();
    expect(pathOfPageToCreate('notes/New Page')).toBe('notes/New Page.md');
    expect(pathOfPageToCreate('beta.md')).toBe('beta.md.md');
  });

  test('a managed page keeps its own route, listed or not', () => {
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, '__skill__/global/demo')).toBe(
      '#/__skill__/global/demo',
    );
  });

  test('a page the brain has but the listing does not name yet gets no link, not a guessed .md', () => {
    expect(hashFromListedDocOrNewPage(listing, new Set(['notes/renamed']), 'notes/renamed')).toBe(
      null,
    );
  });

  test('before the first listing no page gets a link', () => {
    expect(hashFromListedDocOrNewPage(UNLISTED_DOCUMENT_INDEX, NO_PAGES, 'Untitled')).toBe(null);
  });

  test('a listed document keeps the path the listing gives it', () => {
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'notes/draft')).toBe('#/notes/draft.mdx');
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'beta.md')).toBe('#/beta.md.md');
  });
});

describe('hashFromFolderPath', () => {
  test('adds a trailing slash', () => {
    expect(hashFromFolderPath('docs/guide')).toBe('#/docs/guide/');
  });

  test('does not duplicate a trailing slash', () => {
    expect(hashFromFolderPath('docs/guide/')).toBe('#/docs/guide/');
  });

  test('encodes anchor with special characters', () => {
    expect(hashFromFolderPath('docs/guide', 'hello world')).toBe('#/docs/guide/#hello%20world');
  });
});

function browserNormalizedHash(builtHash: string): string {
  const url = new URL('file:///app/index.html');
  url.hash = builtHash;
  return url.hash;
}

describe('doc and folder hashes round-trip through the browser', () => {
  function roundTripDoc(path: string): string | null {
    return docPathFromHash(browserNormalizedHash(hashFromDocPath(at(path))));
  }

  function roundTripFolder(folderPath: string): string | null {
    return docNameFromHash(
      browserNormalizedHash(hashFromFolderPath(folderPath)),
      UNLISTED_DOCUMENT_INDEX,
    );
  }

  test('a spaced name round-trips (control — the already-working common path)', () => {
    expect(roundTripDoc('My Notes/Ideas')).toBe('My Notes/Ideas');
    expect(roundTripFolder('My Notes')).toBe('My Notes/');
  });

  test('a doc named with a leading `# ` round-trips', () => {
    expect(roundTripDoc('# 2 - Tokens')).toBe('# 2 - Tokens');
  });

  test('a doc named with a leading `#` and no space round-trips', () => {
    expect(roundTripDoc('#Heading')).toBe('#Heading');
  });

  test('a doc with a mid-name `#` round-trips', () => {
    expect(roundTripDoc('A # B')).toBe('A # B');
  });

  test('a `#` doc inside a folder resolves to the doc, not to its folder', () => {
    expect(roundTripDoc('My Notes/# 2 - Tokens')).toBe('My Notes/# 2 - Tokens');
  });

  test('the separator survives as a separator, not as an escape', () => {
    expect(hashFromDocPath(at('My Notes/Ideas'))).toBe('#/My%20Notes/Ideas');
    expect(hashFromFolderPath('My Notes/Ideas')).toBe('#/My%20Notes/Ideas/');
  });

  test('a doc with a `?` round-trips', () => {
    expect(roundTripDoc('What now?')).toBe('What now?');
  });

  test('a doc with a `%` round-trips', () => {
    expect(roundTripDoc('100% done')).toBe('100% done');
  });

  test('an anchor stays separable from a `#` in the doc name', () => {
    const hash = browserNormalizedHash(hashFromDocPath(at('# 2 - Tokens.md'), 'intro'));
    expect(docPathFromHash(hash)).toBe('# 2 - Tokens.md');
    expect(anchorFromHash(hash)).toBe('intro');
  });

  test('folder paths carrying route metacharacters round-trip', () => {
    expect(roundTripFolder('# Notes')).toBe('# Notes/');
    expect(roundTripFolder('A # B')).toBe('A # B/');
    expect(roundTripFolder('What now?')).toBe('What now?/');
    expect(roundTripFolder('100% done')).toBe('100% done/');
  });

  test('a name carrying a lone surrogate does not throw', () => {
    const lone = 'note-\ud800-x';
    expect(() => hashFromDocPath(at(lone))).not.toThrow();
    expect(() => hashFromFolderPath(lone)).not.toThrow();
    expect(() => hashFromDocPath(at(`folder/${lone}`))).not.toThrow();
    expect(hashFromDocPath(at(`My Notes/${lone}`))).toContain('My%20Notes/');
  });

  test('the anchor is sanitized on the same terms as the name', () => {
    expect(() => hashFromDocPath(at('doc.md'), 'head-\ud800')).not.toThrow();
    expect(() => hashFromFolderPath('folder', 'head-\ud800')).not.toThrow();
    expect(hashFromDocPath(at('doc.md'), 'a b\ud800')).toBe('#/doc.md#a%20b%EF%BF%BD');
  });

  test('a route metacharacter beside a lone surrogate is still escaped', () => {
    const hash = browserNormalizedHash(hashFromDocPath(at('#Heading\ud800')));
    expect(hash).not.toContain('/#');
    expect(docPathFromHash(hash)).toBe('#Heading\uFFFD');
  });

  test('the same names round-trip through the share-target encoder', () => {
    for (const path of ['# 2 - Tokens.md', '#Heading.mdx', 'A # B', 'What now?.md', '100% done']) {
      const hash = browserNormalizedHash(encodeShareTargetForHash({ kind: 'doc', path: at(path) }));
      expect(docPathFromHash(hash)).toBe(path);
    }
  });
});

describe('isSameHash', () => {
  test('matches the browser form of a spaced name, which the builder now emits verbatim', () => {
    expect(isSameHash('#/consolidated%20ux/', hashFromFolderPath('consolidated ux'))).toBe(true);
    expect(isSameHash('#/My%20Notes/Ideas', hashFromDocPath(at('My Notes/Ideas')))).toBe(true);
  });

  test('matches non-ASCII names, which the builder encodes the same way', () => {
    expect(isSameHash('#/notes/caf%C3%A9.md', hashFromDocPath(at('notes/café.md')))).toBe(true);
  });

  test('matches identical hashes needing no decode', () => {
    expect(isSameHash('#/docs/guide/', hashFromFolderPath('docs/guide'))).toBe(true);
  });

  test('still separates genuinely different targets', () => {
    expect(isSameHash('#/consolidated%20ux/', hashFromFolderPath('consolidated ui'))).toBe(false);
    expect(isSameHash('#/alpha/', hashFromFolderPath('beta'))).toBe(false);
  });

  test('commutes: either side may be the browser-encoded one', () => {
    expect(isSameHash(hashFromFolderPath('consolidated ux'), '#/consolidated%20ux/')).toBe(true);
  });

  test('matches a raw hash persisted by an older build against the encoded form', () => {
    expect(isSameHash('#/My Notes/Ideas', hashFromDocPath(at('My Notes/Ideas')))).toBe(true);
    expect(isSameHash('#/consolidated ux/', hashFromFolderPath('consolidated ux'))).toBe(true);
  });

  test('tells a "#" in a name apart from the anchor delimiter', () => {
    const anchorOnDocA = hashFromDocPath(at('a'), 'b');
    const docNamedAHashB = hashFromDocPath(at('a#b'));
    expect(anchorOnDocA).not.toBe(docNamedAHashB);
    expect(isSameHash(anchorOnDocA, docNamedAHashB)).toBe(false);
  });

  test('falls back to raw comparison on malformed escapes', () => {
    expect(isSameHash('#/100%zz', '#/100%zz')).toBe(true);
    expect(isSameHash('#/100%zz', '#/200%zz')).toBe(false);
  });
});

describe('pushHashWithoutNavigation', () => {
  function installWindow(hash: string) {
    const pushState = vi.fn();
    const replaceState = vi.fn();
    const previousWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: {
          hash,
          pathname: '/app',
          search: '?workspace=ok',
        },
        history: {
          pushState,
          replaceState,
          state: { preserved: 'value' },
        },
        dispatchEvent: () => true,
      },
    });
    return {
      pushState,
      replaceState,
      restore: () => {
        if (previousWindow === undefined) {
          Reflect.deleteProperty(globalThis, 'window');
          return;
        }
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          value: previousWindow,
        });
      },
    };
  }

  test('pushes a distinct hash while preserving the current path and query', () => {
    const { pushState, restore } = installWindow('#/old');
    try {
      pushHashWithoutNavigation('#/new', 'permanent');
    } finally {
      restore();
    }

    expect(pushState).toHaveBeenCalledOnce();
    expect(pushState).toHaveBeenCalledWith(
      expect.objectContaining({ preserved: 'value' }),
      '',
      '/app?workspace=ok#/new',
    );
    expect(isManagedHashHistoryState(pushState.mock.calls[0]?.[0])).toBe(true);
  });

  test('stores the disposition while preserving unrelated state', () => {
    const { pushState, restore } = installWindow('#/old');
    try {
      pushHashWithoutNavigation('#/preview', 'preview');
      const firstState = pushState.mock.calls[0]?.[0];
      Object.defineProperty(window.history, 'state', {
        configurable: true,
        value: firstState,
      });
      Object.defineProperty(window.location, 'hash', {
        configurable: true,
        value: '#/preview',
      });
      pushHashWithoutNavigation('#/permanent', 'permanent');
      const firstEntry = readManagedHashHistoryEntry(firstState);
      const secondEntry = readManagedHashHistoryEntry(pushState.mock.calls[1]?.[0]);
      expect(firstEntry?.disposition).toBe('preview');
      expect(secondEntry?.disposition).toBe('permanent');
      expect(pushState.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ preserved: 'value' }));
    } finally {
      restore();
    }
  });

  test('ignores incomplete managed metadata', () => {
    expect(readManagedHashHistoryEntry({ __okHashHistoryEntry: true })).toBeNull();
    expect(
      readManagedHashHistoryEntry({
        __okHashHistoryEntry: true,
        __okHashHistoryDisposition: 'other',
      }),
    ).toBeNull();
  });

  test('does not push when the hash is already current', () => {
    const { pushState, restore } = installWindow('#/current');
    try {
      pushHashWithoutNavigation('#/current', 'permanent');
    } finally {
      restore();
    }

    expect(pushState).not.toHaveBeenCalled();
  });

  test('marks the current entry while preserving existing history state', () => {
    const { replaceState, restore } = installWindow('#/current');
    try {
      markCurrentHashHistoryEntry();
    } finally {
      restore();
    }

    expect(replaceState).toHaveBeenCalledOnce();
    expect(replaceState).toHaveBeenCalledWith(expect.objectContaining({ preserved: 'value' }), '');
    expect(isManagedHashHistoryState(replaceState.mock.calls[0]?.[0])).toBe(true);
  });

  test('does not mark an entry that is already managed', () => {
    const { replaceState, restore } = installWindow('#/current');
    try {
      markCurrentHashHistoryEntry();
      const managedState = replaceState.mock.calls[0]?.[0];
      Object.defineProperty(window.history, 'state', {
        configurable: true,
        value: managedState,
      });
      replaceState.mockClear();

      markCurrentHashHistoryEntry();
    } finally {
      restore();
    }

    expect(replaceState).not.toHaveBeenCalled();
  });

  test('clears the current hash while preserving managed history state', () => {
    const { replaceState, restore } = installWindow('#/current');
    try {
      clearHashWithoutNavigation();
    } finally {
      restore();
    }

    expect(replaceState).toHaveBeenCalledWith(
      expect.objectContaining({ preserved: 'value' }),
      '',
      '/app?workspace=ok',
    );
    expect(isManagedHashHistoryState(replaceState.mock.calls[0]?.[0])).toBe(true);
  });
});

describe('encodeShareTargetForHash', () => {
  test('doc target → the address of its file path', () => {
    expect(encodeShareTargetForHash({ kind: 'doc', path: at('intro.md') })).toBe('#/intro.md');
  });

  test('doc target keeps folders as path segments, like every other page link', () => {
    expect(encodeShareTargetForHash({ kind: 'doc', path: at('notes/meeting.mdx') })).toBe(
      '#/notes/meeting.mdx',
    );
  });

  test('folder target → trailing-slash folder hash', () => {
    expect(encodeShareTargetForHash({ kind: 'folder', folderPath: 'docs/sub' })).toBe(
      '#/docs/sub/',
    );
  });

  test('content-root folder target (empty path) → root hash #/', () => {
    expect(encodeShareTargetForHash({ kind: 'folder', folderPath: '' })).toBe('#/');
  });
});

describe('isContentRootHash', () => {
  test('true for the bare root sentinel #/', () => {
    expect(isContentRootHash('#/')).toBe(true);
  });

  test('true for #/ with a trailing query', () => {
    expect(isContentRootHash('#/?anchor=x')).toBe(true);
  });

  test('false for an empty hash (clear, not root)', () => {
    expect(isContentRootHash('')).toBe(false);
  });

  test('false for a folder hash with a path segment', () => {
    expect(isContentRootHash('#/docs/sub/')).toBe(false);
  });

  test('false for a doc hash', () => {
    expect(isContentRootHash('#/intro.md')).toBe(false);
  });

  test('round-trips with hashFromFolderpath of the root', () => {
    expect(isContentRootHash(hashFromFolderPath(''))).toBe(true);
  });
});

describe('asset hash helpers', () => {
  test('round-trips nested asset paths', () => {
    const hash = hashFromAssetPath('docs/My Photo.png');
    expect(hash).toBe('#/__asset__/docs/My%20Photo.png');
    expect(assetPathFromHash(hash)).toBe('docs/My Photo.png');
  });

  test('asset hashes do not parse as doc hashes', () => {
    expect(docPathFromHash(hashFromAssetPath('docs/photo.png'))).toBeNull();
  });
});

describe('skill doc names round-trip as documents', () => {
  test('skill doc name round-trips through the hash', () => {
    const docName = skillLiveDocName('global', 'run-tests');
    expect(docName).toBe('__skill__/global/run-tests');
    expect(hashFromListedDoc(UNLISTED_DOCUMENT_INDEX, docName)).toBe(
      '#/__skill__/global/run-tests',
    );
    expect(docNameFromHash('#/__skill__/global/run-tests', UNLISTED_DOCUMENT_INDEX)).toBe(docName);
    expect(docPathFromHash('#/__skill__/global/run-tests')).toBeNull();
  });

  test('a legacy `__template__/…` hash still decodes (input to the navigation redirect)', () => {
    expect(docNameFromHash('#/__template__/My%20Notes/plan', UNLISTED_DOCUMENT_INDEX)).toBe(
      '__template__/My Notes/plan',
    );
  });
});

describe('skill-file hash', () => {
  test('round-trips scope / name / nested path', () => {
    const target = {
      scope: 'global',
      name: 'trip-log',
      path: 'references/guide.md',
    } satisfies SkillFileHashTarget;
    const hash = hashFromSkillFile(target);
    expect(hash).toBe('#/__skill-file__/global/trip-log/references/guide.md');
    expect(skillFileFromHash(hash)).toEqual(target);
  });

  test('round-trips a script path', () => {
    const target = {
      scope: 'project',
      name: 'my-skill',
      path: 'scripts/run.sh',
    } satisfies SkillFileHashTarget;
    expect(skillFileFromHash(hashFromSkillFile(target))).toEqual(target);
  });

  test('round-trips the host that separates two same-named skills', () => {
    const target = {
      scope: 'project',
      name: 'review',
      path: 'references/guide.md',
      host: 'codex',
    } satisfies SkillFileHashTarget;
    const hash = hashFromSkillFile(target);
    expect(skillFileFromHash(hash)).toEqual(target);
    expect(hash).not.toBe(hashFromSkillFile({ ...target, host: 'claude' }));
  });

  test('a hash written before hosts existed still parses (by-name default)', () => {
    expect(skillFileFromHash('#/__skill-file__/global/trip-log/references/guide.md')).toEqual({
      scope: 'global',
      name: 'trip-log',
      path: 'references/guide.md',
    });
  });

  test('a skill-file hash is not read as a docName or asset path', () => {
    const hash = hashFromSkillFile({ scope: 'global', name: 'x', path: 'scripts/run.sh' });
    expect(docNameFromHash(hash, listing)).toBeNull();
    expect(docPathFromHash(hash)).toBeNull();
    expect(assetPathFromHash(hash)).toBeNull();
  });

  test('returns null for a non-skill-file hash', () => {
    expect(skillFileFromHash('#/some/doc')).toBeNull();
    expect(skillFileFromHash('#/__asset__/images/x.png')).toBeNull();
    expect(skillFileFromHash('#/__skill-file__/global/trip-log')).toBeNull();
  });

  test('rejects an unknown scope segment (hash is untrusted/editable)', () => {
    expect(skillFileFromHash('#/__skill-file__/bogus/trip-log/references/x.md')).toBeNull();
    expect(skillFileFromHash('#/__skill-file__/personal/trip-log/references/x.md')).toBeNull();
  });
});

describe('skill-preview hash', () => {
  test('preserves a file selection only for the same preview identity', () => {
    const alpha = {
      flavor: 'explore',
      source: 'owner/a',
      name: 'alpha',
      subtitle: 'owner/a',
      path: 'references/details.md',
    } satisfies SkillPreviewHashTarget;
    const beta = {
      flavor: 'explore',
      source: 'owner/b',
      name: 'beta',
      subtitle: 'owner/b',
    } satisfies SkillPreviewHashTarget;

    expect(selectedPathForSkillPreview(hashFromSkillPreview(alpha), alpha)).toBe(
      'references/details.md',
    );
    expect(selectedPathForSkillPreview(hashFromSkillPreview(alpha), beta)).toBeUndefined();
  });

  test('round-trips explore + detected targets, defaulting an absent level', () => {
    const cases: SkillPreviewHashTarget[] = [
      { flavor: 'explore', source: 'owner/repo', name: 'ai-sdk', subtitle: 'owner/repo' },
      {
        flavor: 'detected',
        source: '/Users/me/.openknowledge/skills/1on1',
        name: '1on1',
        subtitle: 'claude',
      },
    ];
    for (const target of cases) {
      expect(skillPreviewFromHash(hashFromSkillPreview(target))).toEqual({
        ...target,
        level: 'project',
      });
    }
    const global = {
      flavor: 'explore',
      source: 'owner/repo',
      name: 'ai-sdk',
      subtitle: 'owner/repo',
      level: 'global',
    } satisfies SkillPreviewHashTarget;
    expect(skillPreviewFromHash(hashFromSkillPreview(global))).toEqual(global);
  });

  test('a level-less and a project-level target share ONE identity', () => {
    const withoutLevel = {
      flavor: 'explore',
      source: 'open.feishu.cn',
      name: 'lark-doc',
      subtitle: 'open.feishu.cn',
    } satisfies SkillPreviewHashTarget;
    const withLevel = { ...withoutLevel, level: 'project' } satisfies SkillPreviewHashTarget;
    expect(encodeSkillPreviewSegments(withoutLevel)).toBe(encodeSkillPreviewSegments(withLevel));
  });

  test('round-trips a selected-file path (with and without a level)', () => {
    const cases: SkillPreviewHashTarget[] = [
      {
        flavor: 'detected',
        source: '/x/1on1',
        name: '1on1',
        subtitle: 'claude',
        path: 'references/notes.md',
      },
      {
        flavor: 'detected',
        source: '/x/1on1',
        name: '1on1',
        subtitle: 'claude',
        level: 'global',
        path: 'references/sub/deep.md',
      },
      { flavor: 'explore', source: 'o/r', name: 'x', subtitle: 'o/r', path: 'scripts/run.sh' },
    ];
    for (const target of cases) {
      expect(skillPreviewFromHash(hashFromSkillPreview(target))).toEqual({
        level: 'project',
        ...target,
      });
    }
  });

  test('path is NOT part of the tab-identity encoding (one tab, body switches)', () => {
    const base: SkillPreviewHashTarget = {
      flavor: 'detected',
      source: '/x/1on1',
      name: '1on1',
      subtitle: 'claude',
      level: 'global',
    };
    expect(encodeSkillPreviewSegments({ ...base, path: 'references/notes.md' })).toBe(
      encodeSkillPreviewSegments(base),
    );
  });

  test('rejects an unknown flavor', () => {
    expect(skillPreviewFromHash('#/__skill-preview__/bogus/owner%2Frepo/x/y')).toBeNull();
  });

  test('docNameFromHash ignores the skill-preview route', () => {
    const hash = hashFromSkillPreview({
      flavor: 'explore',
      source: 'o/r',
      name: 'x',
      subtitle: 'o/r',
    });
    expect(docNameFromHash(hash, listing)).toBeNull();
    expect(docPathFromHash(hash)).toBeNull();
  });
});

describe('filePathToDocName', () => {
  test('strips a markdown extension', () => {
    expect(filePathToDocName('notes.md')).toBe('notes');
    expect(filePathToDocName('guide.mdx')).toBe('guide');
    expect(filePathToDocName('docs/nested/intro.md')).toBe('docs/nested/intro');
  });

  test('strips an uppercase extension and leaves the stem case alone', () => {
    expect(filePathToDocName('NOTES.MD')).toBe('NOTES');
    expect(filePathToDocName('docs/Guide.MDX')).toBe('docs/Guide');
    expect(filePathToDocName('ReadMe.Md')).toBe('ReadMe');
  });

  test('leaves a path it does not own unchanged', () => {
    expect(filePathToDocName('diagram.png')).toBe('diagram.png');
    expect(filePathToDocName('notes.markdown')).toBe('notes.markdown');
    expect(filePathToDocName('mdx')).toBe('mdx');
    expect(filePathToDocName('')).toBe('');
  });
});

describe('thread links', () => {
  test('a thread link names only the thread, under the content root', () => {
    expect(hashFromThreadId('3f0c2a54-9d1e-4c6b-8a77-2f5d1e0b9c41')).toBe(
      '#/?thread=3f0c2a54-9d1e-4c6b-8a77-2f5d1e0b9c41',
    );
  });

  test.each([
    'plain-id',
    'with space',
    'a#b',
    'a?b',
    'a&thread=b',
    'a=b',
    'a+b',
    '100%',
    'folder/thread',
    'émoji-🧵',
  ])('thread id %j round-trips through the browser', (threadId) => {
    expect(threadIdFromHash(browserNormalizedHash(hashFromThreadId(threadId)))).toBe(threadId);
  });

  test('a thread link with a document path still names the thread', () => {
    expect(threadIdFromHash('#/notes/Roadmap?thread=t-1')).toBe('t-1');
    expect(threadIdFromHash('#/?branch=main&thread=t-1')).toBe('t-1');
  });

  test.each([
    '',
    '#/',
    '#/notes/Roadmap',
    '#/?branch=main',
    '#/?thread=',
    '#/notes/Roadmap#section?thread=t-1',
    '#/__asset__/image.png?thread=t-1',
    '#thread=t-1',
  ])('%j is not a thread link', (hash) => {
    expect(threadIdFromHash(hash)).toBeNull();
  });

  test('a thread link opens no document by its own path', () => {
    expect(docNameFromHash(hashFromThreadId('t-1'), listing)).toBeNull();
    expect(docPathFromHash(hashFromThreadId('t-1'))).toBeNull();
  });
});
