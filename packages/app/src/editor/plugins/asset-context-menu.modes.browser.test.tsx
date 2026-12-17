import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { EditorContent, useEditor } from '@tiptap/react';
import { type ReactElement, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { subscribeToFilesSectionReveal } from '@/components/files-section-reveal-store';
import { getCloudFolderState } from '@/lib/cloud-folder-state';
import { PIXEL_PNG } from '@/lib/cloud-media-window.test-helper';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  answerAsAnEmptyCloudBrain,
  DESKTOP_CLOUD_BRAIN_ID,
  type DesktopCloudHost,
  type DesktopCloudHostOptions,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { SingleFileModeProvider, useSingleFileMode } from '@/lib/single-file-mode';
import { syncedFolderActive } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import { createBareHtmlImageDecoration } from '../extensions/bare-html-image-decoration';
import { setEditorPath } from '../extensions/doc-context';
import { sharedExtensions } from '../extensions/shared';
import { buildMediaJsxNodeData } from '../image-upload/index';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  getPageListCache,
  setPageListCache,
} from '../page-list-cache';

const DOC_NAME = 'notes/readme';
const BRAIN_ID = '11111111-2222-3333-4444-555555555555';
const DESKTOP_BRAIN_URL = cloudBrainBaseUrl(location.origin, DESKTOP_CLOUD_BRAIN_ID);

const MARKDOWN = [
  'Inline image: ![Photo](./photo.png) in a sentence.',
  '',
  '![Block](<./team photo.png>)',
  '',
  '![[diagram.png]]',
  '',
  '![[meeting.pdf]]',
  '',
  'Plain text paragraph.',
].join('\n');

const DOC_SCOPED_EXTENSIONS = new Set([
  'link',
  'wikiLink',
  'jsxComponent',
  'jsxInline',
  'imageReference',
]);

function editorExtensions() {
  return sharedExtensions.map((ext) =>
    DOC_SCOPED_EXTENSIONS.has(ext.name) ? ext.configure({ documentPath: DOC_NAME }) : ext,
  );
}

function documentContent(): object {
  const parsed = new MarkdownManager({ extensions: editorExtensions() }).parse(MARKDOWN, {
    sourcePath: DOC_NAME,
    resolveEmbed: (target: string) => `assets/${target}`,
    resolveSize: () => 12_345,
  }) as { type: 'doc'; content: object[] };
  const uploadedImage = buildMediaJsxNodeData('jsx-img', '/notes/uploads/screenshot.png');
  return { ...parsed, content: [...parsed.content, uploadedImage] };
}

const EXTRA_MARKDOWN = [
  '<File src="./q3%20report.pdf" name="Q3 report" />',
  '',
  'Inline media: <img src="./inline chart.png" alt="Inline chart" /> and <File src="/notes/specs/brief.pdf" name="Brief" /> inline.',
  '',
  'See [[guides/install]] for setup.',
  '',
  'Also [[install]] and [[missing page]].',
].join('\n');

function extendedDocumentContent(): object {
  const base = documentContent() as { type: 'doc'; content: object[] };
  const extra = new MarkdownManager({ extensions: editorExtensions() }).parse(EXTRA_MARKDOWN, {
    sourcePath: DOC_NAME,
  }) as { type: 'doc'; content: object[] };
  return { ...base, content: [...base.content, ...extra.content] };
}

const REFERENCE_AND_HTML_MARKDOWN = [
  'Referenced: ![Ref chart][chart] in a sentence.',
  '',
  'Sized: <img src="./charts/sized photo.png" alt="Sized photo" width="200"> in a sentence.',
  '',
  '[chart]: ./charts/ref%20chart.png',
].join('\n');

function referenceAndHtmlDocumentContent(): object {
  return new MarkdownManager({ extensions: editorExtensions() }).parse(
    REFERENCE_AND_HTML_MARKDOWN,
    { sourcePath: DOC_NAME },
  ) as object;
}

function referenceWithoutDefinitionContent(): object {
  const parsed = referenceAndHtmlDocumentContent() as { type: 'doc'; content: { type: string }[] };
  return { ...parsed, content: parsed.content.filter((node) => node.type !== 'linkRefDef') };
}

function EditorHost({ content = documentContent }: { readonly content?: () => object }) {
  const editor = useEditor({
    extensions: [...editorExtensions(), createBareHtmlImageDecoration(DOC_NAME)],
    immediatelyRender: true,
  });
  const [portalTarget] = useState(() => document.createElement('div'));
  useEffect(() => {
    document.body.appendChild(portalTarget);
    return () => portalTarget.remove();
  }, [portalTarget]);
  useEffect(() => {
    if (!editor) return;
    setEditorPath(editor, DOC_NAME);
    editor.commands.setContent(content());
  }, [editor, content]);
  return createPortal(<EditorContent editor={editor} />, portalTarget);
}

interface AssetTarget {
  readonly label: string;
  readonly recordPath: string;
  readonly kind: 'image' | 'asset';
  readonly find: (root: HTMLElement) => Element | null;
}

const TARGETS: readonly AssetTarget[] = [
  {
    label: 'inline image',
    recordPath: 'notes/photo.png',
    kind: 'image',
    find: (root) => root.querySelector('img[alt="Photo"]'),
  },
  {
    label: 'block image',
    recordPath: 'notes/team photo.png',
    kind: 'image',
    find: (root) => root.querySelector('img[alt="Block"]'),
  },
  {
    label: 'wiki-embed image',
    recordPath: 'assets/diagram.png',
    kind: 'image',
    find: (root) => root.querySelector('img[alt="diagram.png"]'),
  },
  {
    label: 'uploaded image',
    recordPath: 'notes/uploads/screenshot.png',
    kind: 'image',
    find: (root) => root.querySelector('img[src$="screenshot.png"]'),
  },
  {
    label: 'file attachment chip',
    recordPath: 'assets/meeting.pdf',
    kind: 'asset',
    find: (root) => root.querySelector('a.ok-file-attachment .ok-file-name'),
  },
];

function fileChipName(root: HTMLElement, name: string): Element | null {
  return (
    Array.from(root.querySelectorAll('a.ok-file-attachment .ok-file-name')).find(
      (element) => element.textContent === name,
    ) ?? null
  );
}

const EXTRA_TARGETS: readonly AssetTarget[] = [
  {
    label: 'File component',
    recordPath: 'notes/q3 report.pdf',
    kind: 'asset',
    find: (root) => fileChipName(root, 'Q3 report'),
  },
  {
    label: 'inline JSX image',
    recordPath: 'notes/inline chart.png',
    kind: 'image',
    find: (root) => root.querySelector('img[alt="Inline chart"]'),
  },
  {
    label: 'inline File component',
    recordPath: 'notes/specs/brief.pdf',
    kind: 'asset',
    find: (root) => fileChipName(root, 'Brief'),
  },
];

const REFERENCE_AND_HTML_TARGETS: readonly AssetTarget[] = [
  {
    label: 'image reference',
    recordPath: 'notes/charts/ref chart.png',
    kind: 'image',
    find: (root) => root.querySelector('[data-image-reference-view] img[alt="Ref chart"]'),
  },
  {
    label: 'raw-HTML image',
    recordPath: 'notes/charts/sized photo.png',
    kind: 'image',
    find: (root) => root.querySelector('.ok-bare-html-image-render img[alt="Sized photo"]'),
  },
];

const INLINE_IMAGE = TARGETS[0] as AssetTarget;
const BLOCK_IMAGE = TARGETS[1] as AssetTarget;
const INLINE_JSX_IMAGE = EXTRA_TARGETS[1] as AssetTarget;

type BridgeShape = NonNullable<Window['okDesktop']>;

interface HostHarness {
  readonly clipboardWrites: string[];
  readonly nativeMenuCalls: unknown[];
  readonly shellCalls: string[];
  clipboardFailure: Error | null;
}

interface HostSpec {
  readonly name: string;
  readonly install: (harness: HostHarness) => void;
  readonly copyLinkUrl: ((recordPath: string) => string) | null;
}

const CLOUD_BROWSER: HostSpec = {
  name: 'cloud browser',
  install: () => {
    window.history.pushState({}, '', `/projects/${BRAIN_ID}/`);
    setBrainRuntime(true);
  },
  copyLinkUrl: (recordPath) =>
    `${window.location.origin}/v1/brains/${BRAIN_ID}/assets/download?path=${encodeURIComponent(recordPath)}`,
};

const LOCAL_WEB: HostSpec = {
  name: 'local web',
  install: () => {
    setBrainRuntime(false);
  },
  copyLinkUrl: null,
};

const IN_APP_MENU_HOSTS: readonly HostSpec[] = [CLOUD_BROWSER, LOCAL_WEB];

const IN_APP_MENU_ITEMS = [
  /^open in new tab$/i,
  /^copy link$/i,
  /^copy relative path$/i,
  /^show in sidebar$/i,
] as const;

function newHarness(): HostHarness {
  const harness: HostHarness = {
    clipboardWrites: [],
    nativeMenuCalls: [],
    shellCalls: [],
    clipboardFailure: null,
  };
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (harness.clipboardFailure) throw harness.clipboardFailure;
        harness.clipboardWrites.push(text);
      },
    },
  });
  return harness;
}

interface MountOptions {
  readonly content?: () => object;
  readonly targets?: readonly AssetTarget[];
  readonly wrap?: (editor: ReactElement) => ReactElement;
}

async function mountEditor(options: MountOptions = {}): Promise<HTMLElement> {
  const { content = documentContent, targets = TARGETS, wrap = (editor) => editor } = options;
  render(wrap(<EditorHost content={content} />));
  return await waitFor(
    () => {
      const root = document.querySelector<HTMLElement>('.ProseMirror');
      expect(root).not.toBeNull();
      for (const target of targets) expect(target.find(root as HTMLElement)).not.toBeNull();
      return root as HTMLElement;
    },
    { timeout: 10_000 },
  );
}

function mountExtendedEditor(): Promise<HTMLElement> {
  return mountEditor({
    content: extendedDocumentContent,
    targets: [...TARGETS, ...EXTRA_TARGETS],
  });
}

function requireElement(root: HTMLElement, selector: string): Element {
  const element = root.querySelector(selector);
  if (!element) throw new Error(`${selector} is not rendered`);
  return element;
}

function SingleFileModeReadout() {
  return <span data-testid="single-file-mode">{String(useSingleFileMode())}</span>;
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function findTarget(root: HTMLElement, target: AssetTarget): Element {
  const element = target.find(root);
  if (!element) throw new Error(`${target.label} is not rendered`);
  return element;
}

function rightClick(element: Element): MouseEvent {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: 10,
    clientY: 10,
  });
  element.dispatchEvent(event);
  return event;
}

async function chooseMenuItem(name: RegExp): Promise<void> {
  const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });
  fireEvent.click(within(menu).getByRole('menuitem', { name }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
}

beforeEach(() => {
  window.history.pushState({}, '', '/');
});

afterEach(() => {
  cleanup();
  delete (window as { okDesktop?: BridgeShape }).okDesktop;
  Reflect.deleteProperty(window.navigator, 'clipboard');
  window.history.pushState({}, '', '/');
  setBrainRuntime(false);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(IN_APP_MENU_HOSTS)('asset context menu on the $name', (host) => {
  test('right-clicking an asset replaces the native menu with the in-app asset menu, and plain text keeps the native menu', async () => {
    const harness = newHarness();
    host.install(harness);
    const root = await mountEditor();

    const plainText = Array.from(root.querySelectorAll('p')).find((p) =>
      p.textContent?.includes('Plain text paragraph.'),
    );
    expect(plainText).toBeDefined();
    expect(rightClick(plainText as Element).defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();

    const blockImage = TARGETS[1] as AssetTarget;
    const event = rightClick(findTarget(root, blockImage));
    const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });
    expect(event.defaultPrevented).toBe(true);
    for (const name of IN_APP_MENU_ITEMS) {
      expect(within(menu).getByRole('menuitem', { name })).toBeTruthy();
    }
    expect(harness.nativeMenuCalls).toEqual([]);
  });

  test.each(TARGETS)(
    '$label: Copy relative path and Copy link copy the record path',
    async (target) => {
      const harness = newHarness();
      host.install(harness);
      const root = await mountEditor();

      rightClick(findTarget(root, target));
      await chooseMenuItem(/^copy relative path$/i);
      await waitFor(() => expect(harness.clipboardWrites.at(-1)).toBe(target.recordPath));

      if (host.copyLinkUrl !== null) {
        rightClick(findTarget(root, target));
        await chooseMenuItem(/^copy link$/i);
        await waitFor(() =>
          expect(harness.clipboardWrites.at(-1)).toBe(host.copyLinkUrl?.(target.recordPath)),
        );
      }
      expect(harness.nativeMenuCalls).toEqual([]);
    },
  );
});

describe('asset identity for File components and inline JSX media', () => {
  test.each(EXTRA_TARGETS)(
    '$label on the cloud browser: Copy relative path and Copy link copy the record path',
    async (target) => {
      const harness = newHarness();
      CLOUD_BROWSER.install(harness);
      const root = await mountExtendedEditor();

      rightClick(findTarget(root, target));
      await chooseMenuItem(/^copy relative path$/i);
      await waitFor(() => expect(harness.clipboardWrites.at(-1)).toBe(target.recordPath));

      rightClick(findTarget(root, target));
      await chooseMenuItem(/^copy link$/i);
      await waitFor(() =>
        expect(harness.clipboardWrites.at(-1)).toBe(CLOUD_BROWSER.copyLinkUrl?.(target.recordPath)),
      );
    },
  );
});

function mountReferenceAndHtmlEditor(): Promise<HTMLElement> {
  return mountEditor({
    content: referenceAndHtmlDocumentContent,
    targets: REFERENCE_AND_HTML_TARGETS,
  });
}

describe('asset identity for image references and raw-HTML images', () => {
  test.each(REFERENCE_AND_HTML_TARGETS)(
    '$label on the cloud browser: Copy relative path and Copy link copy the record path',
    async (target) => {
      const harness = newHarness();
      CLOUD_BROWSER.install(harness);
      const root = await mountReferenceAndHtmlEditor();

      const event = rightClick(findTarget(root, target));
      expect(event.defaultPrevented).toBe(true);
      await chooseMenuItem(/^copy relative path$/i);
      await waitFor(() => expect(harness.clipboardWrites.at(-1)).toBe(target.recordPath));

      rightClick(findTarget(root, target));
      await chooseMenuItem(/^copy link$/i);
      await waitFor(() =>
        expect(harness.clipboardWrites.at(-1)).toBe(CLOUD_BROWSER.copyLinkUrl?.(target.recordPath)),
      );
      expect(harness.nativeMenuCalls).toEqual([]);
    },
  );

  test.each([{ host: 'cloud browser', install: CLOUD_BROWSER.install }])(
    'an image reference whose definition was deleted keeps the native menu on the $host',
    async ({ install }) => {
      const harness = newHarness();
      install(harness);
      const reference = REFERENCE_AND_HTML_TARGETS[0] as AssetTarget;
      const root = await mountEditor({
        content: referenceWithoutDefinitionContent,
        targets: [reference],
      });

      expect(rightClick(findTarget(root, reference)).defaultPrevented).toBe(false);
      await nextTask();
      expect(harness.nativeMenuCalls).toEqual([]);
      expect(screen.queryByRole('menu')).toBeNull();
    },
  );
});

describe.each([CLOUD_BROWSER])('wiki-link chips on the $name', (host) => {
  test('right-clicking a [[doc]] chip keeps the native menu while assets still open the asset menu', async () => {
    const harness = newHarness();
    host.install(harness);
    const root = await mountExtendedEditor();

    const chip = requireElement(root, '[data-wiki-link][data-target="guides/install"]');
    expect(rightClick(chip).defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(harness.nativeMenuCalls).toEqual([]);

    rightClick(findTarget(root, INLINE_JSX_IMAGE));
    expect(await screen.findByRole('menu', undefined, { timeout: 2_000 })).toBeTruthy();
  });
});

describe('asset context menu hit-testing', () => {
  test('right-clicking node-view chrome keeps the native menu while the image in the same node view opens the asset menu', async () => {
    const harness = newHarness();
    CLOUD_BROWSER.install(harness);
    const root = await mountEditor();

    const gear = requireElement(root, '[data-component-name="CommonMarkImage"] [data-jsx-gear]');
    expect(rightClick(gear).defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();

    const event = rightClick(findTarget(root, BLOCK_IMAGE));
    expect(await screen.findByRole('menu', undefined, { timeout: 2_000 })).toBeTruthy();
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('asset context menu actions', () => {
  test.each([
    {
      host: CLOUD_BROWSER,
      label: 'Copy link',
      item: /^copy link$/i,
      copied: CLOUD_BROWSER.copyLinkUrl,
    },
    {
      host: CLOUD_BROWSER,
      label: 'Copy relative path',
      item: /^copy relative path$/i,
      copied: null,
    },
  ])(
    '$label on the $host.name writes the clipboard in the same task as the click',
    async ({ host, item, copied }) => {
      const harness = newHarness();
      host.install(harness);
      const root = await mountEditor();

      rightClick(findTarget(root, BLOCK_IMAGE));
      const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });
      fireEvent.click(within(menu).getByRole('menuitem', { name: item }));

      expect(harness.clipboardWrites.at(-1)).toBe(
        copied === null ? BLOCK_IMAGE.recordPath : copied(BLOCK_IMAGE.recordPath),
      );
    },
  );

  test('Copy link on the local web host copies the absolute asset route URL', async () => {
    const harness = newHarness();
    LOCAL_WEB.install(harness);
    const root = await mountEditor();

    rightClick(findTarget(root, BLOCK_IMAGE));
    await chooseMenuItem(/^copy link$/i);

    await waitFor(() =>
      expect(harness.clipboardWrites.at(-1)).toBe(
        `${window.location.origin}/v1/brains/local/assets/download?path=notes%2Fteam%20photo.png`,
      ),
    );
  });

  test.each([CLOUD_BROWSER])(
    'Open in new tab on the $name opens the asset preview route in a browser tab without a desktop shell call',
    async (host) => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      const harness = newHarness();
      host.install(harness);
      const root = await mountEditor();

      rightClick(findTarget(root, BLOCK_IMAGE));
      await chooseMenuItem(/^open in new tab$/i);

      await waitFor(() =>
        expect(open).toHaveBeenCalledWith(
          '#/__asset__/notes/team%20photo.png',
          '_blank',
          'noopener,noreferrer',
        ),
      );
      expect(open).toHaveBeenCalledTimes(1);
      expect(harness.shellCalls).toEqual([]);
      expect(harness.nativeMenuCalls).toEqual([]);
    },
  );

  test('Show in sidebar reveals the Files section and routes to the asset', async () => {
    const reveals: string[] = [];
    const unsubscribe = subscribeToFilesSectionReveal(() => reveals.push('reveal'));
    onTestFinished(() => {
      unsubscribe();
    });
    const harness = newHarness();
    CLOUD_BROWSER.install(harness);
    const root = await mountEditor();

    rightClick(findTarget(root, BLOCK_IMAGE));
    await chooseMenuItem(/^show in sidebar$/i);

    await waitFor(() => expect(window.location.hash).toBe('#/__asset__/notes/team%20photo.png'));
    expect(reveals).toEqual(['reveal']);
    expect(window.location.pathname).toBe(`/projects/${BRAIN_ID}/`);
  });

  test('Show in sidebar is not offered in single-file mode, which has no file sidebar', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input) === '/v1/brains/local/bootstrap'
        ? new Response(JSON.stringify({ singleFile: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : new Response('{}', { status: 404 }),
    );
    const harness = newHarness();
    LOCAL_WEB.install(harness);
    const root = await mountEditor({
      wrap: (editor) => (
        <SingleFileModeProvider>
          <SingleFileModeReadout />
          {editor}
        </SingleFileModeProvider>
      ),
    });
    await waitFor(() => expect(screen.getByTestId('single-file-mode').textContent).toBe('true'));

    rightClick(findTarget(root, BLOCK_IMAGE));
    const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });

    expect(within(menu).getByRole('menuitem', { name: /^copy relative path$/i })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: /^show in sidebar$/i })).toBeNull();
  });

  test('copy confirmations reuse the existing copy toasts with the copied text', async () => {
    const success = vi.spyOn(toast, 'show');
    const harness = newHarness();
    CLOUD_BROWSER.install(harness);
    const root = await mountEditor();

    rightClick(findTarget(root, BLOCK_IMAGE));
    await chooseMenuItem(/^copy relative path$/i);
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Relative path copied',
          tone: 'success',
          description: BLOCK_IMAGE.recordPath,
        }),
      ),
    );

    rightClick(findTarget(root, BLOCK_IMAGE));
    await chooseMenuItem(/^copy link$/i);
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Link copied',
          tone: 'success',
          description: CLOUD_BROWSER.copyLinkUrl?.(BLOCK_IMAGE.recordPath),
        }),
      ),
    );
  });
});

describe('asset context menu focus and identity', () => {
  test('the menu is named for the right-clicked file', async () => {
    const harness = newHarness();
    CLOUD_BROWSER.install(harness);
    const root = await mountEditor();

    rightClick(findTarget(root, BLOCK_IMAGE));

    expect(
      await screen.findByRole('menu', { name: 'team photo.png' }, { timeout: 2_000 }),
    ).toBeTruthy();
  });

  test('a second right-click while the menu is open leaves exactly one menu, for the new target', async () => {
    const harness = newHarness();
    CLOUD_BROWSER.install(harness);
    const root = await mountEditor();

    rightClick(findTarget(root, BLOCK_IMAGE));
    await screen.findByRole('menu', { name: 'team photo.png' }, { timeout: 2_000 });

    const inlineImage = findTarget(root, INLINE_IMAGE);
    fireEvent.pointerDown(inlineImage, { button: 2 });
    rightClick(inlineImage);

    await waitFor(() => {
      expect(screen.getAllByRole('menu')).toHaveLength(1);
      expect(screen.getByRole('menu', { name: 'photo.png' })).toBeTruthy();
    });
    await chooseMenuItem(/^copy relative path$/i);
    await waitFor(() => expect(harness.clipboardWrites.at(-1)).toBe(INLINE_IMAGE.recordPath));
  });

  test.each([
    {
      how: 'Escape',
      close: (menu: HTMLElement) => {
        fireEvent.keyDown(menu, { key: 'Escape' });
      },
    },
    {
      how: 'Copy relative path',
      close: (menu: HTMLElement) => {
        fireEvent.click(within(menu).getByRole('menuitem', { name: /^copy relative path$/i }));
      },
    },
  ])('closing the menu with $how returns focus to the editor', async ({ close }) => {
    const harness = newHarness();
    CLOUD_BROWSER.install(harness);
    const root = await mountEditor();
    root.focus();
    expect(document.activeElement).toBe(root);

    rightClick(findTarget(root, BLOCK_IMAGE));
    close(await screen.findByRole('menu', undefined, { timeout: 2_000 }));

    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(root));
  });

  test('dismissing the menu by pressing outside leaves focus where the user put it', async () => {
    const harness = newHarness();
    CLOUD_BROWSER.install(harness);
    const root = await mountEditor();
    const outside = document.body.appendChild(document.createElement('button'));
    onTestFinished(() => {
      outside.remove();
    });
    root.focus();
    expect(document.activeElement).toBe(root);

    rightClick(findTarget(root, BLOCK_IMAGE));
    await screen.findByRole('menu', undefined, { timeout: 2_000 });
    await waitFor(() => {
      fireEvent.pointerDown(outside);
      outside.focus();
      expect(screen.queryByRole('menu')).toBeNull();
    });
    await nextTask();

    expect(document.activeElement).toBe(outside);
  });

  test.each([
    {
      item: 'Open in new tab',
      name: /^open in new tab$/i,
      navigated: (openCalls: number) => openCalls === 1,
    },
    {
      item: 'Show in sidebar',
      name: /^show in sidebar$/i,
      navigated: () => window.location.hash === '#/__asset__/notes/team%20photo.png',
    },
  ])('choosing $item does not pull focus back into the editor', async ({ name, navigated }) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const harness = newHarness();
    CLOUD_BROWSER.install(harness);
    const root = await mountEditor();
    root.focus();
    expect(document.activeElement).toBe(root);

    rightClick(findTarget(root, BLOCK_IMAGE));
    await chooseMenuItem(name);
    await waitFor(() => expect(navigated(open.mock.calls.length)).toBe(true));
    await nextTask();

    expect(document.activeElement).not.toBe(root);
  });
});

const FILE_CHIP = TARGETS[4] as AssetTarget;

const SYNC_STOPS = [
  { change: 'folder sync is turned off', apply: (host: DesktopCloudHost) => host.setBound(false) },
  {
    change: 'the sync agent stops',
    apply: (host: DesktopCloudHost) => host.setAgent('could-not-start'),
  },
] as const;

type SyncedWindowOptions = Partial<Pick<DesktopCloudHostOptions, 'bound' | 'agent' | 'platform'>>;

const SYNC_OFF_STATES: readonly {
  readonly state: string;
  readonly options: SyncedWindowOptions;
  readonly resume: (host: DesktopCloudHost) => void;
}[] = [
  { state: 'folder sync off', options: { bound: false }, resume: (host) => host.setBound(true) },
  {
    state: 'the sync agent stopped',
    options: { agent: 'could-not-start' },
    resume: (host) => host.setAgent('running'),
  },
  {
    state: 'the sync agent still connecting',
    options: { agent: 'connecting' },
    resume: (host) => host.setAgent('running'),
  },
];

function installSyncedCloudWindow(options: SyncedWindowOptions = {}): DesktopCloudHost {
  const host = installDesktopCloudHost({
    bound: true,
    agent: 'running',
    cloudServer: location.origin,
    endpoint: answerAsAnEmptyCloudBrain(
      createLocalEndpointStandIn(),
      (path) => `${PIXEL_PNG}#${encodeURI(path)}`,
    ),
    ...options,
  });
  setBrainRuntime(true);
  const pages = new Set(['guides/install', DOC_NAME]);
  setPageListCache({
    pages,
    folderPaths: new Set(['guides', 'notes']),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  });
  onTestFinished(() => {
    __resetPageListCacheForTests();
    host.uninstall();
  });
  return host;
}

const TEXT_DOCUMENT_CHIPS_MARKDOWN = [
  '<File src="./report.csv" name="Report" />',
  '',
  '<File src="./q3%20report.pdf" name="Q3 report" />',
].join('\n');

function textDocumentChipsContent(): object {
  return new MarkdownManager({ extensions: editorExtensions() }).parse(
    TEXT_DOCUMENT_CHIPS_MARKDOWN,
    { sourcePath: DOC_NAME },
  ) as object;
}

const TEXT_DOCUMENT_CHIP: AssetTarget = {
  label: 'File component for a text document',
  recordPath: 'notes/report.csv',
  kind: 'asset',
  find: (root) => fileChipName(root, 'Report'),
};

const STORED_FILE_CHIP: AssetTarget = {
  label: 'File component for a stored file',
  recordPath: 'notes/q3 report.pdf',
  kind: 'asset',
  find: (root) => fileChipName(root, 'Q3 report'),
};

function listTextDocument(documentPath: string): void {
  const listing = getPageListCache();
  if (listing === null) throw new Error('the page list cache is not set');
  setPageListCache({ ...listing, pageExtensions: new Map([[documentPath, '']]) });
}

async function syncedFolderSettled(expected: boolean): Promise<void> {
  await waitFor(() => expect(syncedFolderActive()).toBe(expected));
}

describe('asset and wiki-link menus in a cloud window whose folder sync runs', () => {
  test('an image menu keeps its items and adds Reveal in Finder, which reveals the synced asset by its cloud path', async () => {
    const host = installSyncedCloudWindow({ platform: 'darwin' });
    const root = await mountEditor();
    await syncedFolderSettled(true);

    rightClick(findTarget(root, BLOCK_IMAGE));
    const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });
    for (const name of [...IN_APP_MENU_ITEMS, /^reveal in finder$/i, /^open in default app$/i]) {
      expect(within(menu).getByRole('menuitem', { name })).toBeTruthy();
    }

    expect(host.syncedReveals).toEqual([]);
    expect(host.syncedOpens).toEqual([]);

    await chooseMenuItem(/^reveal in finder$/i);
    await waitFor(() =>
      expect(host.syncedReveals).toEqual([{ kind: 'asset', relPath: 'notes/team photo.png' }]),
    );
    expect(host.syncedOpens).toEqual([]);
  });

  test.each([
    { platform: 'win32', reveal: /^reveal in file explorer$/i },
    { platform: 'linux', reveal: /^open containing folder$/i },
  ] as const)(
    'on $platform the image menu labels Reveal as local windows do',
    async ({ platform, reveal }) => {
      installSyncedCloudWindow({ platform });
      const root = await mountEditor();
      await syncedFolderSettled(true);

      rightClick(findTarget(root, BLOCK_IMAGE));
      const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });

      expect(within(menu).getByRole('menuitem', { name: reveal })).toBeTruthy();
      expect(within(menu).getByRole('menuitem', { name: /^open in default app$/i })).toBeTruthy();
      expect(within(menu).queryByRole('menuitem', { name: /^reveal in finder$/i })).toBeNull();
    },
  );

  test('Open in default app on a file chip opens its synced copy without revealing it', async () => {
    const host = installSyncedCloudWindow({ platform: 'darwin' });
    const root = await mountEditor();
    await syncedFolderSettled(true);

    rightClick(findTarget(root, FILE_CHIP));
    await chooseMenuItem(/^open in default app$/i);

    await waitFor(() =>
      expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'assets/meeting.pdf' }]),
    );
    expect(host.syncedReveals).toEqual([]);
  });

  test.each(['extension-blocked', 'not-a-file'] as const)(
    'an Open refused as %s reveals the synced copy instead, as the local asset menu does',
    async (reason) => {
      const host = installSyncedCloudWindow({ platform: 'darwin' });
      host.answerSyncedOpen({ ok: false, reason });
      const root = await mountEditor();
      await syncedFolderSettled(true);

      rightClick(findTarget(root, BLOCK_IMAGE));
      await chooseMenuItem(/^open in default app$/i);

      await waitFor(() =>
        expect(host.syncedReveals).toEqual([{ kind: 'asset', relPath: 'notes/team photo.png' }]),
      );
      expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'notes/team photo.png' }]);
    },
  );

  test('an item the sync agent has not put on disk gets the short message, and Open does not reveal it instead', async () => {
    const info = vi.spyOn(toast, 'show');
    const host = installSyncedCloudWindow({ platform: 'darwin' });
    host.answerSyncedReveal({ ok: false, reason: 'not-in-folder' });
    host.answerSyncedOpen({ ok: false, reason: 'not-in-folder' });
    const root = await mountEditor();
    await syncedFolderSettled(true);

    rightClick(findTarget(root, BLOCK_IMAGE));
    await chooseMenuItem(/^reveal in finder$/i);
    await waitFor(() =>
      expect(
        info.mock.calls
          .filter(([notice]) => notice.tone === 'info')
          .map(([notice]) => notice.title),
      ).toEqual(["This item isn't on this computer yet"]),
    );

    rightClick(findTarget(root, BLOCK_IMAGE));
    await chooseMenuItem(/^open in default app$/i);
    await waitFor(() =>
      expect(
        info.mock.calls
          .filter(([notice]) => notice.tone === 'info')
          .map(([notice]) => notice.title),
      ).toEqual(["This item isn't on this computer yet", "This item isn't on this computer yet"]),
    );
    expect(host.syncedOpens).toEqual([{ kind: 'asset', relPath: 'notes/team photo.png' }]);
    expect(host.syncedReveals).toEqual([{ kind: 'asset', relPath: 'notes/team photo.png' }]);
  });

  test('Open in new tab still opens the asset preview route in a tab and asks for no synced copy', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const host = installSyncedCloudWindow({ platform: 'darwin' });
    const root = await mountEditor();
    await syncedFolderSettled(true);

    rightClick(findTarget(root, BLOCK_IMAGE));
    await chooseMenuItem(/^open in new tab$/i);

    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        '#/__asset__/notes/team%20photo.png',
        '_blank',
        'noopener,noreferrer',
      ),
    );
    expect(open).toHaveBeenCalledTimes(1);
    expect(host.syncedOpens).toEqual([]);
    expect(host.syncedReveals).toEqual([]);
  });

  test('Reveal and Open in default app on a File chip whose file is a code, config or data document act on that document, and a stored file chip still acts on the file', async () => {
    const host = installSyncedCloudWindow({ platform: 'darwin' });
    listTextDocument(TEXT_DOCUMENT_CHIP.recordPath);
    const root = await mountEditor({
      content: textDocumentChipsContent,
      targets: [TEXT_DOCUMENT_CHIP, STORED_FILE_CHIP],
    });
    await syncedFolderSettled(true);

    rightClick(findTarget(root, TEXT_DOCUMENT_CHIP));
    await chooseMenuItem(/^open in default app$/i);
    await waitFor(() =>
      expect(host.syncedOpens).toEqual([{ kind: 'document', documentPath: 'notes/report.csv' }]),
    );

    rightClick(findTarget(root, TEXT_DOCUMENT_CHIP));
    await chooseMenuItem(/^reveal in finder$/i);
    await waitFor(() =>
      expect(host.syncedReveals).toEqual([{ kind: 'document', documentPath: 'notes/report.csv' }]),
    );

    rightClick(findTarget(root, STORED_FILE_CHIP));
    await chooseMenuItem(/^open in default app$/i);
    await waitFor(() =>
      expect(host.syncedOpens).toEqual([
        { kind: 'document', documentPath: 'notes/report.csv' },
        { kind: 'asset', relPath: 'notes/q3 report.pdf' },
      ]),
    );
  });

  test('right-clicking a wiki link offers only Reveal and Open in default app, acting on the linked document by its name', async () => {
    const host = installSyncedCloudWindow({ platform: 'darwin' });
    const root = await mountExtendedEditor();
    await syncedFolderSettled(true);
    const chip = requireElement(root, '[data-wiki-link][data-target="guides/install"]');

    const event = rightClick(chip);
    const menu = await screen.findByRole('menu', { name: 'guides/install' }, { timeout: 2_000 });
    expect(event.defaultPrevented).toBe(true);
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Reveal in Finder', 'Open in default app']);
    expect(host.syncedReveals).toEqual([]);
    expect(host.syncedOpens).toEqual([]);

    await chooseMenuItem(/^reveal in finder$/i);
    await waitFor(() =>
      expect(host.syncedReveals).toEqual([{ kind: 'document', documentPath: 'guides/install' }]),
    );

    rightClick(chip);
    await chooseMenuItem(/^open in default app$/i);
    await waitFor(() =>
      expect(host.syncedOpens).toEqual([{ kind: 'document', documentPath: 'guides/install' }]),
    );
  });

  test('right-clicking a wiki link that names a document by its basename acts on the document its click opens', async () => {
    const host = installSyncedCloudWindow({ platform: 'darwin' });
    const root = await mountExtendedEditor();
    await syncedFolderSettled(true);

    rightClick(requireElement(root, '[data-wiki-link][data-target="install"]'));
    await screen.findByRole('menu', { name: 'install' }, { timeout: 2_000 });
    await chooseMenuItem(/^reveal in finder$/i);

    await waitFor(() =>
      expect(host.syncedReveals).toEqual([{ kind: 'document', documentPath: 'guides/install' }]),
    );
  });

  test('right-clicking a wiki link to no document opens no menu and keeps the native one', async () => {
    const host = installSyncedCloudWindow({ platform: 'darwin' });
    const root = await mountExtendedEditor();
    await syncedFolderSettled(true);

    const event = rightClick(requireElement(root, '[data-wiki-link][data-target="missing page"]'));
    await nextTask();

    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(host.syncedReveals).toEqual([]);
    expect(host.syncedOpens).toEqual([]);
  });

  test.each(SYNC_STOPS)(
    'when $change while an image menu is open, Reveal and Open leave the open menu and its other items stay',
    async ({ apply }) => {
      const host = installSyncedCloudWindow({ platform: 'darwin' });
      const root = await mountEditor();
      await syncedFolderSettled(true);
      rightClick(findTarget(root, BLOCK_IMAGE));
      const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });
      expect(within(menu).getByRole('menuitem', { name: /^reveal in finder$/i })).toBeTruthy();

      act(() => apply(host));

      await waitFor(() =>
        expect(within(menu).queryByRole('menuitem', { name: /^reveal in finder$/i })).toBeNull(),
      );
      expect(within(menu).queryByRole('menuitem', { name: /^open in default app$/i })).toBeNull();
      expect(screen.getByRole('menu')).toBe(menu);
      for (const name of IN_APP_MENU_ITEMS) {
        expect(within(menu).getByRole('menuitem', { name })).toBeTruthy();
      }
      expect(host.syncedReveals).toEqual([]);
    },
  );

  test.each(SYNC_STOPS)(
    'when $change while Reveal holds keyboard focus in an open image menu, focus stays in the menu and the arrow keys still move through its items',
    async ({ apply }) => {
      const host = installSyncedCloudWindow({ platform: 'darwin' });
      const root = await mountEditor();
      await syncedFolderSettled(true);
      rightClick(findTarget(root, BLOCK_IMAGE));
      const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });
      const reveal = within(menu).getByRole('menuitem', { name: /^reveal in finder$/i });
      act(() => reveal.focus());
      expect(document.activeElement).toBe(reveal);

      act(() => apply(host));

      await waitFor(() =>
        expect(within(menu).queryByRole('menuitem', { name: /^reveal in finder$/i })).toBeNull(),
      );
      expect(screen.getByRole('menu')).toBe(menu);
      expect(menu.contains(document.activeElement)).toBe(true);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' });
      expect(within(menu).getAllByRole('menuitem')).toContain(document.activeElement);
      expect(host.syncedReveals).toEqual([]);
    },
  );

  test.each(SYNC_STOPS)(
    'when $change while a wiki-link menu is open, the menu closes and focus returns to the editor',
    async ({ apply }) => {
      const host = installSyncedCloudWindow({ platform: 'darwin' });
      const root = await mountExtendedEditor();
      await syncedFolderSettled(true);
      root.focus();
      expect(document.activeElement).toBe(root);

      rightClick(requireElement(root, '[data-wiki-link][data-target="guides/install"]'));
      await screen.findByRole('menu', { name: 'guides/install' }, { timeout: 2_000 });

      act(() => apply(host));

      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(root));
      expect(host.syncedReveals).toEqual([]);
    },
  );

  test.each(SYNC_OFF_STATES)(
    "with $state the image menu has exactly today's items and a wiki link opens no menu, until sync runs again",
    async ({ options, resume }) => {
      const host = installSyncedCloudWindow({ platform: 'darwin', ...options });
      const settleAgentStatusReads = host.holdAgentStatusReads();
      const root = await mountExtendedEditor();
      await act(settleAgentStatusReads);
      await waitFor(() => expect(getCloudFolderState(DESKTOP_BRAIN_URL)).not.toBeUndefined());
      await syncedFolderSettled(false);
      const chip = requireElement(root, '[data-wiki-link][data-target="guides/install"]');

      rightClick(findTarget(root, BLOCK_IMAGE));
      const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });
      expect(within(menu).getAllByRole('menuitem')).toHaveLength(IN_APP_MENU_ITEMS.length);
      for (const name of IN_APP_MENU_ITEMS) {
        expect(within(menu).getByRole('menuitem', { name })).toBeTruthy();
      }
      fireEvent.keyDown(menu, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

      expect(rightClick(chip).defaultPrevented).toBe(false);
      await nextTask();
      expect(screen.queryByRole('menu')).toBeNull();

      act(() => resume(host));
      await syncedFolderSettled(true);
      expect(rightClick(chip).defaultPrevented).toBe(true);
      expect(
        await screen.findByRole('menu', { name: 'guides/install' }, { timeout: 2_000 }),
      ).toBeTruthy();
      expect(host.syncedReveals).toEqual([]);
      expect(host.syncedOpens).toEqual([]);
    },
  );
});
