import { DocumentListEntrySchema } from '@inkeep/openknowledge-core';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { readIn } from '@/cloud-web/local-brain-page.test-helper';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import { __resetCloudUploadQueueForTests } from '@/editor/image-upload/cloud-upload-queue';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { OFFLINE_GRACE_MS } from '@/lib/cloud-connection';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { createQueryClient } from '@/lib/data/query-client';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { listOfflineAssets, saveOfflineAsset } from '@/lib/offline-assets';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { deviceBrainSettingsKey } from '@/settings/root/settings-root';
import { exposedAccessibilityNodes } from '@/test-utils/chromium-accessibility.test-helper';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { offlineRenameEvent } from '../../../../test-support/offline-rename.test-helper';
import type { UploadFileStatus } from '../../../daemon/src/events';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { markContrast } from '../../tests/foundation/painted-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { applyTheme, withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { fillContrast } from '../../tests/foundation/theme-contrast.test-helper';
import {
  BRAIN,
  brain,
  type CloudBrainHost,
  closeCloudBrainWindow,
  defaultListing,
  docContext,
  expectAdjacentOptions,
  fixture,
  issued,
  listedPages,
  openCloudBrainWindow,
  row,
  served,
  source,
  treeRoot,
  unsyncedWorkListeners,
} from './FileTree.row-descriptions.test-helper';
import {
  fileMovedAnswer,
  fixtureId,
  namespaceListingResponse,
  parseNamespaceRequest,
} from './file-tree-namespace.test-helper';
import { holdPendingTreeRemoval } from './file-tree-pending-removals';
import { SyncStatusIndicator } from './SyncStatusDot';

vi.mock('next-themes', () => ({
  useTheme: () => ({
    resolvedTheme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
  }),
}));
vi.mock('@/editor/DocumentContext', () => ({ useDocumentContext: () => docContext }));
vi.mock('@/components/PageListContext', () => ({ usePageList: () => listedPages() }));
vi.mock('./FileSidebarProvider', () => ({
  useFileSidebar: () => ({ notifySidebarFileSelected() {} }),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('./sidebar-hover-prewarm', () => ({ cancelHoverPrewarm() {}, scheduleHoverPrewarm() {} }));

withAppStylesheet();

const LOCAL_DESCRIPTION = 'Only on this computer';
const OFFLINE_DESCRIPTION = 'It opens once the cloud can be reached.';

let host: CloudBrainHost;

beforeEach(async () => {
  host = await openCloudBrainWindow();
});

afterEach(closeCloudBrainWindow);

async function goOffline(): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const timersBeforeDisconnect = vi.getTimerCount();
  source.set('disconnected');
  expect(vi.getTimerCount()).toBeGreaterThan(timersBeforeDisconnect);
  await act(async () => vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS));
  vi.useRealTimers();
  expect(screen.getByRole('status', { name: 'connection' }).textContent).toBe('offline');
}

async function refreshAvailability() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  expect(unsyncedWorkListeners.size).toBeGreaterThan(0);
  for (const listener of unsyncedWorkListeners) listener();
  await act(async () => vi.runOnlyPendingTimersAsync());
  vi.useRealTimers();
}

function savePageInClosedFolder() {
  served.savedDocs.add('archive/saved.md');
  served.listing = [
    ...defaultListing,
    DocumentListEntrySchema.parse({
      kind: 'document',
      documentPath: 'archive/saved.md',
      docExt: '.md',
      path: 'archive/saved.md',
    }),
  ];
}

async function saveRemotePdf(version: string): Promise<void> {
  const network = window.fetch;
  vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), window.location.href);
    if (!url.pathname.endsWith('/assets/download')) return network(input, init);
    const response = new Response('%PDF', { headers: { 'content-type': 'application/pdf' } });
    Object.defineProperty(response, 'url', { value: url.href });
    return response;
  });
  expect(await saveOfflineAsset({ path: 'remote.pdf', version, size: 10 })).toBe('cached');
  vi.mocked(window.fetch).mockRestore();
  expect(await listOfflineAssets()).toEqual(new Map([['remote.pdf', version]]));
}

function visibleCaption(element: HTMLElement): string {
  const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let caption = '';
  for (let node = text.nextNode(); node; node = text.nextNode()) {
    if (node.parentElement?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      caption += node.textContent;
    }
  }
  return caption.trim();
}
test('Files follows an offline rename across listing refresh, undo and settlement', async () => {
  const oldPath = offlineRenameEvent.status.from;
  const newPath = offlineRenameEvent.relPath;
  const file = (path: string) =>
    DocumentListEntrySchema.parse({
      kind: 'asset',
      path,
      assetExt: 'pdf',
      mediaKind: 'pdf',
      referencedBy: [],
    });
  const otherCopy = file(`other/${oldPath}`);
  served.listing = [file(oldPath), otherCopy];
  host.relay.observe(BRAIN, offlineRenameEvent, 'folder');
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  renderWithI18n(fixture(queries));
  const at = (path: string) =>
    treeRoot().querySelectorAll(`[data-type="item"][data-item-path="${path}"]`);
  await waitFor(() =>
    expect(row(newPath).getAttribute('data-ok-upload-state')).toBe('pending-rename'),
  );
  await waitFor(() => expect(row('.env').checkVisibility()).toBe(true));
  expect(at(oldPath)).toHaveLength(0);

  expect(row(newPath).querySelector('[data-ok-status-mark="gray"]')).toBeVisible();
  const renamed = await inspectStatus(newPath, 'Rename waiting');
  expect(renamed.getByRole('heading').elements()).toHaveLength(1);
  await expect
    .element(renamed.getByText('The new name reaches the brain once the cloud can be reached.'))
    .toBeVisible();
  await userEvent.keyboard('{Escape}');

  await page.getByRole('treeitem', { name: 'other', exact: true }).click();
  await waitFor(() => expect(row(`other/${oldPath}`).checkVisibility()).toBe(true));
  served.listing = [file(oldPath), otherCopy, file('another.pdf')];
  act(() => emitDocumentsChanged(['files'], { dirs: [''] }));
  await waitFor(() => expect(row('another.pdf').checkVisibility()).toBe(true));
  expect(at(oldPath)).toHaveLength(0);
  expect(at(newPath)).toHaveLength(1);

  act(() => host.relay.removed(BRAIN, newPath));
  await waitFor(() => expect(row(oldPath).checkVisibility()).toBe(true));
  expect(at(newPath)).toHaveLength(0);
  act(() => host.relay.observe(BRAIN, offlineRenameEvent, 'folder'));
  await waitFor(() =>
    expect(row(newPath).getAttribute('data-ok-upload-state')).toBe('pending-rename'),
  );
  expect(at(oldPath)).toHaveLength(0);

  served.listing = [file(newPath), file('settled.pdf')];
  act(() => emitDocumentsChanged(['files'], { dirs: [''] }));
  await waitFor(() => expect(row('settled.pdf').checkVisibility()).toBe(true));
  expect(at(newPath)).toHaveLength(1);
  expect(at(oldPath)).toHaveLength(0);
  act(() =>
    host.relay.observe(
      BRAIN,
      { kind: 'upload-status', relPath: newPath, status: { kind: 'gone' } },
      'folder',
    ),
  );
  await waitFor(() => expect(row(newPath).hasAttribute('data-ok-upload-state')).toBe(false));
  expect(at(newPath)).toHaveLength(1);
  expect(at(oldPath)).toHaveLength(0);
});

test('a rename seed without a source keeps the listed file beside its waiting new name', async () => {
  host.assetStatusSeed.mockResolvedValueOnce([
    {
      kind: 'status',
      root: 'folder',
      relPath: 'renamed.pdf',
      status: { kind: 'pending-rename' },
    },
  ]);
  const client = createQueryClient();
  onTestFinished(() => client.clear());
  renderWithI18n(fixture(client));
  const oldFile = page.getByRole('treeitem', { name: 'remote.pdf', exact: true });
  const newFile = page.getByRole('treeitem', { name: 'renamed.pdf, Rename waiting', exact: true });
  await expect.element(newFile).toBeVisible();
  await expect.element(oldFile).toBeVisible();
  expect(newFile.elements()).toHaveLength(1);
  expect(oldFile.elements()).toHaveLength(1);
  expect(newFile.element().querySelector('[data-ok-status-mark="gray"] > span')).toBeVisible();
});

test('Shift+F10 opens the paused file’s status and its available actions before ordinary commands', async () => {
  host.relay.observe(
    BRAIN,
    {
      kind: 'upload-status',
      relPath: 'Paused.pdf',
      status: { kind: 'leg-paused', cause: 'storage-full' },
    },
    'folder',
  );
  const client = createQueryClient();
  onTestFinished(() => client.clear());
  renderWithI18n(fixture(client));
  const file = page.getByRole('treeitem', { name: 'Paused.pdf, Waiting to upload' });
  await expect.element(file).toBeVisible();
  const neighbor = page.getByRole('treeitem', { name: 'remote.pdf', exact: true });
  await expect.element(neighbor).toBeVisible();
  neighbor.element().focus();
  expect(treeRoot().activeElement).toBe(neighbor.element());
  expect(file.element().matches(':hover')).toBe(false);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await act(async () => {
    await userEvent.keyboard('{ArrowUp}');
  });
  expect(treeRoot().activeElement).toBe(file.element());
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(page.getByRole('dialog').query()).toBeNull();
  vi.useRealTimers();
  await userEvent.keyboard('{Shift>}{F10}{/Shift}');
  const menu = await screen.findByRole('menu');
  const group = within(menu).getByRole('group', { name: 'Waiting to upload' });
  expect(group).toBe(menu.firstElementChild);
  expect(
    within(group)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual(['Open containing folder', 'Remove']);
  expect(
    within(group)
      .getByRole('menuitem', { name: 'Open containing folder' })
      .getAttribute('aria-describedby'),
  ).toBe(within(group).getByText("The cloud is out of storage. It uploads once there's room.").id);
  expect(within(menu).getAllByRole('menuitem', { name: 'Remove' })).toHaveLength(1);
  expect(group.nextElementSibling?.getAttribute('role')).toBe('separator');
  expect(within(menu).getByRole('menuitem', { name: /copy relative path/i })).toBeTruthy();
});

test('a pointer that is no longer on the status mark when its rest delay ends opens no status box', async () => {
  host.relay.observe(
    BRAIN,
    {
      kind: 'upload-status',
      relPath: 'Paused.pdf',
      status: { kind: 'leg-paused', cause: 'storage-full' },
    },
    'folder',
  );
  const client = createQueryClient();
  onTestFinished(() => client.clear());
  renderWithI18n(fixture(client));
  const file = page.getByRole('treeitem', { name: 'Paused.pdf, Waiting to upload' });
  await expect.element(file).toBeVisible();
  await commands.parkPointerOutsideViewport();
  const mark = issued(
    file.element().querySelector<HTMLElement>('[data-ok-status-mark]') ?? undefined,
  );
  expect(mark.matches(':hover')).toBe(false);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await act(async () => {
    mark.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, composed: true, pointerType: 'mouse' }),
    );
  });
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(page.getByRole('dialog').query()).toBeNull();
});

test('Chromium exposes the actual file name and the reason its sync failed', async () => {
  host.relay.observe(
    BRAIN,
    {
      kind: 'upload-status',
      relPath: 'Screen recording.mov',
      status: { kind: 'held', reason: 'too-large' },
    },
    'folder',
  );
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  renderWithI18n(fixture(queries));
  await waitFor(() =>
    expect(row('Screen recording.mov').getAttribute('data-ok-upload-state')).toBe('failed'),
  );
  const rows = (await exposedAccessibilityNodes()).filter(
    (node) => node.role?.value === 'treeitem',
  );
  expect(rows.map((node) => [node.name?.value, node.description?.value])).toContainEqual([
    "Screen recording.mov, Couldn't sync Screen recording.mov",
    'This file is too large to upload',
  ]);
});

test('the resting Files labels distinguish a README page from its namesake stored file', async () => {
  served.listing = DocumentListEntrySchema.array().parse([
    { kind: 'document', documentPath: 'README.md', docExt: '.md', path: 'README.md' },
    {
      kind: 'asset',
      path: 'README',
      assetExt: '',
      docExt: 'text',
      mediaKind: 'text',
      referencedBy: [],
    },
  ]);
  const queryClient = createQueryClient();
  onTestFinished(() => queryClient.clear());
  renderWithI18n(fixture(queryClient));

  await waitFor(() => {
    expect(row('README.md').checkVisibility()).toBe(true);
    expect(row('README').checkVisibility()).toBe(true);
  });
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const pageCaption = visibleCaption(row('README.md'));
  const fileCaption = visibleCaption(row('README'));
  expect(pageCaption).toContain('README');
  expect(fileCaption).toContain('README');
  expect(fileCaption).toContain('File');
  expect(pageCaption).not.toContain('File');
  expect(pageCaption).not.toBe(fileCaption);
});

test('the resting Files labels keep an unrelated extensionless file unqualified', async () => {
  served.listing = DocumentListEntrySchema.array().parse([
    ...defaultListing,
    { kind: 'document', documentPath: 'README.md', docExt: '.md', path: 'README.md' },
    { kind: 'asset', path: 'README', assetExt: '', mediaKind: 'text', referencedBy: [] },
    { kind: 'asset', path: 'LICENSE', assetExt: '', mediaKind: 'text', referencedBy: [] },
  ]);
  const queryClient = createQueryClient();
  onTestFinished(() => queryClient.clear());
  renderWithI18n(fixture(queryClient));

  await waitFor(() => {
    expect(row('README.md').checkVisibility()).toBe(true);
    expect(row('README').checkVisibility()).toBe(true);
    expect(visibleCaption(row('remote.pdf'))).toContain('PDF');
  });
  expect(visibleCaption(row('LICENSE'))).toBe('LICENSE');
});

function dotStyle(glyph: Element) {
  const style = getComputedStyle(glyph);
  return {
    width: style.width,
    height: style.height,
    fill: style.backgroundColor,
    outline: style.outlineStyle,
    ringWidth: style.outlineWidth,
    offset: style.outlineOffset,
    ringColor: style.outlineStyle === 'none' ? null : style.outlineColor,
  };
}

test('waiting and failed Files marks match the header before and after a theme switch', async () => {
  host.relay.observe(
    BRAIN,
    {
      kind: 'upload-status',
      relPath: 'wait.pdf',
      status: { kind: 'waiting-for-connection' },
    },
    'folder',
  );
  served.listing = DocumentListEntrySchema.array().parse([
    ...defaultListing,
    {
      kind: 'asset',
      path: 'unfinished.pdf',
      assetExt: 'pdf',
      state: 'incomplete',
      referencedBy: [],
    },
  ]);
  const client = createQueryClient();
  onTestFinished(() => client.clear());
  renderWithI18n(fixture(client));
  const header = renderWithI18n(
    <SyncStatusIndicator issues={[{ kind: 'saving-slow' }]} project="cloud" />,
  );
  for (const [path, name, issue] of [
    ['wait.pdf', 'wait.pdf, Waiting to upload', 'saving-slow'],
    [
      'unfinished.pdf',
      "unfinished.pdf, Couldn't finish uploading unfinished.pdf",
      'device-save-failed',
    ],
  ] as const) {
    const file = page.getByRole('treeitem', { name });
    await expect.element(file).toBeVisible();
    header.rerender(<SyncStatusIndicator issues={[{ kind: issue }]} project="cloud" />);
    const headerGlyph = issued(
      header.getByTestId('sync-status-dot').firstElementChild ?? undefined,
    );
    const slot = issued(file.element().querySelector('[data-ok-status-mark]') ?? undefined);
    expect(slot.textContent).toBe('');
    file.element().focus();
    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    const menu = await screen.findByRole('menu');
    const title = name.slice(path.length + 2);
    const group = within(menu).getByRole('group', { name: title });
    const menuGlyph = group.querySelector('[data-ok-status-mark] > span');
    expect(menuGlyph).toBeVisible();
    let lightFill = '';
    for (const theme of ['light', 'dark'] as const) {
      applyTheme({ id: 'default', kind: theme });
      const expected = dotStyle(headerGlyph);
      expect(expected.width).toBe('6px');
      expect(expected.height).toBe('6px');
      const glyph = issued(row(path).querySelector('[data-ok-status-mark] > span') ?? undefined);
      expect(dotStyle(glyph)).toEqual(expected);
      expect(dotStyle(issued(menuGlyph ?? undefined))).toEqual(expected);
      if (theme === 'light') lightFill = expected.fill;
      else expect(expected.fill).not.toBe(lightFill);
    }
    await userEvent.keyboard('{Escape}');
  }
});

async function typeLabelContrast(label: HTMLElement) {
  const image = new Image();
  image.src = `data:image/png;base64,${await page.screenshot({ element: label, scale: 'css', save: false })}`;
  await image.decode();
  const { naturalWidth: width, naturalHeight: height } = image;
  const context = new OffscreenCanvas(width, height).getContext('2d');
  if (!context) throw new Error('Cannot read the painted type label');
  context.drawImage(image, 0, 0);
  const focusOutlineInset = 4;
  const pixels = context.getImageData(
    0,
    focusOutlineInset,
    width,
    height - 2 * focusOutlineInset,
  ).data;
  const counts = new Map<string, number>();
  for (let i = 0; i < pixels.length; i += 4) {
    const color = pixels.slice(i, i + 3).join(',');
    counts.set(color, (counts.get(color) ?? 0) + 1);
  }
  const [background] = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([color]) => color);
  const normalized = (color: string) => color.split(',').map((channel) => Number(channel) / 255);
  const backgroundColor = normalized(issued(background));
  return Math.max(
    ...[...counts.keys()].map((color) => fillContrast(backgroundColor, normalized(color))),
  );
}

test.each([
  ['desktop', 'light'],
  ['desktop', 'dark'],
  ['web', 'light'],
  ['web', 'dark'],
] as const)('%s Files type labels keep text contrast in %s', async (renderer, theme) => {
  applyTheme({ id: 'default', kind: theme });
  served.listing = DocumentListEntrySchema.array().parse([
    ...defaultListing,
    { kind: 'asset', path: 'recording.mov', assetExt: 'mov', referencedBy: [] },
    { kind: 'asset', path: 'image.png', assetExt: 'png', referencedBy: [] },
    { kind: 'document', documentPath: 'README.md', docExt: '.md', path: 'README.md' },
    {
      kind: 'asset',
      path: 'README',
      assetExt: '',
      docExt: 'text',
      mediaKind: 'text',
      referencedBy: [],
    },
  ]);
  if (renderer === 'web') {
    Reflect.deleteProperty(window, 'okDesktop');
    const marker = document.createElement('meta');
    marker.name = 'ok-shell';
    marker.content = 'cloud-web';
    document.head.prepend(marker);
    onTestFinished(() => marker.remove());
    setBrowserBrainId(BRAIN);
    onTestFinished(() => setBrowserBrainId(null));
    installClients(createWebClients({ cloudServer: brain.account.server, onSignedIn() {} }));
    vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(new URL(String(input), location.href), init);
      if (parseNamespaceRequest(request.url)) return host.answerListing(request);
      return Response.json({}, { status: 404 });
    });
  }

  const client = createQueryClient();
  onTestFinished(() => client.clear());
  renderWithI18n(fixture(client));
  const readings: { label: string; state: string; contrast: number }[] = [];
  for (const [path, text] of [
    ['remote.pdf', 'PDF'],
    ['recording.mov', 'MOV'],
    ['image.png', 'PNG'],
    ['README', 'File'],
  ]) {
    const label = () => row(path).querySelector<HTMLElement>('[data-ok-ext-badge]');
    await expect.poll(() => label()?.checkVisibility()).toBe(true);
    await document.fonts.ready;
    const measure = async (state: 'rest' | 'hover' | 'selected') => {
      await expect
        .poll(() => ({
          hovered: row(path).matches(':hover'),
          selected: row(path).getAttribute('aria-selected') === 'true',
        }))
        .toEqual({ hovered: state === 'hover', selected: state === 'selected' });
      const badge = issued(label() ?? undefined);
      expect(badge.textContent).toBe(text);
      const contrast = await typeLabelContrast(badge);
      readings.push({ label: text, state, contrast });
      expect.soft(contrast, `${text} ${state}`).toBeGreaterThanOrEqual(4.5);
    };
    await commands.parkPointerOutsideViewport();
    await measure('rest');
    await userEvent.hover(row(path));
    await measure('hover');
    await userEvent.click(row(path));
    await commands.parkPointerOutsideViewport();
    await measure('selected');
  }
  console.info('TYPE_LABEL_CONTRAST', renderer, theme, JSON.stringify(readings));
});

test.each([
  ['desktop', 'light'],
  ['desktop', 'dark'],
  ['web', 'light'],
  ['web', 'dark'],
] as const)('%s Files end icons align and keep contrast in %s', async (renderer, theme) => {
  applyTheme({ id: 'default', kind: theme });
  served.savedDocs.add('welcome.md');
  served.savedDocs.add('AGENTS.md');
  served.savedDocs.add('Link.md');
  served.listing = DocumentListEntrySchema.array().parse([
    ...defaultListing,
    { kind: 'document', documentPath: 'AGENTS.md', docExt: '.md', path: 'AGENTS.md' },
    { kind: 'document', documentPath: 'CLAUDE.md', docExt: '.md', path: 'CLAUDE.md' },
    {
      kind: 'asset',
      path: 'unfinished.pdf',
      assetExt: 'pdf',
      state: 'incomplete',
      referencedBy: [],
    },
    { kind: 'asset', path: 'draft.pdf', assetExt: 'pdf', state: 'uploading', referencedBy: [] },
  ]);
  const answer = async (request: Request) => {
    const parsed = issued(parseNamespaceRequest(request.url));
    const response = namespaceListingResponse(parsed, served.listing, { revision: 1 });
    if (parsed.kind !== 'children' || parsed.parentPath !== '') return response;
    const body = await response.json();
    body.items.push({
      kind: 'symlink',
      id: fixtureId('symlink', 'Link.md'),
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
      path: 'Link.md',
      createdAt: '2026-11-01T00:00:00Z',
      updatedAt: '2026-11-01T00:00:00Z',
      linkTarget: 'welcome.md',
      resolved: { kind: 'document', documentId: fixtureId('document', 'welcome.md') },
    });
    return Response.json(body);
  };
  if (renderer === 'desktop') {
    served.listing.push(
      ...DocumentListEntrySchema.array().parse([
        { kind: 'asset', path: 'original.pdf', assetExt: 'pdf', referencedBy: [] },
        { kind: 'asset', path: 'deleted.pdf', assetExt: 'pdf', referencedBy: [] },
      ]),
    );
    host.endpoint.answerCloud('brains.files.list', answer);
    for (const [path, status] of [
      ['wait.png', { kind: 'waiting-for-connection' }],
      ['renamed.pdf', { kind: 'pending-rename', from: 'original.pdf' }],
      ['deleted.pdf', { kind: 'pending-delete' }],
      ['full.pdf', { kind: 'leg-paused', cause: 'storage-full' }],
      ['quota.pdf', { kind: 'leg-paused', cause: 'storage-quota' }],
      ['outdated.pdf', { kind: 'leg-paused', cause: 'cloud-outdated' }],
      ['retry.pdf', { kind: 'retrying' }],
      ['held.pdf', { kind: 'held', reason: 'too-large' }],
    ] as const) {
      host.relay.observe(BRAIN, { kind: 'upload-status', relPath: path, status }, 'folder');
    }
  } else {
    Reflect.deleteProperty(window, 'okDesktop');
    const marker = document.createElement('meta');
    marker.name = 'ok-shell';
    marker.content = 'cloud-web';
    document.head.prepend(marker);
    onTestFinished(() => marker.remove());
    setBrowserBrainId(BRAIN);
    onTestFinished(() => setBrowserBrainId(null));
    const { queue } = installOfflineCloudUploadQueue();
    onTestFinished(() => __resetCloudUploadQueueForTests());
    const pending = queue.enqueue(
      new File([assetBytes('png')], 'wait.png', { type: 'image/png' }),
      {
        parentPath: 'welcome.md',
        placement: 'parent_dir',
        folder: '',
      },
    );
    onTestFinished(async () => {
      pending.cancel();
      await pending.settled;
    });
    installClients(createWebClients({ cloudServer: brain.account.server, onSignedIn() {} }));
    vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(new URL(String(input), location.href), init);
      if (parseNamespaceRequest(request.url)) return answer(request);
      return Response.json({}, { status: 404 });
    });
  }
  const client = createQueryClient();
  onTestFinished(() => client.clear());
  renderWithI18n(fixture(client));
  await waitFor(() =>
    expect(row('draft.pdf').getAttribute('data-ok-upload-state')).toBe('uploading'),
  );
  await commands.parkPointerOutsideViewport();
  await document.fonts.ready;
  const part = (path: string, selector: string) =>
    issued(row(path).querySelector<HTMLElement>(selector) ?? undefined);
  const slot = (path: string) => part(path, '[data-ok-status-mark]');
  const box = (path: string, selector: string) => part(path, selector).getBoundingClientRect();
  const icon = '[data-item-section="decoration"] svg';
  const center = (r: DOMRect) => r.left + r.width / 2;
  const column = center(box('AGENTS.md', icon));
  expect(Math.abs(center(box('Link.md', icon)) - column)).toBeLessThanOrEqual(0.5);
  const expectVerticallyCentered = (path: string, glyph: DOMRect) => {
    const bounds = row(path).getBoundingClientRect();
    expect(
      Math.abs(glyph.top + glyph.height / 2 - bounds.top - bounds.height / 2),
      path,
    ).toBeLessThanOrEqual(0.5);
  };
  for (const path of ['AGENTS.md', 'Link.md']) {
    expect(row(path).querySelector('[data-ok-status-mark]')).toBeNull();
    expectVerticallyCentered(path, box(path, icon));
  }
  await goOffline();
  await waitFor(() =>
    expect(row('remote.pdf').getAttribute('aria-description')).toBe(OFFLINE_DESCRIPTION),
  );
  expect(row('welcome.md').checkVisibility()).toBe(true);
  expect(row('welcome.md').querySelector('[data-ok-status-mark]')).toBeNull();
  const marks: [string, string][] = [
    ['wait.png', 'gray'],
    ['unfinished.pdf', 'red'],
    ['remote.pdf', 'offline'],
    ['draft.pdf', 'spinner'],
    ['CLAUDE.md', 'offline'],
  ];
  if (renderer === 'desktop') {
    marks.push(
      ['renamed.pdf', 'gray'],
      ['deleted.pdf', 'gray'],
      ['full.pdf', 'gray'],
      ['quota.pdf', 'gray'],
      ['outdated.pdf', 'gray'],
      ['retry.pdf', 'spinner'],
      ['held.pdf', 'red'],
    );
  }
  for (const [path, mark] of marks) {
    const slots = row(path).querySelectorAll('[data-ok-status-mark]');
    expect(slots, path).toHaveLength(1);
    const target = slot(path);
    expect(target.dataset.okStatusMark, path).toBe(mark);
    expect(target.children, path).toHaveLength(1);
    const glyph = issued(target.firstElementChild ?? undefined);
    expect(glyph, path).toBeVisible();
    if (mark === 'offline') {
      expect(glyph.querySelector('use')?.getAttribute('href')).toBe(
        '#ok-file-tree-offline-unavailable-decoration',
      );
    } else if (mark === 'spinner') {
      expect(getComputedStyle(glyph).borderTopStyle).toBe('solid');
      expect(getComputedStyle(glyph).borderInlineEndColor).toBe('rgba(0, 0, 0, 0)');
    } else {
      const sample = mark === 'red' ? 'unfinished.pdf' : 'wait.png';
      if (path !== sample)
        expect(dotStyle(glyph), path).toEqual(
          dotStyle(part(sample, '[data-ok-status-mark] > span')),
        );
    }
    const dot = path.lastIndexOf('.');
    const extension = path.slice(dot + 1);
    const caption = path.slice(0, dot) + (extension === 'md' ? '' : extension.toUpperCase());
    expect(visibleCaption(row(path)), path).toBe(caption);
  }
  for (const [path, selector] of [
    ['wait.png', '[data-ok-status-mark] > span'],
    ['unfinished.pdf', '[data-ok-status-mark] > span'],
    ['remote.pdf', '[data-ok-status-mark] svg'],
    ['draft.pdf', '[data-ok-status-mark] > span'],
    ['CLAUDE.md', '[data-ok-status-mark] svg'],
  ]) {
    const glyph = box(path, selector);
    expect(Math.abs(center(glyph) - column), path).toBeLessThanOrEqual(0.5);
    expectVerticallyCentered(path, glyph);
  }
  expect(box('CLAUDE.md', icon).right).toBeLessThanOrEqual(
    slot('CLAUDE.md').getBoundingClientRect().left,
  );
  const gap = (path: string) =>
    slot(path).getBoundingClientRect().left - box(path, '[data-ok-ext-badge]').right;
  const typeGap = gap('remote.pdf');
  for (const path of ['draft.pdf', 'remote.pdf', 'wait.png', 'unfinished.pdf']) {
    expect(gap(path), path).toBe(typeGap);
    const mark = slot(path);
    expect(mark.getBoundingClientRect().height).toBe(row(path).getBoundingClientRect().height);
    expect(mark.getBoundingClientRect().width).toBe(24);
    const restingEnd = mark.getBoundingClientRect().right;
    expect(await markContrast(mark), `${path} at rest`).toBeGreaterThanOrEqual(3);
    await userEvent.hover(row(path));
    const options = page.getByRole('button', { name: 'Options', exact: true });
    await expect.element(options).toBeVisible();
    expect(mark.getBoundingClientRect().right).toBeLessThan(restingEnd);
    expectAdjacentOptions(row(path), options.element());
    expect(mark.getBoundingClientRect().right).toBeLessThanOrEqual(
      options.element().getBoundingClientRect().left,
    );
    expect(await markContrast(mark), `${path} on hover`).toBeGreaterThanOrEqual(3);
    await userEvent.click(row(path));
    await expect.poll(() => row(path).getAttribute('aria-selected')).toBe('true');
    await commands.parkPointerOutsideViewport();
    expect(await markContrast(mark), `${path} selected`).toBeGreaterThanOrEqual(3);
  }
  if (renderer === 'web') {
    const card = await inspectStatus('wait.png', 'Waiting to upload');
    expect(card.getByRole('heading').elements()).toHaveLength(1);
    expect(card.getByRole('button').elements()).toHaveLength(0);
    await expect.element(card.getByText('It uploads once the cloud can be reached.')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(card).not.toBeInTheDocument();
  }
  await emulateForcedColors(theme);
  for (const path of ['wait.png', 'unfinished.pdf'])
    expect(await markContrast(slot(path)), `${path} in forced colors`).toBeGreaterThanOrEqual(3);
});

test('only the Files row showing the menu button gives up space for it', async () => {
  const longName = 'Welcome and planning notes for the next release of this project';
  const longPath = `${longName}.md`;
  served.listing = DocumentListEntrySchema.array().parse([
    { kind: 'document', documentPath: longPath, docExt: '.md', path: longPath },
    { kind: 'asset', path: 'Draft.pdf', assetExt: 'pdf', state: 'uploading', referencedBy: [] },
  ]);
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  renderWithI18n(fixture(queries));
  const uploading = page.getByRole('img', {
    name: 'Draft.pdf, Uploading',
    exact: true,
    includeHidden: true,
  });
  await waitFor(() => expect(uploading.query()).toHaveAttribute('data-ok-status-mark', 'spinner'));
  const options = page.getByRole('button', { name: 'Options', exact: true });
  await expect.element(uploading).toBeVisible();
  await expect.element(page.getByRole('treeitem', { name: '.env', exact: true })).toBeVisible();
  await commands.parkPointerOutsideViewport();
  await document.fonts.ready;
  const statusEnd = () => uploading.element().getBoundingClientRect().right;
  const nameWidth = () => {
    const content = row(longPath).querySelector('[data-item-section="content"]');
    if (!content) throw new Error(`Missing filename for ${longPath}`);
    return content.getBoundingClientRect().width;
  };
  expect(uploading.element().getBoundingClientRect().width).toBe(24);
  const restingStatusEnd = statusEnd();
  const restingNameWidth = nameWidth();

  row('Draft.pdf').focus();
  await userEvent.keyboard('{End}');
  await expect.poll(() => treeRoot().activeElement).toBe(row(longPath));
  await expect.element(options).toBeVisible();
  await expect.poll(nameWidth).toBeLessThan(restingNameWidth);
  expect(statusEnd()).toBe(restingStatusEnd);
  await userEvent.keyboard('{Shift>}{F10}{/Shift}');
  await screen.findByRole('menu');
  expect(nameWidth()).toBeLessThan(restingNameWidth);
  expect(statusEnd()).toBe(restingStatusEnd);
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => treeRoot().activeElement).toBe(row(longPath));

  await userEvent.hover(row('Draft.pdf'));
  await expect.poll(nameWidth).toBe(restingNameWidth);
  expect(treeRoot().activeElement).toBe(row(longPath));
  const button = options.element();
  const buttonStart = button.getBoundingClientRect().left;
  expect(restingStatusEnd).toBeGreaterThan(buttonStart);
  expect(statusEnd()).toBeLessThanOrEqual(buttonStart);
  expect(visibleCaption(row('Draft.pdf'))).toContain('PDF');
  await expect.element(uploading).toBeVisible();
  await options.click();
  await screen.findByRole('menu');
  await expect.element(uploading).toBeVisible();
  expect(visibleCaption(row('Draft.pdf'))).toContain('PDF');
  expect(button.isConnected).toBe(true);
  expect(restingStatusEnd).toBeGreaterThan(button.getBoundingClientRect().left);
  expect(statusEnd()).toBeLessThanOrEqual(button.getBoundingClientRect().left);
  expect(nameWidth()).toBe(restingNameWidth);
  await userEvent.keyboard('{Escape}');
});

test('scrolling gives the Files menu cell back to the name while the button is hidden, and only the owning row takes it back', async () => {
  const longName = 'Welcome and planning notes for the next release of this project';
  const longPath = `${longName}.md`;
  served.listing = DocumentListEntrySchema.array().parse([
    { kind: 'document', documentPath: longPath, docExt: '.md', path: longPath },
  ]);
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  renderWithI18n(fixture(queries));
  const options = page.getByRole('button', { name: 'Options', exact: true });
  await expect.element(page.getByRole('treeitem', { name: longPath, exact: true })).toBeVisible();
  await expect.element(page.getByRole('treeitem', { name: '.env', exact: true })).toBeVisible();
  await commands.parkPointerOutsideViewport();
  await document.fonts.ready;
  const nameWidth = () => {
    const content = row(longPath).querySelector('[data-item-section="content"]');
    if (!content) throw new Error(`Missing filename for ${longPath}`);
    return content.getBoundingClientRect().width;
  };
  const scrolling = () => treeRoot().querySelector('[data-is-scrolling]') !== null;
  const restingNameWidth = nameWidth();

  row(longPath).focus();
  await expect.poll(() => treeRoot().activeElement).toBe(row(longPath));
  await expect.element(options).toBeVisible();
  await expect
    .poll(() => row(longPath).hasAttribute('data-item-has-context-menu-trigger'))
    .toBe(true);
  await expect.poll(scrolling).toBe(false);
  await expect.poll(nameWidth).toBeLessThan(restingNameWidth);
  const button = options.element();
  const scroller = row(longPath).closest('[data-file-tree-virtualized-scroll="true"]');
  if (!scroller) throw new Error('Missing tree scroll container');

  scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 40 }));

  expect(scrolling()).toBe(true);
  expect(button.checkVisibility()).toBe(false);
  expect(row(longPath).hasAttribute('data-item-has-context-menu-trigger')).toBe(true);
  expect(nameWidth()).toBe(restingNameWidth);

  await expect.poll(scrolling).toBe(false);
  await expect.element(options).toBeVisible();
  expect(row(longPath).hasAttribute('data-item-has-context-menu-trigger')).toBe(true);
  expect(row('.env').hasAttribute('data-item-has-context-menu-trigger')).toBe(false);
  expect(nameWidth()).toBeLessThan(restingNameWidth);
  const returned = options.element().getBoundingClientRect();
  const owner = row(longPath).getBoundingClientRect();
  const middle = (returned.top + returned.bottom) / 2;
  expect(middle).toBeGreaterThan(owner.top);
  expect(middle).toBeLessThan(owner.bottom);
});

test('in Arabic the Files menu button sits at the inline end, beside the row status and clear of its name', async () => {
  served.listing = DocumentListEntrySchema.array().parse([
    { kind: 'asset', path: 'Draft.pdf', assetExt: 'pdf', state: 'uploading', referencedBy: [] },
  ]);
  readIn('ar');
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  renderWithI18n(fixture(queries));
  const options = page.getByRole('button', { name: 'Options', exact: true });
  const box = (selector: string) => {
    const element = row('Draft.pdf').querySelector(selector);
    if (!element) throw new Error(`Missing ${selector} on Draft.pdf`);
    return element.getBoundingClientRect();
  };
  await expect.element(page.getByRole('treeitem', { name: '.env', exact: true })).toBeVisible();
  await expect.poll(() => visibleCaption(row('Draft.pdf'))).toContain('PDF');
  await commands.parkPointerOutsideViewport();
  await document.fonts.ready;
  expect(getComputedStyle(row('Draft.pdf')).direction).toBe('rtl');
  expect(box('[data-ok-status-mark="spinner"]').right).toBeLessThanOrEqual(
    box('[data-item-section="content"]').left,
  );

  await userEvent.hover(row('Draft.pdf'));
  await expect.element(options).toBeVisible();
  await expect
    .poll(() => row('Draft.pdf').hasAttribute('data-item-has-context-menu-trigger'))
    .toBe(true);
  expectAdjacentOptions(row('Draft.pdf'), options.element());
  const button = options.element().getBoundingClientRect();
  for (const badge of ['[data-ok-status-mark="spinner"]', '[data-ok-ext-badge]']) {
    const element = row('Draft.pdf').querySelector(badge);
    expect(element?.checkVisibility({ opacityProperty: true, visibilityProperty: true })).toBe(
      true,
    );
  }
  expect(visibleCaption(row('Draft.pdf'))).toContain('PDF');
  expect(button.left).toBeGreaterThanOrEqual(row('Draft.pdf').getBoundingClientRect().left);
  expect(button.right).toBeLessThanOrEqual(box('[data-ok-status-mark="spinner"]').left);
  expect(button.right).toBeLessThanOrEqual(box('[data-ok-ext-badge]').left);
  expect(button.right).toBeLessThanOrEqual(box('[data-item-section="content"]').left);
});

test('the visible top folder keeps its loading spinner beside its menu button', async () => {
  served.listing = DocumentListEntrySchema.array().parse([
    {
      kind: 'document',
      documentPath: 'Projects/Brief.md',
      docExt: '.md',
      path: 'Projects/Brief.md',
    },
  ]);
  const children = Promise.withResolvers<void>();
  const queries = createQueryClient();
  onTestFinished(() => {
    children.resolve();
    queries.clear();
  });
  host.endpoint.answerCloud('brains.files.list', async (request) => {
    if (parseNamespaceRequest(request.url)?.parentPath === 'Projects') await children.promise;
    return host.answerListing(request);
  });
  renderWithI18n(fixture(queries));
  const folder = page.getByRole('treeitem', { name: 'Projects', exact: true });
  const options = page.getByRole('button', { name: 'Options', exact: true });
  await expect.element(folder).toBeVisible();
  await commands.parkPointerOutsideViewport();
  folder.element().focus();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(folder).toHaveAttribute('aria-busy', 'true');
  await expect.element(options).toBeVisible();
  const spinner = await waitFor(() => {
    const element = folder.element();
    const box = element.getBoundingClientRect();
    const paintedRow = treeRoot().elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    );
    expect(paintedRow?.closest('[data-item-path]')).toBe(element);
    const indicator = element.querySelector('[data-ok-status-mark="spinner"]');
    if (!indicator) throw new Error('Missing folder loading indicator');
    return indicator;
  });
  const settling = spinner
    .getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity);
  await Promise.all(settling.map((animation) => animation.finished));
  expect(getComputedStyle(spinner).opacity).toBe('1');
  expect(spinner.checkVisibility({ opacityProperty: true, visibilityProperty: true })).toBe(true);
  expect(spinner.getBoundingClientRect().right).toBeLessThanOrEqual(
    options.element().getBoundingClientRect().left,
  );
});

test('pressing the status mark of another file closes the name explanation and keeps the draft', async () => {
  setBrowserBrainId(BRAIN);
  onTestFinished(() => setBrowserBrainId(null));
  expect(bindBrowserBrainPrincipal(brainPrincipalFor('editor', brain.account.accountId))).toBe(
    true,
  );
  await host.reader.change({ set: { 'files.showHidden': false } }, false);
  served.listing = [
    ...defaultListing,
    DocumentListEntrySchema.parse({
      kind: 'asset',
      path: 'draft.pdf',
      assetExt: 'pdf',
      referencedBy: [],
      state: 'uploading',
    }),
  ];
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  renderWithI18n(fixture(queries));
  await page.getByRole('treeitem', { name: 'welcome.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const field = page.getByRole('textbox', { name: 'Rename welcome.md', exact: true });
  await field.fill('');
  await commands.parkPointerOutsideViewport();
  await userEvent.keyboard('.private.md');
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Will be hidden from this list.');
  await userEvent.click(
    issued(row('draft.pdf').querySelector('[data-ok-status-mark]') ?? undefined),
  );
  await expect.element(page.getByRole('dialog', { name: 'Uploading' })).toBeVisible();
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  await expect.element(field).toHaveValue('.private.md');
});

const inlineRenames = [
  {
    kind: 'Markdown page',
    sourceRow: 'welcome.md',
    toPath: 'Introduction.md',
    moveRoute: `/brains/${BRAIN}/v1/brains/${BRAIN}/documents/${fixtureId('document', 'welcome.md')}/move`,
    success: () =>
      fileMovedAnswer(
        { kind: 'document', id: fixtureId('document', 'welcome.md') },
        'Introduction.md',
      ),
  },
  {
    kind: 'stored file',
    sourceRow: 'remote.pdf',
    toPath: 'Introduction.pdf',
    moveRoute: `/brains/${BRAIN}/v1/brains/${BRAIN}/assets/${fixtureId('asset', 'remote.pdf')}/move`,
    success: () =>
      fileMovedAnswer({ kind: 'asset', id: fixtureId('asset', 'remote.pdf') }, 'Introduction.pdf'),
  },
] as const;

test.for(
  inlineRenames.flatMap((rename) => [
    { ...rename, outcome: 'success', tone: 'light' },
    { ...rename, outcome: 'refusal', tone: 'dark' },
  ]),
)('an inline rename of a $kind shows its busy mark until $outcome', async (scenario) => {
  const { sourceRow, toPath, moveRoute, success, outcome, tone } = scenario;
  const reply = Promise.withResolvers<Response>();
  const requests: unknown[] = [];
  const uploads: string[] = [];
  const uploadReply = Promise.withResolvers<Response>();
  const client = createQueryClient();
  onTestFinished(() => {
    reply.resolve(Response.error());
    uploadReply.resolve(Response.error());
    client.clear();
  });
  Reflect.deleteProperty(window, 'okDesktop');
  const marker = document.createElement('meta');
  marker.name = 'ok-shell';
  marker.content = 'cloud-web';
  document.head.prepend(marker);
  onTestFinished(() => marker.remove());
  applyTheme({ id: 'default', kind: tone });
  setBrowserBrainId(BRAIN);
  onTestFinished(() => setBrowserBrainId(null));
  expect(bindBrowserBrainPrincipal(brainPrincipalFor('editor', brain.account.accountId))).toBe(
    true,
  );
  setBrainRuntime(true);
  installClients(createWebClients({ cloudServer: brain.account.server, onSignedIn() {} }));
  vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
    const request =
      input instanceof Request ? input : new Request(new URL(String(input), location.href), init);
    if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/move')) {
      requests.push({ route: new URL(request.url).pathname, body: await request.json() });
      return reply.promise;
    }
    if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/uploads')) {
      uploads.push(((await request.json()) as { target: { name: string } }).target.name);
      return uploadReply.promise;
    }
    if (parseNamespaceRequest(request.url)) return host.answerListing(request);
    return new Response(null, { status: 404 });
  });
  renderWithI18n(fixture(client));

  await page.getByRole('treeitem', { name: sourceRow, exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const field = page.getByRole('textbox', { name: `Rename ${sourceRow}`, exact: true });
  await field.fill('Introduction');
  await expect.poll(() => treeRoot().activeElement).toBe(field.element());
  await userEvent.keyboard('{Enter}');

  const renamed = page.getByRole('treeitem', { name: /^Introduction(?:\.(md|pdf))?$/ });
  try {
    await expect.poll(() => requests).toMatchObject([{ route: moveRoute, body: { path: toPath } }]);
    await expect.element(renamed).toBeVisible();
    await expect
      .poll(() => {
        const item = renamed.element();
        return {
          busy: item.getAttribute('aria-busy'),
          visibleSpinners: Array.from(
            item.querySelectorAll('[data-ok-status-mark="spinner"]'),
          ).filter((mark) => mark.checkVisibility({ opacityProperty: true })).length,
        };
      })
      .toEqual({ busy: 'true', visibleSpinners: 1 });
    await renamed.click();
    await expect.element(renamed).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{F2}');
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    expect(treeRoot().querySelector('input[data-item-rename-input]')).toBeNull();
    expect(requests).toHaveLength(1);
    const transfer = new DataTransfer();
    transfer.items.add(new File(['independent'], 'Introduction'));
    act(() => {
      renamed.element().dispatchEvent(
        new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          composed: true,
          dataTransfer: transfer,
        }),
      );
    });
    await expect.poll(() => uploads).toEqual(['Introduction']);
  } finally {
    if (outcome === 'success') {
      served.listing = served.listing.map((entry) => {
        if (entry.kind === 'document' && entry.documentPath === sourceRow)
          return { ...entry, documentPath: toPath, path: toPath };
        if (entry.kind === 'asset' && entry.path === sourceRow) return { ...entry, path: toPath };
        return entry;
      });
      reply.resolve(success());
    } else {
      const refusal = publicApiErrorEnvelope('CONFLICT', 'That name is already in use', undefined, {
        type: 'urn:openknowledge:error:already-exists',
        committed: false,
      });
      reply.resolve(new Response(refusal.body, refusal));
    }
  }

  const settled = page.getByRole('treeitem', {
    name: outcome === 'success' ? toPath : sourceRow,
    exact: true,
  });
  await expect.element(settled).toBeVisible();
  await expect.element(settled).not.toHaveAttribute('aria-busy');
  expect(settled.element().querySelector('[data-ok-status-mark="spinner"]')).toBeNull();
});

test.each([
  { mount: 'before disconnect', deferTree: false },
  { mount: 'after disconnect', deferTree: true },
])(
  'keeps each active row description after reversing sort while offline (mount $mount)',
  async ({ deferTree }) => {
    const queryClient = createQueryClient();
    onTestFinished(() => queryClient.clear());
    savePageInClosedFolder();
    const mounted = renderWithI18n(fixture(queryClient, !deferTree));
    if (!deferTree)
      await waitFor(() =>
        expect(row('.env').getAttribute('aria-description')).toBe(LOCAL_DESCRIPTION),
      );
    await goOffline();
    if (deferTree) mounted.rerender(fixture(queryClient));
    await waitFor(() =>
      expect(row('.env').getAttribute('aria-description')).toBe(LOCAL_DESCRIPTION),
    );
    await waitFor(() =>
      expect(row('remote.pdf').getAttribute('aria-description')).toBe(OFFLINE_DESCRIPTION),
    );
    const first = row('.env');
    await act(async () => {
      await host.reader.change({ set: { 'files.sortReverse': true } }, false);
      host.endpoint.sendEvent('settings');
    });
    await waitFor(() => expect(first.dataset.itemPath).toBe('welcome.md'));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(row('.env').hasAttribute('data-ok-local-only')).toBe(true);
    expect(row('.env').getAttribute('aria-description')).toBe(LOCAL_DESCRIPTION);
    for (const path of ['remote.pdf', 'welcome.md']) {
      expect(row(path).hasAttribute('data-ok-offline-unavailable')).toBe(true);
      expect(row(path).getAttribute('aria-description')).toBe(OFFLINE_DESCRIPTION);
    }
    if (!deferTree) {
      const rows = (await exposedAccessibilityNodes()).filter(
        (node) => node.role?.value === 'treeitem',
      );
      for (const [name, description] of [
        ['remote.pdf, Not saved on this device', OFFLINE_DESCRIPTION],
        ['.env', LOCAL_DESCRIPTION],
      ]) {
        const matches = rows.filter((node) => node.name?.value === name);
        expect(matches.map((node) => node.description?.value)).toEqual([description]);
      }
    }
  },
);

test('a document keeps its offline cue while a same-stem sibling is being trashed', async () => {
  served.listing = DocumentListEntrySchema.array().parse([
    { kind: 'document', documentPath: 'first.md', docExt: '.md', path: 'first.md' },
    { kind: 'document', documentPath: 'note.md', path: 'note.md' },
    { kind: 'document', documentPath: 'note.mdx', path: 'note.mdx' },
  ]);
  const client = createQueryClient();
  onTestFinished(() => client.clear());
  renderWithI18n(fixture(client));
  const availability = page.getByRole('status', { name: 'connection' });
  const survivor = page.getByRole('treeitem', { name: /^note\.md(?!x)/ });
  await expect.element(survivor).toBeVisible();
  await goOffline();
  served.savedDocs.add('first.md');
  await refreshAvailability();
  await expect.element(availability).toHaveAttribute('data-saved-pages', '1');
  await expect.element(survivor).toHaveAttribute('aria-description', OFFLINE_DESCRIPTION);

  const removal = holdPendingTreeRemoval({ kind: 'file', path: 'note.mdx' });
  onTestFinished(() => removal.release());
  await expect.element(page.getByRole('treeitem', { name: /^note\.mdx/ })).not.toBeInTheDocument();
  await expect.element(survivor).toHaveAttribute('data-ok-offline-unavailable');
  await expect.element(survivor).toHaveAttribute('aria-description', OFFLINE_DESCRIPTION);
});

test('only partially available cloud content gets offline cues, and setup or reconnection clears them', async () => {
  served.listing = DocumentListEntrySchema.array().parse([
    { kind: 'document', documentPath: 'first.md', docExt: '.md', path: 'first.md' },
    { kind: 'document', documentPath: 'second.md', docExt: '.md', path: 'second.md' },
    {
      kind: 'asset',
      path: 'unfinished.pdf',
      assetExt: 'pdf',
      state: 'incomplete',
      referencedBy: [],
    },
  ]);
  const client = createQueryClient();
  onTestFinished(() => client.clear());
  renderWithI18n(fixture(client));
  const availability = page.getByRole('status', { name: 'connection' });
  const second = page.getByRole('treeitem', { name: /^second.md/ });
  await expect.element(second).toBeVisible();
  const cues = () => {
    const file = second.element();
    const label = issued(file.querySelector('[data-item-section="content"]') ?? undefined);
    const cloud = file.querySelector('[data-ok-status-mark="offline"] svg use');
    return {
      cloud: cloud?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) === true,
      description: file.getAttribute('aria-description'),
      color: getComputedStyle(label).color,
    };
  };
  expect(second.element().matches(':hover')).toBe(false);
  const ordinaryColor = cues().color;
  const ordinary = { cloud: false, description: null, color: ordinaryColor };
  await goOffline();
  await expect.element(availability).toHaveAttribute('data-saved-pages', '0');
  await expect.element(second).not.toHaveAttribute('data-ok-offline-unavailable');
  expect(cues()).toEqual(ordinary);

  served.savedDocs.add('first.md');
  await refreshAvailability();
  await expect.element(second).toHaveAttribute('aria-description', OFFLINE_DESCRIPTION);
  const partial = cues();
  expect(partial.cloud).toBe(true);
  expect(partial.description).toBe(OFFLINE_DESCRIPTION);
  expect(partial.color).not.toBe(ordinaryColor);
  expect(row('first.md').hasAttribute('data-ok-offline-unavailable')).toBe(false);
  expect(row('unfinished.pdf').getAttribute('data-ok-upload-state')).toBe('unfinished');
  expect(row('unfinished.pdf').hasAttribute('data-ok-offline-unavailable')).toBe(false);

  expect(row('unfinished.pdf').querySelector('[data-ok-status-mark="red"]')).toBeVisible();
  const unfinished = await inspectStatus(
    'unfinished.pdf',
    "Couldn't finish uploading unfinished.pdf",
  );
  expect(unfinished.getByRole('heading').elements()).toHaveLength(1);
  expect(unfinished.getByRole('button').elements()).toHaveLength(0);
  await expect
    .element(unfinished.getByText('Upload it again to keep it in the brain.'))
    .toBeVisible();
  const errorGlyph = issued(
    unfinished.element().querySelector('[data-slot="notice-icon"] svg.lucide-circle-alert') ??
      undefined,
  );
  await expect
    .poll(() => errorGlyph.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    .toBe(true);
  const errorCircle = issued(errorGlyph.querySelector('circle') ?? undefined);
  const red = issued(
    row('unfinished.pdf').querySelector('[data-ok-status-mark="red"] > span') ?? undefined,
  );
  expect(getComputedStyle(errorCircle).fill).toBe(getComputedStyle(red).backgroundColor);
  await userEvent.keyboard('{Escape}');
  await commands.parkPointerOutsideViewport();

  act(() => presentPendingBrain(BRAIN));
  await expect.element(second).not.toHaveAttribute('data-ok-offline-unavailable');
  expect(cues()).toEqual(ordinary);
  expect(row('second.md').hasAttribute('aria-description')).toBe(false);
  act(() => presentPendingBrain(null));
  await expect.element(second).toHaveAttribute('aria-description', OFFLINE_DESCRIPTION);

  served.savedDocs.add('second.md');
  await refreshAvailability();
  await expect.element(availability).toHaveAttribute('data-saved-pages', '2');
  await expect.element(second).not.toHaveAttribute('data-ok-offline-unavailable');
  expect(cues()).toEqual(ordinary);
  served.savedDocs.delete('second.md');
  await refreshAvailability();
  await expect.element(second).toHaveAttribute('aria-description', OFFLINE_DESCRIPTION);
  act(() => source.set('connected'));
  await expect.element(second).not.toHaveAttribute('data-ok-offline-unavailable');
  expect(cues()).toEqual(ordinary);
  expect(row('second.md').hasAttribute('aria-description')).toBe(false);
});

test('a file saved at an older version than the listed one stays dimmed offline until the listed version is saved', async () => {
  savePageInClosedFolder();
  setBrowserBrainId(BRAIN);
  bindBrowserBrainPrincipal({
    id: 'usr_ada',
    displayName: 'Ada',
    displayEmail: '',
    display_name: 'Ada',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  onTestFinished(() => setBrowserBrainId(null));
  await saveRemotePdf('sha-1');
  served.listedVersions = new Map([['remote.pdf', 'sha-2']]);
  const queryClient = createQueryClient();
  onTestFinished(() => queryClient.clear());
  renderWithI18n(fixture(queryClient));
  await waitFor(() => expect(row('.env').getAttribute('aria-description')).toBe(LOCAL_DESCRIPTION));
  await goOffline();
  await waitFor(() =>
    expect(row('remote.pdf').getAttribute('aria-description')).toBe(OFFLINE_DESCRIPTION),
  );
  expect(row('remote.pdf').hasAttribute('data-ok-offline-unavailable')).toBe(true);

  const file = page.getByRole('treeitem', { name: 'remote.pdf, Not saved on this device' });
  await commands.parkPointerOutsideViewport();
  await file.hover();
  await expect.element(file).toHaveAttribute('data-item-has-context-menu-trigger');
  const mark = await pointAtMark('remote.pdf');
  const card = page.getByRole('dialog', { name: 'Not saved on this device' });
  await expect.element(card.getByText(OFFLINE_DESCRIPTION)).toBeVisible();
  expect(card.getByRole('heading').elements()).toHaveLength(1);
  expect(card.getByRole('button').elements()).toHaveLength(0);
  expect(card.element().querySelector('.lucide-cloud-off')).toBeVisible();
  await userEvent.click(mark);
  await commands.parkPointerOutsideViewport();
  await expect.element(card).toBeVisible();

  await saveRemotePdf('sha-2');
  await refreshAvailability();

  await waitFor(() =>
    expect(row('remote.pdf').hasAttribute('data-ok-offline-unavailable')).toBe(false),
  );
  await expect.element(card).not.toBeInTheDocument();
  expect(row('remote.pdf').getAttribute('aria-description')).toBeNull();
  expect(row('welcome.md').hasAttribute('data-ok-offline-unavailable')).toBe(true);
  expect(row('welcome.md').getAttribute('aria-description')).toBe(OFFLINE_DESCRIPTION);
});

function requestedRootOrders() {
  return host.endpoint.requests
    .filter(
      ({ url }) =>
        url.pathname.endsWith('/files') && parseNamespaceRequest(url.href)?.parentPath === '',
    )
    .map(({ url }) => url.searchParams.get('sortBy'));
}

test('the first listing uses the saved order when the window already holds the settings answer', async () => {
  await host.reader.change({ set: { 'files.sortOrder': 'modified' } }, false);
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  const view = renderWithI18n(fixture(queries, false));
  await waitFor(() =>
    expect(queries.getQueryData(deviceBrainSettingsKey(brain))).toMatchObject({
      settings: { 'files.sortOrder': { value: 'modified' } },
    }),
  );
  expect(requestedRootOrders()).toEqual([]);
  view.rerender(fixture(queries));
  await waitFor(() => expect(requestedRootOrders()[0]).toBe('updatedAt'));
});

test('the tree starts listing at the default while settings are unanswered and lists again with the saved order', async () => {
  await host.reader.change({ set: { 'files.sortOrder': 'modified' } }, false);
  const stored = await host.reader.read();
  const settings = Promise.withResolvers<void>();
  const listingGate = Promise.withResolvers<void>();
  host.endpoint.answerLocal('device.brains.settings.get', async () => {
    await settings.promise;
    return stored;
  });
  host.endpoint.answerCloud('brains.files.list', async (request) => {
    await listingGate.promise;
    return host.answerListing(request);
  });
  const queries = createQueryClient();
  onTestFinished(() => {
    settings.resolve();
    listingGate.resolve();
    queries.clear();
  });
  renderWithI18n(fixture(queries));
  await waitFor(() => expect(requestedRootOrders()).toEqual(['name']));
  expect(queries.getQueryData(deviceBrainSettingsKey(brain))).toBeUndefined();
  settings.resolve();
  await waitFor(() =>
    expect(queries.getQueryData(deviceBrainSettingsKey(brain))).toMatchObject({
      settings: { 'files.sortOrder': { value: 'modified' } },
    }),
  );
  listingGate.resolve();
  await waitFor(() => expect(requestedRootOrders()).toContain('updatedAt'));
});

async function pointAtMark(path: string, pointerType: 'mouse' | 'pen' = 'mouse') {
  const mark = issued(row(path).querySelector<HTMLElement>('[data-ok-status-mark]') ?? undefined);
  const box = mark.getBoundingClientRect();
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    pointerType,
    ...browserPoint(box.left + box.width / 2, box.top + box.height / 2),
  });
  expect(mark.matches(':hover')).toBe(true);
  return mark;
}

async function inspectStatus(path: string, title: string) {
  await commands.parkPointerOutsideViewport();
  const file = page.elementLocator(row(path));
  await file.hover();
  await expect.element(file).toHaveAttribute('data-item-has-context-menu-trigger');
  await userEvent.click(await pointAtMark(path));
  const popup = page.getByRole('dialog', { name: title });
  await expect.element(popup).toBeVisible();
  return popup;
}

async function renderWorkingFile(extraPaths: string[] = []) {
  served.listing = DocumentListEntrySchema.array().parse([
    ...defaultListing,
    ...extraPaths.map((path) => ({
      kind: 'asset',
      path,
      assetExt: 'pdf',
      referencedBy: [],
      state: 'incomplete',
    })),
    { kind: 'asset', path: 'draft.pdf', assetExt: 'pdf', referencedBy: [], state: 'uploading' },
  ]);
  const client = createQueryClient();
  onTestFinished(() => client.clear());
  renderWithI18n(fixture(client));
  const file = page.getByRole('treeitem', { name: 'draft.pdf, Uploading' });
  await expect.element(page.getByRole('treeitem', { name: '.env', exact: true })).toBeVisible();
  await expect.poll(() => treeRoot().querySelector('[data-is-scrolling]')).toBeNull();
  await commands.parkPointerOutsideViewport();
  await file.hover();
  await expect.element(file).toHaveAttribute('data-item-has-context-menu-trigger');
  return file;
}

test('resting on the working mark opens its status while the editor keeps focus', async () => {
  const width = innerWidth;
  const height = innerHeight;
  await page.viewport(1000, height);
  onTestFinished(() => page.viewport(width, height));
  const padding = document.body.style.paddingInlineStart;
  document.body.style.paddingInlineStart = '100px';
  onTestFinished(() => {
    document.body.style.paddingInlineStart = padding;
  });
  await renderWorkingFile();
  const editor = document.createElement('div');
  editor.contentEditable = 'true';
  document.body.append(editor);
  onTestFinished(() => editor.remove());
  editor.focus();
  expect(document.activeElement).toBe(editor);
  const popup = page.getByRole('dialog', { name: 'Uploading' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const mark = await pointAtMark('draft.pdf');
  await act(async () => vi.advanceTimersByTimeAsync(100));
  const off = row('draft.pdf').getBoundingClientRect();
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    ...browserPoint(off.left + 5, off.top + off.height / 2),
  });
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(popup.query()).toBeNull();
  await pointAtMark('draft.pdf');
  await act(async () => vi.advanceTimersByTimeAsync(199));
  expect(popup.query()).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  vi.useRealTimers();
  await expect.element(popup).toBeVisible();
  await expect.element(popup.getByRole('heading', { name: 'Uploading' })).toBeVisible();
  expect(document.activeElement).toBe(editor);
  await Promise.allSettled(
    popup
      .element()
      .getAnimations()
      .map((animation) => animation.finished),
  );
  const bounds = mark.getBoundingClientRect();
  const box = popup.element().getBoundingClientRect();
  expect(box.top).toBeGreaterThanOrEqual(bounds.bottom);
  expect(bounds.right - box.width).toBeGreaterThan(8);
  expect(innerWidth - bounds.left - box.width).toBeGreaterThan(8);
  expect(Math.abs(bounds.right - box.right)).toBeLessThanOrEqual(1);
  const x = Math.min(box.right, bounds.right) - 8;
  for (const y of [bounds.bottom + 1, box.top + 2]) {
    await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...browserPoint(x, y) });
  }
  expect(popup.element().matches(':hover')).toBe(true);
  await userEvent.hover(editor);
  await expect.element(popup).not.toBeInTheDocument();
  expect(document.activeElement).toBe(editor);
});

test('a pen click pins the working mark without selecting the file or moving editor focus', async () => {
  const open = vi.spyOn(docContext, 'openTarget');
  const file = await renderWorkingFile();
  const editor = document.createElement('textarea');
  document.body.append(editor);
  onTestFinished(() => editor.remove());
  editor.focus();
  const mark = await pointAtMark('draft.pdf', 'pen');
  const box = mark.getBoundingClientRect();
  const point = browserPoint(box.left + box.width / 2, box.top + box.height / 2);
  const press = async () => {
    for (const type of ['mousePressed', 'mouseReleased'] as const)
      await cdp().send('Input.dispatchMouseEvent', {
        type,
        button: 'left',
        clickCount: 1,
        pointerType: 'pen',
        ...point,
      });
  };
  const popup = page.getByRole('dialog', { name: 'Uploading' });
  await expect.element(popup).toBeVisible();
  await press();
  expect(document.activeElement).toBe(editor);
  expect(file.element().getAttribute('aria-selected')).toBe('false');
  await userEvent.hover(editor);
  await userEvent.keyboard('x');
  expect(editor.value).toBe('x');
  expect(popup.query()).not.toBeNull();
  await userEvent.keyboard('{Escape}');
  await expect.element(popup).not.toBeInTheDocument();
  expect(document.activeElement).toBe(editor);
  await file.hover();
  await expect.element(file).toHaveAttribute('data-item-has-context-menu-trigger');
  await pointAtMark('draft.pdf', 'pen');
  await press();
  await expect.element(popup).toBeVisible();
  await userEvent.click(editor);
  await expect.element(popup).not.toBeInTheDocument();
  expect(file.element().getAttribute('aria-selected')).toBe('false');
  expect(open).not.toHaveBeenCalled();
  await file.click();
  await expect.element(file).toHaveAttribute('aria-selected', 'true');
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'asset', assetPath: 'draft.pdf' }),
    expect.anything(),
  );
});

test('a press that starts on the working mark and is released on the row neither opens nor selects the file', async () => {
  const open = vi.spyOn(docContext, 'openTarget');
  const file = await renderWorkingFile();
  const mark = await pointAtMark('draft.pdf');
  const box = mark.getBoundingClientRect();
  const off = row('draft.pdf').getBoundingClientRect();
  const pressAt = browserPoint(box.left + box.width / 2, box.top + box.height / 2);
  const releaseAt = browserPoint(off.left + 5, off.top + off.height / 2);
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    button: 'left',
    buttons: 1,
    clickCount: 1,
    ...pressAt,
  });
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    button: 'left',
    buttons: 1,
    ...releaseAt,
  });
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    button: 'left',
    buttons: 0,
    clickCount: 1,
    ...releaseAt,
  });
  expect(file.element().getAttribute('aria-selected')).toBe('false');
  expect(open).not.toHaveBeenCalled();
  await file.click();
  await expect.element(file).toHaveAttribute('aria-selected', 'true');
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'asset', assetPath: 'draft.pdf' }),
    expect.anything(),
  );
});

test('the pinned status closes when the tree scrolls or reuses its row for another file', async () => {
  const file = await renderWorkingFile([
    'before.pdf',
    ...Array.from({ length: 30 }, (_, i) => `extra-${i}.pdf`),
  ]);
  const owner = file.element();
  const scroller = issued(
    owner.closest<HTMLElement>('[data-file-tree-virtualized-scroll]') ?? undefined,
  );
  const popup = page.getByRole('dialog', { name: 'Uploading' });
  const pin = async () => {
    await file.hover();
    await expect.element(file).toHaveAttribute('data-item-has-context-menu-trigger');
    await userEvent.click(await pointAtMark('draft.pdf'));
    await expect.element(popup).toBeVisible();
    await commands.parkPointerOutsideViewport();
    expect(popup.query()).not.toBeNull();
  };
  await pin();
  scroller.scrollTop = 8;
  await expect.poll(() => scroller.scrollTop).toBeGreaterThan(0);
  await expect.element(popup).not.toBeInTheDocument();
  scroller.scrollTop = 0;
  await expect.poll(() => scroller.scrollTop).toBe(0);
  await expect.poll(() => treeRoot().querySelector('[data-is-scrolling]')).toBeNull();
  await pin();
  await act(async () => {
    await host.reader.change({ set: { 'files.sortReverse': true } }, false);
    host.endpoint.sendEvent('settings');
  });
  await expect.poll(() => owner.dataset.itemPath).not.toBe('draft.pdf');
  expect(owner.isConnected).toBe(true);
  await expect
    .poll(() => owner.querySelector('[data-ok-status-mark="red"]')?.checkVisibility())
    .toBe(true);
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
});

test('a pinned transfer explains its current pause and offers recovery for that same file', async () => {
  const path = 'Screen recording.mov';
  const report = (status: UploadFileStatus) =>
    act(() =>
      host.relay.observe(BRAIN, { kind: 'upload-status', relPath: path, status }, 'folder'),
    );
  report({ kind: 'settling' });
  const retried: string[] = [];
  Object.assign(issued(window.okDesktop?.cloud), {
    retryAsset: async ({ relPath }: { relPath: string }) => {
      retried.push(relPath);
      return { ok: true };
    },
  });
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  renderWithI18n(fixture(queries));
  const editor = document.body.appendChild(document.createElement('textarea'));
  onTestFinished(() => editor.remove());
  editor.focus();
  await expect.element(page.getByRole('treeitem', { name: '.env', exact: true })).toBeVisible();
  const pin = async () => {
    const current = page.elementLocator(row(path));
    await commands.parkPointerOutsideViewport();
    await current.hover();
    await expect.element(current).toHaveAttribute('data-item-has-context-menu-trigger');
    await userEvent.click(await pointAtMark(path));
  };
  await pin();
  await expect.element(page.getByRole('dialog', { name: 'Uploading' })).toBeVisible();
  await commands.parkPointerOutsideViewport();

  report({ kind: 'leg-paused', cause: 'storage-full' });
  const waiting = page.getByRole('dialog', { name: 'Waiting to upload' });
  await expect
    .element(waiting.getByText("The cloud is out of storage. It uploads once there's room."))
    .toBeVisible();
  expect(waiting.getByRole('button').elements()).toHaveLength(0);
  report({ kind: 'leg-paused', cause: 'storage-quota' });
  await expect
    .element(waiting.getByText("A storage limit has been reached. It uploads once there's room."))
    .toBeVisible();
  report({ kind: 'leg-paused', cause: 'cloud-outdated' });
  await expect.element(waiting.getByText('The cloud needs an update first.')).toBeVisible();

  report({ kind: 'held', reason: 'cloud-removed-by-member' });
  const failed = page.getByRole('dialog', { name: "Couldn't sync Screen recording.mov" });
  await expect.element(failed.getByText('Removed from the cloud')).toBeVisible();
  expect(
    failed
      .getByRole('button')
      .elements()
      .map((action) => action.textContent),
  ).toEqual(['Open containing folder', 'Upload again']);
  const reveal = failed.getByRole('button', { name: 'Open containing folder' });
  await reveal.click();
  await expect.element(reveal).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(failed).not.toBeInTheDocument();
  await expect.element(editor).toHaveFocus();

  await pin();
  const retry = failed.getByRole('button', { name: 'Upload again' });
  await retry.click();
  expect(retried).toEqual([path]);
  await expect.element(retry).toHaveFocus();
  act(() => host.relay.removed(BRAIN, path));
  await expect.element(failed).not.toBeInTheDocument();
  await expect.element(editor).toHaveFocus();
});
