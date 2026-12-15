import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { loneFileDigest, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type {
  LoneFileLinkOutcome,
  LoneFileLinkRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { recordNoticeAttachments, shownNotices } from '@/components/ui/base-toast.test-helper';
import { enterBrain, enterLoneFile } from '@/lib/brain-scope';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { hashFromAssetPath } from '@/lib/doc-hash';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { readLocalSingleFileHost, setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { documentIndexOf } from '../document-index';
import { toWikiLinkSlug } from '../extensions/wiki-link-helpers';
import { recordPressCounts } from '../gesture-recorder.test-helper';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '../page-list-cache';
import { createMdLinkSourceExtension } from './md-link-source';

const PAGES = createTargetNamespace('document', ['R2Code', 'notes/plan']);
const views: EditorView[] = [];

function indexOfPages(names: Iterable<string>) {
  return documentIndexOf(
    new Map(Array.from(names, (name) => [name, storedDocumentPath(`${name}.md`)])),
    true,
  );
}

beforeEach(() => {
  __resetPageListCacheForTests();
  setPageListCache({
    pages: PAGES,
    folderPaths: createTargetNamespace('folder', ['notes']),
    assetPaths: createTargetNamespace('file', []),
    filePaths: createTargetNamespace('file', []),
    pagesBySlug: buildPagesBySlugIndex(PAGES, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(PAGES, toWikiLinkSlug),
    documentIndex: indexOfPages(PAGES),
  });
  window.location.hash = '#/R2Code.md';
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
  setBrowserSingleFileSession(false);
  __resetPageListCacheForTests();
  vi.restoreAllMocks();
  window.location.hash = '';
});

function cmdClickInside(
  source: string,
  offset: number,
  modifier: 'metaKey' | 'ctrlKey' = 'metaKey',
  button = 0,
): boolean {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc: source, extensions: [createMdLinkSourceExtension()] }),
  });
  views.push(view);
  const coords = view.coordsAtPos(offset);
  if (coords === null) throw new Error(`setup: no coordinates for offset ${offset}`);
  const event = new MouseEvent('mousedown', {
    bubbles: true,
    cancelable: true,
    [modifier]: true,
    button,
    clientX: coords.left + 1,
    clientY: (coords.top + coords.bottom) / 2,
  });
  view.contentDOM.dispatchEvent(event);
  return event.defaultPrevented;
}

async function cmdDoubleClickInside(source: string, offset: number): Promise<void> {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc: source, extensions: [createMdLinkSourceExtension()] }),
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

test('a Cmd/Ctrl click on a source-mode section link opens a new tab at the heading, decoded once', () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);

  cmdClickInside('[go](notes/plan.md#my%20heading)', 2);

  expect(open).toHaveBeenCalledWith(
    '#/notes/plan.md#my%20heading',
    '_blank',
    'noopener,noreferrer',
  );
  expect(window.location.hash).toBe('#/R2Code.md');
});

describe('Cmd/Ctrl-click on a source-mode file: link', () => {
  const REPORT = 'file:///Users/ana/Documents/report.pdf';
  const PRIMARY = primaryModifierKey() === 'Meta' ? 'metaKey' : 'ctrlKey';
  const OTHER = PRIMARY === 'metaKey' ? 'ctrlKey' : 'metaKey';

  async function desktopWindow(windowKind: 'main' | 'lone-file') {
    const desktop = installDesktopBridgeStandIn({
      windowKind,
      answers: { openFileLink: () => 'opened', openLink: () => 'opened' },
    });
    if (windowKind === 'lone-file') {
      const path = '/Users/ana/Documents/R2Code.md';
      enterLoneFile(
        { origin: location.origin, documentName: 'R2Code', fileName: 'R2Code.md', path },
        await loneFileDigest(path),
      );
    } else {
      enterBrain({
        brain: {
          host: 'device',
          brainId:
            parseDeviceBrainId('22222222-2222-4222-8222-222222222222') ??
            expect.unreachable('a brain ID'),
        },
        server: location.origin,
      });
    }
    return desktop;
  }

  test.each([
    { name: 'a brain window', windowKind: 'main' },
    { name: 'a single-file window', windowKind: 'lone-file' },
  ] as const)('in $name hands the address to desktop to open the file', async ({ windowKind }) => {
    const desktop = await desktopWindow(windowKind);

    expect(cmdClickInside(`[report](${REPORT})`, 2, PRIMARY)).toBe(true);

    await waitFor(() => expect(desktop.requests.openFileLink).toEqual([REPORT]));
    expect(desktop.requests.openLink).toEqual([]);
  });

  test.each([
    { name: "the other platform's modifier", modifier: OTHER, button: 0 },
    { name: 'a secondary-button press', modifier: PRIMARY, button: 2 },
  ] as const)('$name opens nothing', async ({ modifier, button }) => {
    const desktop = await desktopWindow('lone-file');

    cmdClickInside(`[report](${REPORT})`, 2, modifier, button);

    expect(desktop.requests.openFileLink).toEqual([]);
    expect(desktop.requests.openLink).toEqual([]);
  });

  test('a Cmd/Ctrl-double-click opens the file once', async () => {
    const desktop = await desktopWindow('main');
    const presses = recordPressCounts('mousedown');

    await cmdDoubleClickInside(`[report](${REPORT})`, 2);

    await waitFor(() => expect(presses()).toEqual([1, 2]));
    expect(desktop.requests.openFileLink).toEqual([REPORT]);
  });

  test.each([
    {
      name: 'balanced raw parentheses',
      source: '[report](file:///Users/ana/report%20(1).pdf)',
      sent: 'file:///Users/ana/report%20(1).pdf',
    },
    {
      name: 'an escaped parenthesis',
      source: '[notes](file:///Users/ana/notes\\).pdf)',
      sent: 'file:///Users/ana/notes).pdf',
    },
  ])(
    'an address with $name opens the whole address, not a cut-short one',
    async ({ source, sent }) => {
      const desktop = await desktopWindow('main');

      cmdClickInside(source, 2, PRIMARY);

      await waitFor(() => expect(desktop.requests.openFileLink).toEqual([sent]));
    },
  );

  test('in the browser opens nothing', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    cmdClickInside(`[report](${REPORT})`, 2, PRIMARY);

    expect(open).not.toHaveBeenCalled();
  });
});

const NOTE = 'trip-notes';
const NOTE_HASH = `#/${NOTE}.md`;

function listPages(names: readonly string[]): void {
  const pages = createTargetNamespace('document', names);
  setPageListCache({
    pages,
    folderPaths: createTargetNamespace('folder', []),
    assetPaths: createTargetNamespace('file', []),
    filePaths: createTargetNamespace('file', []),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    documentIndex: indexOfPages(pages),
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

function onNote(): void {
  __resetPageListCacheForTests();
  listPages([NOTE]);
  window.location.hash = NOTE_HASH;
}

describe('Cmd/Ctrl-click on a source-mode Markdown link in a desktop single-file window', () => {
  beforeEach(() => {
    onNote();
    renderWithI18n(createElement(BaseToaster));
  });

  afterEach(() => {
    toast.clearAll();
    cleanup();
  });

  const links = [
    { name: 'a sibling Markdown link', source: '[go](packing-list.md)', sent: 'packing-list.md' },
    { name: 'a parent-folder link', source: '[go](../budget.md)', sent: '../budget.md' },
    { name: 'an extensionless link', source: '[go](sibling)', sent: 'sibling' },
    {
      name: 'a link with a heading',
      source: '[go](sub/note.md#Day%20one)',
      sent: 'sub/note.md#Day%20one',
    },
    { name: 'an attachment link', source: '[go](photo.jpg)', sent: 'photo.jpg' },
    { name: 'an angle-bracket link', source: '[go](<My Plan.md>)', sent: 'My Plan.md' },
  ] as const;
  const modifiers = ['metaKey', 'ctrlKey'] as const;

  test.each(links.flatMap((link) => modifiers.map((modifier) => ({ ...link, modifier }))))(
    '$name with $modifier hands the text as written to desktop',
    async ({ source, sent, modifier }) => {
      const desktop = desktopSingleFileWindow(() => 'opened');
      const open = vi.spyOn(window, 'open').mockReturnValue(null);

      cmdClickInside(source, 2, modifier);

      await waitFor(() =>
        expect(desktop.requests.openLink).toEqual([{ text: sent, kind: 'markdown' }]),
      );
      expect(open).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(NOTE_HASH);
    },
  );

  test('a Cmd/Ctrl-double-click on a link opens the file once', async () => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const presses = recordPressCounts('mousedown');

    await cmdDoubleClickInside('[go](photo.jpg)', 2);

    await waitFor(() => expect(presses()).toEqual([1, 2]));
    expect(desktop.requests.openLink).toEqual([{ text: 'photo.jpg', kind: 'markdown' }]);
    expect(open).not.toHaveBeenCalled();
  });

  test('a Markdown file shows its progress, then nothing once it opened', async () => {
    const outcome = heldOutcome();
    desktopSingleFileWindow(outcome.answer);

    cmdClickInside('[go](packing-list.md)', 2);

    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(['Opening packing-list.md…']),
    );
    outcome.settle('opened');
    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([]));
  });

  test.each([
    {
      outcome: 'ambiguous',
      source: '[go](trip)',
      says: "Couldn't open trip. Multiple files match. Include the extension in the link.",
    },
    { outcome: 'not-found', source: '[go](../docs/My%20Plan)', says: "Couldn't find My Plan." },
    {
      outcome: 'blocked',
      source: '[go](setup.command)',
      says: "setup.command can't be opened from here.",
    },
    { outcome: 'failed', source: '[go](packing-list.md)', says: "Couldn't open packing-list.md." },
  ] as const)('a link that ends $outcome says so', async ({ outcome, source, says }) => {
    desktopSingleFileWindow(() => outcome);

    cmdClickInside(source, 2);

    await waitFor(() => expect(shownNotices().map(({ title }) => title)).toEqual([says]));
    expect(window.location.hash).toBe(NOTE_HASH);
  });

  test('a bare Windows drive link shows a pointer cue and its refusal on Cmd/Ctrl-click', async () => {
    const desktop = desktopSingleFileWindow(() => 'blocked');
    const source = String.raw`[trip plan](C:\notes\trip\(final\).pdf)`;
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: source,
        extensions: [markdown({ base: markdownLanguage }), createMdLinkSourceExtension()],
      }),
    });
    views.push(view);

    const coords = view.coordsAtPos(3);
    if (coords === null) throw new Error('setup: no coordinates for the link label');
    const x = coords.left + 1;
    const y = (coords.top + coords.bottom) / 2;
    const box = view.contentDOM.getBoundingClientRect();
    const position = { x: x - box.left, y: y - box.top };
    await userEvent.hover(view.contentDOM, { position });
    const hovered = document.elementFromPoint(x, y);
    if (hovered === null) throw new Error('setup: no element under the link label');
    const cursor = getComputedStyle(hovered).cursor;

    const notices = recordNoticeAttachments();
    await userEvent.click(view.contentDOM, { position, modifiers: ['ControlOrMeta'] });

    expect(desktop.requests.openLink).toEqual([
      { text: String.raw`C:\notes\trip(final).pdf`, kind: 'markdown' },
    ]);
    await waitFor(() => expect(notices()).toContain("trip(final).pdf can't be opened from here."));
    expect(desktop.requests.openFileLink).toEqual([]);
    expect(desktop.requests.openExternal).toEqual([]);
    expect(window.location.hash).toBe(NOTE_HASH);
    expect(cursor, 'the cursor over the link label').toBe('pointer');
  });

  test('a protocol-relative address has no file pointer over its label', async () => {
    desktopSingleFileWindow(() => 'blocked');
    expect(readLocalSingleFileHost()).toBe('desktop');
    const label = 'CDN library';
    const source = `[${label}](//cdn.example.com/lib.js)`;
    const labelStart = source.indexOf(label);
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: source,
        extensions: [markdown({ base: markdownLanguage }), createMdLinkSourceExtension()],
      }),
    });
    views.push(view);

    const coords = view.coordsAtPos(labelStart + 2);
    if (coords === null) throw new Error('setup: no coordinates for the link label');
    const x = coords.left + 1;
    const y = (coords.top + coords.bottom) / 2;
    const box = view.contentDOM.getBoundingClientRect();
    await userEvent.hover(view.contentDOM, { position: { x: x - box.left, y: y - box.top } });

    const hovered = document.elementFromPoint(x, y);
    if (hovered === null) throw new Error('setup: no element under the link label');
    expect(hovered.matches(':hover')).toBe(true);
    const hoveredPosition = view.posAtCoords({ x, y });
    expect(hoveredPosition).toBeGreaterThan(labelStart);
    expect(hoveredPosition).toBeLessThan(labelStart + label.length);
    expect(getComputedStyle(hovered).cursor, 'the cursor over the link label').not.toBe('pointer');
  });

  test.each([
    { name: 'a web link', source: '[go](https://example.com/a)' },
    { name: 'a same-page anchor', source: '[go](#packing)' },
    { name: 'a link to the note itself', source: `[go](${NOTE}.md)` },
    { name: 'an image', source: '![go](photo.jpg)' },
  ])('$name is not handed to desktop', ({ source }) => {
    const desktop = desktopSingleFileWindow(() => 'opened');
    vi.spyOn(window, 'open').mockReturnValue(null);

    cmdClickInside(source, 3);

    expect(desktop.requests.openLink).toEqual([]);
  });
});

describe('Cmd/Ctrl-click on a source-mode Markdown link in a browser single-file session', () => {
  beforeEach(onNote);

  test.each([
    { name: 'a sibling Markdown link', source: '[go](packing-list.md)' },
    { name: 'a parent-folder link', source: '[go](../budget.md)' },
    { name: 'an attachment link', source: '[go](photo.jpg)' },
  ])('$name opens no tab and leaves the page where it is', ({ source }) => {
    setBrowserSingleFileSession(true);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    cmdClickInside(source, 2);

    expect(open).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(NOTE_HASH);
  });
});

describe('Cmd/Ctrl-click on a source-mode Markdown link to a file', () => {
  const FILE_PAGES = createTargetNamespace('document', ['notes/plan', 'notes/sibling', 'rootpage']);
  const FILES = createTargetNamespace('file', [
    'report.pdf',
    'notes/report.pdf',
    'firmware',
    'notes/firmware',
  ]);

  beforeEach(() => {
    __resetPageListCacheForTests();
    setPageListCache({
      pages: FILE_PAGES,
      folderPaths: createTargetNamespace('folder', ['notes']),
      assetPaths: FILES,
      filePaths: FILES,
      pagesBySlug: buildPagesBySlugIndex(FILE_PAGES, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(FILE_PAGES, toWikiLinkSlug),
      documentIndex: indexOfPages(FILE_PAGES),
    });
  });

  test.each([
    {
      text: 'report.pdf',
      page: 'notes/plan',
      href: '../report.pdf',
      opens: 'report.pdf',
      never: 'notes/report.pdf',
    },
    {
      text: 'report.pdf',
      page: 'notes/sibling',
      href: 'report.pdf',
      opens: 'notes/report.pdf',
      never: 'report.pdf',
    },
    {
      text: 'report.pdf',
      page: 'rootpage',
      href: 'report.pdf',
      opens: 'report.pdf',
      never: 'notes/report.pdf',
    },
    {
      text: 'firmware',
      page: 'notes/plan',
      href: '../firmware',
      opens: 'firmware',
      never: 'notes/firmware',
    },
    {
      text: 'firmware',
      page: 'notes/sibling',
      href: 'firmware',
      opens: 'notes/firmware',
      never: 'firmware',
    },
  ] as const)(
    '[$text]($href) on $page opens $opens in a new tab',
    async ({ text, page, href, opens, never }) => {
      const source = `Bravo [${text}](${href}) end`;
      for (const modifier of ['metaKey', 'ctrlKey'] as const) {
        window.location.hash = `#/${page}.md`;
        const open = vi.spyOn(window, 'open').mockReturnValue(null);

        const claimed = cmdClickInside(source, source.indexOf(text) + 2, modifier);

        expect(claimed, `${modifier}: the link handler claims the click`).toBe(true);
        await vi.waitFor(() =>
          expect(open.mock.calls, modifier).toEqual([
            [hashFromAssetPath(opens), '_blank', 'noopener,noreferrer'],
          ]),
        );
        expect(open.mock.calls.flat(), modifier).not.toContain(hashFromAssetPath(never));
        expect(window.location.hash, `${modifier}: the page stays open`).toBe(`#/${page}.md`);
        open.mockRestore();
      }
    },
  );
});

describe('Cmd/Ctrl-click on a source-mode Markdown link in a brain window', () => {
  test('a link to a page still opens it in a new tab', () => {
    const desktop = installDesktopBridgeStandIn({ windowKind: 'main' });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    cmdClickInside('[go](notes/plan.md)', 2);

    expect(open).toHaveBeenCalledWith('#/notes/plan.md', '_blank', 'noopener,noreferrer');
    expect(desktop.requests.openLink).toEqual([]);
  });
});
