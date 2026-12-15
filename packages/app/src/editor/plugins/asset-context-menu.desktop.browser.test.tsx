import type { OkAssetMenuRendererAction } from '@inkeep/openknowledge-core/desktop-bridge';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type {
  LoneFileLinkOutcome,
  LoneFileLinkRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { PIXEL_PNG } from '@/lib/cloud-media-window.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { answerAsAnEmptyCloudBrain } from '@/lib/desktop-cloud-host.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { assetIdOf } from '@/test-utils/asset-versions-fetch.test-helper';
import { assetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { createBareHtmlImageDecoration } from '../extensions/bare-html-image-decoration';
import { setEditorDocName } from '../extensions/doc-context';
import { sharedExtensions } from '../extensions/shared';
import { buildMediaJsxNodeData } from '../image-upload/index';
import { __resetPageListCacheForTests, setPageListCache } from '../page-list-cache';

const DOC_NAME = 'notes/readme';
const CLOUD_SERVER = window.location.origin;
const CLOUD_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const LOCAL_BRAIN_ID = '9b2d3c4e-5f60-4a7b-8c9d-0e1f2a3b4c5d';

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

const EXTRA_MARKDOWN = [
  '<File src="./q3%20report.pdf" name="Q3 report" />',
  '',
  'Inline media: <img src="./inline chart.png" alt="Inline chart" /> and <File src="/notes/specs/brief.pdf" name="Brief" /> inline.',
  '',
  'See [[guides/install]] for setup.',
  '',
  'Also [[install]] and [[missing page]].',
].join('\n');

const REFERENCE_AND_HTML_MARKDOWN = [
  'Referenced: ![Ref chart][chart] in a sentence.',
  '',
  'Sized: <img src="./charts/sized photo.png" alt="Sized photo" width="200"> in a sentence.',
  '',
  '[chart]: ./charts/ref%20chart.png',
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
    DOC_SCOPED_EXTENSIONS.has(ext.name) ? ext.configure({ docName: DOC_NAME }) : ext,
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

function extendedDocumentContent(): object {
  const base = documentContent() as { type: 'doc'; content: object[] };
  const extra = new MarkdownManager({ extensions: editorExtensions() }).parse(EXTRA_MARKDOWN, {
    sourcePath: DOC_NAME,
  }) as { type: 'doc'; content: object[] };
  return { ...base, content: [...base.content, ...extra.content] };
}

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

function EditorHost({ content }: { readonly content: () => object }) {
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
    setEditorDocName(editor, DOC_NAME);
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

function fileChipName(root: HTMLElement, name: string): Element | null {
  return (
    Array.from(root.querySelectorAll('a.ok-file-attachment .ok-file-name')).find(
      (element) => element.textContent === name,
    ) ?? null
  );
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
    find: (root) => root.querySelector('img[alt=""]'),
  },
  {
    label: 'file attachment chip',
    recordPath: 'assets/meeting.pdf',
    kind: 'asset',
    find: (root) => root.querySelector('a.ok-file-attachment .ok-file-name'),
  },
];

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

const BLOCK_IMAGE = TARGETS[1] as AssetTarget;
const INLINE_JSX_IMAGE = EXTRA_TARGETS[1] as AssetTarget;

const IN_APP_MENU_ITEMS = [
  /^open in new tab$/i,
  /^copy link$/i,
  /^copy relative path$/i,
  /^show in sidebar$/i,
] as const;

function basename(recordPath: string): string {
  return recordPath.split('/').pop() ?? recordPath;
}

function cloudCopyLink(recordPath: string): string {
  return `${CLOUD_SERVER}/v1/brains/${CLOUD_BRAIN_ID}/assets/download?path=${encodeURIComponent(recordPath)}`;
}

interface HostHarness {
  readonly clipboardWrites: string[];
  readonly nativeMenuCalls: unknown[];
  readonly shellCalls: string[];
  clipboardFailure: Error | null;
}

function newHarness(): HostHarness {
  const harness: HostHarness = {
    clipboardWrites: [],
    nativeMenuCalls: [],
    shellCalls: [],
    clipboardFailure: null,
  };
  const writeText = async (text: string) => {
    if (harness.clipboardFailure) throw harness.clipboardFailure;
    harness.clipboardWrites.push(text);
  };
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return harness;
}

const CLOUD_SERVER_NAME = parseCloudServer(CLOUD_SERVER) ?? expect.unreachable('the server parses');

function installCloudClients(): void {
  const endpoint = answerAsAnEmptyCloudBrain(createLocalEndpointStandIn());
  endpoint.answerCloud('brains.assets.lookup', (request) => {
    const path = new URL(request.url).searchParams.get('path') ?? '';
    return assetItem(path, {
      path,
      id: assetIdOf(path),
      contentType: 'image/png',
      size: 1,
      etag: `"${path}"`,
      link: PIXEL_PNG,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
  });
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER_NAME,
      endpoint: endpoint.inputs.endpoint,
      fetch: endpoint.inputs.fetch,
      WebSocket: endpoint.inputs.WebSocket,
      backgroundHost: endpoint.inputs.backgroundHost,
    }),
  );
}

function installBridge(windowKind: 'main' | 'note', harness: HostHarness): void {
  const bridge = {
    windowKind,
    config: { cloudServer: CLOUD_SERVER_NAME },
    shell: {
      showAssetMenu: async (params: unknown) => {
        harness.nativeMenuCalls.push(params);
      },
      openExternal: async (url: string) => {
        harness.shellCalls.push(`openExternal ${url}`);
      },
      openAsset: async (relPath: string) => {
        harness.shellCalls.push(`openAsset ${relPath}`);
        return { ok: true };
      },
      revealAsset: async (relPath: string) => {
        harness.shellCalls.push(`revealAsset ${relPath}`);
        return { ok: true };
      },
    },
    clipboard: {
      writeText: async (text: string) => {
        if (harness.clipboardFailure) throw harness.clipboardFailure;
        harness.clipboardWrites.push(text);
      },
    },
  };
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: bridge });
}

function showCloudBrain(windowKind: 'main' | 'note', harness: HostHarness): void {
  installBridge(windowKind, harness);
  installCloudClients();
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: CLOUD_SERVER_NAME,
        accountId: 'account-a',
      },
      workspaceId: 'workspace-a',
      brainId: parseCloudBrainId(CLOUD_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Team Wiki',
  });
}

function showLocalBrain(harness: HostHarness): void {
  installBridge('main', harness);
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: parseDeviceBrainId(LOCAL_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:54321',
    name: 'Team Wiki',
    folder: '/Users/me/team-wiki',
  });
}

interface MountOptions {
  readonly content?: () => object;
  readonly targets?: readonly AssetTarget[];
}

async function mountEditor(options: MountOptions = {}): Promise<HTMLElement> {
  const { content = documentContent, targets = TARGETS } = options;
  renderWithI18n(<EditorHost content={content} />);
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

function mountReferenceAndHtmlEditor(): Promise<HTMLElement> {
  return mountEditor({
    content: referenceAndHtmlDocumentContent,
    targets: REFERENCE_AND_HTML_TARGETS,
  });
}

function requireElement(root: HTMLElement, selector: string): Element {
  const element = root.querySelector(selector);
  if (!element) throw new Error(`${selector} is not rendered`);
  return element;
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

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function chooseMenuItem(name: RegExp): Promise<void> {
  const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });
  fireEvent.click(within(menu).getByRole('menuitem', { name }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
}

async function expectNativeAssetMenu(
  root: HTMLElement,
  target: AssetTarget,
  harness: HostHarness,
): Promise<void> {
  const event = rightClick(findTarget(root, target));

  expect(event.defaultPrevented).toBe(true);
  await waitFor(() =>
    expect(harness.nativeMenuCalls).toEqual([
      { relPath: target.recordPath, title: basename(target.recordPath), kind: target.kind },
    ]),
  );
  expect(screen.queryByRole('menu')).toBeNull();
}

beforeEach(() => {
  window.history.pushState({}, '', '/');
});

afterEach(() => {
  Reflect.deleteProperty(window, 'okDesktop');
  Reflect.deleteProperty(window.navigator, 'clipboard');
  switchBrainScope({ brainPath: null });
  window.history.pushState({}, '', '/');
  vi.restoreAllMocks();
  cleanup();
  toast.clearAll();
});

describe('asset context menu on a desktop window showing a Cloud brain', () => {
  test('right-clicking an asset replaces the native menu with the in-app asset menu, and plain text keeps the native menu', async () => {
    const harness = newHarness();
    showCloudBrain('main', harness);
    const root = await mountEditor();

    const plainText = Array.from(root.querySelectorAll('p')).find((p) =>
      p.textContent?.includes('Plain text paragraph.'),
    );
    expect(plainText).toBeDefined();
    expect(rightClick(plainText as Element).defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();

    const event = rightClick(findTarget(root, BLOCK_IMAGE));
    const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });
    expect(event.defaultPrevented).toBe(true);
    for (const name of IN_APP_MENU_ITEMS) {
      expect(within(menu).getByRole('menuitem', { name })).toBeTruthy();
    }
    expect(harness.nativeMenuCalls).toEqual([]);
  });

  test.each(TARGETS)(
    '$label: Copy relative path copies the record path and Copy link the brain’s asset address',
    async (target) => {
      const harness = newHarness();
      showCloudBrain('main', harness);
      const root = await mountEditor();

      rightClick(findTarget(root, target));
      await chooseMenuItem(/^copy relative path$/i);
      await waitFor(() => expect(harness.clipboardWrites.at(-1)).toBe(target.recordPath));

      rightClick(findTarget(root, target));
      await chooseMenuItem(/^copy link$/i);
      await waitFor(() =>
        expect(harness.clipboardWrites.at(-1)).toBe(cloudCopyLink(target.recordPath)),
      );
      expect(harness.nativeMenuCalls).toEqual([]);
    },
  );

  test('right-clicking a [[doc]] chip keeps the native menu while assets still open the asset menu', async () => {
    const harness = newHarness();
    showCloudBrain('main', harness);
    const root = await mountExtendedEditor();

    const chip = requireElement(root, '[data-wiki-link][data-target="guides/install"]');
    expect(rightClick(chip).defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(harness.nativeMenuCalls).toEqual([]);

    rightClick(findTarget(root, INLINE_JSX_IMAGE));
    expect(await screen.findByRole('menu', undefined, { timeout: 2_000 })).toBeTruthy();
  });

  test.each([
    { label: 'Copy link', item: /^copy link$/i, copied: cloudCopyLink(BLOCK_IMAGE.recordPath) },
    { label: 'Copy relative path', item: /^copy relative path$/i, copied: BLOCK_IMAGE.recordPath },
  ])('$label writes the clipboard in the same task as the click', async ({ item, copied }) => {
    const harness = newHarness();
    showCloudBrain('main', harness);
    const root = await mountEditor();

    rightClick(findTarget(root, BLOCK_IMAGE));
    const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });
    fireEvent.click(within(menu).getByRole('menuitem', { name: item }));

    expect(harness.clipboardWrites.at(-1)).toBe(copied);
  });

  test('Open in new tab opens the asset preview route in a browser tab without a desktop shell call', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const harness = newHarness();
    showCloudBrain('main', harness);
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
  });

  test('Show in sidebar is not offered in a note window, which has no file sidebar', async () => {
    const harness = newHarness();
    showCloudBrain('note', harness);
    const root = await mountEditor();

    rightClick(findTarget(root, BLOCK_IMAGE));
    const menu = await screen.findByRole('menu', undefined, { timeout: 2_000 });

    expect(within(menu).getByRole('menuitem', { name: /^copy relative path$/i })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: /^show in sidebar$/i })).toBeNull();
    expect(harness.nativeMenuCalls).toEqual([]);
  });

  test('a failed copy reports the existing copy failure toasts', async () => {
    renderWithI18n(<BaseToaster />);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const harness = newHarness();
    showCloudBrain('main', harness);
    harness.clipboardFailure = new Error('Clipboard write denied');
    const root = await mountEditor();

    rightClick(findTarget(root, BLOCK_IMAGE));
    await chooseMenuItem(/^copy relative path$/i);
    await waitFor(() =>
      expect(
        shownNotices()
          .filter(({ type }) => type === 'error')
          .map(({ title }) => title)
          .reverse(),
      ).toEqual(["Couldn't copy the relative path"]),
    );

    rightClick(findTarget(root, BLOCK_IMAGE));
    await chooseMenuItem(/^copy link$/i);
    await waitFor(() =>
      expect(
        shownNotices()
          .filter(({ type }) => type === 'error')
          .map(({ title }) => title)
          .reverse(),
      ).toEqual(["Couldn't copy the relative path", "Couldn't copy the link"]),
    );
    expect(harness.clipboardWrites).toEqual([]);
  });
});

describe('asset context menu on a desktop window showing a local brain', () => {
  test.each(TARGETS)(
    '$label goes to the native asset menu with its record path',
    async (target) => {
      const harness = newHarness();
      showLocalBrain(harness);
      const root = await mountEditor();

      await expectNativeAssetMenu(root, target, harness);
    },
  );

  test.each(EXTRA_TARGETS)(
    '$label goes to the native asset menu with its record path',
    async (target) => {
      const harness = newHarness();
      showLocalBrain(harness);
      const root = await mountExtendedEditor();

      await expectNativeAssetMenu(root, target, harness);
    },
  );

  test.each(REFERENCE_AND_HTML_TARGETS)(
    '$label goes to the native asset menu with its record path',
    async (target) => {
      const harness = newHarness();
      showLocalBrain(harness);
      const root = await mountReferenceAndHtmlEditor();

      await expectNativeAssetMenu(root, target, harness);
    },
  );

  test('an image reference whose definition was deleted keeps the native menu', async () => {
    const harness = newHarness();
    showLocalBrain(harness);
    const reference = REFERENCE_AND_HTML_TARGETS[0] as AssetTarget;
    const root = await mountEditor({
      content: referenceWithoutDefinitionContent,
      targets: [reference],
    });

    expect(rightClick(findTarget(root, reference)).defaultPrevented).toBe(false);
    await nextTask();
    expect(harness.nativeMenuCalls).toEqual([]);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  test('right-clicking a [[doc]] chip sends the linked document to the native asset menu', async () => {
    const harness = newHarness();
    showLocalBrain(harness);
    setPageListCache({
      pages: createTargetNamespace('document', ['guides/install.mdx']),
      folderPaths: new Set(['guides']),
      pagesBySlug: new Map(),
    });
    onTestFinished(() => __resetPageListCacheForTests());
    const root = await mountExtendedEditor();

    const event = rightClick(
      requireElement(root, '[data-wiki-link][data-target="guides/install"]'),
    );

    expect(event.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(harness.nativeMenuCalls).toEqual([
        { relPath: 'guides/install.mdx', title: 'guides/install', kind: 'wiki-link' },
      ]),
    );
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('asset context menu Open in default app in a desktop single-file window', () => {
  const NOTE_PATH = '/Users/me/notes/readme.md';

  interface MenuWindow {
    readonly menuCalls: unknown[];
    readonly linkRequests: LoneFileLinkRequest[];
  }

  function installMenuWindow(
    windowKind: 'lone-file' | 'main',
    menuAnswer: OkAssetMenuRendererAction | null,
    outcome: LoneFileLinkOutcome,
  ): MenuWindow {
    const menuCalls: unknown[] = [];
    const linkRequests: LoneFileLinkRequest[] = [];
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        windowKind,
        shell: {
          showAssetMenu: async (params: unknown) => {
            menuCalls.push(params);
            return menuAnswer;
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
    return { menuCalls, linkRequests };
  }

  async function showSingleFileWindow(
    menuAnswer: OkAssetMenuRendererAction | null,
    outcome: LoneFileLinkOutcome = 'opened',
  ): Promise<MenuWindow> {
    const menuWindow = installMenuWindow('lone-file', menuAnswer, outcome);
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:54322',
        documentName: 'readme',
        fileName: 'readme.md',
        path: NOTE_PATH,
      },
      await loneFileDigest(NOTE_PATH),
    );
    return menuWindow;
  }

  async function mountWithToasts(): Promise<HTMLElement> {
    renderWithI18n(<BaseToaster />);
    return await mountExtendedEditor();
  }

  afterEach(() => {
    toast.clearAll();
  });

  test('choosing Open in default app on a File attachment opens it through the single-file request and shows a blocked file message', async () => {
    const menuWindow = await showSingleFileWindow('open-linked-file', 'blocked');
    const root = await mountWithToasts();

    expect(rightClick(findTarget(root, EXTRA_TARGETS[0] as AssetTarget)).defaultPrevented).toBe(
      true,
    );

    await waitFor(() =>
      expect(menuWindow.linkRequests).toEqual([
        { text: 'notes/q3%20report.pdf', kind: 'markdown' },
      ]),
    );
    expect(menuWindow.menuCalls).toEqual([
      { relPath: 'notes/q3 report.pdf', title: 'q3 report.pdf', kind: 'asset' },
    ]);
    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual([
        "q3 report.pdf can't be opened from here.",
      ]),
    );
  });

  test('choosing Open in default app on an image hands its path to the single-file request', async () => {
    const menuWindow = await showSingleFileWindow('open-linked-file');
    const root = await mountWithToasts();

    rightClick(findTarget(root, BLOCK_IMAGE));

    await waitFor(() =>
      expect(menuWindow.linkRequests).toEqual([
        { text: 'notes/team%20photo.png', kind: 'markdown' },
      ]),
    );
  });

  test('choosing Open in default app on a wiki link hands its target to the single-file request as a wiki link', async () => {
    const menuWindow = await showSingleFileWindow('open-linked-file', 'not-found');
    const root = await mountWithToasts();

    rightClick(requireElement(root, '[data-wiki-link][data-target="missing page"]'));

    await waitFor(() =>
      expect(menuWindow.linkRequests).toEqual([{ text: 'missing page', kind: 'wiki' }]),
    );
    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't find missing page."]),
    );
  });

  test('closing the menu or choosing Reveal makes no single-file request', async () => {
    const menuWindow = await showSingleFileWindow(null);
    const root = await mountWithToasts();

    rightClick(findTarget(root, BLOCK_IMAGE));

    await waitFor(() => expect(menuWindow.menuCalls).toHaveLength(1));
    await nextTask();
    expect(menuWindow.linkRequests).toEqual([]);
    expect(shownNotices().map(({ title }) => title)).toEqual([]);
  });

  test('a brain window keeps its native menu and makes no single-file request', async () => {
    const menuWindow = installMenuWindow('main', null, 'opened');
    enterBrain({
      brain: {
        host: 'device',
        brainId: parseDeviceBrainId(LOCAL_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:54321',
    });
    const root = await mountWithToasts();

    rightClick(findTarget(root, BLOCK_IMAGE));

    await waitFor(() =>
      expect(menuWindow.menuCalls).toEqual([
        { relPath: 'notes/team photo.png', title: 'team photo.png', kind: 'image' },
      ]),
    );
    await nextTask();
    expect(menuWindow.linkRequests).toEqual([]);
  });
});
