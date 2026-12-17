import type { CloudSyncedFile } from '@inkeep/openknowledge-core/desktop-bridge';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { screen, within } from '@testing-library/react';
import { NodeSelection, Plugin, PluginKey } from '@tiptap/pm/state';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, type Locator, page, userEvent } from 'vitest/browser';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { PageListProvider } from '@/components/PageListContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { readSharedApiConfig } from '@/lib/api-config';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { syncedFolderActive } from '@/lib/synced-folder';
import { assetIdOf } from '@/test-utils/asset-versions-fetch.test-helper';
import { documentContent as contentAnswer } from '@/test-utils/document-versions-fetch.test-helper';
import {
  assetItem,
  documentItem,
  filesAnswer,
  folderItem,
} from '@/test-utils/file-items.test-helper';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { OK_CHUNK_WRAPPER_CLASS } from '../extensions/chunk-wrapper-decoration';
import { setEditorPath } from '../extensions/doc-context';
import { InternalLink } from '../extensions/internal-link';
import { sharedExtensions } from '../extensions/shared';
import { InteractionLayerView } from '../interaction-layer';
import { getInteractionLayer } from '../interaction-layer-host';
import { getPageListCache } from '../page-list-cache';
import { AssetContextMenu } from './AssetContextMenu';
import { createAssetContextMenuPlugin } from './asset-context-menu';

const DOC_NAME = 'notes/readme';

const CLOUD_SERVER =
  parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');

const MARKDOWN = [
  'See [[guides/install]] for setup.',
  '',
  'Plain text paragraph.',
  '',
  '![[meeting.pdf]]',
].join('\n');

const MARKDOWN_WITH_EVERY_LINK_KIND = [
  MARKDOWN,
  '',
  '[[install]] resolves by basename.',
  '',
  '[[Guides/Install]] resolves by letter case.',
].join('\n');

const DOC_SCOPED_EXTENSIONS = new Set([
  'link',
  'wikiLink',
  'jsxComponent',
  'jsxInline',
  'imageReference',
]);

const CHIP_SELECTOR = '[data-wiki-link][data-target="guides/install"]';

const LINKED_DOCUMENT: CloudSyncedFile = { kind: 'document', documentPath: 'guides/install.md' };

const ON_CHIP = 'the [[guides/install]] chip';
const ON_EDITOR = 'the editor';
const ON_PAGE_BODY = 'nothing (the page body)';
const IN_MENU = 'the menu';
const OPEN_MENU_HOLDS_FOCUS = 'the open menu holds focus';
const CHIP_PREVIEW_NAME = /: guides\/install$/;

function editorExtensions(trace?: AssetMenuTrace) {
  const tracedLink =
    trace &&
    InternalLink.configure({ documentPath: DOC_NAME }).extend({
      addProseMirrorPlugins() {
        const plugins = this.parent?.() ?? [];
        const key = createAssetContextMenuPlugin({
          editor: this.editor,
          sourceDocumentPath: DOC_NAME,
        }).spec.key;
        const assetMenu = plugins.find((plugin) => plugin.spec.key === key);
        if (assetMenu) traceAssetMenuHandler(assetMenu, trace);
        return plugins;
      },
    });
  return sharedExtensions.map((ext) =>
    tracedLink && ext.name === tracedLink.name
      ? tracedLink
      : DOC_SCOPED_EXTENSIONS.has(ext.name)
        ? ext.configure({ documentPath: DOC_NAME })
        : ext,
  );
}

function documentContent(markdown: string): object {
  return new MarkdownManager({ extensions: editorExtensions() }).parse(markdown, {
    sourcePath: DOC_NAME,
    resolveEmbed: (target: string) => `assets/${target}`,
    resolveSize: () => 12_345,
  }) as object;
}

function SyncedCloudEditor({
  markdown,
  onEditor,
  trace,
}: {
  markdown: string;
  onEditor: (editor: Editor) => void;
  trace?: AssetMenuTrace;
}) {
  const editor = useEditor({ extensions: editorExtensions(trace), immediatelyRender: true });
  const [portalTarget] = useState(() => document.createElement('div'));
  useEffect(() => {
    document.body.appendChild(portalTarget);
    return () => portalTarget.remove();
  }, [portalTarget]);
  useEffect(() => {
    if (!editor) return;
    setEditorPath(editor, DOC_NAME);
    editor.commands.setContent(documentContent(markdown));
  }, [editor, markdown]);
  useEffect(() => {
    if (editor !== null) onEditor(editor);
  }, [editor, onEditor]);
  return (
    <PageListProvider>
      <TooltipProvider>
        {createPortal(<EditorContent editor={editor} />, portalTarget)}
        {editor ? <InteractionLayerView store={getInteractionLayer(editor).store} /> : null}
      </TooltipProvider>
    </PageListProvider>
  );
}

function installSyncedCloudWindow(): DesktopCloudHost {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerCloud(
    'brains.files.list',
    filesAnswer([
      folderItem('guides', { hasChildren: true }),
      folderItem('assets', { hasChildren: true }),
      folderItem('notes', { hasChildren: true }),
      ...['guides/install', DOC_NAME].map((documentPath) =>
        documentItem(`${documentPath}.md`, {
          title: documentPath,
          size: 1,
          updatedAt: '2026-10-20T00:00:00.000Z',
        }),
      ),
      assetItem('assets/meeting.pdf', {
        assetClass: 'pdf',
        mediaKind: 'pdf',
        size: 12_345,
        updatedAt: '2026-10-20T00:00:00.000Z',
      }),
    ]),
  );
  endpoint.answerCloud('brains.assets.lookup', (request) => {
    const path = new URL(request.url).searchParams.get('path') ?? '';
    return assetItem(path, {
      path,
      id: assetIdOf(path),
      contentType: 'application/octet-stream',
      size: 1,
      etag: `"${path}"`,
      link: `https://content.example/${path}`,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
  });
  endpoint.answerCloud('brains.documents.content.lookup', (request) => {
    const path = new URL(request.url).searchParams.get('path') ?? '';
    return Response.json(contentAnswer(path, `body of ${path}`));
  });
  const host = installDesktopCloudHost({
    bound: true,
    agent: 'running',
    platform: 'darwin',
    endpoint,
  });
  setBrainRuntime(true);
  onTestFinished(() => {
    host.uninstall();
    setBrainRuntime(false);
    vi.unstubAllGlobals();
  });
  return host;
}

interface SyncedEditor {
  readonly editor: Editor;
  readonly root: HTMLElement;
  readonly chip: HTMLElement;
  readonly plain: HTMLElement;
  readonly fileChip: HTMLElement;
}

async function parkPointerAwayFromEditor(): Promise<void> {
  const park = document.body.appendChild(document.createElement('div'));
  park.dataset.testid = 'pointer-park';
  park.style.cssText = 'position:fixed;right:0;bottom:0;width:8px;height:8px';
  await userEvent.hover(park);
  park.remove();
}

async function mountSyncedEditor(
  markdown: string = MARKDOWN,
  trace?: AssetMenuTrace,
): Promise<SyncedEditor> {
  await parkPointerAwayFromEditor();
  let mounted: Editor | null = null;
  renderWithI18n(
    <SyncedCloudEditor
      markdown={markdown}
      trace={trace}
      onEditor={(editor) => {
        mounted = editor;
      }}
    />,
  );
  return await vi.waitFor(
    () => {
      const editor = mounted;
      const root = document.querySelector<HTMLElement>('.ProseMirror');
      if (editor === null || root === null) throw new Error('the editor has not mounted');
      const chip = root.querySelector<HTMLElement>(CHIP_SELECTOR);
      const plain = Array.from(root.querySelectorAll<HTMLElement>('p')).find((paragraph) =>
        paragraph.textContent?.includes('Plain text paragraph.'),
      );
      const fileChip = root.querySelector<HTMLElement>('a.ok-file-attachment .ok-file-name');
      if (chip === null || plain === undefined || fileChip === null) {
        throw new Error('the document has not rendered');
      }
      expect(syncedFolderActive()).toBe(true);
      expect(getPageListCache()?.pages.has('guides/install.md')).toBe(true);
      return { editor, root, chip, plain, fileChip };
    },
    { timeout: 10_000 },
  );
}

function focusedElement(root: HTMLElement): string {
  const active = document.activeElement;
  if (active === null || active === document.body) return ON_PAGE_BODY;
  if (active === root) return ON_EDITOR;
  if (active === root.querySelector(CHIP_SELECTOR)) return ON_CHIP;
  if (active.closest('[role="menu"]') !== null) return IN_MENU;
  return `another element (${active.tagName.toLowerCase()})`;
}

function menuAndFocus(root: HTMLElement, name: string): string {
  const menu = screen.queryByRole('menu', { name });
  if (menu === null) return `no menu is open; focus is on ${focusedElement(root)}`;
  if (menu.contains(document.activeElement)) return OPEN_MENU_HOLDS_FOCUS;
  return `the menu is open; focus is on ${focusedElement(root)}`;
}

async function pressContextMenuKeyToOpenMenu(
  root: HTMLElement,
  name: string,
): Promise<HTMLElement> {
  await userEvent.keyboard('{ContextMenu}');
  await expect.poll(() => menuAndFocus(root, name), { timeout: 5_000 }).toBe(OPEN_MENU_HOLDS_FOCUS);
  return screen.getByRole('menu', { name });
}

async function clickControlAfterEditor(): Promise<void> {
  const after = document.body.appendChild(document.createElement('button'));
  after.textContent = 'After the editor';
  onTestFinished(() => {
    after.remove();
  });
  await userEvent.click(after);
  await expect.poll(() => document.activeElement).toBe(after);
}

async function shiftTabOnto(target: HTMLElement): Promise<void> {
  for (let press = 0; press < 6 && document.activeElement !== target; press += 1) {
    const from = document.activeElement;
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    await expect.poll(() => document.activeElement).not.toBe(from);
  }
  expect(document.activeElement).toBe(target);
}

async function chipPreviewShown(): Promise<void> {
  await screen.findByRole('dialog', { name: CHIP_PREVIEW_NAME }, { timeout: 5_000 });
}

function wikiLinkChipLocator(target: string): Locator {
  return page.getByRole('button', { name: `Wiki link: ${target}`, exact: true });
}

async function folderSyncRuns(host: DesktopCloudHost): Promise<void> {
  if (!syncedFolderActive()) {
    host.setBound(true);
    host.setAgent('running');
  }
  await expect.poll(() => syncedFolderActive()).toBe(true);
}

interface OpenedMenu {
  readonly menu: HTMLElement;
  readonly focusedWhenOpened: readonly string[];
  readonly elementsFocusedWhenOpened: readonly (Element | null)[];
}

async function rightClickToOpenMenu(
  root: HTMLElement,
  target: HTMLElement | Locator,
  name: string,
): Promise<OpenedMenu> {
  const focusedWhenOpened: string[] = [];
  const elementsFocusedWhenOpened: (Element | null)[] = [];
  const record = () => {
    focusedWhenOpened.push(focusedElement(root));
    elementsFocusedWhenOpened.push(document.activeElement);
  };
  window.addEventListener('contextmenu', record, true);
  onTestFinished(() => {
    window.removeEventListener('contextmenu', record, true);
  });
  await userEvent.click(target, { button: 'right' });
  const menu = await screen.findByRole('menu', { name }, { timeout: 5_000 });
  await expect.poll(() => menu.contains(document.activeElement)).toBe(true);
  return { menu, focusedWhenOpened, elementsFocusedWhenOpened };
}

function deleteWikiLink(editor: Editor, target: string): void {
  const ranges: { from: number; to: number }[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'wikiLink' && node.attrs.target === target) {
      ranges.push({ from: pos, to: pos + node.nodeSize });
    }
  });
  const [range] = ranges;
  if (range === undefined || ranges.length !== 1) {
    throw new Error(`expected one [[${target}]] link in the document, found ${ranges.length}`);
  }
  editor.view.dispatch(editor.state.tr.delete(range.from, range.to));
}

async function chooseWithKeys(menu: HTMLElement, name: string): Promise<void> {
  const items = within(menu).getAllByRole('menuitem');
  const item = within(menu).getByRole('menuitem', { name });
  for (let press = 0; press <= items.indexOf(item); press += 1) {
    await userEvent.keyboard('{ArrowDown}');
  }
  await expect.poll(() => document.activeElement).toBe(item);
  await userEvent.keyboard('{Enter}');
}

async function menuClosed(): Promise<void> {
  await expect.poll(() => screen.queryAllByRole('menu')).toEqual([]);
}

async function openLinkedDocumentWithKeys(
  host: DesktopCloudHost,
  menu: HTMLElement,
): Promise<void> {
  const opened = [...host.syncedOpens, LINKED_DOCUMENT];
  await chooseWithKeys(menu, 'Open in default app');
  await expect.poll(() => host.syncedOpens).toEqual(opened);
  await menuClosed();
}

function afterPendingFocusWork(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(() => {
      requestAnimationFrame(() => {
        setTimeout(resolve, 0);
      });
    }, 0);
  });
}

function selectedWikiLinkTarget(editor: Editor): string | null {
  const { selection } = editor.state;
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'wikiLink') {
    return null;
  }
  return selection.node.attrs.target;
}

function wikiChip(root: HTMLElement, target: string): HTMLElement {
  const chip = root.querySelector<HTMLElement>(`[data-wiki-link][data-target="${target}"]`);
  if (chip === null) throw new Error(`the [[${target}]] chip has not rendered`);
  return chip;
}

function moveAboveWindowBottom(element: HTMLElement, gap: number): void {
  const spacer = document.createElement('div');
  document.body.prepend(spacer);
  onTestFinished(() => {
    spacer.remove();
  });
  spacer.style.height = `${window.innerHeight - gap - element.getBoundingClientRect().bottom}px`;
  expect(window.innerHeight - element.getBoundingClientRect().bottom).toBeCloseTo(gap, 0);
}

interface ReleasedRightClick {
  readonly menu: HTMLElement;
  readonly menuWidth: number;
  readonly menuHeight: number;
  readonly roomRightOfPointer: number;
  readonly roomBelowPointer: number;
}

async function rightClickThroughRelease(
  target: HTMLElement,
  name: string,
): Promise<ReleasedRightClick> {
  const gesture: {
    menu: HTMLElement | null;
    menuWidth: number;
    menuHeight: number;
    pressedAt: { readonly x: number; readonly y: number } | null;
    released: boolean;
  } = { menu: null, menuWidth: 0, menuHeight: 0, pressedAt: null, released: false };
  const watcher = new MutationObserver(() => {
    if (gesture.menu !== null) return;
    gesture.menu = screen.queryByRole('menu', { name });
    gesture.menuWidth = gesture.menu?.offsetWidth ?? 0;
    gesture.menuHeight = gesture.menu?.offsetHeight ?? 0;
  });
  const press = (event: PointerEvent) => {
    if (event.button === 2) gesture.pressedAt = { x: event.clientX, y: event.clientY };
  };
  const release = (event: PointerEvent) => {
    if (event.button === 2) gesture.released = true;
  };
  watcher.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('pointerdown', press, true);
  window.addEventListener('pointerup', release, true);
  onTestFinished(() => {
    watcher.disconnect();
    window.removeEventListener('pointerdown', press, true);
    window.removeEventListener('pointerup', release, true);
  });

  await userEvent.click(target, { button: 'right' });
  await expect
    .poll(() => ({ released: gesture.released, menuOpened: gesture.menu !== null }))
    .toEqual({ released: true, menuOpened: true });
  await afterPendingFocusWork();

  const { menu, menuWidth, menuHeight, pressedAt } = gesture;
  if (menu === null || pressedAt === null) throw new Error('the right-click was not observed');
  return {
    menu,
    menuWidth,
    menuHeight,
    roomRightOfPointer: window.innerWidth - pressedAt.x,
    roomBelowPointer: window.innerHeight - pressedAt.y,
  };
}

async function revealLinkedDocumentWithPointer(
  host: DesktopCloudHost,
  menu: HTMLElement,
): Promise<void> {
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Reveal in Finder' }));
  await expect.poll(() => host.syncedReveals).toEqual([LINKED_DOCUMENT]);
  await menuClosed();
}

async function emulateMotionPreference(value: 'reduce' | 'no-preference'): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  expect(matchMedia(`(prefers-reduced-motion: ${value})`).matches).toBe(true);
}

function moveToWindowRightEdge(root: HTMLElement, lineWidth: number): void {
  const wrapper = root.parentElement;
  if (wrapper === null) throw new Error('the editor has no wrapper');
  const paddingLeft = wrapper.style.paddingLeft;
  onTestFinished(() => {
    wrapper.style.paddingLeft = paddingLeft;
  });
  wrapper.style.paddingLeft = `${window.innerWidth - lineWidth}px`;
}

const INSTALL_PREVIEW_NAME = /: install$/;

const RESTING_PAST_THE_LINK_PREVIEW_HOVER_DELAY_MS = 1_000;

const PREVIEW_STAYED_CLOSED = 'the link preview stayed closed while the menu was open';
const PREVIEW_OPENED_OVER_MENU = 'the link preview opened while the menu was open';

function linkPreviewOpen(previewName: RegExp): boolean {
  return screen
    .queryAllByRole('dialog', { name: previewName })
    .some((preview) => preview.hasAttribute('data-open'));
}

function recordLinkPreviewWhileMenuOpen(previewName: RegExp): () => string {
  let openedOverMenu = false;
  const check = () => {
    if (openedOverMenu) return;
    if (document.querySelector('[role="menu"][data-state="open"]') === null) return;
    openedOverMenu = linkPreviewOpen(previewName);
  };
  const watcher = new MutationObserver(check);
  watcher.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-state'],
  });
  onTestFinished(() => {
    watcher.disconnect();
  });
  return () => {
    check();
    return openedOverMenu ? PREVIEW_OPENED_OVER_MENU : PREVIEW_STAYED_CLOSED;
  };
}

function restThePointer(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, RESTING_PAST_THE_LINK_PREVIEW_HOVER_DELAY_MS);
  });
}

async function clickWhereTheItemIs(menu: HTMLElement, name: string): Promise<void> {
  await userEvent.click(within(menu).getByRole('menuitem', { name }), { force: true });
}

async function moveOntoLinkBesideMenu(chip: HTMLElement, menu: HTMLElement): Promise<void> {
  const chipBox = chip.getBoundingClientRect();
  const menuBox = menu.getBoundingClientRect();
  const x = (chipBox.left + Math.min(chipBox.right, menuBox.left)) / 2;
  const y = chipBox.top + chipBox.height / 2;
  expect(document.elementFromPoint(x, y)?.closest('[data-wiki-link]')).toBe(chip);
  await userEvent.hover(chip, { position: { x: x - chipBox.left, y: y - chipBox.top } });
}

interface ClosePath {
  readonly how: string;
  readonly close: (host: DesktopCloudHost, menu: HTMLElement) => Promise<void>;
}

const AGENT_STOPS: ClosePath = {
  how: 'the sync agent stops',
  close: async (host) => {
    host.setAgent('could-not-start');
  },
};

const SYNC_TURNED_OFF: ClosePath = {
  how: 'folder sync is turned off',
  close: async (host) => {
    host.setBound(false);
  },
};

const ESCAPE: ClosePath = {
  how: 'Escape is pressed',
  close: async () => {
    await userEvent.keyboard('{Escape}');
  },
};

const CLOSE_PATHS: readonly ClosePath[] = [
  AGENT_STOPS,
  SYNC_TURNED_OFF,
  ESCAPE,
  {
    how: 'Reveal in Finder is chosen by keys',
    close: async (host, menu) => {
      await chooseWithKeys(menu, 'Reveal in Finder');
      await expect.poll(() => host.syncedReveals).toEqual([LINKED_DOCUMENT]);
    },
  },
  {
    how: 'Open in default app is chosen by keys',
    close: async (host, menu) => {
      await chooseWithKeys(menu, 'Open in default app');
      await expect.poll(() => host.syncedOpens).toEqual([LINKED_DOCUMENT]);
    },
  },
];

describe('wiki-link menu focus in a cloud window whose folder sync runs, with real pointer and keyboard input', () => {
  test.each(CLOSE_PATHS)(
    'when $how, a menu opened by right-clicking an unselected wiki chip returns focus to that chip',
    async ({ close }) => {
      const host = installSyncedCloudWindow();
      const { root, chip, plain } = await mountSyncedEditor();
      await userEvent.click(plain);
      await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);

      const { menu, focusedWhenOpened } = await rightClickToOpenMenu(root, chip, 'guides/install');
      expect(focusedWhenOpened).toEqual([ON_CHIP]);

      await close(host, menu);
      await menuClosed();

      await expect.poll(() => focusedElement(root)).toBe(ON_CHIP);
    },
  );

  test('when the sync agent stops, a menu opened by right-clicking an already focused wiki chip returns focus to that chip', async () => {
    const host = installSyncedCloudWindow();
    const { root, chip } = await mountSyncedEditor();
    chip.focus();
    await expect.poll(() => focusedElement(root)).toBe(ON_CHIP);
    await chipPreviewShown();

    const { focusedWhenOpened } = await rightClickToOpenMenu(
      root,
      wikiLinkChipLocator('guides/install'),
      'guides/install',
    );
    expect(focusedWhenOpened).toEqual([ON_CHIP]);

    host.setAgent('could-not-start');
    await menuClosed();

    await expect.poll(() => focusedElement(root)).toBe(ON_CHIP);
  });

  test('when the wiki link is deleted while its menu is open, pressing Escape returns focus to the editor', async () => {
    installSyncedCloudWindow();
    const { editor, root, chip, plain } = await mountSyncedEditor();
    await userEvent.click(plain);
    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);

    const { menu, focusedWhenOpened, elementsFocusedWhenOpened } = await rightClickToOpenMenu(
      root,
      chip,
      'guides/install',
    );
    expect(focusedWhenOpened).toEqual([ON_CHIP]);
    const [chipFocusedWhenOpened] = elementsFocusedWhenOpened;

    deleteWikiLink(editor, 'guides/install');
    await afterPendingFocusWork();
    expect(chipFocusedWhenOpened?.isConnected).toBe(false);
    expect(root.querySelector(CHIP_SELECTOR)).toBeNull();
    expect(menu.isConnected).toBe(true);
    expect(menu.contains(document.activeElement)).toBe(true);

    await userEvent.keyboard('{Escape}');
    await menuClosed();

    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
  });

  test('when the wiki link is deleted while its menu is open and the sync agent stops, focus returns to the editor', async () => {
    const host = installSyncedCloudWindow();
    const { editor, root, chip, plain } = await mountSyncedEditor();
    await userEvent.click(plain);
    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);

    const { menu, focusedWhenOpened, elementsFocusedWhenOpened } = await rightClickToOpenMenu(
      root,
      chip,
      'guides/install',
    );
    expect(focusedWhenOpened).toEqual([ON_CHIP]);
    const [chipFocusedWhenOpened] = elementsFocusedWhenOpened;

    deleteWikiLink(editor, 'guides/install');
    await afterPendingFocusWork();
    expect(chipFocusedWhenOpened?.isConnected).toBe(false);
    expect(root.querySelector(CHIP_SELECTOR)).toBeNull();
    expect(menu.isConnected).toBe(true);
    expect(menu.contains(document.activeElement)).toBe(true);

    host.setAgent('could-not-start');
    await menuClosed();

    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
  });

  test.each([AGENT_STOPS, ESCAPE])(
    'when $how, a menu opened on a wiki chip the user already selected returns focus to the editor',
    async ({ close }) => {
      const host = installSyncedCloudWindow();
      const { root, chip, plain } = await mountSyncedEditor();
      await userEvent.click(plain);
      await userEvent.click(chip);
      await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);

      const { menu, focusedWhenOpened } = await rightClickToOpenMenu(root, chip, 'guides/install');
      expect(focusedWhenOpened).toEqual([ON_EDITOR]);

      await close(host, menu);
      await menuClosed();

      await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
    },
  );

  test('pressing Escape on a file chip menu opened with the caret in the editor returns focus to the editor', async () => {
    installSyncedCloudWindow();
    const { root, plain, fileChip } = await mountSyncedEditor();
    await userEvent.click(plain);
    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);

    const { focusedWhenOpened } = await rightClickToOpenMenu(root, fileChip, 'meeting.pdf');
    expect(focusedWhenOpened).toEqual([ON_EDITOR]);

    await userEvent.keyboard('{Escape}');
    await menuClosed();

    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
  });

  test('pressing outside a wiki-link menu leaves focus on what the press focused', async () => {
    installSyncedCloudWindow();
    const { root, chip, plain } = await mountSyncedEditor();
    const outside = document.body.appendChild(document.createElement('button'));
    outside.textContent = 'Outside';
    onTestFinished(() => {
      outside.remove();
    });
    await userEvent.click(plain);
    await rightClickToOpenMenu(root, chip, 'guides/install');

    await userEvent.click(outside);
    await menuClosed();
    await afterPendingFocusWork();

    expect(document.activeElement).toBe(outside);
  });

  test('after a menu opened by right-clicking a wiki chip closes, a left click on that chip still selects it', async () => {
    installSyncedCloudWindow();
    const { editor, root, chip, plain } = await mountSyncedEditor();
    await userEvent.click(plain);
    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);

    await rightClickToOpenMenu(root, chip, 'guides/install');
    expect(selectedWikiLinkTarget(editor)).toBeNull();

    await userEvent.keyboard('{Escape}');
    await menuClosed();
    await chipPreviewShown();
    await userEvent.click(wikiLinkChipLocator('guides/install'));

    await expect.poll(() => selectedWikiLinkTarget(editor)).toBe('guides/install');
  });
});

describe('file chip menu left open while Reveal and Open leave it, in a cloud window whose folder sync runs, with real keyboard input', () => {
  test.each([AGENT_STOPS, SYNC_TURNED_OFF])(
    'when $how while the arrow keys hold focus on Reveal in Finder, focus moves to a remaining item without an error and the arrow keys keep moving through the menu',
    async ({ close }) => {
      const host = installSyncedCloudWindow();
      const uncaught: string[] = [];
      const recordUncaught = (event: ErrorEvent) => {
        uncaught.push(event.message);
      };
      window.addEventListener('error', recordUncaught);
      onTestFinished(() => {
        window.removeEventListener('error', recordUncaught);
      });
      const { root, plain, fileChip } = await mountSyncedEditor();
      await userEvent.click(plain);
      const { menu } = await rightClickToOpenMenu(root, fileChip, 'meeting.pdf');
      const reveal = within(menu).getByRole('menuitem', { name: 'Reveal in Finder' });
      const items = within(menu).getAllByRole('menuitem');
      for (let press = 0; press <= items.indexOf(reveal); press += 1) {
        await userEvent.keyboard('{ArrowDown}');
      }
      await expect.poll(() => document.activeElement).toBe(reveal);

      await close(host, menu);

      await expect
        .poll(() => within(menu).queryByRole('menuitem', { name: 'Reveal in Finder' }))
        .toBeNull();
      expect(screen.getByRole('menu', { name: 'meeting.pdf' })).toBe(menu);
      expect(within(menu).queryByRole('menuitem', { name: 'Open in default app' })).toBeNull();
      const remaining = within(menu).getAllByRole('menuitem');
      await expect
        .poll(() => remaining.indexOf(document.activeElement as HTMLElement))
        .not.toBe(-1);
      const landedOn = document.activeElement;
      await userEvent.keyboard('{ArrowDown}');
      await expect.poll(() => document.activeElement).not.toBe(landedOn);
      expect(remaining).toContain(document.activeElement);
      expect(uncaught).toEqual([]);
      expect(host.syncedReveals).toEqual([]);
    },
  );
});

describe('wiki-link menu opened with the ContextMenu key on a focused chip in a cloud window whose folder sync runs', () => {
  test.each(CLOSE_PATHS)(
    'after a right-clicked menu closes when $how, the ContextMenu key on the focused chip opens a menu that keeps focus and opens the linked document',
    async ({ close }) => {
      const host = installSyncedCloudWindow();
      const { root, chip, plain } = await mountSyncedEditor();
      await userEvent.click(plain);
      await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
      const { menu: firstMenu } = await rightClickToOpenMenu(root, chip, 'guides/install');
      await close(host, firstMenu);
      await menuClosed();
      await expect.poll(() => focusedElement(root)).toBe(ON_CHIP);
      await folderSyncRuns(host);

      const menu = await pressContextMenuKeyToOpenMenu(root, 'guides/install');
      await openLinkedDocumentWithKeys(host, menu);

      await expect.poll(() => focusedElement(root)).toBe(ON_CHIP);
    },
  );

  test('a keyboard-only user who closes the menu with Escape opens it again with the ContextMenu key and opens the linked document', async () => {
    const host = installSyncedCloudWindow();
    const { root, chip } = await mountSyncedEditor();
    await clickControlAfterEditor();
    await shiftTabOnto(chip);
    await pressContextMenuKeyToOpenMenu(root, 'guides/install');
    await userEvent.keyboard('{Escape}');
    await menuClosed();
    await expect.poll(() => focusedElement(root)).toBe(ON_CHIP);

    const menu = await pressContextMenuKeyToOpenMenu(root, 'guides/install');
    await openLinkedDocumentWithKeys(host, menu);

    await expect.poll(() => focusedElement(root)).toBe(ON_CHIP);
  });

  test.each([AGENT_STOPS, SYNC_TURNED_OFF, ESCAPE])(
    'when $how, the first menu of a fresh editor, opened while the pointer rests on the keyboard-focused chip, keeps focus until then and returns it to the chip',
    async ({ close }) => {
      const host = installSyncedCloudWindow();
      const { root, chip } = await mountSyncedEditor();
      await clickControlAfterEditor();
      await shiftTabOnto(chip);
      await chipPreviewShown();
      await userEvent.hover(chip);
      await expect.poll(() => chip.matches(':hover')).toBe(true);

      const menu = await pressContextMenuKeyToOpenMenu(root, 'guides/install');
      await close(host, menu);
      await menuClosed();

      await expect.poll(() => focusedElement(root)).toBe(ON_CHIP);
    },
  );

  test('when the sync agent stops, the first menu of a fresh editor, opened on a chip focused by script, keeps focus until then and returns it to the chip', async () => {
    const host = installSyncedCloudWindow();
    const { root, chip } = await mountSyncedEditor();
    await clickControlAfterEditor();
    chip.focus();
    await chipPreviewShown();

    await pressContextMenuKeyToOpenMenu(root, 'guides/install');
    host.setAgent('could-not-start');
    await menuClosed();

    await expect.poll(() => focusedElement(root)).toBe(ON_CHIP);
  });
});

interface LinkKind {
  readonly kind: string;
  readonly target: string;
}

const LINK_KINDS: readonly LinkKind[] = [
  { kind: 'exact-path', target: 'guides/install' },
  { kind: 'basename', target: 'install' },
  { kind: 'letter-case', target: 'Guides/Install' },
];

const GAP_ABOVE_WINDOW_BOTTOM = 12;

const LINE_WIDTH_AT_WINDOW_RIGHT_EDGE = 140;

describe('wiki-link menu opened by a right-click near the bottom of a cloud window whose folder sync runs, where the menu cannot fit below the pointer', () => {
  test.each(LINK_KINDS)(
    'with the caret in the editor, a menu opened by right-clicking the $kind link [[$target]] stays open after the button is released, and Reveal in Finder reveals the linked document',
    async ({ target }) => {
      const host = installSyncedCloudWindow();
      const { root, plain } = await mountSyncedEditor(MARKDOWN_WITH_EVERY_LINK_KIND);
      await userEvent.click(plain);
      await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
      const chip = wikiChip(root, target);
      moveAboveWindowBottom(chip, GAP_ABOVE_WINDOW_BOTTOM);

      const opened = await rightClickThroughRelease(chip, target);
      expect(opened.roomRightOfPointer).toBeGreaterThan(opened.menuWidth);
      expect(opened.roomBelowPointer).toBeLessThan(opened.menuHeight);

      expect(menuAndFocus(root, target)).toBe(OPEN_MENU_HOLDS_FOCUS);
      expect(opened.menu.isConnected).toBe(true);
      await revealLinkedDocumentWithPointer(host, opened.menu);
    },
  );

  test('with focus outside the editor, a menu opened by right-clicking the exact-path link [[guides/install]] stays open after the button is released, and Reveal in Finder reveals the linked document', async () => {
    const host = installSyncedCloudWindow();
    const { root, chip } = await mountSyncedEditor(MARKDOWN_WITH_EVERY_LINK_KIND);
    await clickControlAfterEditor();
    moveAboveWindowBottom(chip, GAP_ABOVE_WINDOW_BOTTOM);

    const opened = await rightClickThroughRelease(chip, 'guides/install');
    expect(opened.roomRightOfPointer).toBeGreaterThan(opened.menuWidth);
    expect(opened.roomBelowPointer).toBeLessThan(opened.menuHeight);

    expect(menuAndFocus(root, 'guides/install')).toBe(OPEN_MENU_HOLDS_FOCUS);
    expect(opened.menu.isConnected).toBe(true);
    await revealLinkedDocumentWithPointer(host, opened.menu);
  });

  test('with room for the menu below the pointer, a menu opened by right-clicking the exact-path link [[guides/install]] stays open after the button is released, and Reveal in Finder reveals the linked document', async () => {
    const host = installSyncedCloudWindow();
    const { root, chip, plain } = await mountSyncedEditor(MARKDOWN_WITH_EVERY_LINK_KIND);
    await userEvent.click(plain);
    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);

    const opened = await rightClickThroughRelease(chip, 'guides/install');
    expect(opened.roomRightOfPointer).toBeGreaterThan(opened.menuWidth);
    expect(opened.roomBelowPointer).toBeGreaterThan(opened.menuHeight);

    expect(menuAndFocus(root, 'guides/install')).toBe(OPEN_MENU_HOLDS_FOCUS);
    expect(opened.menu.isConnected).toBe(true);
    await revealLinkedDocumentWithPointer(host, opened.menu);
  });

  test('under reduced motion, with the caret in the editor, a menu opened by right-clicking the basename link [[install]] near the right edge, where the menu shifts left over the pointer, stays open after the button is released, and Reveal in Finder reveals the linked document', async () => {
    await emulateMotionPreference('reduce');
    const host = installSyncedCloudWindow();
    const { root, plain } = await mountSyncedEditor(MARKDOWN_WITH_EVERY_LINK_KIND);
    await userEvent.click(plain);
    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
    moveToWindowRightEdge(root, LINE_WIDTH_AT_WINDOW_RIGHT_EDGE);
    const chip = wikiChip(root, 'install');
    moveAboveWindowBottom(chip, GAP_ABOVE_WINDOW_BOTTOM);

    const opened = await rightClickThroughRelease(chip, 'install');
    expect(opened.roomRightOfPointer).toBeLessThan(opened.menuWidth);
    expect(opened.roomBelowPointer).toBeLessThan(opened.menuHeight);

    expect(menuAndFocus(root, 'install')).toBe(OPEN_MENU_HOLDS_FOCUS);
    expect(opened.menu.isConnected).toBe(true);
    await revealLinkedDocumentWithPointer(host, opened.menu);
  });
});

describe('wiki-link menu left open while the pointer rests past the link preview hover delay, in a cloud window whose folder sync runs', () => {
  test('under default motion, a menu opened by right-clicking the basename link [[install]] near the bottom-right corner, where it opens above the pointer and shifts left over it, keeps the link preview closed while the pointer rests still, and a click on Reveal in Finder reveals the linked document', async () => {
    await emulateMotionPreference('no-preference');
    const host = installSyncedCloudWindow();
    const { root, plain } = await mountSyncedEditor(MARKDOWN_WITH_EVERY_LINK_KIND);
    await userEvent.click(plain);
    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
    moveToWindowRightEdge(root, LINE_WIDTH_AT_WINDOW_RIGHT_EDGE);
    const chip = wikiChip(root, 'install');
    moveAboveWindowBottom(chip, GAP_ABOVE_WINDOW_BOTTOM);
    const previewOverMenu = recordLinkPreviewWhileMenuOpen(INSTALL_PREVIEW_NAME);

    const opened = await rightClickThroughRelease(chip, 'install');
    expect(opened.roomRightOfPointer).toBeLessThan(opened.menuWidth);
    expect(opened.roomBelowPointer).toBeLessThan(opened.menuHeight);
    await restThePointer();

    expect.soft(previewOverMenu()).toBe(PREVIEW_STAYED_CLOSED);
    await clickWhereTheItemIs(opened.menu, 'Reveal in Finder');
    await expect.poll(() => host.syncedReveals).toEqual([LINKED_DOCUMENT]);
    await menuClosed();
  });

  test('under default motion, a menu opened by right-clicking the basename link [[install]] near the bottom-right corner closes on one Escape after the pointer rests still, and focus returns to the link', async () => {
    await emulateMotionPreference('no-preference');
    installSyncedCloudWindow();
    const { root, plain } = await mountSyncedEditor(MARKDOWN_WITH_EVERY_LINK_KIND);
    await userEvent.click(plain);
    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
    moveToWindowRightEdge(root, LINE_WIDTH_AT_WINDOW_RIGHT_EDGE);
    const chip = wikiChip(root, 'install');
    moveAboveWindowBottom(chip, GAP_ABOVE_WINDOW_BOTTOM);

    const opened = await rightClickThroughRelease(chip, 'install');
    expect(opened.roomRightOfPointer).toBeLessThan(opened.menuWidth);
    expect(opened.roomBelowPointer).toBeLessThan(opened.menuHeight);
    await restThePointer();

    await userEvent.keyboard('{Escape}');
    await menuClosed();
    await expect.poll(() => document.activeElement).toBe(chip);
  });

  test('a menu opened below the pointer on the exact-path link [[guides/install]] keeps the link preview closed while the pointer goes back onto the link and rests, and a click on Open in default app opens the linked document', async () => {
    await emulateMotionPreference('no-preference');
    const host = installSyncedCloudWindow();
    const { root, chip, plain } = await mountSyncedEditor(MARKDOWN_WITH_EVERY_LINK_KIND);
    await userEvent.click(plain);
    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
    const previewOverMenu = recordLinkPreviewWhileMenuOpen(CHIP_PREVIEW_NAME);

    const opened = await rightClickThroughRelease(chip, 'guides/install');
    expect(opened.roomBelowPointer).toBeGreaterThan(opened.menuHeight);
    await userEvent.hover(
      within(opened.menu).getByRole('menuitem', { name: 'Open in default app' }),
    );
    await moveOntoLinkBesideMenu(chip, opened.menu);
    await restThePointer();

    expect.soft(previewOverMenu()).toBe(PREVIEW_STAYED_CLOSED);
    await clickWhereTheItemIs(opened.menu, 'Open in default app');
    await expect.poll(() => host.syncedOpens).toEqual([LINKED_DOCUMENT]);
    await menuClosed();
  });

  test('a menu opened below the pointer on the exact-path link [[guides/install]] keeps the preview of the basename link [[install]] closed while the pointer rests on that other link, and one Escape closes the menu', async () => {
    await emulateMotionPreference('no-preference');
    installSyncedCloudWindow();
    const { root, chip, plain } = await mountSyncedEditor(MARKDOWN_WITH_EVERY_LINK_KIND);
    await userEvent.click(plain);
    await expect.poll(() => focusedElement(root)).toBe(ON_EDITOR);
    const otherLink = wikiChip(root, 'install');
    const previewOverMenu = recordLinkPreviewWhileMenuOpen(INSTALL_PREVIEW_NAME);

    const opened = await rightClickThroughRelease(chip, 'guides/install');
    expect(opened.roomBelowPointer).toBeGreaterThan(opened.menuHeight);
    await moveOntoLinkBesideMenu(otherLink, opened.menu);
    await restThePointer();

    expect.soft(previewOverMenu()).toBe(PREVIEW_STAYED_CLOSED);
    await userEvent.keyboard('{Escape}');
    await menuClosed();
  });

  test('under reduced motion, a menu opened by right-clicking the already focused basename link [[install]] near the bottom-right corner as the pointer arrives keeps the link preview closed while the pointer rests, and a click on Reveal in Finder reveals the linked document', async () => {
    await emulateMotionPreference('reduce');
    const host = installSyncedCloudWindow();
    const { root } = await mountSyncedEditor(MARKDOWN_WITH_EVERY_LINK_KIND);
    await clickControlAfterEditor();
    moveToWindowRightEdge(root, LINE_WIDTH_AT_WINDOW_RIGHT_EDGE);
    const chip = wikiChip(root, 'install');
    moveAboveWindowBottom(chip, GAP_ABOVE_WINDOW_BOTTOM);
    chip.focus();
    await expect.poll(() => linkPreviewOpen(INSTALL_PREVIEW_NAME)).toBe(true);
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => linkPreviewOpen(INSTALL_PREVIEW_NAME)).toBe(false);
    expect(document.activeElement).toBe(chip);
    const previewOverMenu = recordLinkPreviewWhileMenuOpen(INSTALL_PREVIEW_NAME);

    const opened = await rightClickThroughRelease(chip, 'install');
    expect(opened.roomRightOfPointer).toBeLessThan(opened.menuWidth);
    expect(opened.roomBelowPointer).toBeLessThan(opened.menuHeight);
    await restThePointer();

    expect.soft(previewOverMenu()).toBe(PREVIEW_STAYED_CLOSED);
    await clickWhereTheItemIs(opened.menu, 'Reveal in Finder');
    await expect.poll(() => host.syncedReveals).toEqual([LINKED_DOCUMENT]);
    await menuClosed();
  });

  test('with no menu open, resting the pointer on the basename link [[install]] near the bottom-right corner under default motion opens the link preview', async () => {
    await emulateMotionPreference('no-preference');
    installSyncedCloudWindow();
    const { root, plain } = await mountSyncedEditor(MARKDOWN_WITH_EVERY_LINK_KIND);
    await userEvent.click(plain);
    moveToWindowRightEdge(root, LINE_WIDTH_AT_WINDOW_RIGHT_EDGE);
    const chip = wikiChip(root, 'install');
    moveAboveWindowBottom(chip, GAP_ABOVE_WINDOW_BOTTOM);
    expect(linkPreviewOpen(INSTALL_PREVIEW_NAME)).toBe(false);

    await userEvent.hover(chip);

    await expect.poll(() => linkPreviewOpen(INSTALL_PREVIEW_NAME), { timeout: 5_000 }).toBe(true);
  });

  test('after a menu opened by right-clicking the exact-path link [[guides/install]] closes on a press outside it, resting the pointer on the link opens the link preview', async () => {
    installSyncedCloudWindow();
    const { root, chip, plain } = await mountSyncedEditor();
    const outside = document.body.appendChild(document.createElement('button'));
    outside.textContent = 'Outside';
    onTestFinished(() => {
      outside.remove();
    });
    await userEvent.click(plain);
    await rightClickToOpenMenu(root, chip, 'guides/install');
    await userEvent.click(outside);
    await menuClosed();
    await expect.poll(() => linkPreviewOpen(CHIP_PREVIEW_NAME)).toBe(false);

    await userEvent.hover(chip);

    await expect.poll(() => linkPreviewOpen(CHIP_PREVIEW_NAME), { timeout: 5_000 }).toBe(true);
  });

  test("after the editor's plugins are reconfigured while a menu opened by right-clicking the exact-path link [[guides/install]] is open, the menu is gone and resting the pointer on the link opens the link preview", async () => {
    installSyncedCloudWindow();
    const { editor, root, chip, plain } = await mountSyncedEditor();
    await userEvent.click(plain);
    await rightClickToOpenMenu(root, chip, 'guides/install');

    const addedPlugin = new PluginKey('reconfigured-while-menu-open');
    editor.registerPlugin(new Plugin({ key: addedPlugin }));
    onTestFinished(() => {
      editor.unregisterPlugin(addedPlugin);
    });
    await menuClosed();
    await parkPointerAwayFromEditor();
    await expect.poll(() => linkPreviewOpen(CHIP_PREVIEW_NAME)).toBe(false);

    await userEvent.hover(wikiChip(root, 'guides/install'));

    await expect.poll(() => linkPreviewOpen(CHIP_PREVIEW_NAME), { timeout: 5_000 }).toBe(true);
  });
});

interface DriverPoint {
  readonly x: number;
  readonly y: number;
}

type AssetMenuTrace = ReturnType<typeof createAssetMenuTrace>;

function createAssetMenuTrace() {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const inputs: string[] = [];
  const handler: string[] = [];
  const lifecycle: string[] = [];
  const mountedMenus = new Set<Element>();
  const describeElement = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return String(target);
    return [
      target.localName,
      target.getAttribute('data-testid'),
      target.getAttribute('role'),
      target.closest(CHIP_SELECTOR) ? CHIP_SELECTOR : null,
    ]
      .filter(Boolean)
      .join(' ');
  };
  const menuSelector = '[data-slot="dropdown-menu-content"][role="menu"]';
  function recordMenus(nodes: NodeList, mounted: boolean) {
    for (const node of nodes) {
      if (!(node instanceof Element)) continue;
      const menus = node.matches(menuSelector) ? [node] : node.querySelectorAll(menuSelector);
      for (const menu of menus) {
        if (mountedMenus.has(menu) === mounted) continue;
        if (mounted) mountedMenus.add(menu);
        else mountedMenus.delete(menu);
        lifecycle.push(
          `${elapsed()} ms ${mounted ? 'mounted' : 'unmounted'} ${menu.getAttribute('aria-label')}`,
        );
      }
    }
  }
  const recordMutations = (changes: MutationRecord[]) => {
    for (const change of changes) {
      recordMenus(change.removedNodes, false);
      recordMenus(change.addedNodes, true);
    }
  };
  const observer = new MutationObserver(recordMutations);
  const eventTypes = ['pointerdown', 'pointerup', 'contextmenu'] as const;
  return {
    observe(chip: HTMLElement) {
      const recordInput = (event: MouseEvent) => {
        if (!event.isTrusted || event.button !== 2) return;
        let input = `${elapsed()} ms ${event.type} ${describeElement(event.target)}`;
        if (event.type === 'pointerdown' && !event.composedPath().includes(chip)) {
          const { left, top, right, bottom } = chip.getBoundingClientRect();
          input += ` clientX=${event.clientX} clientY=${event.clientY}`;
          input += ` chipRect(left=${left}, top=${top}, right=${right}, bottom=${bottom})`;
        }
        inputs.push(input);
      };
      for (const type of eventTypes) window.addEventListener(type, recordInput, true);
      observer.observe(document.body, { childList: true, subtree: true });
      onTestFinished(() => {
        for (const type of eventTypes) window.removeEventListener(type, recordInput, true);
        observer.disconnect();
      });
    },
    recordHandler: (decision: string) => handler.push(`${elapsed()} ms ${decision}`),
    failureMessage() {
      recordMutations(observer.takeRecords());
      return JSON.stringify({ inputs, handler, lifecycle }, null, 2);
    },
  };
}

function traceAssetMenuHandler(plugin: Plugin, trace: AssetMenuTrace): void {
  const createView = plugin.spec.view;
  if (!createView) return;
  plugin.spec.view = (view) => {
    const { dom } = view;
    const add = dom.addEventListener;
    let removeTrace: (() => void) | undefined;
    const registration = vi
      .spyOn(dom, 'addEventListener')
      .mockImplementation((type, listener, options) => {
        if (type !== 'contextmenu' || typeof listener !== 'function') {
          add.call(dom, type, listener, options);
          return;
        }
        const traced: EventListener = (event) => {
          if (!(event instanceof MouseEvent) || !event.isTrusted || event.button !== 2) {
            listener.call(dom, event);
            return;
          }
          trace.recordHandler('entered');
          const preventDefault = vi.spyOn(event, 'preventDefault');
          try {
            listener.call(dom, event);
            trace.recordHandler(
              preventDefault.mock.calls.length ? 'handled (preventDefault)' : 'declined',
            );
          } finally {
            preventDefault.mockRestore();
          }
        };
        add.call(dom, type, traced, options);
        removeTrace = () => dom.removeEventListener(type, traced, options);
        trace.recordHandler('registered');
      });
    try {
      const hooks = createView.call(plugin.spec, view);
      return {
        ...hooks,
        destroy() {
          try {
            hooks.destroy?.();
          } finally {
            removeTrace?.();
          }
        },
      };
    } finally {
      registration.mockRestore();
    }
  };
}

function centerOf(element: Element): DriverPoint {
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

function inTopFrame(point: DriverPoint): DriverPoint {
  let { x, y } = point;
  let frame: Window = window;
  while (frame.frameElement instanceof HTMLElement) {
    const element = frame.frameElement;
    const box = element.getBoundingClientRect();
    const scale = element.offsetWidth === 0 ? 1 : box.width / element.offsetWidth;
    x = box.left + (element.clientLeft + x) * scale;
    y = box.top + (element.clientTop + y) * scale;
    frame = frame.parent;
  }
  return { x, y };
}

async function driveMouse(
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
  point: DriverPoint,
  button: 'none' | 'left' | 'right',
  buttons: number,
): Promise<void> {
  const { x, y } = inTopFrame(point);
  await cdp().send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    button,
    buttons,
    clickCount: type === 'mouseMoved' ? 0 : 1,
  });
}

async function chipBlockSettled(chip: HTMLElement): Promise<void> {
  const block =
    chip.closest<HTMLElement>(`.${OK_CHUNK_WRAPPER_CLASS}`) ??
    expect.unreachable('the chip sits in a top-level editor block');
  await vi.waitFor(() => {
    expect(block.hasAttribute('data-ok-fresh-block')).toBe(false);
    expect(block.getAnimations()).toEqual([]);
  });
}

describe('asset context menu actions', () => {
  test('releasing the right button over an item does not choose it, while a primary release still does', async () => {
    const host = installSyncedCloudWindow();
    const trace = createAssetMenuTrace();
    const { chip } = await mountSyncedEditor(MARKDOWN, trace);
    trace.observe(chip);
    await chipBlockSettled(chip);
    const moveAt = centerOf(chip);
    await driveMouse('mouseMoved', moveAt, 'none', 0);
    const pressedAt = await vi.waitFor(() => {
      const point = centerOf(chip);
      expect(chip.contains(document.elementFromPoint(point.x, point.y))).toBe(true);
      return point;
    });
    await driveMouse('mousePressed', pressedAt, 'right', 2);
    const menu = await screen.findByRole(
      'menu',
      { name: 'guides/install' },
      {
        timeout: 5_000,
        onTimeout(error) {
          const [summary, ...details] = error.message.split('\n');
          const failure = new Error(
            `${summary}\n\nAsset context menu trace:\n${trace.failureMessage()}\n${details.join('\n')}`,
          );
          failure.name = error.name;
          return failure;
        },
      },
    );
    const reveal = within(menu).getByRole('menuitem', { name: 'Reveal in Finder' });
    const overItem = centerOf(reveal);
    await driveMouse('mouseMoved', overItem, 'right', 2);
    await expect.poll(() => reveal.hasAttribute('data-highlighted')).toBe(true);
    await driveMouse('mouseReleased', overItem, 'right', 0);
    await afterPendingFocusWork();
    expect(host.syncedReveals).toEqual([]);
    expect(screen.getByRole('menu', { name: 'guides/install' })).toBe(menu);

    await driveMouse('mousePressed', overItem, 'left', 1);
    await driveMouse('mouseReleased', overItem, 'left', 0);
    await expect.poll(() => host.syncedReveals).toEqual([LINKED_DOCUMENT]);
    await menuClosed();
  });
});

describe('image menu Open in new tab', () => {
  test.each([
    { name: 'c#-snippets.png', encodedPath: 'notes%2Fc%23-snippets.png' },
    { name: 'what?.png', encodedPath: 'notes%2Fwhat%3F.png' },
    { name: 'plain.png', encodedPath: 'notes%2Fplain.png' },
  ])('opens the original served image URL for $name', async ({ name, encodedPath }) => {
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });
    vi.stubGlobal('okDesktop', undefined);
    const openWindow = vi.spyOn(window, 'open').mockReturnValue(null);
    expect(isCloudBrain()).toBe(false);
    renderWithI18n(
      <AssetContextMenu
        request={{
          id: 1,
          x: 10,
          y: 10,
          target: { kind: 'image', relPath: `notes/${name}`, title: name },
          restoreFocus: vi.fn(),
        }}
        onClose={vi.fn()}
      />,
    );
    const menu = await screen.findByRole('menu', { name });
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Open in new tab' }));
    await expect
      .poll(() => openWindow.mock.calls)
      .toEqual([
        [
          new URL(`/v1/brains/local/assets/download?path=${encodedPath}`, window.location.href)
            .href,
          '_blank',
          'noopener,noreferrer',
        ],
      ]);
  });
});

describe('image menu in single-file sessions', () => {
  const SHARED_FILE: FileAccess = {
    kind: 'file',
    workspaceId: 'review-team',
    brainId: '11111111-2222-4333-8444-555555555555',
    documentId: '22222222-2222-4333-8444-555555555555',
    documentPath: 'trip-notes',
    docExt: '.md',
    principalId: 'principal-guest',
    capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
      .capabilities,
  };

  function serveConfig(singleFile: boolean): { readonly asked: () => number } {
    let asked = 0;
    stubApiRoutes({
      '/v1/brains/local/bootstrap': () => {
        asked += 1;
        return Response.json({ collabUrl: null, previewUrl: null, port: 0, singleFile });
      },
    });
    return { asked: () => asked };
  }

  function renderImageMenu(fileAccess: FileAccess | null): void {
    onTestFinished(() => {
      vi.unstubAllGlobals();
      switchBrainScope(getBrainScope());
    });
    vi.stubGlobal('okDesktop', undefined);
    renderWithI18n(
      <FileAccessContext value={fileAccess}>
        <SingleFileModeProvider>
          <AssetContextMenu
            request={{
              id: 1,
              x: 10,
              y: 10,
              target: { kind: 'image', relPath: 'photo.jpg', title: 'photo.jpg' },
              restoreFocus: vi.fn(),
            }}
            onClose={vi.fn()}
          />
        </SingleFileModeProvider>
      </FileAccessContext>,
    );
  }

  async function menuItemNames(): Promise<string[]> {
    const menu = await screen.findByRole('menu', { name: 'photo.jpg' });
    return within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent ?? '');
  }

  test('a browser single-file session offers no Open in new tab and keeps Copy link and Copy relative path', async () => {
    serveConfig(true);
    renderImageMenu(null);

    await expect.poll(menuItemNames).toEqual(['Copy link', 'Copy relative path']);
  });

  test('a browser brain session keeps Open in new tab', async () => {
    const config = serveConfig(false);
    renderImageMenu(null);

    await expect(readSharedApiConfig()).resolves.toMatchObject({ status: 'ok' });
    expect(config.asked()).toBe(1);
    expect(await menuItemNames()).toEqual([
      'Open in new tab',
      'Copy link',
      'Copy relative path',
      'Show in sidebar',
    ]);
  });

  test('a Cloud file share gets the file-share menu, not the single-file one', async () => {
    const config = serveConfig(true);
    renderImageMenu(SHARED_FILE);

    expect(await menuItemNames()).toEqual(['Copy relative path']);
    expect(config.asked()).toBe(0);
  });
});
