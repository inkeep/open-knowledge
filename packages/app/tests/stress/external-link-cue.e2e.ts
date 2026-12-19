import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import {
  expect,
  externalLinkCueSnapshot,
  hasExternalCue,
  placeCaretAtEndOfText,
  test,
  waitForActiveProviderSynced,
} from './_helpers';
import { screenshotBrightness } from './_helpers/card-surface.ts';

interface DeferredEditorMountWindow {
  __externalLinkEditorRead?: 'getter-missing' | 'pending' | 'empty' | 'mounted';
}

async function deferEditorMountUntilRead(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const probe = window as typeof window & DeferredEditorMountWindow;
    const yieldToBrowser = scheduler.yield.bind(scheduler);
    scheduler.yield = () => {
      scheduler.yield = yieldToBrowser;
      const descriptor = Object.getOwnPropertyDescriptor(window, '__activeEditor');
      const readEditor = descriptor?.get;
      if (!descriptor || !readEditor) {
        probe.__externalLinkEditorRead = 'getter-missing';
        return yieldToBrowser();
      }
      const gate = Promise.withResolvers<void>();
      probe.__externalLinkEditorRead = 'pending';
      Object.defineProperty(window, '__activeEditor', {
        ...descriptor,
        get() {
          const editor = readEditor.call(window);
          probe.__externalLinkEditorRead = editor ? 'mounted' : 'empty';
          Object.defineProperty(window, '__activeEditor', descriptor);
          gate.resolve();
          return editor;
        },
      });
      return gate.promise.then(yieldToBrowser);
    };
  });
}

function firstEditorRead(
  page: Page,
): Promise<DeferredEditorMountWindow['__externalLinkEditorRead']> {
  return page.evaluate(
    () => (window as typeof window & DeferredEditorMountWindow).__externalLinkEditorRead,
  );
}

test('a remote caret inside an external link does not duplicate the external-link cue', async ({
  page,
  api,
}) => {
  const documentPath = `test-external-link-cue-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Cue\n\nTicket list: [Open Knowledge Burn Down](https://linear.app/burn-down).\n\nChips [[https://a.example.com|Alpha]][[https://b.example.com|Beta]] touch.\n',
    },
  ]);

  const editorTab = await page.context().newPage();
  await deferEditorMountUntilRead(editorTab);
  await Promise.all([page.goto(`/#/${documentPath}.md`), editorTab.goto(`/#/${documentPath}.md`)]);
  await Promise.all([waitForActiveProviderSynced(page), waitForActiveProviderSynced(editorTab)]);
  await expect(
    page.locator('.ProseMirror [data-link] [data-resolution-state="external"]'),
  ).toHaveText('Open Knowledge Burn Down');

  await expect
    .poll(
      () => firstEditorRead(editorTab),
      "mount gate armed at the editor tab's first scheduler.yield",
    )
    .not.toBeUndefined();
  expect(
    await firstEditorRead(editorTab),
    'active editor getter existed when the mount gate armed',
  ).toBe('pending');
  await expect.poll(() => editorTab.evaluate(() => Boolean(window.__activeEditor))).toBe(true);
  await placeCaretAtEndOfText(editorTab, 'Open Kno');
  expect(
    await firstEditorRead(editorTab),
    'first active editor read came while the mount gate held the mount',
  ).toBe('empty');

  await expect(page.locator('.collaboration-cursor__caret')).toHaveCount(1);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const caret = document.querySelector<HTMLElement>('.collaboration-cursor__caret');
        const link = document.querySelector<HTMLElement>('.ProseMirror [data-link]');
        if (!caret || !link || getComputedStyle(caret).visibility === 'hidden') return false;
        const c = caret.getBoundingClientRect();
        const l = link.getBoundingClientRect();
        return (
          c.left >= l.left - 4 &&
          c.left <= l.right + 4 &&
          c.top >= l.top - 4 &&
          c.bottom <= l.bottom + 4
        );
      }),
    )
    .toBe(true);
  const cueSnapshot = await externalLinkCueSnapshot(page, '[data-link]');
  expect(cueSnapshot.map((entry) => entry.text)).toEqual(['Open Knowledge Burn Down']);
  expect(cueSnapshot.filter((entry) => hasExternalCue(entry.afterContent))).toHaveLength(1);
  expect(hasExternalCue(cueSnapshot.at(-1)?.afterContent ?? 'none')).toBe(true);

  const chipSnapshot = await externalLinkCueSnapshot(page, 'p:has([data-wiki-link])');
  expect(chipSnapshot.map((entry) => entry.text)).toEqual(['Alpha', 'Beta']);
  expect(chipSnapshot.every((entry) => hasExternalCue(entry.afterContent))).toBe(true);

  await editorTab.close();
});

async function paragraphTextWithArrows(paragraph: Locator): Promise<string> {
  return paragraph.evaluate((element) => {
    function generatedArrows(node: Element, pseudo: '::before' | '::after'): string {
      const style = getComputedStyle(node, pseudo);
      if (style.display === 'none' || style.visibility !== 'visible') return '';
      return style.content.replaceAll(/[^↗]/gu, '');
    }

    function inlineText(node: Node): string {
      if (node instanceof Text) return node.data;
      if (!(node instanceof Element)) return '';
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility !== 'visible') return '';
      if (node instanceof HTMLBRElement) return '\n';
      const children = Array.from(node.childNodes, inlineText).join('');
      return generatedArrows(node, '::before') + children + generatedArrows(node, '::after');
    }

    return inlineText(element).replaceAll(/[^\S\n]*↗[^\S\n]*/gu, '↗');
  });
}

const cueCases = [
  {
    name: 'a mixed-format Markdown link shows one trailing external-link cue',
    markdown: '[Orchard **sample** sheet](https://example.org/mixed)',
    expected: 'Cue: Orchard sample sheet↗.',
  },
  {
    name: 'a bold filename link with escaped underscores shows one trailing external-link cue',
    markdown: String.raw`[**Q7\_orchard\_samples.xlsx**](https://example.org/escape)`,
    expected: 'Cue: Q7_orchard_samples.xlsx↗.',
  },
  {
    name: 'a link label ending in a hard break keeps its trailing external-link cue',
    markdown: '[Read more<br />](https://example.org)',
    expected: 'Cue: Read more↗\n.',
  },
  {
    name: 'a plain Markdown link shows one trailing external-link cue',
    markdown: '[Orchard sample sheet](https://example.org/plain)',
    expected: 'Cue: Orchard sample sheet↗.',
  },
  {
    name: 'a bold filename link with unescaped underscores shows one trailing external-link cue',
    markdown: '[**Q7_orchard_samples.xlsx**](https://example.org/escape)',
    expected: 'Cue: Q7_orchard_samples.xlsx↗.',
  },
  {
    name: 'touching Markdown links each show a trailing external-link cue',
    markdown: '[Red](https://example.org/red)[Blue](https://example.org/blue)',
    expected: 'Cue: Red↗Blue↗.',
  },
  {
    name: 'touching links with the same address and title share one trailing external-link cue',
    markdown: '[Red](https://example.org/p "shared")[**Blue**](https://example.org/p "shared")',
    expected: 'Cue: RedBlue↗.',
  },
  {
    name: 'touching links with differently quoted matching titles each show a trailing external-link cue',
    markdown: `[Red](https://example.org/p "shared")[**Blue**](https://example.org/p 'shared')`,
    expected: 'Cue: Red↗Blue↗.',
  },
  {
    name: 'touching links that differ only in title each show a trailing external-link cue',
    markdown: '[Red](https://example.org/p "shared")[**Blue**](https://example.org/p "other")',
    expected: 'Cue: Red↗Blue↗.',
  },
  {
    name: 'touching wiki links each show a trailing external-link cue',
    markdown: '[[https://example.org/a|Alpha]][[https://example.org/b|Beta]]',
    expected: 'Cue: Alpha↗Beta↗.',
  },
];

for (const { name, markdown, expected } of cueCases) {
  test(name, async ({ page, api }) => {
    const documentPath = `test-external-link-cue-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([{ name: documentPath, markdown: `Cue: ${markdown}.\n` }]);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);

    const paragraph = page
      .locator('.ProseMirror')
      .getByRole('paragraph')
      .filter({ hasText: 'Cue:' });
    await expect(paragraph).toBeVisible();
    const cueText = await paragraphTextWithArrows(paragraph);
    expect(cueText.replaceAll(/[\s↗]/gu, ''), 'rendered Markdown text').toBe(
      expected.replaceAll(/[\s↗]/gu, ''),
    );
    expect(cueText, 'one arrow at the end of each external link').toBe(expected);
  });
}

test('the external-link cue draws a visible arrow after the link text', async ({ page, api }) => {
  const documentPath = `test-external-link-cue-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    { name: documentPath, markdown: 'Open [Linear](https://example.org/visible) today.\n' },
  ]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const link = page.locator('.ProseMirror p [data-resolution-state="external"]');
  await expect(link).toHaveText('Linear');
  await page.evaluate(() => document.fonts.ready);
  for (const forcedColors of ['none', 'active'] as const) {
    await page.emulateMedia({ forcedColors });
    const clip = await link.evaluate((element) => {
      const text = document.createRange();
      text.selectNodeContents(element);
      const textEnd = Math.ceil(text.getBoundingClientRect().right);
      const box = element.getBoundingClientRect();
      return { x: textEnd, y: box.y, width: Math.floor(box.right) - textEnd, height: box.height };
    });
    const pixels = await screenshotBrightness(page, await page.screenshot({ clip }));
    expect(
      Math.max(...pixels) - Math.min(...pixels),
      `ink after the link text with forced colors ${forcedColors}`,
    ).toBeGreaterThan(40);
  }
});

function cueLineLayout(link: Element) {
  const paragraph = link.closest('p');
  const text = link.lastChild;
  const arrowBox = Array.from(link.getClientRects()).at(-1);
  if (!paragraph || !(text instanceof Text) || !arrowBox)
    throw new Error('external link has no paragraph, text or layout box');
  const lastChar = document.createRange();
  lastChar.setStart(text, text.length - 1);
  lastChar.setEnd(text, text.length);
  const lastCharBox = lastChar.getBoundingClientRect();
  const paragraphBox = paragraph.getBoundingClientRect();
  return {
    lastCharTop: lastCharBox.top - paragraphBox.top,
    arrowOnLastCharLine: arrowBox.top < lastCharBox.bottom,
    width: link.getBoundingClientRect().right - paragraphBox.left,
  };
}

for (const label of ['PRD 15346', 'release-', 'v2–']) {
  test(`the external-link cue wraps to the next line together with the end of "${label}"`, async ({
    page,
    api,
  }) => {
    const documentPath = `test-external-link-cue-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([
      { name: documentPath, markdown: `Wrap: tracked in [${label}](https://example.org/wrap).\n` },
    ]);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);

    const link = page.locator('.ProseMirror p [data-resolution-state="external"]');
    await expect(link).toHaveText(label);
    await page.evaluate(() => document.fonts.ready);
    const oneLine = await link.evaluate(cueLineLayout);
    expect(oneLine.arrowOnLastCharLine, 'the link and its arrow share one line').toBe(true);

    await page.addStyleTag({
      content: `.ProseMirror p:has([data-resolution-state="external"]) { inline-size: ${oneLine.width - 2}px; }`,
    });
    const wrapped = await link.evaluate(cueLineLayout);
    expect(wrapped.lastCharTop, 'the last character moves to the next line').toBeGreaterThan(
      oneLine.lastCharTop,
    );
    expect(wrapped.arrowOnLastCharLine, 'the arrow stays on the line of the last character').toBe(
      true,
    );
  });
}
