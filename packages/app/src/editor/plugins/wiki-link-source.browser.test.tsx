import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type {
  LoneFileLinkOutcome,
  LoneFileLinkRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { latestDocumentListRequest } from '@/lib/document-list-requests';
import { fetchDocumentListShared } from '@/lib/documents-fetch';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { toast } from '@/lib/toast';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { recordPressCounts } from '../gesture-recorder.test-helper';
import { __resetPageListCacheForTests } from '../page-list-cache';
import { createWikiLinkSourceExtension } from './wiki-link-source';

const NOTE = 'trip-notes';
const NOTE_HASH = `#/${NOTE}`;
const views: EditorView[] = [];

beforeEach(() => {
  window.location.hash = NOTE_HASH;
  renderWithI18n(<BaseToaster />);
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  toast.clearAll();
  cleanup();
  document.body.replaceChildren();
  setBrowserSingleFileSession(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

function cmdClickInside(
  source: string,
  offset: number,
  modifier: 'metaKey' | 'ctrlKey' = 'metaKey',
): void {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc: source, extensions: [createWikiLinkSourceExtension(NOTE)] }),
  });
  views.push(view);
  const coords = view.coordsAtPos(offset);
  if (coords === null) throw new Error(`setup: no coordinates for offset ${offset}`);
  view.contentDOM.dispatchEvent(
    new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      [modifier]: true,
      clientX: coords.left + 1,
      clientY: (coords.top + coords.bottom) / 2,
    }),
  );
}

async function cmdDoubleClickInside(source: string, offset: number): Promise<void> {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc: source, extensions: [createWikiLinkSourceExtension(NOTE)] }),
  });
  views.push(view);
  const line = view.contentDOM.querySelector<HTMLElement>('.cm-line');
  const coords = view.coordsAtPos(offset);
  if (line === null || coords === null) throw new Error(`setup: no line at offset ${offset}`);
  const box = line.getBoundingClientRect();
  await userEvent.dblClick(line, {
    position: { x: coords.left - box.left + 1, y: (coords.top + coords.bottom) / 2 - box.top },
    modifiers: ['ControlOrMeta'],
  });
}

function desktopSingleFileWindow(
  answer: (request: LoneFileLinkRequest) => Promise<LoneFileLinkOutcome> | LoneFileLinkOutcome,
) {
  return installDesktopBridgeStandIn({ windowKind: 'lone-file', answers: { openLink: answer } });
}

function heldOutcome() {
  const held = Promise.withResolvers<LoneFileLinkOutcome>();
  return { answer: () => held.promise, settle: held.resolve };
}

describe('Cmd/Ctrl-click on a source-mode wiki link in a desktop single-file window', () => {
  const links = [
    { name: 'a wiki link by slug', source: '[[packing-list]]', sent: 'packing-list' },
    { name: 'a wiki link by page name', source: '[[Packing List]]', sent: 'Packing List' },
    {
      name: 'a wiki link with an alias',
      source: '[[packing-list|the list]]',
      sent: 'packing-list',
    },
    {
      name: 'a wiki link with a heading',
      source: '[[drafts/day-one#Morning]]',
      sent: 'drafts/day-one',
    },
    { name: 'a parent-folder wiki link', source: '[[../parent]]', sent: '../parent' },
    { name: 'a wiki link to an attachment', source: '[[photo.jpg]]', sent: 'photo.jpg' },
    { name: 'a wiki embed', source: '![[itinerary.pdf]]', sent: 'itinerary.pdf' },
  ] as const;
  const modifiers = ['metaKey', 'ctrlKey'] as const;

  test.each(links.flatMap((link) => modifiers.map((modifier) => ({ ...link, modifier }))))(
    '$name with $modifier hands the target as written to desktop',
    async ({ source, sent, modifier }) => {
      const desktop = desktopSingleFileWindow(() => 'opened');
      const open = vi.spyOn(window, 'open').mockReturnValue(null);

      cmdClickInside(source, 4, modifier);

      await waitFor(() =>
        expect(desktop.requests.openLink).toEqual([{ text: sent, kind: 'wiki' }]),
      );
      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );

  test('a Cmd/Ctrl-double-click on a wiki link opens the file once', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const presses = recordPressCounts('mousedown');

    await cmdDoubleClickInside('[[photo.jpg]]', 4);

    await waitFor(() => expect(presses()).toEqual([1, 2]));
    expect(desktop.requests.openLink).toEqual([{ text: 'photo.jpg', kind: 'wiki' }]);
    expect(open).not.toHaveBeenCalled();
  });

  test('a note shows its progress, then nothing once it opened', async () => {
    const outcome = heldOutcome();
    desktopSingleFileWindow(outcome.answer);

    cmdClickInside('[[packing-list]]', 4);

    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(['Opening packing-list.md…']),
    );
    outcome.settle('opened');
    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
  });

  test.each([
    { outcome: 'not-found', source: '[[Packing List]]', says: "Couldn't find Packing List.md." },
    {
      outcome: 'blocked',
      source: '[[setup.command]]',
      says: "setup.command can't be opened from here.",
    },
    { outcome: 'failed', source: '[[packing-list]]', says: "Couldn't open packing-list.md." },
  ] as const)('a link that ends $outcome says so', async ({ outcome, source, says }) => {
    desktopSingleFileWindow(() => outcome);

    cmdClickInside(source, 4);

    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([says]));
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('a wiki link to the note itself is not handed to desktop', () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    vi.spyOn(window, 'open').mockReturnValue(null);

    cmdClickInside('[[Trip Notes]]', 4);

    expect(desktop.requests.openLink).toEqual([]);
  });

  test('a web link keeps opening outside the app', async () => {
    const desktop = installDesktopBridgeStandIn({
      windowKind: 'lone-file',
      answers: { openLink: () => 'opened', openExternal: () => undefined },
    });

    cmdClickInside('[[https://example.com/a]]', 4);

    await expect.poll(() => desktop.requests.openExternal).toEqual(['https://example.com/a']);
    expect(desktop.requests.openLink).toEqual([]);
  });
});

describe('Cmd/Ctrl-click on a source-mode wiki link in a browser single-file session', () => {
  afterEach(() => switchBrainScope({ brainPath: null }));

  test.each([
    { name: 'a wiki link', source: '[[packing-list]]' },
    { name: 'a parent-folder wiki link', source: '[[../parent]]' },
    { name: 'a wiki link to an attachment', source: '[[photo.jpg]]' },
    { name: 'a wiki embed', source: '![[itinerary.pdf]]' },
  ])('$name opens no tab and leaves the page where it is', async ({ source }) => {
    setBrowserSingleFileSession(true);
    stubApiRoutes({
      '/v1/brains/local/files': () =>
        Response.json({ items: [], nextCursor: null, folderRevision: null }),
    });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    const previousListing = latestDocumentListRequest();
    try {
      cmdClickInside(source, 4);

      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    } finally {
      if (latestDocumentListRequest() !== previousListing) await fetchDocumentListShared();
    }
  });
});

describe('Cmd/Ctrl-click on a source-mode wiki link in a brain window', () => {
  test('a wiki link still opens its page in a new tab', () => {
    const desktop = installDesktopBridgeStandIn({ windowKind: 'main' });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    publishListedDocuments({});
    onTestFinished(() => __resetPageListCacheForTests());

    cmdClickInside('[[packing-list]]', 4);

    expect(open).toHaveBeenCalledWith('#/packing-list.md', '_blank', 'noopener,noreferrer');
    expect(desktop.requests.openLink).toEqual([]);
  });
});
