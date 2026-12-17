import { randomUUID } from 'node:crypto';
import type { BrowserContext, JSHandle, Page } from '@playwright/test';
import {
  type ApiHelpers,
  test as base,
  expect,
  placeCaretAtEndOfText,
  readEditorCaretLine,
  syncedSystemProvider,
  waitForActiveProviderSynced,
} from './_helpers';

const DOC_MARKDOWN = '# Presence activity\n\nAlpha line.\n\nBravo line.\n\nCharlie line.\n';
const PEER_TYPING = ' typed by a peer';
const VISUAL_EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const SOURCE_EDITOR = '.cm-editor';
const END_OF_BRAVO_LINE = { empty: true, paragraph: 'Bravo line.', offset: 'Bravo line.'.length };

interface PresenceLog {
  readonly pageLastActiveAt: unknown[];
  readonly systemHumanPresence: unknown[];
}

interface PresenceMark {
  readonly page: number;
  readonly system: number;
}

interface CaretReading {
  readonly caret: number;
  readonly empty: boolean;
  readonly paragraph: string;
  readonly offset: number;
}

const test = base.extend<{ openPeer: (documentPath: string) => Promise<Page> }>({
  openPeer: async ({ browser, baseURL }, use) => {
    const contexts: BrowserContext[] = [];
    await use(async (documentPath) => {
      const context = await browser.newContext({ baseURL, locale: 'en-US' });
      contexts.push(context);
      const peer = await context.newPage();
      await openVisualDoc(peer, documentPath);
      return peer;
    });
    await Promise.all(contexts.map((context) => context.close()));
  },
});

test.use({ locale: 'en-US' });

async function seedDoc(api: ApiHelpers): Promise<string> {
  const documentPath = `presence-activity-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: DOC_MARKDOWN }]);
  return documentPath;
}

async function openVisualDoc(page: Page, documentPath: string): Promise<void> {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(VISUAL_EDITOR)).toContainText('Charlie line.');
}

async function openIdleTab(page: Page, documentPath: string): Promise<void> {
  await openVisualDoc(page, documentPath);
  const system = await syncedSystemProvider(page);
  await page.waitForFunction(
    ({ provider, name }) => {
      const systemState: Record<string, unknown> | null | undefined =
        provider?.awareness?.getLocalState();
      const humanPresence = systemState?.humanPresence;
      return (
        typeof humanPresence === 'object' &&
        humanPresence !== null &&
        'currentDoc' in humanPresence &&
        humanPresence.currentDoc === name
      );
    },
    { provider: system, name: `${documentPath}.md` },
  );
  await system.dispose();
}

async function recordPresence(page: Page): Promise<JSHandle<PresenceLog>> {
  const system = await syncedSystemProvider(page);
  const log = await page.evaluateHandle((provider) => {
    const pageAwareness = window.__activeProvider?.awareness;
    const systemAwareness = provider?.awareness;
    if (!pageAwareness || !systemAwareness) {
      throw new Error(
        `recordPresence: page awareness ${pageAwareness ? 'present' : 'absent'}, system awareness ${systemAwareness ? 'present' : 'absent'}`,
      );
    }
    const log: PresenceLog = { pageLastActiveAt: [], systemHumanPresence: [] };
    const follow = (
      awareness: NonNullable<typeof pageAwareness>,
      read: (state: Record<string, unknown> | null) => unknown,
      into: unknown[],
    ) => {
      let last = JSON.stringify(read(awareness.getLocalState()) ?? null);
      awareness.on('update', () => {
        const value = read(awareness.getLocalState()) ?? null;
        const serialized = JSON.stringify(value);
        if (serialized === last) return;
        last = serialized;
        into.push(value);
      });
    };
    follow(pageAwareness, (state) => state?.lastActiveAt, log.pageLastActiveAt);
    follow(
      systemAwareness,
      (state) => {
        const humanPresence = state?.humanPresence;
        if (typeof humanPresence !== 'object' || humanPresence === null) return humanPresence;
        return {
          currentDoc: 'currentDoc' in humanPresence ? humanPresence.currentDoc : undefined,
          lastActiveAt: 'lastActiveAt' in humanPresence ? humanPresence.lastActiveAt : undefined,
        };
      },
      log.systemHumanPresence,
    );
    return log;
  }, system);
  await system.dispose();
  return log;
}

function markPresence(log: JSHandle<PresenceLog>): Promise<PresenceMark> {
  return log.evaluate((entries) => ({
    page: entries.pageLastActiveAt.length,
    system: entries.systemHumanPresence.length,
  }));
}

function presencePublishedSince(
  log: JSHandle<PresenceLog>,
  mark: PresenceMark,
): Promise<PresenceLog> {
  return log.evaluate(
    (entries, since) => ({
      pageLastActiveAt: entries.pageLastActiveAt.slice(since.page),
      systemHumanPresence: entries.systemHumanPresence.slice(since.system),
    }),
    mark,
  );
}

function latestPageLastActiveAt(log: JSHandle<PresenceLog>): Promise<unknown> {
  return log.evaluate((entries) => entries.pageLastActiveAt.at(-1) ?? null);
}

function latestHumanPresenceLastActiveAt(log: JSHandle<PresenceLog>): Promise<unknown> {
  return log.evaluate((entries) => {
    const latest = entries.systemHumanPresence.at(-1);
    return typeof latest === 'object' && latest !== null && 'lastActiveAt' in latest
      ? latest.lastActiveAt
      : null;
  });
}

function pageNow(page: Page): Promise<number> {
  return page.evaluate(() => Date.now());
}

function readCaret(page: Page): Promise<CaretReading> {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('readCaret: window.__activeEditor not set');
    const { from, empty, $from } = editor.state.selection;
    return { caret: from, empty, paragraph: $from.parent.textContent, offset: $from.parentOffset };
  });
}

async function caretPlacedInParagraph(page: Page): Promise<Omit<CaretReading, 'caret'>> {
  const { empty, paragraph, offset } = await readCaret(page);
  return { empty, paragraph, offset };
}

async function placeKeyboardCaretAtEndOfText(page: Page, text: string): Promise<void> {
  const { pmCaret } = await placeCaretAtEndOfText(page, text);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const editor = window.__activeEditor;
        const selection = window.getSelection();
        const focus = selection?.focusNode;
        if (!editor || !selection || !focus || !editor.view.dom.contains(focus)) return null;
        return {
          collapsed: selection.isCollapsed,
          position: editor.view.posAtDOM(focus, selection.focusOffset),
        };
      }),
    )
    .toEqual({ collapsed: true, position: pmCaret });
}

async function expectPresencePublishedAtOrAfter(
  log: JSHandle<PresenceLog>,
  at: number,
  documents: { readonly page: boolean },
): Promise<void> {
  if (documents.page) {
    await expect.poll(() => latestPageLastActiveAt(log)).toBeGreaterThanOrEqual(at);
  }
  await expect.poll(() => latestHumanPresenceLastActiveAt(log)).toBeGreaterThanOrEqual(at);
}

async function parkVisualCaretAtEndOfBravoLine(
  idle: Page,
  log: JSHandle<PresenceLog>,
): Promise<void> {
  await placeKeyboardCaretAtEndOfText(idle, 'Bravo');
  const pressedAt = await pageNow(idle);
  await idle.keyboard.press('End');
  await expect.poll(() => caretPlacedInParagraph(idle)).toEqual(END_OF_BRAVO_LINE);
  await expectPresencePublishedAtOrAfter(log, pressedAt, { page: true });
}

async function peerTypesAtEndOf(peer: Page, anchor: string): Promise<void> {
  await placeKeyboardCaretAtEndOfText(peer, anchor);
  await peer.keyboard.type(PEER_TYPING, { delay: 40 });
}

test.describe('visual editor presence activity', () => {
  test('a peer typing above the caret leaves the tab presence unchanged', async ({
    page: idle,
    api,
    openPeer,
  }) => {
    const documentPath = await seedDoc(api);
    await openIdleTab(idle, documentPath);
    const peer = await openPeer(documentPath);
    const log = await recordPresence(idle);
    await parkVisualCaretAtEndOfBravoLine(idle, log);
    const before = await readCaret(idle);
    const mark = await markPresence(log);

    await peerTypesAtEndOf(peer, 'Alpha line.');
    await expect(idle.locator(VISUAL_EDITOR)).toContainText(`Alpha line.${PEER_TYPING}`);

    expect(await readCaret(idle)).toEqual({
      ...END_OF_BRAVO_LINE,
      caret: before.caret + PEER_TYPING.length,
    });
    expect(await presencePublishedSince(log, mark)).toEqual({
      pageLastActiveAt: [],
      systemHumanPresence: [],
    });
  });

  test('a peer typing below the caret leaves the tab presence unchanged', async ({
    page: idle,
    api,
    openPeer,
  }) => {
    const documentPath = await seedDoc(api);
    await openIdleTab(idle, documentPath);
    const peer = await openPeer(documentPath);
    const log = await recordPresence(idle);
    await parkVisualCaretAtEndOfBravoLine(idle, log);
    const before = await readCaret(idle);
    const mark = await markPresence(log);

    await peerTypesAtEndOf(peer, 'Charlie line.');
    await expect(idle.locator(VISUAL_EDITOR)).toContainText(`Charlie line.${PEER_TYPING}`);

    expect(await readCaret(idle)).toEqual({ ...END_OF_BRAVO_LINE, caret: before.caret });
    expect(await presencePublishedSince(log, mark)).toEqual({
      pageLastActiveAt: [],
      systemHumanPresence: [],
    });
  });

  test('moving the caret with the keyboard publishes presence activity', async ({
    page: idle,
    api,
  }) => {
    const documentPath = await seedDoc(api);
    await openIdleTab(idle, documentPath);
    await placeKeyboardCaretAtEndOfText(idle, 'Bravo');
    const log = await recordPresence(idle);
    const pressedAt = await pageNow(idle);

    await idle.keyboard.press('ArrowRight');

    await expect
      .poll(() => caretPlacedInParagraph(idle))
      .toEqual({ empty: true, paragraph: 'Bravo line.', offset: 'Bravo '.length });
    await expectPresencePublishedAtOrAfter(log, pressedAt, { page: true });
  });

  test('typing publishes presence activity', async ({ page: idle, api }) => {
    const documentPath = await seedDoc(api);
    await openIdleTab(idle, documentPath);
    await placeKeyboardCaretAtEndOfText(idle, 'Bravo line.');
    const log = await recordPresence(idle);
    const typedAt = await pageNow(idle);

    await idle.keyboard.type('!');

    await expect(idle.locator(VISUAL_EDITOR)).toContainText('Bravo line.!');
    await expectPresencePublishedAtOrAfter(log, typedAt, { page: true });
  });
});

test.describe('source editor presence activity', () => {
  test('a peer typing above the caret leaves the tab presence unchanged', async ({
    page: idle,
    api,
    openPeer,
  }) => {
    const documentPath = await seedDoc(api);
    await openIdleTab(idle, documentPath);
    await idle.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
    await expect(idle.locator(SOURCE_EDITOR)).toBeVisible();
    const peer = await openPeer(documentPath);
    const log = await recordPresence(idle);
    const bravoLine = idle.locator(`${SOURCE_EDITOR} .cm-line`, { hasText: 'Bravo line.' });
    const endOfBravoLine = { collapsed: true, atParagraphEnd: true, text: 'Bravo line.' };
    const readSourceCaretLine = () =>
      idle.locator(SOURCE_EDITOR).evaluate(readEditorCaretLine, 'source' as const);
    const pressedAt = await pageNow(idle);
    await bravoLine.click();
    await idle.keyboard.press('End');
    await expect.poll(readSourceCaretLine).toEqual(endOfBravoLine);
    await expectPresencePublishedAtOrAfter(log, pressedAt, { page: false });
    const mark = await markPresence(log);

    await peerTypesAtEndOf(peer, 'Alpha line.');
    await expect(idle.locator(SOURCE_EDITOR)).toContainText(`Alpha line.${PEER_TYPING}`);

    expect(await readSourceCaretLine()).toEqual(endOfBravoLine);
    expect(await presencePublishedSince(log, mark)).toEqual({
      pageLastActiveAt: [],
      systemHumanPresence: [],
    });
  });
});
