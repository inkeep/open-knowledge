import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import {
  fixtureId,
  namespaceListingResponse,
  parseNamespaceRequest,
} from '@/components/file-tree-namespace.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  assetItem,
  documentItem,
  filePageAnswer,
  isWholeBrainListing,
} from '@/test-utils/file-items.test-helper';
import soundUrl from '../../tests/stress/_fixtures/real-sound.mp3?url';
import videoUrl from '../../tests/stress/_fixtures/real-video.mp4?url';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  type BrainServerStandInOptions,
  serveBrainToThePage,
  signedOutThisComputer,
} from './desktop-window/brain-server-stand-in.test-helper';
import {
  answerDesktopAccount,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';

const NOTE = 'Anchor text in the local editor.';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('A fixture brain ID was refused.');
  return value;
}

const BRAIN_ID = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const OTHER_BRAIN_ID = issued(parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69'));

async function openLocalDocument(
  account: 'signed in' | 'signed out' = 'signed out',
  options: BrainServerStandInOptions = {},
) {
  await page.viewport(1280, 800);
  const brain = {
    documents: ['Meeting notes.md'],
    WebSocket: brainDocumentSocket(NOTE),
    trashRetentionDays: 30,
    ...options,
  };
  serveBrainToThePage(brain);
  onTestFinished(() => {
    cleanup();
    queryClient.clear();
  });
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId: BRAIN_ID },
      destination: { kind: 'doc', path: storedDocumentPath('Meeting notes.md') },
    },
    answers: {
      open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
      recentBrains: () => [],
    },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint, brain);
      if (account === 'signed out') return;
      answerDesktopAccount(endpoint, () => true);
      for (const operation of ['me.invitations.list', 'me.joinableWorkspaces.list'] as const)
        endpoint.answerCloud(operation, () => ({ items: [], nextCursor: null }));
    },
  });
  await opened.shownAt(`/this-device/${BRAIN_ID}/`);
  const documentContent = page.getByText(NOTE, { exact: true });
  await expect.element(documentContent).toBeVisible();
  expect(window.location.hash).toBe('#/Meeting%20notes.md');
  return { opened, documentContent };
}

test.each(['signed out', 'signed in'] as const)(
  '%s, brain settings open over the selected local document and closing them returns to it without adding a tab',
  async (account) => {
    const { opened, documentContent } = await openLocalDocument(account);

    const tabs = () => [
      ...document.querySelectorAll<HTMLElement>('[data-editor-pane-tabs] [data-editor-tab-id]'),
    ];
    const selectedTabNames = () =>
      tabs()
        .filter((tab) => tab.getAttribute('aria-current') === 'page')
        .map((tab) => tab.innerText.trim());
    expect(selectedTabNames()).toEqual(['Meeting notes']);
    expect(tabs()).toHaveLength(1);
    const documentAddress = window.location.href;
    const editorSurface = documentContent.element().closest('[data-app-shell]');
    if (editorSurface === null) throw new Error('The fixture document is outside the editor.');

    const filesToggle = page.getByRole('button', { name: /^(Show|Hide) Files \(/ });
    await expect.element(filesToggle).toBeVisible();
    if (filesToggle.element().getAttribute('aria-expanded') === 'false') await filesToggle.click();
    await page.getByRole('link', { name: 'Brain settings' }).click();
    const settings = page.getByRole('dialog', { name: 'Files and links' });
    await expect.element(settings).toBeVisible();
    expect(new URL(window.location.href).searchParams.get('settings')).toBe('preferences');
    const editorMountedInFilesAndLinks = editorSurface.isConnected;
    await settings
      .getByRole('navigation', { name: 'Brain settings' })
      .getByRole('link', { name: 'Trash' })
      .click();
    await expect.element(page.getByRole('dialog', { name: 'Trash' })).toBeVisible();
    const editorMountedInTrash = editorSurface.isConnected;
    await page
      .getByRole('dialog', { name: 'Trash' })
      .getByRole('button', { name: 'Close' })
      .click();

    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    await expect.element(documentContent).toBeVisible();
    expect(selectedTabNames()).toEqual(['Meeting notes']);
    expect(tabs()).toHaveLength(1);
    await expect.poll(() => window.location.href).toBe(documentAddress);
    expect(opened.router.state.location.search).toEqual({});
    expect(editorMountedInFilesAndLinks && editorMountedInTrash).toBe(true);
    expect(documentContent.element().closest('[data-app-shell]')).toBe(editorSurface);
  },
);

test("another local brain's old settings address opens that brain with its settings, not the open document", async () => {
  const { opened } = await openLocalDocument();

  await opened.router.navigate({
    to: '/this-device/$brainId/~/settings/$',
    params: { brainId: OTHER_BRAIN_ID, _splat: 'preferences' },
  });

  await expect
    .poll(() => `${opened.router.state.location.pathname}${opened.router.state.location.searchStr}`)
    .toBe(`/this-device/${OTHER_BRAIN_ID}/?settings=preferences`);
});

test.each([
  { kind: 'audio', file: 'Tone.mp3', ext: 'mp3', contentType: 'audio/mpeg', fixture: soundUrl },
  { kind: 'video', file: 'Clip.mp4', ext: 'mp4', contentType: 'video/mp4', fixture: videoUrl },
] as const)(
  'local Brain settings pauses standalone $kind until Play on return',
  async ({ kind, file, ext, contentType, fixture }) => {
    const response = await fetch(fixture);
    expect(response.ok).toBe(true);
    const bytes = new Uint8Array(await response.arrayBuffer());
    await commands.servePathBytes({
      pathname: `/v1/brains/${BRAIN_ID}/assets/download`,
      contentType,
      body: { base64: bytes.toBase64() },
    });
    onTestFinished(() => commands.stopServingPathBytes());
    const entries = [
      {
        kind: 'document' as const,
        documentPath: 'Meeting notes.md',
        docExt: '.md',
        path: 'Meeting notes.md',
        size: 1,
      },
      {
        kind: 'asset' as const,
        path: file,
        assetExt: ext,
        mediaKind: kind,
        referencedBy: [],
        size: bytes.length,
      },
    ];
    const { opened } = await openLocalDocument('signed out', {
      answer(url) {
        if (isWholeBrainListing(url))
          return filePageAnswer([
            documentItem('Meeting notes.md', {
              id: fixtureId('document', 'Meeting notes.md'),
              size: 1,
            }),
            assetItem(file, {
              id: fixtureId('asset', file),
              assetClass: ext,
              mediaKind: kind,
              size: bytes.length,
            }),
          ]);
        const namespace = parseNamespaceRequest(url.href);
        if (namespace !== undefined) return namespaceListingResponse(namespace, entries);
      },
    });

    const files = page.getByRole('button', { name: /^(Show|Hide) Files \(/ });
    await expect.element(files).toBeVisible();
    if (files.element().getAttribute('aria-expanded') === 'false') await files.click();
    await page.getByRole('treeitem', { name: file, exact: true }).click();
    const pane = page.getByTestId('editor-pane:pane-main');
    await expect
      .element(pane)
      .toSatisfy(
        (element: Element) =>
          (element.querySelector(kind)?.readyState ?? 0) >= HTMLMediaElement.HAVE_CURRENT_DATA,
        `Expected the ${kind} preview to have decoded the current frame`,
      );
    const player = pane.element().querySelector(kind);
    if (!(player instanceof HTMLMediaElement)) throw new Error(`No ${kind} player for ${file}`);
    player.loop = true;
    await player.play();
    await expect.poll(() => player.currentTime).toBeGreaterThan(0);
    expect(player.paused).toBe(false);

    await page.getByRole('link', { name: 'Brain settings', exact: true }).click();
    await opened.shownAt(`/this-device/${BRAIN_ID}/`);
    expect(opened.router.state.location.search).toEqual({ settings: 'preferences' });
    await expect.element(page.getByRole('heading', { name: 'Files and links' })).toBeVisible();
    await expect.poll(() => player.paused, `${kind} behind local Settings`).toBe(true);
    const coveredPosition = player.currentTime;
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByTestId('brain-settings-dialog')).not.toBeInTheDocument();
    expect(opened.router.state.location.search).toEqual({});
    expect(pane.element().querySelector(kind)).toBe(player);
    expect(player.checkVisibility()).toBe(true);
    expect(player.paused).toBe(true);
    expect(player.currentTime).toBe(coveredPosition);
    await player.play();
    await expect.poll(() => player.paused).toBe(false);
  },
);
