import { classifyMarkdownHref } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveKnownFolderPaths } from '../components/navigation-targets';
import { anchorFromHash } from '../lib/doc-hash';
import { documentIndexOf } from './document-index';
import {
  activateAssetLink,
  buildCurrentRelativeMarkdownHref,
  classifyCurrentMarkdownHref,
  currentLinkSourcePath,
  handleChipLinkClick,
  navigateToMarkdownTarget,
  openAssetLinkInNewTab,
  openLinkInNewTab,
  toInternalHashHref,
  toMarkdownTargetHashHref,
} from './internal-link-helpers';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from './page-list-cache';

const originalWindow = globalThis.window;

function listDocuments(documentPaths: readonly string[]): void {
  const paths = new Set(documentPaths.map(storedDocumentPath));
  const pages = createTargetNamespace('document', paths);
  setPageListCache({
    pages,
    folderPaths: deriveKnownFolderPaths(pages),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    documentIndex: documentIndexOf(paths, true),
  });
}

describe('handleChipLinkClick', () => {
  function makeEvent(
    overrides: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }> = {},
  ) {
    return {
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      detail: 1,
      preventDefault: vi.fn(() => {}),
      ...overrides,
    };
  }

  it('bare click: navigates same-tab, suppresses native nav, closes the panel', () => {
    const event = makeEvent();
    const onNavigate = vi.fn((_newTab: boolean, _repeat: boolean) => true);
    const onClose = vi.fn(() => {});

    handleChipLinkClick(event, onNavigate, onClose);

    expect(onNavigate).toHaveBeenCalledWith(false, false, false);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Shift click: navigates same-tab and asks for a new window for an outside address', () => {
    const onNavigate = vi.fn((_newTab: boolean, _repeat: boolean, _newWindow: boolean) => true);

    handleChipLinkClick(makeEvent({ shiftKey: true }), onNavigate, () => {});

    expect(onNavigate).toHaveBeenCalledWith(false, false, true);
  });

  it('Cmd/Ctrl click: navigates new-tab, suppresses native nav, leaves panel open', () => {
    for (const mod of [{ metaKey: true }, { ctrlKey: true }] as const) {
      const event = makeEvent(mod);
      const onNavigate = vi.fn((_newTab: boolean, _repeat: boolean) => true);
      const onClose = vi.fn(() => {});

      handleChipLinkClick(event, onNavigate, onClose);

      expect(onNavigate).toHaveBeenCalledWith(true, false, true);
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
    }
  });

  it('handler declines (non-navigable / unsafe scheme): native <a href> proceeds, panel stays open', () => {
    const event = makeEvent();
    const onNavigate = vi.fn((_newTab: boolean, _repeat: boolean) => false);
    const onClose = vi.fn(() => {});

    handleChipLinkClick(event, onNavigate, onClose);

    expect(onNavigate).toHaveBeenCalledWith(false, false, false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('activateAssetLink', () => {
  const params = {
    url: './report.html',
    brainRelPath: 'docs/report.html',
    ext: 'html',
    title: 'report.html',
  };

  it('bare click navigates to the asset preview and does NOT OS-delegate', () => {
    const navigate = vi.fn((_assetPath: string) => {});
    const dispatch = vi.fn(async () => {});

    activateAssetLink({ ...params, newTab: false }, { navigate, dispatch });

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('docs/report.html');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('Cmd/Ctrl/middle-click OS-delegates (forceOsDelegation) and does NOT navigate', () => {
    const navigate = vi.fn((_assetPath: string) => {});
    const dispatch = vi.fn(async () => {});

    activateAssetLink({ ...params, newTab: true }, { navigate, dispatch });

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({
      url: './docs/report.html',
      brainRelPath: 'docs/report.html',
      ext: 'html',
      title: 'report.html',
      forceOsDelegation: true,
    });
    expect(navigate).not.toHaveBeenCalled();
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: originalWindow,
      writable: true,
    });
  });

  it('bare click with no injected deps assigns the canonical asset hash via the default navigate', () => {
    const location = { hash: '' };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location },
      writable: true,
    });

    activateAssetLink({ ...params, newTab: false });

    expect(location.hash).toBe('#/__asset__/docs/report.html');
  });

  it.each([
    ['a code file the server never streams raw', 'docs/script.py', 'py'],
    ['an extensionless file', 'docs/Makefile', ''],
  ])(
    'Cmd/Ctrl/middle-click on %s hands the dispatcher the in-app asset route as its browser URL',
    (_label, brainRelPath, ext) => {
      const navigate = vi.fn((_assetPath: string) => {});
      const dispatch = vi.fn(async () => {});
      const title = brainRelPath.split('/').pop() ?? brainRelPath;

      activateAssetLink(
        { url: brainRelPath, brainRelPath, ext, title, newTab: true },
        { navigate, dispatch },
      );

      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledWith({
        url: `#/__asset__/${brainRelPath}`,
        brainRelPath,
        ext,
        title,
        forceOsDelegation: true,
      });
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it('Cmd/Ctrl/middle-click on an Excalidraw board opens the board in a new app tab, not the OS', () => {
    const open = vi.fn(() => null);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { open },
      writable: true,
    });
    const navigate = vi.fn((_assetPath: string) => {});
    const dispatch = vi.fn(async () => {});

    activateAssetLink(
      {
        url: './board.excalidraw',
        brainRelPath: 'docs/board.excalidraw',
        ext: 'excalidraw',
        title: 'board.excalidraw',
        newTab: true,
      },
      { navigate, dispatch },
    );

    expect(open).toHaveBeenCalledWith('#/docs/board.excalidraw', '_blank', 'noopener,noreferrer');
    expect(dispatch).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('Cmd/Ctrl-click on an Excalidraw board in a cloud brain opens its stored file in a new tab, not a board document', () => {
    const open = vi.fn(() => null);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { pathname: '/projects/12345678-1234-4234-8234-123456789012', hash: '' },
        open,
      },
      writable: true,
    });
    const navigate = vi.fn((_assetPath: string) => {});

    activateAssetLink(
      {
        url: 'docs/board.excalidraw',
        brainRelPath: 'docs/board.excalidraw',
        ext: 'excalidraw',
        title: 'board.excalidraw',
        newTab: true,
      },
      { navigate },
    );

    expect(open).toHaveBeenCalledWith(
      '#/__asset__/docs/board.excalidraw',
      '_blank',
      'noopener,noreferrer',
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it('Cmd/Ctrl-click in a cloud brain opens the asset preview in a new tab, not the relative href', () => {
    const open = vi.fn(() => null);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { pathname: '/projects/12345678-1234-4234-8234-123456789012', hash: '' },
        open,
      },
      writable: true,
    });
    const navigate = vi.fn((_assetPath: string) => {});

    activateAssetLink(
      {
        url: 'docs/archive.zip',
        brainRelPath: 'docs/archive.zip',
        ext: 'zip',
        title: 'archive.zip',
        newTab: true,
      },
      { navigate },
    );

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(
      '#/__asset__/docs/archive.zip',
      '_blank',
      'noopener,noreferrer',
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it('Cmd/Ctrl-click in a local brain still opens the raw file href', () => {
    const open = vi.fn(() => null);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { pathname: '/', hash: '' }, open },
      writable: true,
    });

    activateAssetLink({
      url: './media/photo.png',
      brainRelPath: 'media/photo.png',
      ext: 'png',
      title: 'photo.png',
      newTab: true,
    });

    expect(open).toHaveBeenCalledWith('./media/photo.png', '_blank', 'noopener,noreferrer');
  });

  it('Cmd/Ctrl-click on a relative link in a nested note opens the file beside the note, not a same-named root file', () => {
    const open = vi.fn(() => null);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { pathname: '/', hash: '' }, open },
      writable: true,
    });

    activateAssetLink({
      url: 'report.pdf',
      brainRelPath: 'notes/report.pdf',
      ext: 'pdf',
      title: 'report.pdf',
      newTab: true,
    });

    expect(open).toHaveBeenCalledWith('./notes/report.pdf', '_blank', 'noopener,noreferrer');
  });

  it.each([
    [
      'a query and fragment from the link',
      'report.html?view=summary#results',
      'notes/report.html',
      './notes/report.html?view=summary#results',
    ],
    [
      'a name with characters the local host serves as written',
      'R+D,v2;@=$.pdf',
      'notes/R+D,v2;@=$.pdf',
      './notes/R+D,v2;@=$.pdf',
    ],
    [
      'a name with spaces and percent signs',
      'Q3%20plan%2050%25.pdf',
      'notes/Q3 plan 50%.pdf',
      './notes/Q3%20plan%2050%25.pdf',
    ],
    [
      'a name with # through the asset route, keeping the fragment',
      'c%23-notes.pdf#page=2',
      'notes/c#-notes.pdf',
      '/v1/brains/local/assets/download?path=notes%2Fc%23-notes.pdf#page=2',
    ],
  ])('Cmd/Ctrl-click keeps %s', (_label, url, brainRelPath, opens) => {
    const open = vi.fn(() => null);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { pathname: '/', hash: '' }, open },
      writable: true,
    });

    activateAssetLink({
      url,
      brainRelPath,
      ext: brainRelPath.split('.').pop() ?? '',
      title: 'file',
      newTab: true,
    });

    expect(open).toHaveBeenCalledWith(opens, '_blank', 'noopener,noreferrer');
  });

  it('Open in new tab with a served asset URL keeps that URL', () => {
    const open = vi.fn(() => null);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { pathname: '/', hash: '' }, open },
      writable: true,
    });

    openAssetLinkInNewTab({
      url: '/v1/brains/local/assets/download?path=favicon.svg',
      brainRelPath: 'favicon.svg',
      ext: 'svg',
      title: 'favicon.svg',
    });

    expect(open).toHaveBeenCalledWith(
      '/v1/brains/local/assets/download?path=favicon.svg',
      '_blank',
      'noopener,noreferrer',
    );
  });

  it('Cmd/Ctrl-click keeps the page the link points into', () => {
    const open = vi.fn(() => null);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { pathname: '/', hash: '' }, open },
      writable: true,
    });

    activateAssetLink({
      url: 'report.pdf#page=3',
      brainRelPath: 'notes/report.pdf',
      ext: 'pdf',
      title: 'report.pdf',
      newTab: true,
    });

    expect(open).toHaveBeenCalledWith('./notes/report.pdf#page=3', '_blank', 'noopener,noreferrer');
  });
});

describe('navigateToMarkdownTarget — external routing', () => {
  afterEach(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: originalWindow,
      writable: true,
    });
  });

  function stubWindow(overrides: { okDesktop?: unknown; open?: unknown }): void {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { hash: '' }, open: overrides.open, okDesktop: overrides.okDesktop },
      writable: true,
    });
  }

  it('desktop (bridge present): routes through okDesktop.shell.openExternal, NOT window.open', () => {
    const openExternal = vi.fn(async (_url: string) => {});
    const openWindow = vi.fn(() => null);
    stubWindow({ okDesktop: { shell: { openExternal } }, open: openWindow });

    navigateToMarkdownTarget({ kind: 'external', url: 'https://example.com/watch' });

    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith('https://example.com/watch');
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('web (no bridge): falls back to window.open with the new-tab + noopener features', () => {
    const openWindow = vi.fn(() => null);
    stubWindow({ okDesktop: undefined, open: openWindow });

    navigateToMarkdownTarget({ kind: 'external', url: 'https://example.com/web' });

    expect(openWindow).toHaveBeenCalledTimes(1);
    expect(openWindow).toHaveBeenCalledWith(
      'https://example.com/web',
      '_blank',
      'noopener,noreferrer',
    );
  });

  it('unsafe scheme is refused: neither the bridge nor window.open fires', () => {
    const openExternal = vi.fn(async (_url: string) => {});
    const openWindow = vi.fn(() => null);
    stubWindow({ okDesktop: { shell: { openExternal } }, open: openWindow });

    navigateToMarkdownTarget({ kind: 'external', url: 'javascript:alert(1)' });

    expect(openExternal).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });
});

describe("openLinkInNewTab: the link popover's open-in-new-tab", () => {
  afterEach(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: originalWindow,
      writable: true,
    });
  });

  function stubWindow(overrides: { okDesktop?: unknown; open?: unknown }): void {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { hash: '' }, open: overrides.open, okDesktop: overrides.okDesktop },
      writable: true,
    });
  }

  it.each(['mailto:team@example.com', 'https://example.com/guide'])(
    'desktop: %s goes through the bridge, which opens an in-app page in a window of its own, and opens no browser window itself',
    (url) => {
      const openExternal = vi.fn(async (_url: string) => {});
      const openWindow = vi.fn(() => null);
      stubWindow({ okDesktop: { shell: { openExternal } }, open: openWindow });

      openLinkInNewTab(url);

      expect(openExternal).toHaveBeenCalledWith(url, { newWindow: true });
      expect(openWindow).not.toHaveBeenCalled();
    },
  );

  it("desktop: a link to one of the app's own routes opens it in a new tab", () => {
    const openExternal = vi.fn(async (_url: string) => {});
    const openWindow = vi.fn(() => null);
    stubWindow({ okDesktop: { shell: { openExternal } }, open: openWindow });

    openLinkInNewTab('#/notes/intro');

    expect(openWindow).toHaveBeenCalledWith('#/notes/intro', '_blank', 'noopener,noreferrer');
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('web (no bridge): a mail link opens in a new tab', () => {
    const openWindow = vi.fn(() => null);
    stubWindow({ okDesktop: undefined, open: openWindow });

    openLinkInNewTab('mailto:team@example.com');

    expect(openWindow).toHaveBeenCalledWith(
      'mailto:team@example.com',
      '_blank',
      'noopener,noreferrer',
    );
  });
});

describe('toInternalHashHref', () => {
  afterEach(() => {
    __resetPageListCacheForTests();
  });

  it('builds standard fragment anchors for document sections', () => {
    listDocuments(['docs/guide.mdx']);
    expect(toInternalHashHref({ documentPath: 'docs/guide.mdx', anchor: 'install' })).toBe(
      '#/docs/guide.mdx#install',
    );
  });

  it('encodes section anchors', () => {
    listDocuments(['docs/guide.mdx']);
    expect(toInternalHashHref({ documentPath: 'docs/guide.mdx', anchor: 'hello world' })).toBe(
      '#/docs/guide.mdx#hello%20world',
    );
  });

  it('omits the fragment for null anchors', () => {
    listDocuments(['docs/guide.mdx']);
    expect(toInternalHashHref({ documentPath: 'docs/guide.mdx', anchor: null })).toBe(
      '#/docs/guide.mdx',
    );
  });

  it('links extensionless link text to the listed page it names', () => {
    listDocuments(['docs/guide.mdx']);
    expect(toInternalHashHref({ documentPath: 'docs/guide', anchor: null })).toBe(
      '#/docs/guide.mdx',
    );
  });

  it('links a page whose path ends in .md.md to that file', () => {
    listDocuments(['beta.md.md']);
    expect(toInternalHashHref({ documentPath: 'beta.md.md', anchor: null })).toBe('#/beta.md.md');
  });

  it('links a folder at its folder address', () => {
    listDocuments(['guides/setup.md']);
    expect(toInternalHashHref({ documentPath: 'guides', anchor: null })).toBe('#/guides/');
  });

  it('links a page that does not exist yet to the .md file creating it would make', () => {
    listDocuments(['docs/guide.mdx']);
    expect(toInternalHashHref({ documentPath: 'docs/Brand New', anchor: null })).toBe(
      '#/docs/Brand%20New.md',
    );
  });
});

describe('the page a link is written on', () => {
  afterEach(() => {
    __resetPageListCacheForTests();
  });

  it('is the document path listed at the address', () => {
    listDocuments(['notes/index.md', 'beta.md.md']);
    expect(currentLinkSourcePath('#/notes/index.md')).toBe('notes/index.md');
    expect(currentLinkSourcePath('#/beta.md.md')).toBe('beta.md.md');
    expect(currentLinkSourcePath('#/notes/index')).toBe('');
    expect(currentLinkSourcePath('#/__skill__/global/demo')).toBe('__skill__/global/demo');
  });
});

describe('links written on a page that is not a document', () => {
  it('resolves a relative link beside the open attachment', () => {
    expect(classifyCurrentMarkdownHref('./b.md', '#/__asset__/img/x.png')).toEqual({
      kind: 'doc',
      documentPath: 'img/b.md',
      anchor: null,
    });
    expect(buildCurrentRelativeMarkdownHref('img/b.md', null, '#/__asset__/img/x.png')).toBe(
      './b.md',
    );
  });

  it('resolves a relative link against the open skill file, as the skill file viewer does', () => {
    expect(
      classifyCurrentMarkdownHref('./b.mdx', '#/__skill-file__/global/trip-log/references/a.md'),
    ).toEqual({
      kind: 'doc',
      documentPath: '__skill__/global/trip-log/references/b.mdx',
      anchor: null,
    });
  });

  it('resolves a relative link beside the skill open in the Studio view, as at its file address', () => {
    const studio = '#/__skills__/.claude/skills/x/SKILL.md';
    expect(
      buildCurrentRelativeMarkdownHref('.claude/skills/x/references/a.mdx', null, studio),
    ).toBe('./references/a.mdx');
    expect(classifyCurrentMarkdownHref('./references/a.md', studio)).toEqual({
      kind: 'doc',
      documentPath: '.claude/skills/x/references/a.md',
      anchor: null,
    });
  });

  it('a malformed address no longer throws and resolves from the brain root', () => {
    expect(currentLinkSourcePath('#/a%ZZ/page')).toBe('');
    expect(classifyCurrentMarkdownHref('./b.md', '#/a%ZZ/page')).toEqual({
      kind: 'doc',
      documentPath: 'b.md',
      anchor: null,
    });
    expect(buildCurrentRelativeMarkdownHref('notes/b.md', null, '#/notes/%E0%A4%A')).toBe(
      './notes/b.md',
    );
  });
});

describe('section links written in markdown', () => {
  afterEach(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: originalWindow,
      writable: true,
    });
  });

  function stubLocation(hash: string) {
    const location = { hash, pathname: '/', search: '' };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location },
      writable: true,
    });
    return location;
  }

  it('a markdown link spelled differently from its page lands on the page exact address', () => {
    listDocuments(['notes/Roadmap.md']);
    try {
      const target = classifyMarkdownHref('roadmap.md#launch%20steps', 'notes/today.md');
      expect(target?.kind).toBe('doc');
      if (target?.kind !== 'doc') return;
      expect(toMarkdownTargetHashHref(target)).toBe('#/notes/Roadmap.md#launch%20steps');
    } finally {
      __resetPageListCacheForTests();
    }
  });

  it('an already-encoded anchor is decoded once, so it names the heading text', () => {
    const target = classifyMarkdownHref('p.mdx#my%20heading', 'q.md');
    expect(target?.kind).toBe('doc');
    if (target?.kind !== 'doc') return;
    listDocuments(['p.mdx']);
    try {
      const href = toMarkdownTargetHashHref(target);
      expect(href).toBe('#/p.mdx#my%20heading');
      expect(anchorFromHash(href)).toBe('my heading');
    } finally {
      __resetPageListCacheForTests();
    }
  });

  it('navigating a markdown section link lands on the decoded anchor', () => {
    const location = stubLocation('#/q.md');
    listDocuments(['p.mdx', 'q.md']);
    try {
      navigateToMarkdownTarget({ kind: 'doc', documentPath: 'p.mdx', anchor: 'my%20heading' });
      expect(location.hash).toBe('#/p.mdx#my%20heading');
    } finally {
      __resetPageListCacheForTests();
    }
  });

  it('an in-page anchor on a document stays on that document', () => {
    const location = stubLocation('#/docs/guide.md');
    navigateToMarkdownTarget({ kind: 'anchor', anchor: 'my%20heading' }, '#/docs/guide.md');
    expect(location.hash).toBe('#/docs/guide.md#my%20heading');
  });

  it('an in-page anchor in the Studio view of a skill stays in that view', () => {
    const studio = '#/__skills__/.claude/skills/triage/SKILL.md';
    const location = stubLocation(studio);
    navigateToMarkdownTarget({ kind: 'anchor', anchor: 'my%20heading' }, studio);
    expect(location.hash).toBe(`${studio}#my%20heading`);
  });

  it('an in-page anchor on an attachment page does not open a page named after the attachment', () => {
    const location = stubLocation('#/__asset__/img/x.png');
    navigateToMarkdownTarget({ kind: 'anchor', anchor: 'top' }, '#/__asset__/img/x.png');
    expect(location.hash).toBe('#/__asset__/img/x.png');
  });

  it('a wiki-style anchor is literal text and is not decoded again', () => {
    listDocuments(['p.md']);
    try {
      expect(toInternalHashHref({ documentPath: 'p', anchor: '100%25 done' })).toBe(
        '#/p.md#100%2525%20done',
      );
    } finally {
      __resetPageListCacheForTests();
    }
  });
});

describe('buildCurrentRelativeMarkdownHref — popover field round-trip', () => {
  it('emits an href that leads straight back to the picked page', () => {
    listDocuments(['notes/index.md', 'notes/Agent Memory.mdx']);
    try {
      const href = buildCurrentRelativeMarkdownHref(
        'notes/Agent Memory.mdx',
        null,
        '#/notes/index.md',
      );
      expect(href).toBe('./Agent%20Memory.mdx');
      const classified = classifyMarkdownHref(href, 'notes/index.md');
      expect(classified?.kind).toBe('doc');
      if (classified?.kind !== 'doc') return;
      expect(toMarkdownTargetHashHref(classified)).toBe('#/notes/Agent%20Memory.mdx');
    } finally {
      __resetPageListCacheForTests();
    }
  });

  it('shows the decoded name on the friendly display surface', () => {
    const classified = classifyMarkdownHref('./Agent%20Memory.md', 'notes/index.md');
    expect(classified?.kind === 'doc' && classified.documentPath).toBe('notes/Agent Memory.md');
  });
});
