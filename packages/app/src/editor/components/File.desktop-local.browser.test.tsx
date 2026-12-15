import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { loneFileDigest, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import type {
  LoneFileLinkOutcome,
  LoneFileLinkRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { act, screen, waitFor, within } from '@testing-library/react';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { PageListProvider, usePageList } from '@/components/PageListContext';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BubbleMenuBar } from '../bubble-menu/BubbleMenuBar';
import { isFileNodeSelected } from '../bubble-menu/FileBubbleButtons';
import { setEditorDocName } from '../extensions/doc-context';
import { scopeExtensionsToDocument, sharedExtensions } from '../extensions/shared';
import { recordPressCounts } from '../gesture-recorder.test-helper';
import { recordLinkActivations } from '../link-activation-recorder.test-helper';
import { isAuthoritativeListing } from '../listed-file-targets';
import { __resetPageListCacheForTests, getPageListCache } from '../page-list-cache';
import { File } from './File';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
}));
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const BRAIN_ID =
  parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');

afterEach(() => {
  listBrainEntries.mockReset();
  __resetDocumentListInflightForTests();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
});

function showLocalBrain(openedWithItsApp: string[]): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      windowKind: 'main',
      config: {},
      shell: {
        openAsset: async (relPath: string) => {
          openedWithItsApp.push(relPath);
          return { ok: true };
        },
      },
    },
  });
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:52001',
    name: 'notes',
    folder: '/projects/notes',
  });
}

function serveListing(): void {
  __resetDocumentListInflightForTests();
  listBrainEntries.mockImplementation(async () =>
    listingOf([
      {
        kind: 'asset',
        path: 'data/over-cap.json',
        docExt: '.json',
        assetExt: 'json',
        size: ASSET_TEXT_MAX_BYTES + 1,
        modified: '2026-10-01T00:00:00.000Z',
      },
    ]),
  );
  stubApiRoutes({});
}

function ListingLoaded() {
  return usePageList().assetPaths.size > 0 ? <span data-testid="listing-loaded" /> : null;
}

type CardClick =
  | { readonly kind: 'new-window'; readonly url: string }
  | { readonly kind: 'downloaded'; readonly href: string | null; readonly name: string };

test('a desktop window showing a local brain hands a json over the cap to its app through the bridge, with no new window and no download of a link the window cannot resolve', async () => {
  const openedWithItsApp: string[] = [];
  showLocalBrain(openedWithItsApp);
  serveListing();
  renderWithI18n(
    <PageListProvider>
      <ListingLoaded />
      <File src="/data/over-cap.json" />
    </PageListProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('listing-loaded')).not.toBeNull());
  const outcomes: CardClick[] = [];
  const open = vi.spyOn(window, 'open').mockImplementation((url) => {
    outcomes.push({ kind: 'new-window', url: String(url) });
    return null;
  });
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    outcomes.push({ kind: 'downloaded', href: this.getAttribute('href'), name: this.download });
  });
  onTestFinished(() => {
    open.mockRestore();
    anchorClick.mockRestore();
  });

  await userEvent.click(screen.getByRole('link'));

  expect(openedWithItsApp).toEqual(['data/over-cap.json']);
  expect(outcomes).toEqual([]);
});

const FILE_CARD = 'a.ok-file-attachment';

test('a middle-click on a card in a desktop window showing a local brain still hands it to its app through the bridge', async () => {
  const openedWithItsApp: string[] = [];
  showLocalBrain(openedWithItsApp);
  renderWithI18n(<File src="/data/report.pdf" />);
  const outcomes = recordCardClicks();
  const activations = recordLinkActivations(FILE_CARD);

  await userEvent.click(await screen.findByRole('link'), { button: 'middle' });

  await waitFor(() => expect(openedWithItsApp).toEqual(['data/report.pdf']));
  expect(activations()).toEqual([{ type: 'auxclick', button: 1, defaultPrevented: true }]);
  expect(outcomes).toEqual([]);
});

function recordCardClicks(): CardClick[] {
  const outcomes: CardClick[] = [];
  const open = vi.spyOn(window, 'open').mockImplementation((url) => {
    outcomes.push({ kind: 'new-window', url: String(url) });
    return null;
  });
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    outcomes.push({ kind: 'downloaded', href: this.getAttribute('href'), name: this.download });
  });
  onTestFinished(() => {
    open.mockRestore();
    anchorClick.mockRestore();
  });
  return outcomes;
}

describe('a file embed in a single-file window', () => {
  const NOTE_PATH = '/Users/me/notes/trip-notes.md';

  async function showDesktopSingleFileWindow(
    outcome: LoneFileLinkOutcome,
    revealAnswer: Awaited<ReturnType<OkDesktopBridge['shell']['revealAsset']>> = { ok: true },
  ): Promise<{
    readonly linkRequests: LoneFileLinkRequest[];
    readonly openedWithItsApp: string[];
    readonly revealed: string[];
  }> {
    const linkRequests: LoneFileLinkRequest[] = [];
    const openedWithItsApp: string[] = [];
    const revealed: string[] = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        windowKind: 'lone-file',
        config: {},
        shell: {
          openAsset: async (relPath: string) => {
            openedWithItsApp.push(relPath);
            return { ok: true };
          },
          revealAsset: async (relPath: string) => {
            revealed.push(relPath);
            return revealAnswer;
          },
        },
        loneFile: {
          openLink: async (request: LoneFileLinkRequest) => {
            linkRequests.push(request);
            return outcome;
          },
        },
      },
    });
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:52002',
        documentName: 'trip-notes',
        fileName: 'trip-notes.md',
        path: NOTE_PATH,
      },
      await loneFileDigest(NOTE_PATH),
    );
    return { linkRequests, openedWithItsApp, revealed };
  }

  afterEach(() => {
    toast.clearAll();
    setBrowserSingleFileSession(false);
  });

  test('clicking it in a desktop single-file window opens the file through the single-file request and shows a blocked file message', async () => {
    const desktop = await showDesktopSingleFileWindow('blocked');
    renderWithI18n(
      <>
        <BaseToaster />
        <File src="/q3%20report.pdf" />
      </>,
    );
    const outcomes = recordCardClicks();
    const hash = window.location.hash;

    await userEvent.click(await screen.findByRole('link'));

    await waitFor(() =>
      expect(desktop.linkRequests).toEqual([{ text: 'q3%20report.pdf', kind: 'markdown' }]),
    );
    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual([
        "q3 report.pdf can't be opened from here.",
      ]),
    );
    expect(desktop.openedWithItsApp).toEqual([]);
    expect(outcomes).toEqual([]);
    expect(window.location.hash).toBe(hash);
  });

  test.each(['../shared/itinerary.pdf', '../shared/q3%20report.pdf', '../../archive/old.pdf'])(
    "clicking a card for %s, outside the note's folder, hands the source as written to desktop and opens no new window",
    async (src) => {
      const desktop = await showDesktopSingleFileWindow('opened');
      renderWithI18n(
        <>
          <BaseToaster />
          <File src={src} />
        </>,
      );
      const outcomes = recordCardClicks();
      const hash = window.location.hash;

      await userEvent.click(await screen.findByRole('link'));

      await waitFor(() => expect(desktop.linkRequests).toEqual([{ text: src, kind: 'markdown' }]));
      expect(desktop.openedWithItsApp).toEqual([]);
      expect(outcomes).toEqual([]);
      expect(window.location.hash).toBe(hash);
    },
  );

  test.each([
    { src: '/q3%20report.pdf', sent: 'q3%20report.pdf' },
    { src: 'brochure.pdf', sent: 'brochure.pdf' },
    { src: '../shared/itinerary.pdf', sent: '../shared/itinerary.pdf' },
  ])(
    'a middle-click on the card for $src sends the single-file request a click sends and keeps the browser from opening it',
    async ({ src, sent }) => {
      const desktop = await showDesktopSingleFileWindow('opened');
      renderWithI18n(
        <>
          <BaseToaster />
          <File src={src} />
        </>,
      );
      const outcomes = recordCardClicks();
      const activations = recordLinkActivations(FILE_CARD);
      const hash = window.location.hash;

      await userEvent.click(await screen.findByRole('link'), { button: 'middle' });

      await waitFor(() => expect(desktop.linkRequests).toEqual([{ text: sent, kind: 'markdown' }]));
      expect(activations()).toEqual([{ type: 'auxclick', button: 1, defaultPrevented: true }]);
      expect(desktop.openedWithItsApp).toEqual([]);
      expect(outcomes).toEqual([]);
      expect(window.location.hash).toBe(hash);
    },
  );

  test("a card outside the note's folder that desktop cannot find says so", async () => {
    const desktop = await showDesktopSingleFileWindow('not-found');
    renderWithI18n(
      <>
        <BaseToaster />
        <File src="../../archive/old.pdf" />
      </>,
    );
    const outcomes = recordCardClicks();

    await userEvent.click(await screen.findByRole('link'));

    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't find old.pdf."]),
    );
    expect(desktop.linkRequests).toEqual([{ text: '../../archive/old.pdf', kind: 'markdown' }]);
    expect(outcomes).toEqual([]);
  });

  test("a root-relative card that climbs above the note's folder still goes to desktop, which answers with a message instead of a new window", async () => {
    const desktop = await showDesktopSingleFileWindow('blocked');
    renderWithI18n(
      <>
        <BaseToaster />
        <File src="/../shared/rooted.pdf" />
      </>,
    );
    const outcomes = recordCardClicks();

    await userEvent.click(await screen.findByRole('link'));

    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual([
        "rooted.pdf can't be opened from here.",
      ]),
    );
    expect(desktop.linkRequests).toEqual([{ text: expect.any(String), kind: 'markdown' }]);
    expect(outcomes).toEqual([]);
  });

  test('a double-click on the card opens the file once', async () => {
    const desktop = await showDesktopSingleFileWindow('opened');
    renderWithI18n(
      <>
        <BaseToaster />
        <File src="brochure.pdf" />
      </>,
    );
    const outcomes = recordCardClicks();
    const clicks = recordPressCounts('click');

    await userEvent.dblClick(await screen.findByRole('link'));

    await waitFor(() => expect(clicks()).toEqual([1, 2]));
    expect(desktop.linkRequests).toEqual([{ text: 'brochure.pdf', kind: 'markdown' }]);
    expect(desktop.openedWithItsApp).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  test('a middle-button double-click on the card opens the file once', async () => {
    const desktop = await showDesktopSingleFileWindow('opened');
    renderWithI18n(
      <>
        <BaseToaster />
        <File src="brochure.pdf" />
      </>,
    );
    const outcomes = recordCardClicks();
    recordLinkActivations(FILE_CARD);
    const presses = recordPressCounts('auxclick');

    await userEvent.dblClick(await screen.findByRole('link'), { button: 'middle' });

    await waitFor(() => expect(presses()).toEqual([1, 2]));
    expect(desktop.linkRequests).toEqual([{ text: 'brochure.pdf', kind: 'markdown' }]);
    expect(outcomes).toEqual([]);
  });

  test('a right-click on the card sends nothing to desktop', async () => {
    const desktop = await showDesktopSingleFileWindow('opened');
    renderWithI18n(<File src="brochure.pdf" />);
    const activations = recordLinkActivations(FILE_CARD);

    await userEvent.click(await screen.findByRole('link'), { button: 'right' });

    await waitFor(() =>
      expect(activations()).toEqual([{ type: 'auxclick', button: 2, defaultPrevented: false }]),
    );
    expect(desktop.linkRequests).toEqual([]);
  });

  test('a card for a web address in a desktop single-file window still opens in a new window rather than through the single-file request', async () => {
    const desktop = await showDesktopSingleFileWindow('opened');
    renderWithI18n(<File src="https://example.com/brochure.pdf" />);
    const outcomes = recordCardClicks();

    await userEvent.click(await screen.findByRole('link'));

    expect(outcomes).toEqual([{ kind: 'new-window', url: 'https://example.com/brochure.pdf' }]);
    expect(desktop.linkRequests).toEqual([]);
  });

  test('a card for a web address in a browser single-file session still opens in a new tab', async () => {
    setBrowserSingleFileSession(true);
    renderWithI18n(<File src="https://example.com/brochure.pdf" />);
    const outcomes = recordCardClicks();

    await userEvent.click(await screen.findByRole('link'));

    expect(outcomes).toEqual([{ kind: 'new-window', url: 'https://example.com/brochure.pdf' }]);
  });

  const NOTE_DOC = 'trip-notes';
  const EMBED_TARGET = '../shared/itinerary.pdf';
  const NOTE_EXTENSIONS = scopeExtensionsToDocument(sharedExtensions, NOTE_DOC);

  function NoteWithWikiAttachment({
    target,
    onEditor,
  }: {
    target: string;
    onEditor: (editor: Editor) => void;
  }) {
    const editor = useEditor({ extensions: NOTE_EXTENSIONS, immediatelyRender: true });
    const [mounted, setMounted] = useState<Editor | null>(null);
    useEffect(() => {
      if (!editor) return;
      setEditorDocName(editor, NOTE_DOC);
      editor.commands.setContent(
        new MarkdownManager({ extensions: NOTE_EXTENSIONS }).parse(`Before.\n\n![[${target}]]\n`, {
          sourcePath: NOTE_DOC,
        }),
      );
      setMounted(editor);
      onEditor(editor);
    }, [editor, target, onEditor]);
    return (
      <TooltipProvider>
        <EditorContent editor={editor} />
        {mounted ? <BubbleMenuBar editor={mounted} /> : null}
      </TooltipProvider>
    );
  }

  function AuthoritativeListing() {
    return isAuthoritativeListing(usePageList()) ? (
      <span data-testid="authoritative-listing" />
    ) : null;
  }

  async function showWikiAttachmentWithListedNote(
    target: string = EMBED_TARGET,
  ): Promise<{ readonly name: HTMLElement; readonly editor: Editor }> {
    __resetDocumentListInflightForTests();
    listBrainEntries.mockImplementation(async () =>
      listingOf([
        {
          kind: 'document',
          docName: NOTE_DOC,
          docExt: '.md',
          title: NOTE_DOC,
          isSymlink: false,
          canonicalDocName: null,
          targetPath: null,
        },
      ]),
    );
    stubApiRoutes({});
    onTestFinished(() => __resetPageListCacheForTests());
    let mounted: Editor | null = null;
    const recordEditor = (editor: Editor) => {
      mounted = editor;
    };
    renderWithI18n(
      <PageListProvider>
        <BaseToaster />
        <AuthoritativeListing />
        <NoteWithWikiAttachment target={target} onEditor={recordEditor} />
      </PageListProvider>,
    );
    const fileName = target.split('/').at(-1);
    return await vi.waitFor(
      () => {
        if (getPageListCache()?.pages.has(NOTE_DOC) !== true)
          throw new Error('the file list has not loaded');
        if (screen.queryByTestId('authoritative-listing') === null)
          throw new Error('the loaded file list is not authoritative');
        const name = document.querySelector<HTMLElement>('.ok-file-name');
        if (name === null || name.textContent !== fileName)
          throw new Error('the card has not rendered');
        if (mounted === null) throw new Error('the editor has not mounted');
        return { name, editor: mounted };
      },
      { timeout: 10_000 },
    );
  }

  function selectWikiAttachment(editor: Editor): void {
    let position: number | null = null;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'jsxComponent' && node.attrs.componentName === 'WikiEmbedFile') {
        position = pos;
      }
    });
    if (position === null) throw new Error('the note has no WikiEmbedFile');
    editor.view.focus();
    editor.commands.setNodeSelection(position);
    if (!isFileNodeSelected(editor)) throw new Error('the wiki attachment is not selected');
  }

  describe('as a wiki attachment above the note, once the file list has loaded without it', () => {
    test('a desktop single-file window shows a card whose click opens the file through the single-file request', async () => {
      const desktop = await showDesktopSingleFileWindow('opened');
      const { name } = await showWikiAttachmentWithListedNote();
      const outcomes = recordCardClicks();

      expect(screen.queryByText('File not found')).toBeNull();
      await userEvent.click(name);

      await waitFor(() =>
        expect(desktop.linkRequests).toEqual([{ text: EMBED_TARGET, kind: 'markdown' }]),
      );
      expect(desktop.openedWithItsApp).toEqual([]);
      expect(outcomes).toEqual([]);
    });

    test('a browser single-file session shows the card and says the link will not open in the browser', async () => {
      setBrowserSingleFileSession(true);
      const { name } = await showWikiAttachmentWithListedNote();
      const outcomes = recordCardClicks();

      expect(screen.queryByText('File not found')).toBeNull();
      await userEvent.click(name);

      await waitFor(() =>
        expect(shownNotices().map(({ title }) => title)).toEqual([
          "This link won't open in the browser.",
        ]),
      );
      expect(outcomes).toEqual([]);
    });
  });

  describe('the bubble on a wiki attachment the loaded file list lacks', () => {
    test("in a desktop single-file window, a target inside the note's folder offers Reveal in Finder, which reveals it", async () => {
      const desktop = await showDesktopSingleFileWindow('opened');
      const { editor } = await showWikiAttachmentWithListedNote('sub/plan.pdf');

      selectWikiAttachment(editor);
      const bubble = await screen.findByTestId('bubble-menu-bar');
      const reveal = await within(bubble).findByRole('button', { name: 'Reveal in Finder' });

      expect(bubble).toBeVisible();
      expect(reveal).toBeEnabled();
      await userEvent.click(reveal);
      await waitFor(() => expect(desktop.revealed).toEqual(['sub/plan.pdf']));
    });

    test("in a desktop single-file window, Reveal in Finder on a target that is not there says it couldn't find it", async () => {
      const desktop = await showDesktopSingleFileWindow('opened', {
        ok: false,
        reason: 'not-found',
      });
      const { editor } = await showWikiAttachmentWithListedNote('sub/plan.pdf');

      selectWikiAttachment(editor);
      const bubble = await screen.findByTestId('bubble-menu-bar');
      await userEvent.click(
        await within(bubble).findByRole('button', { name: 'Reveal in Finder' }),
      );

      await waitFor(() =>
        expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't find plan.pdf."]),
      );
      expect(desktop.revealed).toEqual(['sub/plan.pdf']);
    });

    test("in a desktop single-file window, a target above the note's folder offers no bubble", async () => {
      await showDesktopSingleFileWindow('opened');
      const { editor } = await showWikiAttachmentWithListedNote();

      selectWikiAttachment(editor);
      const bubble = await screen.findByTestId('bubble-menu-bar');

      expect(within(bubble).queryByRole('button', { hidden: true })).toBeNull();
      expect(bubble).not.toBeVisible();
    });

    test('in a browser single-file session, a target the list lacks offers no bubble', async () => {
      setBrowserSingleFileSession(true);
      const { editor } = await showWikiAttachmentWithListedNote('sub/plan.pdf');

      selectWikiAttachment(editor);
      const bubble = await screen.findByTestId('bubble-menu-bar');

      expect(within(bubble).queryByRole('button', { hidden: true })).toBeNull();
      expect(bubble).not.toBeVisible();
    });

    test('a bubble shown before the page learns it is a browser single-file session leaves nothing on screen once it does', async () => {
      const { editor } = await showWikiAttachmentWithListedNote('sub/plan.pdf');

      selectWikiAttachment(editor);
      const bubble = await screen.findByTestId('bubble-menu-bar');
      expect(await within(bubble).findByRole('button', { name: 'Download file' })).toBeDisabled();
      expect(bubble).toBeVisible();

      act(() => setBrowserSingleFileSession(true));

      await waitFor(() =>
        expect(within(bubble).queryByRole('button', { hidden: true })).toBeNull(),
      );
      expect(bubble).not.toBeVisible();
    });
  });

  test('clicking it in a browser single-file session opens nothing, says why and leaves the page where it is', async () => {
    setBrowserSingleFileSession(true);
    const navigated: string[] = [];
    const recordNavigation = (event: HashChangeEvent) => navigated.push(event.newURL);
    window.addEventListener('hashchange', recordNavigation);
    onTestFinished(() => window.removeEventListener('hashchange', recordNavigation));
    renderWithI18n(
      <>
        <BaseToaster />
        <File src="/q3%20report.pdf" />
      </>,
    );
    const outcomes = recordCardClicks();
    const href = window.location.href;
    const link = await screen.findByRole('link');
    expect(link.getAttribute('href')).not.toBeNull();

    await userEvent.click(link);

    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual([
        "This link won't open in the browser.",
      ]),
    );
    expect(outcomes).toEqual([]);
    expect(navigated).toEqual([]);
    expect(window.location.href).toBe(href);
  });
});
