import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import {
  DESKTOP_CLOUD_PATH_DOWNLOAD,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { attachToastHost } from '@/lib/toast';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { deriveKnownFolderPaths } from './navigation-targets';
import { PropertyInlineLinks } from './PropertyInlineLinks';

const ROADMAP_INDEX = documentIndexOf(new Set([storedDocumentPath('notes/Roadmap.md')]), true);

afterEach(() => {
  cleanup();
  __resetPageListCacheForTests();
});

describe('PropertyInlineLinks — canonical addresses', () => {
  test('a wikilink spelled differently from its page links to the page exact address', () => {
    const pages = new Set(['notes/Roadmap.md']);
    setPageListCache({
      pages,
      folderPaths: deriveKnownFolderPaths(pages),
      pagesBySlug: new Map([['notes-roadmap', 'notes/Roadmap.md']]),
      pagesByBasename: new Map([['roadmap', 'notes/Roadmap.md']]),
      documentIndex: ROADMAP_INDEX,
    });
    render(<PropertyInlineLinks text="[[roadmap#Launch]]" />);
    const a = screen.getByTestId('property-inline-wikilink');
    expect(a.getAttribute('href')).toBe('#/notes/Roadmap.md#Launch');
  });

  test('a wikilink rendered before the page list arrives gets no address until the list names its page', () => {
    render(<PropertyInlineLinks text="[[roadmap#Launch]]" />);
    const a = screen.getByTestId('property-inline-wikilink');
    expect(a.getAttribute('href')).toBe(null);
    const pages = new Set(['notes/Roadmap.md']);
    act(() =>
      setPageListCache({
        pages,
        folderPaths: deriveKnownFolderPaths(pages),
        pagesBySlug: new Map([['notes-roadmap', 'notes/Roadmap.md']]),
        pagesByBasename: new Map([['roadmap', 'notes/Roadmap.md']]),
        documentIndex: ROADMAP_INDEX,
      }),
    );
    expect(a.getAttribute('href')).toBe('#/notes/Roadmap.md#Launch');
  });
});

describe('PropertyInlineLinks — wikilink rendering', () => {
  beforeEach(() => {
    publishListedDocuments([]);
  });

  test('wikilink target lands on the SPA hash route', () => {
    render(<PropertyInlineLinks text="[[some/page]] — note" />);
    const a = screen.getByTestId('property-inline-wikilink') as HTMLAnchorElement;
    expect(a.getAttribute('href')).toBe('#/some/page.md');
    expect(a.getAttribute('data-target')).toBe('some/page');
    expect(screen.getByTestId('property-inline-links').textContent).toBe('some/page — note');
  });

  test('wikilink with anchor encodes the anchor onto the hash', () => {
    render(<PropertyInlineLinks text="[[page#heading]]" />);
    const a = screen.getByTestId('property-inline-wikilink') as HTMLAnchorElement;
    expect(a.getAttribute('href')).toBe('#/page.md#heading');
  });

  test('wikilink with alias displays the alias as the visible label', () => {
    render(<PropertyInlineLinks text="[[some/page|Custom Label]]" />);
    const a = screen.getByTestId('property-inline-wikilink');
    expect(a.textContent).toBe('Custom Label');
    expect(a.getAttribute('data-target')).toBe('some/page');
  });

  test('wikilink path with `/` segments encodes each segment individually', () => {
    render(<PropertyInlineLinks text="[[a b/c d]]" />);
    const a = screen.getByTestId('property-inline-wikilink') as HTMLAnchorElement;
    expect(a.getAttribute('href')).toBe('#/a%20b/c%20d.md');
  });
});

describe('PropertyInlineLinks — markdown links and autolinks', () => {
  test('markdown link renders text as the visible label', () => {
    render(<PropertyInlineLinks text="see [the page](https://example.com) here" />);
    const a = screen.getByTestId('property-inline-link') as HTMLAnchorElement;
    expect(a.getAttribute('href')).toBe('https://example.com');
    expect(a.textContent).toBe('the page');
    expect(screen.getByTestId('property-inline-links').textContent).toBe('see the page here');
  });

  test('bare http(s) URL renders as autolink showing the full URL', () => {
    render(<PropertyInlineLinks text="visit https://example.com today" />);
    const a = screen.getByTestId('property-inline-autolink') as HTMLAnchorElement;
    expect(a.getAttribute('href')).toBe('https://example.com');
    expect(a.textContent).toBe('https://example.com');
  });
});

describe('PropertyInlineLinks — plain-text fast path', () => {
  test('plain text renders a single element with no link-component test-id', () => {
    const { container } = render(<PropertyInlineLinks text="just plain words" />);
    expect(screen.queryByTestId('property-inline-links')).toBeNull();
    expect(screen.queryByTestId('property-inline-wikilink')).toBeNull();
    expect(screen.queryByTestId('property-inline-link')).toBeNull();
    expect(screen.queryByTestId('property-inline-autolink')).toBeNull();
    expect(container.textContent).toBe('just plain words');
  });

  test('empty string renders an empty element', () => {
    const { container } = render(<PropertyInlineLinks text="" />);
    expect(container.textContent).toBe('');
  });

  test('text containing the substring `[[` but no wikilink → fast path', () => {
    const { container } = render(<PropertyInlineLinks text="literal [[]] sequence" />);
    expect(screen.queryByTestId('property-inline-links')).toBeNull();
    expect(container.textContent).toBe('literal [[]] sequence');
  });
});

describe('PropertyInlineLinks — mixed content', () => {
  test('PRD-7111 reported shape — wikilink + em-dash + parenthetical text', () => {
    const input =
      '[[public/openknowledge/specs/2026-06-12-showall-truncation-ux/SPEC]] — which entries appear (cap), NOT horizontal density';
    render(<PropertyInlineLinks text={input} />);
    const a = screen.getByTestId('property-inline-wikilink');
    expect(a.textContent).toBe('public/openknowledge/specs/2026-06-12-showall-truncation-ux/SPEC');
    expect(screen.getByTestId('property-inline-links').textContent).toBe(
      'public/openknowledge/specs/2026-06-12-showall-truncation-ux/SPEC — which entries appear (cap), NOT horizontal density',
    );
  });

  test('mixed wikilink + markdown link + autolink in one string', () => {
    render(<PropertyInlineLinks text="see [[Page]] and [doc](./d.md) plus https://example.com" />);
    expect(screen.getByTestId('property-inline-wikilink').textContent).toBe('Page');
    expect(screen.getByTestId('property-inline-link').textContent).toBe('doc');
    expect(screen.getByTestId('property-inline-autolink').textContent).toBe('https://example.com');
  });
});

describe('PropertyInlineLinks — writing direction', () => {
  test('a plain value takes its direction from the value, not from the chrome', () => {
    const { container } = render(<PropertyInlineLinks text="notes about ranking" />);
    expect(container.firstElementChild?.tagName).toBe('BDI');
  });

  test('a value carrying links is isolated once, as a whole', () => {
    render(<PropertyInlineLinks text="see [[some/page]] — and https://example.com" />);
    const value = screen.getByTestId('property-inline-links');
    expect(value.tagName).toBe('BDI');
    expect(value.querySelectorAll('bdi').length).toBe(0);
  });
});

describe('PropertyInlineLinks — a download link of the shown Cloud brain', () => {
  const download = `${DESKTOP_CLOUD_PATH_DOWNLOAD}?path=exports%2Fdeck.zip#part=2`;

  function showCloudBrain(): string[] {
    const host = installDesktopCloudHost({ bound: false });
    onTestFinished(() => host.uninstall());
    const handedOff: string[] = [];
    Object.assign(window.okDesktop?.shell ?? {}, {
      openExternal: async (url: string) => {
        handedOff.push(url);
      },
    });
    return handedOff;
  }

  test('only opens the download when a property also links to a desktop app', () => {
    const handedOff = showCloudBrain();
    render(<PropertyInlineLinks text={`[Docs](cursor://example/notes) [Deck](${download})`} />);

    screen.getByRole('link', { name: 'Docs' }).click();
    expect(handedOff).toEqual([]);
    screen.getByRole('link', { name: 'Deck' }).click();
    expect(handedOff).toEqual([download]);
  });

  test('a Markdown link links to and opens the path download route, keeping its fragment and label', () => {
    const handedOff = showCloudBrain();
    render(<PropertyInlineLinks text={`[deck](${download})`} />);
    const a = screen.getByTestId('property-inline-link');
    expect(a.getAttribute('href')).toBe(download);
    expect(a.textContent).toBe('deck');
    a.click();
    expect(handedOff).toEqual([download]);
  });

  test('an autolink links to and opens the path download route', () => {
    const handedOff = showCloudBrain();
    render(<PropertyInlineLinks text={download} />);
    const a = screen.getByTestId('property-inline-autolink');
    expect(a.getAttribute('href')).toBe(download);
    a.click();
    expect(handedOff).toEqual([download]);
  });

  test('a link to another server links to and opens as written', () => {
    const handedOff = showCloudBrain();
    render(<PropertyInlineLinks text="[brochure](https://files.example.com/brochure.zip#top)" />);
    const a = screen.getByTestId('property-inline-link');
    expect(a.getAttribute('href')).toBe('https://files.example.com/brochure.zip#top');
    a.click();
    expect(handedOff).toEqual(['https://files.example.com/brochure.zip#top']);
  });
});

describe('PropertyInlineLinks — a link to a page the listing does not have', () => {
  function listHomeAndASameNamePageInAnotherFolder() {
    const pages = new Set(['home', 'elsewhere/missing']);
    setPageListCache({
      pages,
      folderPaths: deriveKnownFolderPaths(pages),
      pagesBySlug: new Map(),
      pagesByBasename: new Map([
        ['home', 'home'],
        ['missing', 'elsewhere/missing'],
      ]),
      documentIndex: documentIndexOf(
        new Set([storedDocumentPath('home.md'), storedDocumentPath('elsewhere/missing.md')]),
        true,
      ),
    });
  }

  function onHomePage() {
    const before = window.location.hash;
    window.location.hash = '#/home.md';
    onTestFinished(() => {
      window.location.hash = before;
    });
  }

  function recordNoticeTitles(): string[] {
    const titles: string[] = [];
    const detach = attachToastHost({
      add: (notice) => {
        titles.push(String(notice.title));
        return notice.id ?? '';
      },
      close: () => {},
    });
    onTestFinished(detach);
    return titles;
  }

  test('a click stays on the page and says Page not found', async () => {
    listHomeAndASameNamePageInAnotherFolder();
    onHomePage();
    const titles = recordNoticeTitles();
    renderWithI18n(<PropertyInlineLinks text="[Missing](./missing.md)" />);
    screen.getByTestId('property-inline-link').click();
    await Promise.resolve();
    expect(window.location.hash).toBe('#/home.md');
    expect(titles).toEqual(['Page not found']);
  });

  test('a middle click opens nothing', () => {
    listHomeAndASameNamePageInAnotherFolder();
    onHomePage();
    recordNoticeTitles();
    renderWithI18n(<PropertyInlineLinks text="[Missing](./missing.md)" />);
    const middle = new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true });
    screen.getByTestId('property-inline-link').dispatchEvent(middle);
    expect(middle.defaultPrevented).toBe(true);
  });
});
