import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { OUTLINE_NAV_EVENT, type OutlineNavDetail } from '@/components/OutlinePanel';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import {
  __resetScrollRestoreCoordination,
  isScrollRestoreSuppressed,
  registerLandingScrollOwner,
} from '@/editor/scroll-restore-coordination';
import { getCollector } from '@/lib/perf/collector';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from './extensions/shared';

const originalUrl = window.location.href;
const DOC_NAME = 'outline-nav-doc';
const NAVIGATION_DECLINED_MARK = 'ok/scroll-nav/declined';

interface MountedEditor {
  editor: Editor;
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: HocuspocusProvider;
}
let editorEntry: MountedEditor | null = null;

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => null,
}));
expectPageListDoublesToConform('usePageList', 'useOptionalPageList');

vi.mock('./DocumentContext', () => ({
  useOptionalDocumentContext: () => null,
  useDocumentContext: () => ({
    principal: null,
    activePath: DOC_NAME,
    recycleDocument: () => {},
    openTarget: () => {},
  }),
}));
let mounted: Promise<MountedEditor>;
vi.mock('./mount-promise', () => ({
  mountTiptapEditorPromise: () => mounted,
}));

const { TiptapEditor } = await import('./TiptapEditor');

function makeProvider(ydoc: Y.Doc): HocuspocusProvider {
  return {
    document: ydoc,
    awareness: new Awareness(ydoc),
    configuration: { name: DOC_NAME },
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
}

describe('outline navigation in the WYSIWYG editor', () => {
  let host: HTMLElement;
  let portalTarget: HTMLElement;
  let scrolled: HTMLElement[];
  let suppressedAtScroll: boolean[];

  beforeEach(() => {
    __resetScrollRestoreCoordination();
    getCollector()?.reset();
    host = document.createElement('div');
    document.body.appendChild(host);
    portalTarget = document.createElement('div');
    document.body.appendChild(portalTarget);

    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('source');
    ytext.insert(0, '# Top\n\nbody\n\n## Middle\n\nbody\n\n## Bottom\n\nbody');
    const editor = new Editor({
      element: host,
      extensions: sharedExtensions,
      content: {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Top' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'body' }] },
          { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Middle' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'body' }] },
          { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Bottom' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'body' }] },
        ],
      },
    });
    editorEntry = { editor, ydoc, ytext, provider: makeProvider(ydoc) };
    mounted = Promise.resolve(editorEntry);

    scrolled = [];
    suppressedAtScroll = [];
    const scroll = Element.prototype.scrollIntoView;
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (
      this: HTMLElement,
      options,
    ) {
      scrolled.push(this);
      suppressedAtScroll.push(isScrollRestoreSuppressed(DOC_NAME));
      return scroll.call(this, options);
    });
    window.history.replaceState(null, '', originalUrl);
  });

  afterEach(() => {
    cleanup();
    editorEntry?.editor.destroy();
    editorEntry?.provider.awareness?.destroy();
    editorEntry?.ydoc.destroy();
    editorEntry = null;
    host.remove();
    portalTarget.remove();
    __resetScrollRestoreCoordination();
    vi.restoreAllMocks();
  });

  function tree() {
    const entry = editorEntry;
    if (!entry) throw new Error('editor entry not prepared');
    return (
      <Suspense fallback={null}>
        <TiptapEditor provider={entry.provider} isSourceMode={false} portalTarget={portalTarget} />
      </Suspense>
    );
  }

  async function renderEditor(): Promise<void> {
    await act(async () => {
      render(tree());
    });
  }

  async function clickOutlineRow(index: number, slug: string): Promise<void> {
    const detail: OutlineNavDetail = {
      documentPath: DOC_NAME,
      index,
      slug,
      occurrence: 0,
      mode: 'wysiwyg',
    };
    await act(async () => {
      window.dispatchEvent(new CustomEvent(OUTLINE_NAV_EVENT, { detail }));
    });
  }

  function declinedNavigations(): unknown[] {
    return (getCollector()?.marks.toArray() ?? [])
      .filter((m) => m.name === NAVIGATION_DECLINED_MARK)
      .map((m) => m.properties);
  }

  test('scrolls the heading the clicked row names', async () => {
    await renderEditor();

    await clickOutlineRow(1, 'middle');

    expect(scrolled.map((el) => el.textContent)).toEqual(['Middle']);
  });

  test('the click stands the document scroll-restore down while it lands', async () => {
    await renderEditor();

    await clickOutlineRow(1, 'middle');

    expect(suppressedAtScroll).toEqual([true]);
  });

  test('a refused click is recorded rather than silently doing nothing', async () => {
    await renderEditor();
    registerLandingScrollOwner(DOC_NAME, { yieldsToNavigation: false, supersede: () => {} });

    await clickOutlineRow(1, 'middle');

    expect(scrolled).toEqual([]);
    expect(declinedNavigations()).toEqual([
      expect.objectContaining({ documentPath: DOC_NAME, seam: 'outline' }),
    ]);
  });

  test('a click for another document is ignored', async () => {
    await renderEditor();

    const detail: OutlineNavDetail = {
      documentPath: 'some-other-doc',
      index: 1,
      slug: 'middle',
      occurrence: 0,
      mode: 'wysiwyg',
    };
    await act(async () => {
      window.dispatchEvent(new CustomEvent(OUTLINE_NAV_EVENT, { detail }));
    });

    expect(scrolled).toEqual([]);
    expect(isScrollRestoreSuppressed('some-other-doc')).toBe(false);
    expect(isScrollRestoreSuppressed(DOC_NAME)).toBe(false);
  });
});
