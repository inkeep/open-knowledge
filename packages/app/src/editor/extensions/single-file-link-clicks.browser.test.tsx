import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type {
  LoneFileLinkOutcome,
  LoneFileLinkRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { FrontmatterBindingProvider } from '@/components/FrontmatterBindingContext';
import { PropertyInlineLinks } from '@/components/PropertyInlineLinks';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  recordNoticeAttachments,
  shownNoticeCards,
  shownNotices,
} from '@/components/ui/base-toast.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { dynamicActivate } from '@/lib/activate-locale';
import { routeHref } from '@/lib/app-route';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { assetPathFromHash, hashFromStudioDocName } from '@/lib/doc-hash';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { installOwnLinkHandOffInThisPage } from '@/lib/own-link-hand-off';
import { toast } from '@/lib/toast';
import { framesPassed } from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { recordKeyRepeats, recordPressCounts } from '../gesture-recorder.test-helper';
import { getInteractionLayer } from '../interaction-layer-host';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import { claimSingleFileLinkClick } from '../single-file-link-click';
import { markIdentityKey } from './mark-identity';
import { scopeExtensionsToDocument, sharedExtensions } from './shared';
import { toWikiLinkSlug } from './wiki-link-helpers';

const NOTE = 'trip-notes';
const NOTE_HASH = `#/${NOTE}.md`;
const liveEditors = new Set<Editor>();

function listPages(names: readonly string[]): void {
  const pages = createTargetNamespace('document', names);
  setPageListCache({
    pages,
    documentIndex: documentIndexOf(
      new Map(names.map((name) => [name, storedDocumentPath(`${name}.md`)])),
      true,
    ),
    folderPaths: createTargetNamespace('folder', []),
    assetPaths: createTargetNamespace('file', []),
    filePaths: createTargetNamespace('file', []),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  });
}

beforeEach(() => {
  __resetPageListCacheForTests();
  listPages([NOTE]);
  window.location.hash = NOTE_HASH;
  renderWithI18n(<BaseToaster />);
});

afterEach(async () => {
  for (const editor of liveEditors) editor.destroy();
  liveEditors.clear();
  toast.clearAll();
  cleanup();
  document.body.replaceChildren();
  setBrowserSingleFileSession(false);
  __resetPageListCacheForTests();
  vi.restoreAllMocks();
  window.location.hash = '';
  await act(() => dynamicActivate(FALLBACK_LOCALE));
});

type MountedLink = {
  element: HTMLElement;
  nodeId: string;
  activeNode: () => string | null;
  editor: Editor;
};

function mountNote(content: { markdown: string } | { pastedHtml: string }): MountedLink {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const extensions = scopeExtensionsToDocument(sharedExtensions, NOTE);
  const editor = new Editor({ element: host, extensions });
  liveEditors.add(editor);
  editor.commands.setContent(
    'markdown' in content
      ? (new MarkdownManager({ extensions }).parse(`See ${content.markdown} today`, {
          sourcePath: NOTE,
        }) as object)
      : `<p>See ${content.pastedHtml} today</p>`,
  );
  const layer = getInteractionLayer(editor);
  const chip = host.querySelector<HTMLElement>('[data-node-id]');
  const markId = [...(markIdentityKey.getState(editor.state)?.byId.keys() ?? [])][0];
  const nodeId = chip?.getAttribute('data-node-id') ?? markId;
  const element = chip ?? host.querySelector<HTMLElement>('[data-link]');
  if (nodeId === undefined || element === null) {
    throw new Error(`setup: no link parsed from ${JSON.stringify(content)}`);
  }
  return { element, nodeId, activeNode: () => layer.getActiveNode(), editor };
}

function renderPropertyLink(href: string): HTMLElement {
  const { getByRole } = renderWithI18n(
    <FrontmatterBindingProvider binding={null} docName={NOTE}>
      <PropertyInlineLinks text={`see [the link](${href}) today`} />
    </FrontmatterBindingProvider>,
  );
  return getByRole('link', { name: 'the link' });
}

const middleClick = (link: HTMLElement) =>
  fireEvent(link, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));

const markdownLink = (href: string) => ({ markdown: `[the link](${href})` });
const wikiLink = (target: string) => ({ markdown: `[[${target}]]` });
const inlineWikiEmbed = (target: string) => ({ markdown: `![[${target}]]` });
const pastedWikiEmbed = (target: string) => ({
  pastedHtml: `<a data-wiki-embed data-target="${target}"></a>`,
});

function desktopSingleFileWindow(
  answer: (request: LoneFileLinkRequest) => Promise<LoneFileLinkOutcome> | LoneFileLinkOutcome,
  settlePendingAnswers?: () => void,
) {
  const desktop = installDesktopBridgeStandIn({
    windowKind: 'lone-file',
    answers: { openLink: answer },
  });
  onTestFinished(async () => {
    await releasePendingLinkOpens();
    if (settlePendingAnswers) await act(async () => settlePendingAnswers());
  });
  return desktop;
}

async function releasePendingLinkOpens(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event('blur'));
  });
}

function heldOutcome() {
  const held = Promise.withResolvers<LoneFileLinkOutcome>();
  const desktop = desktopSingleFileWindow(
    () => held.promise,
    () => held.resolve('opened'),
  );
  return { desktop, settle: held.resolve };
}

function heldOutcomesInTurn() {
  const waiting: ((outcome: LoneFileLinkOutcome) => void)[] = [];
  const desktop = desktopSingleFileWindow(
    () =>
      new Promise<LoneFileLinkOutcome>((resolve) => {
        waiting.push(resolve);
      }),
    () => {
      for (const settle of waiting.splice(0)) settle('opened');
    },
  );
  return {
    desktop,
    settleNext: (outcome: LoneFileLinkOutcome) => {
      const settle = waiting.shift() ?? expect.unreachable('a request is waiting for its answer');
      settle(outcome);
    },
  };
}

function claimWithOpeningDeadline(request: LoneFileLinkRequest) {
  const scheduled = vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0);
  let claimed: boolean | null;
  let calls: typeof scheduled.mock.calls;
  try {
    claimed = claimSingleFileLinkClick(request, NOTE, { repeat: false });
    calls = scheduled.mock.calls.slice();
  } finally {
    scheduled.mockRestore();
  }

  expect(claimed, 'setup: the link click is claimed').toBe(true);
  const deadlines = calls.filter(([, delay]) => typeof delay === 'number');
  expect(deadlines, 'setup: one presentation deadline was scheduled').toHaveLength(1);
  const deadline = deadlines[0]?.[0];
  expect.assert(typeof deadline === 'function', 'setup: the presentation deadline is callable');
  return deadline;
}

function visibleNoticeTitles(): (string | null)[] {
  return shownNoticeCards()
    .map((card) => card.querySelector('[data-slot="notice-title"]'))
    .filter(
      (title) =>
        title?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) === true,
    )
    .map((title) => title?.textContent ?? null);
}

function noticeOpacity(title: string): string | null {
  const card = shownNoticeCards().find(
    (candidate) => candidate.querySelector('[data-slot="notice-title"]')?.textContent === title,
  );
  return card === undefined ? null : getComputedStyle(card).opacity;
}

describe('a click on a link to another file in a desktop single-file window', () => {
  test.each([
    {
      name: 'a sibling Markdown link',
      content: markdownLink('packing-list.md'),
      sent: { text: 'packing-list.md', kind: 'markdown' },
    },
    {
      name: 'a parent-folder Markdown link',
      content: markdownLink('../budget.md'),
      sent: { text: '../budget.md', kind: 'markdown' },
    },
    {
      name: 'a wiki link by page name',
      content: wikiLink('Packing List'),
      sent: { text: 'Packing List', kind: 'wiki' },
    },
    {
      name: 'an attachment link',
      content: markdownLink('photo.jpg'),
      sent: { text: 'photo.jpg', kind: 'markdown' },
    },
    {
      name: 'an inline wiki embed',
      content: inlineWikiEmbed('itinerary.pdf'),
      sent: { text: 'itinerary.pdf', kind: 'wiki' },
    },
    {
      name: 'a pasted wiki embed',
      content: pastedWikiEmbed('itinerary.pdf'),
      sent: { text: 'itinerary.pdf', kind: 'wiki' },
    },
    {
      name: 'a drive-letter link',
      content: markdownLink('C:\\notes\\x.md'),
      sent: { text: 'C:\\notes\\x.md', kind: 'markdown' },
    },
  ] as const)(
    '$name hands the text as written to desktop and leaves the window on the note',
    async ({ content, sent }) => {
      const desktop = desktopSingleFileWindow(() => 'opened');
      const link = mountNote(content);

      await userEvent.click(link.element);

      await waitFor(() => expect(desktop.requests.openLink).toEqual([sent]));
      expect(link.activeNode()).toBeNull();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );

  test.each([
    {
      name: 'a Cmd/Ctrl-click',
      click: { modifiers: ['ControlOrMeta'] satisfies ['ControlOrMeta'] },
    },
    { name: 'a middle-click', click: { button: 'middle' } },
  ] as const)('$name opens the file the way a plain click does', async ({ click }) => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = mountNote(markdownLink('packing-list.md'));

    await userEvent.click(link.element, click);

    await waitFor(() =>
      expect(desktop.requests.openLink).toEqual([{ text: 'packing-list.md', kind: 'markdown' }]),
    );
    expect(open).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('pressing Enter on a focused link opens the file the way a click does', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const link = mountNote(wikiLink('packing-list'));

    link.element.focus();
    await userEvent.keyboard('{Enter}');

    await waitFor(() =>
      expect(desktop.requests.openLink).toEqual([{ text: 'packing-list', kind: 'wiki' }]),
    );
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test.each([
    { name: 'a web link', content: markdownLink('https://example.com/a') },
    { name: 'a same-page anchor', content: markdownLink('#packing') },
    { name: 'a Markdown link to the note itself', content: markdownLink(`${NOTE}.md`) },
    { name: 'a wiki link to the note itself', content: wikiLink('Trip Notes') },
  ])('$name is not handed to desktop', async ({ content }) => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    vi.spyOn(window, 'open').mockReturnValue(null);
    const link = mountNote(content);

    await userEvent.click(link.element);

    expect(desktop.requests.openLink).toEqual([]);
  });

  test('a web link keeps opening outside the app', async () => {
    const desktop = installDesktopBridgeStandIn({
      windowKind: 'lone-file',
      answers: { openLink: () => 'opened', openExternal: () => undefined },
    });
    const link = mountNote(markdownLink('https://example.com/a'));

    await userEvent.click(link.element);

    await expect.poll(() => desktop.requests.openExternal).toEqual(['https://example.com/a']);
    expect(desktop.requests.openLink).toEqual([]);
  });
});

describe('one gesture on a link to another file in a desktop single-file window', () => {
  test.each([
    {
      name: 'a Markdown link to a note',
      content: markdownLink('packing-list.md'),
      sent: { text: 'packing-list.md', kind: 'markdown' },
    },
    {
      name: 'a Markdown link to an attachment',
      content: markdownLink('photo.jpg'),
      sent: { text: 'photo.jpg', kind: 'markdown' },
    },
    {
      name: 'a wiki link',
      content: wikiLink('packing-list'),
      sent: { text: 'packing-list', kind: 'wiki' },
    },
    {
      name: 'an inline wiki embed',
      content: inlineWikiEmbed('itinerary.pdf'),
      sent: { text: 'itinerary.pdf', kind: 'wiki' },
    },
    {
      name: 'a pasted wiki embed',
      content: pastedWikiEmbed('itinerary.pdf'),
      sent: { text: 'itinerary.pdf', kind: 'wiki' },
    },
  ] as const)('a double-click on $name opens the file once', async ({ content, sent }) => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const link = mountNote(content);
    const clicks = recordPressCounts('click');

    await userEvent.dblClick(link.element);

    await waitFor(() => expect(clicks()).toEqual([1, 2]));
    await releasePendingLinkOpens();
    expect(desktop.requests.openLink).toEqual([sent]);
    expect(link.activeNode()).toBeNull();
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('a double-click on a Markdown link while its file is still opening shows one progress message', async () => {
    const outcome = heldOutcome();
    const link = mountNote(markdownLink('packing-list.md'));
    const clicks = recordPressCounts('click');
    const attachments = recordNoticeAttachments();

    await userEvent.dblClick(link.element);

    await waitFor(() => expect(clicks()).toEqual([1, 2]));
    await releasePendingLinkOpens();
    expect(outcome.desktop.requests.openLink).toEqual([
      { text: 'packing-list.md', kind: 'markdown' },
    ]);
    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(['Opening packing-list.md…']),
    );
    outcome.settle('opened');
    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
    expect(attachments()).toEqual(['Opening packing-list.md…']);
  });

  test('a middle-button double-click opens the file once', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = mountNote(markdownLink('packing-list.md'));
    const presses = recordPressCounts('auxclick');

    await userEvent.dblClick(link.element, { button: 'middle' });

    await waitFor(() => expect(presses()).toEqual([1, 2]));
    await releasePendingLinkOpens();
    expect(desktop.requests.openLink).toEqual([{ text: 'packing-list.md', kind: 'markdown' }]);
    expect(open).not.toHaveBeenCalled();
  });

  test('holding Enter on a focused link opens the file once', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const link = mountNote(wikiLink('packing-list'));
    const keydowns = recordKeyRepeats('Enter');

    link.element.focus();
    await userEvent.keyboard('{Enter>4/}');

    await waitFor(() => expect(keydowns()).toEqual([false, true, true, true]));
    await releasePendingLinkOpens();
    expect(desktop.requests.openLink).toEqual([{ text: 'packing-list', kind: 'wiki' }]);
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('a second click after the first open settled opens the file again', async () => {
    const outcomes = heldOutcomesInTurn();
    const link = mountNote(markdownLink('packing-list.md'));
    const clicks = recordPressCounts('click');
    const sent = { text: 'packing-list.md', kind: 'markdown' };

    await userEvent.click(link.element);
    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(['Opening packing-list.md…']),
    );
    await releasePendingLinkOpens();
    expect(outcomes.desktop.requests.openLink).toEqual([sent]);
    outcomes.settleNext('opened');
    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
    await userEvent.click(link.element);

    await waitFor(() => expect(clicks()).toEqual([1, 1]));
    await releasePendingLinkOpens();
    expect(outcomes.desktop.requests.openLink).toEqual([sent, sent]);
    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(['Opening packing-list.md…']),
    );
    outcomes.settleNext('opened');
    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
  });
});

describe('what a desktop single-file window says about a linked file', () => {
  test.for(['no-preference', 'reduce'] as const)(
    'a fast Markdown open still shows its progress with motion preference %s',
    async (motion) => {
      onTestFinished(async () => {
        await cdp().send('Emulation.setEmulatedMedia', { features: [] });
      });
      await cdp().send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: motion }],
      });
      expect(
        matchMedia(`(prefers-reduced-motion: ${motion})`).matches,
        'setup: the browser reports the motion preference',
      ).toBe(true);
      const openingTitle = 'Opening weather.md…';
      let visibleFrames = 0;
      const sourceAtOpen: {
        focused: boolean;
        visibleTitles: (string | null)[];
        opacity: string | null;
      }[] = [];
      const renderingOpportunityAtOpen: boolean[] = [];
      const desktop = desktopSingleFileWindow(() => {
        sourceAtOpen.push({
          focused: document.hasFocus(),
          visibleTitles: visibleNoticeTitles(),
          opacity: noticeOpacity(openingTitle),
        });
        renderingOpportunityAtOpen.push(visibleFrames >= 2);
        return 'opened';
      });
      const link = mountNote(markdownLink('weather.md'));
      const attachments = recordNoticeAttachments();
      link.element.focus();
      expect(document.hasFocus(), 'setup: the source is focused before the click').toBe(true);

      const observeFrame = () => {
        if (visibleNoticeTitles().includes(openingTitle)) visibleFrames += 1;
        if (visibleFrames < 2) frame = requestAnimationFrame(observeFrame);
      };
      let frame = requestAnimationFrame(observeFrame);
      onTestFinished(() => cancelAnimationFrame(frame));

      claimWithOpeningDeadline({ text: 'weather.md', kind: 'markdown' });

      await waitFor(() =>
        expect(desktop.requests.openLink).toEqual([{ text: 'weather.md', kind: 'markdown' }]),
      );
      expect(attachments()).toEqual([openingTitle]);
      await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
      expect(sourceAtOpen, 'the source notice is fully shown at native dispatch').toEqual([
        { focused: true, visibleTitles: [openingTitle], opacity: '1' },
      ]);
      expect(
        renderingOpportunityAtOpen,
        'the visible source notice had a rendering opportunity before native dispatch',
      ).toEqual([true]);
    },
  );

  test('a Markdown link opens when the presentation deadline expires before its title is visible', async ({
    signal,
  }) => {
    const request: LoneFileLinkRequest = { text: 'trail-map.md', kind: 'markdown' };
    const pending = Promise.withResolvers<LoneFileLinkOutcome>();
    const attachments = recordNoticeAttachments();
    const sourceAtOpen: { focused: boolean; visibleTitles: (string | null)[] }[] = [];
    const desktop = desktopSingleFileWindow(
      () => {
        sourceAtOpen.push({ focused: document.hasFocus(), visibleTitles: visibleNoticeTitles() });
        return pending.promise;
      },
      () => pending.resolve('opened'),
    );
    const link = mountNote(markdownLink(request.text));
    link.element.focus();
    expect(document.hasFocus(), 'setup: the source is focused before the click').toBe(true);
    const hidden = document.createElement('style');
    hidden.textContent = '[data-slot="toast-viewport"] { visibility: hidden !important; }';
    document.head.append(hidden);
    onTestFinished(() => hidden.remove());

    const deadline = claimWithOpeningDeadline(request);
    await waitFor(() => expect(attachments()).toEqual(['Opening trail-map.md…']));
    await framesPassed(signal);
    expect(desktop.requests.openLink, 'the open waits while its title is not visible').toEqual([]);

    await act(async () => {
      deadline();
    });
    expect(
      desktop.requests.openLink,
      'the deadline requests the open with the title still not visible',
    ).toEqual([request]);
    expect(sourceAtOpen).toEqual([{ focused: true, visibleTitles: [] }]);

    hidden.remove();
    await act(async () => pending.resolve('opened'));
    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
    expect(desktop.requests.openLink).toEqual([request]);
  });

  test.each(['packing-list.md', 'Notes.MD'])(
    'a Markdown file such as %s shows its progress, then nothing once it opened',
    async (href) => {
      const outcome = heldOutcome();
      const link = mountNote(markdownLink(href));

      await userEvent.click(link.element);

      await waitFor(() =>
        expect(shownNotices().map(({ title }) => title)).toEqual([`Opening ${href}…`]),
      );
      outcome.settle('opened');
      await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
    },
  );

  test.each([
    { outcome: 'blocked', says: "setup can't be opened from here." },
    { outcome: 'not-found', says: "Couldn't find setup." },
    { outcome: 'failed', says: "Couldn't open setup." },
  ] as const)(
    'an extensionless Markdown link names the file as written, without a progress message, and one that ends $outcome says "$says"',
    async ({ outcome, says }) => {
      const held = heldOutcome();
      const link = mountNote(markdownLink('setup'));

      await userEvent.click(link.element);
      expect(shownNotices().map(({ title }) => title)).toEqual([]);
      held.settle(outcome);

      await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([says]));
    },
  );

  test.each([
    {
      outcome: 'not-found',
      content: markdownLink('../docs/My%20Plan.md'),
      says: "Couldn't find My Plan.md.",
    },
    {
      outcome: 'blocked',
      content: markdownLink('%2Fetc%2Fhosts.md'),
      says: "hosts.md can't be opened from here.",
    },
    {
      outcome: 'failed',
      content: wikiLink('packing-list'),
      says: "Couldn't open packing-list.",
    },
    {
      outcome: 'not-found',
      content: wikiLink('Why? Because'),
      says: "Couldn't find Why? Because.",
    },
  ] as const)(
    'a Markdown link that ends $outcome replaces the progress message',
    async ({ outcome, content, says }) => {
      const held = heldOutcome();
      const link = mountNote(content);

      await userEvent.click(link.element);
      await waitFor(() => expect(shownNotices().map(({ title }) => title)).toHaveLength(1));
      expect(shownNotices().map(({ title }) => title)[0]).toMatch(/^Opening .+…$/);
      held.settle(outcome);

      await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([says]));
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );

  test.each([
    { outcome: 'not-found', says: "Couldn't find photo.jpg." },
    { outcome: 'blocked', says: "photo.jpg can't be opened from here." },
    { outcome: 'failed', says: "Couldn't open photo.jpg." },
  ] as const)(
    'an attachment that ends $outcome says so without a progress message',
    async ({ outcome, says }) => {
      const held = heldOutcome();
      const link = mountNote(markdownLink('photo.jpg#p2'));

      await userEvent.click(link.element);
      expect(shownNotices().map(({ title }) => title)).toEqual([]);
      held.settle(outcome);

      await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([says]));
    },
  );

  test('an attachment that opened shows no message', async () => {
    desktopSingleFileWindow(({ text }) => (text === 'photo.jpg' ? 'opened' : 'not-found'));
    const opened = mountNote(markdownLink('photo.jpg'));
    const missing = mountNote(markdownLink('missing.pdf'));

    await userEvent.click(opened.element);
    await userEvent.click(missing.element);

    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't find missing.pdf."]),
    );
  });

  test('a request desktop cannot answer reads as a file that could not be opened', async () => {
    desktopSingleFileWindow(() => Promise.reject(new Error('no handler for the request')));
    const link = mountNote(markdownLink('packing-list.md'));

    await userEvent.click(link.element);

    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't open packing-list.md."]),
    );
  });

  test('messages follow the reader locale', async () => {
    await act(() => dynamicActivate('fr'));
    desktopSingleFileWindow(() => 'not-found');
    const link = mountNote(markdownLink('photo.jpg'));

    await userEvent.click(link.element);

    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toHaveLength(1));
    const [message] = shownNotices().map(({ title }) => title);
    expect(message).toContain('photo.jpg');
    expect(message).not.toBe("Couldn't find photo.jpg.");
  });
});

describe('a click on a link to another file in a browser single-file session', () => {
  test.each([
    { name: 'a sibling Markdown link', content: markdownLink('packing-list.md') },
    { name: 'a parent-folder Markdown link', content: markdownLink('../budget.md') },
    { name: 'an attachment link', content: markdownLink('photo.jpg') },
    { name: 'a wiki link', content: wikiLink('packing-list') },
    { name: 'a wiki link to an attachment', content: wikiLink('photo.jpg') },
    { name: 'an inline wiki embed', content: inlineWikiEmbed('itinerary.pdf') },
    { name: 'a pasted wiki embed', content: pastedWikiEmbed('itinerary.pdf') },
  ])('$name opens the link popover and leaves the page where it is', async ({ content }) => {
    setBrowserSingleFileSession(true);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = mountNote(content);

    await userEvent.click(link.element);

    expect(link.activeNode()).toBe(link.nodeId);
    expect(window.location.hash).toBe(NOTE_HASH);
    expect(open).not.toHaveBeenCalled();
  });

  test('a Cmd/Ctrl-click opens no tab', async () => {
    setBrowserSingleFileSession(true);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = mountNote(markdownLink('photo.jpg'));

    await userEvent.click(link.element, {
      modifiers: ['ControlOrMeta'] satisfies ['ControlOrMeta'],
    });

    expect(open).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(NOTE_HASH);
  });
});

describe('a click on a property link to another file in a desktop single-file window', () => {
  test.each([
    { name: 'a sibling Markdown link', href: 'packing-list.md' },
    { name: 'a drive-letter link', href: 'C:\\notes\\x.md' },
  ])('$name hands the text as written to desktop', async ({ href }) => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    vi.spyOn(window, 'open').mockReturnValue(null);
    const link = renderPropertyLink(href);

    await userEvent.click(link);

    await waitFor(() =>
      expect(desktop.requests.openLink).toEqual([{ text: href, kind: 'markdown' }]),
    );
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('a middle-click opens the file the way a plain click does', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = renderPropertyLink('packing-list.md');

    expect(middleClick(link)).toBe(false);

    await waitFor(() =>
      expect(desktop.requests.openLink).toEqual([{ text: 'packing-list.md', kind: 'markdown' }]),
    );
    expect(open).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(NOTE_HASH);
  });
});

describe('a property link in a brain window', () => {
  test('a middle-click on a page link in a desktop window is left to the browser', () => {
    installDesktopBridgeStandIn({ windowKind: 'main' });
    listPages([NOTE, 'packing-list']);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = renderPropertyLink('packing-list.md');

    expect(middleClick(link)).toBe(true);
    expect(link.getAttribute('href')).toBe(routeHref('#/packing-list.md'));
    expect(open).not.toHaveBeenCalled();
  });

  test('a section link addresses its own page while another page is in the address bar', async () => {
    window.location.hash = '#/plan';
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = renderPropertyLink('#details');
    const ownSection = routeHref(`#/${NOTE}.md#details`);

    expect(link.getAttribute('href')).toBe(ownSection);
    await userEvent.click(link, { modifiers: ['ControlOrMeta'] });

    expect(open.mock.calls.map(([url]) => url)).toEqual([ownSection]);
  });

  test('a focused page link keeps focus when the page list turns it into a missing page', () => {
    listPages([NOTE, 'sibling']);
    const link = renderPropertyLink('/sibling.md');
    link.focus();

    act(() => listPages([NOTE, 'archive/sibling']));

    expect(link.isConnected).toBe(true);
    expect(document.activeElement).toBe(link);
  });

  test('a section link in Skills Studio addresses and opens the Studio view', async () => {
    const studio = hashFromStudioDocName(NOTE);
    window.location.hash = studio;
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = renderPropertyLink('#install');
    const studioSection = routeHref(hashFromStudioDocName(NOTE, 'install'));

    expect(link.getAttribute('href')).toBe(studioSection);
    await userEvent.click(link, { modifiers: ['ControlOrMeta'] });

    expect(open.mock.calls.map(([url]) => url)).toEqual([studioSection]);
    expect(window.location.hash).toBe(studio);
  });
});

describe('a click on a link in a brain window', () => {
  test.each([
    { name: 'a Markdown link', content: markdownLink('packing-list.md') },
    { name: 'a wiki link', content: wikiLink('packing-list') },
  ])('$name still navigates to the page in the app', async ({ content }) => {
    const desktop = installDesktopBridgeStandIn({ windowKind: 'main' });
    listPages([NOTE, 'packing-list']);
    const link = mountNote(content);

    await userEvent.click(link.element);

    await waitFor(() => expect(window.location.hash).toBe('#/packing-list.md'));
    expect(desktop.requests.openLink).toEqual([]);
  });

  test('a double-click on a Markdown link still navigates to the page and leaves the link panel closed', async () => {
    const desktop = installDesktopBridgeStandIn({ windowKind: 'main' });
    listPages([NOTE, 'packing-list']);
    const link = mountNote(markdownLink('packing-list.md'));
    const clicks = recordPressCounts('click');

    await userEvent.dblClick(link.element);

    await waitFor(() => expect(clicks()).toEqual([1, 2]));
    await waitFor(() => expect(window.location.hash).toBe('#/packing-list.md'));
    expect(link.activeNode()).toBeNull();
    expect(desktop.requests.openLink).toEqual([]);
  });

  test('a pasted wiki embed still opens its attachment in the app', async () => {
    const desktop = installDesktopBridgeStandIn({ windowKind: 'main' });
    const link = mountNote(pastedWikiEmbed('itinerary.pdf'));

    await userEvent.click(link.element);

    await waitFor(() => expect(assetPathFromHash(window.location.hash)).toBe('itinerary.pdf'));
    expect(desktop.requests.openLink).toEqual([]);
  });
});

describe('a pasted embed in a desktop brain window', () => {
  function desktopBrainWindowHandingLinksOn() {
    const desktop = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: { openExternal: () => {} },
    });
    onTestFinished(installOwnLinkHandOffInThisPage(() => {}));
    return desktop;
  }

  function retarget(editor: Editor, target: string): void {
    editor.commands.command(({ tr }) => {
      tr.doc.descendants((node, pos) => {
        if (node.type.name === 'wikiLinkEmbed') {
          tr.setNodeMarkup(pos, undefined, { ...node.attrs, target });
        }
      });
      return true;
    });
  }

  const isFollowableLink = (element: HTMLElement) => element.matches(':any-link');

  test('an embed of an address with a scheme the editor does not open is not a link, and a middle-click on it opens nothing', () => {
    const desktop = desktopBrainWindowHandingLinksOn();
    const link = mountNote(pastedWikiEmbed('other-app://notes/plan'));

    expect(isFollowableLink(link.element)).toBe(false);
    middleClick(link.element);

    expect(desktop.requests.openExternal).toEqual([]);
  });

  test.each([
    { name: 'a web scheme and no host', target: 'https://' },
    { name: 'a scheme and a host that cannot be read', target: 'other-app://[bad' },
  ])('an embed of an address with $name is not a link', ({ target }) => {
    const desktop = desktopBrainWindowHandingLinksOn();
    const link = mountNote(pastedWikiEmbed(target));

    expect(link.element.getAttribute('data-target')).toBe(target);
    expect(isFollowableLink(link.element)).toBe(false);
    middleClick(link.element);

    expect(desktop.requests.openExternal).toEqual([]);
  });

  test.each([
    {
      name: 'a web address',
      target: 'https://example.com/',
      leftToThePage: true,
      handed: [],
    },
    {
      name: 'a mail address',
      target: 'mailto:team@example.com',
      leftToThePage: false,
      handed: ['mailto:team@example.com'],
    },
    { name: 'a relative address', target: 'notes/plan', leftToThePage: true, handed: [] },
  ])(
    'an embed of $name stays a link that a middle-click follows',
    ({ target, leftToThePage, handed }) => {
      const desktop = desktopBrainWindowHandingLinksOn();
      const link = mountNote(pastedWikiEmbed(target));

      expect(isFollowableLink(link.element)).toBe(true);
      expect(middleClick(link.element)).toBe(leftToThePage);

      expect(desktop.requests.openExternal).toEqual(handed);
    },
  );

  test('an embed of an attachment opens the attachment on a middle-click', async () => {
    const desktop = desktopBrainWindowHandingLinksOn();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const link = mountNote(pastedWikiEmbed('itinerary.pdf'));

    expect(isFollowableLink(link.element)).toBe(true);
    expect(middleClick(link.element)).toBe(false);

    await expect
      .poll(() =>
        open.mock.calls.map(([url]) =>
          new URL(String(url), document.baseURI).pathname.split('/').pop(),
        ),
      )
      .toEqual(['itinerary.pdf']);
    expect(desktop.requests.openExternal).toEqual([]);
  });

  test('an embed whose address changes to one the editor does not open stops being a link until it changes back', () => {
    desktopBrainWindowHandingLinksOn();
    const link = mountNote(pastedWikiEmbed('https://example.com/'));
    expect(isFollowableLink(link.element)).toBe(true);

    retarget(link.editor, 'other-app://notes/plan');

    expect(link.element.isConnected, 'setup: the embed kept its element').toBe(true);
    expect(link.element.getAttribute('data-target')).toBe('other-app://notes/plan');
    expect(isFollowableLink(link.element)).toBe(false);

    retarget(link.editor, 'https://example.com/');

    expect(isFollowableLink(link.element)).toBe(true);
  });
});

describe('a middle-button release in a desktop single-file window', () => {
  function recordMiddleReleases(): boolean[] {
    const prevented: boolean[] = [];
    const record = (event: PointerEvent) => {
      if (event.button === 1) prevented.push(event.defaultPrevented);
    };
    document.addEventListener('pointerup', record);
    onTestFinished(() => document.removeEventListener('pointerup', record));
    return prevented;
  }

  test('a release on a link is kept from the platform, so a Linux primary-selection paste cannot replace the link', async () => {
    desktopSingleFileWindow(() => 'opened');
    const link = mountNote(markdownLink('packing-list.md'));
    const releases = recordMiddleReleases();

    await userEvent.click(link.element, { button: 'middle' });

    expect(releases).toEqual([true]);
  });

  test('a release on plain text is left to the platform', async () => {
    desktopSingleFileWindow(() => 'opened');
    const link = mountNote(markdownLink('packing-list.md'));
    const paragraph = link.element.closest('p');
    if (paragraph === null) throw new Error('setup: the link is not inside a paragraph');
    const releases = recordMiddleReleases();

    await userEvent.click(paragraph, { button: 'middle', position: { x: 2, y: 2 } });

    expect(releases).toEqual([false]);
  });
});
