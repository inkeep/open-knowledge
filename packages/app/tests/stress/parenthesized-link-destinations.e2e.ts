import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CDPSession, Page } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import {
  type ApiHelpers,
  expect,
  placeCaretAtEndOfText,
  runsOnConvergedHost,
  test,
  waitForActiveProviderSynced,
} from './_helpers';
import { brainFileActions } from './_helpers/brain-mutation-requests.ts';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const LINK_CHIP = `${EDITOR} span[data-link]`;

function readPublishedFile(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function pollPublishedFile(path: string) {
  return expect.poll(() => readPublishedFile(path), { message: `the saved text of ${path}` });
}

const OPENING = 'Visual authoring fixture.';

async function startParagraphAfterOpening(page: Page, api: ApiHelpers, documentPath: string) {
  await api.seedDocs([{ name: documentPath, markdown: `${OPENING}\n` }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(EDITOR)).toContainText(OPENING);
  await placeCaretAtEndOfText(page, OPENING);
  await page.keyboard.press('Enter');
}

const atMiddle = (width: number) => ({ x: width / 2, y: 8 });
const nearRightEnd = (width: number) => ({ x: width - 12, y: 8 });

async function withInputMethod(page: Page, run: (cdp: CDPSession) => Promise<void>) {
  const cdp = await page.context().newCDPSession(page);
  await withCleanup(() => run(cdp), [() => cdp.detach()]);
}

test.describe('source mode follows a link destination that contains parentheses', () => {
  const BALANCED = '[Balanced](./Studio%20(Blue)/Board.md)';
  const NESTED = '[Nested](./Shelf%20(Part%20(A))/Board.md "notes")';
  const ESCAPED = String.raw`[Escaped](./Odd%20\)/Board.md)`;
  const ANGLE = '[Angle](<./Studio%20(Blue)/Board.md>)';
  const PLAIN = '[Plain](./Studio%20Blue/Board.md)';
  const MISSING = '[Missing](./Studio%20(Red)/Board.md)';
  const ESCAPED_ANGLE = String.raw`[Missing angle](<./Odd Name\>)/Board.md>)`;
  const NBSP_TITLE = '[Spaced title](./Studio%20Blue/Board.md\u00a0"notes")';
  const AFTER_ESCAPED_TEXT = '[After escaped text](./Studio%20Blue/Board.md)';
  const AFTER_ESCAPED_BRACKET = '[After escaped bracket](./Studio%20Blue/Board.md)';

  const links = [
    { source: BALANCED, folder: 'Studio (Blue)' },
    { source: NESTED, folder: 'Shelf (Part (A))' },
    { source: ESCAPED, folder: 'Odd )' },
    { source: ANGLE, folder: 'Studio (Blue)' },
    { source: PLAIN, folder: 'Studio Blue' },
    { source: NBSP_TITLE, folder: 'Studio Blue' },
    { source: AFTER_ESCAPED_TEXT, folder: 'Studio Blue', before: String.raw`\[draft\] ` },
    { source: AFTER_ESCAPED_BRACKET, folder: 'Studio Blue', before: String.raw`[a \] ` },
  ];
  const missing = [MISSING, ESCAPED_ANGLE];
  const unmarked = ['[Leading space](\u00a0Studio%20Blue/Board.md)'];
  const lines = [...links.map(({ source, before = '' }) => `${before}${source}`), ...missing];

  const body = (folder: string) => `Board inside ${folder}`;

  async function openSourceHome(page: Page, api: ApiHelpers): Promise<void> {
    const root = `source-parens-${randomUUID().slice(0, 8)}`;
    const home = `${root}/Home`;
    const folders = [...new Set(links.map(({ folder }) => folder))];
    await api.seedDocs([
      ...folders.map((folder) => ({
        name: `${root}/${folder}/Board`,
        markdown: `${body(folder)}\n`,
      })),
      {
        name: home,
        markdown: `${[...lines, ...unmarked].join('\n\n')}\n`,
      },
    ]);
    await page.goto(`/#/${home}.md`);
    await waitForActiveProviderSynced(page);
    await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
  }

  test('each complete link is decorated', async ({ page, api }) => {
    await openSourceHome(page, api);

    const decorated = page.locator('.cm-content .cm-line').filter({
      has: page.locator('.cm-md-internal-link'),
    });
    await expect(decorated).toHaveText(lines);
    await expect
      .poll(() =>
        decorated.evaluateAll((lines) =>
          lines.map((line) =>
            [...line.querySelectorAll('.cm-md-internal-link')].map((mark) => ({
              text: mark.textContent,
              broken: mark.classList.contains('cm-md-link-broken'),
            })),
          ),
        ),
      )
      .toEqual([
        ...links.map(({ source }) => [{ text: source, broken: false }]),
        ...missing.map((text) => [{ text, broken: true }]),
      ]);
  });

  for (const { source, folder } of links) {
    test(`the link ${source} opens its own page`, async ({ page, api }) => {
      await openSourceHome(page, api);
      const link = page.locator('.cm-content .cm-md-internal-link').filter({ hasText: source });
      await expect(link).toBeVisible();
      const width = await link.evaluate((mark) => mark.getBoundingClientRect().width);
      const [destination] = await Promise.all([
        page.context().waitForEvent('page'),
        link.click({ modifiers: ['ControlOrMeta'], position: nearRightEnd(width) }),
      ]);
      try {
        await waitForActiveProviderSynced(destination);
        await expect(
          destination.locator(`.cm-content, ${EDITOR}`).filter({ visible: true }),
        ).toContainText(body(folder));
      } finally {
        await destination.close();
      }
    });
  }

  const clickCases = [
    {
      name: 'a link with its title on the next line opens from its first line',
      source: '[Board](./A%20(1).md\n  "notes")',
      markText: 'Board',
      position: nearRightEnd,
      opens: 'A (1)',
    },
    {
      name: 'the left edge of a link right after another link opens the second link',
      source: '[First](./A%20(1).md)[Second](./B.md)',
      markText: 'Second',
      position: () => ({ x: 1, y: 8 }),
      opens: 'B',
    },
    {
      name: 'the right edge of a link right before another link opens the first link',
      source: '[First](./A%20(1).md)[Second](./B.md)',
      markText: 'First',
      position: (width: number) => ({ x: width - 1, y: 8 }),
      opens: 'A (1)',
    },
    {
      name: 'a quoted link after a blank line opens its own page',
      source: '[Left](./A%20(1).md\n\n"[Right](./B.md)")',
      markText: 'Right',
      marks: ['[Right](./B.md)'],
      position: atMiddle,
      opens: 'B',
    },
    {
      name: 'a quoted link on the line after a heading opens its own page',
      source: '# [Head](./A%20(1).md) [Left](./A%20(1).md\n"[Right](./B.md)")',
      markText: 'Right',
      marks: ['[Head](./A%20(1).md)', '[Right](./B.md)'],
      position: atMiddle,
      opens: 'B',
    },
    {
      name: 'a link in an underlined heading opens from its title on the next line',
      source: '[Plan](./A%20(1).md\n"See [Archive](./B.md)")\n===',
      markText: 'Archive',
      marks: ['[Plan](./A%20(1).md', '"See [Archive](./B.md)")'],
      position: nearRightEnd,
      opens: 'A (1)',
    },
    {
      name: 'a link after an opener inside inline code opens its own page',
      source: '`[Plan](./A%20(1).md\n"` [Archive](./B.md)")\n===',
      markText: 'Archive',
      marks: ['[Archive](./B.md)'],
      position: atMiddle,
      opens: 'B',
    },
    {
      name: 'a link after inline code that follows a destination opens its own page',
      source: '[Plan](./A%20(1).md `draft` "See [Archive](./B.md)")',
      markText: 'Archive',
      marks: ['[Archive](./B.md)'],
      position: atMiddle,
      opens: 'B',
    },
    {
      name: 'a link after inline code inside a would-be destination opens its own page',
      source: '[Plan](./`a b`.md?see=[Archive](./B.md))',
      markText: 'Archive',
      marks: ['[Archive](./B.md)'],
      position: atMiddle,
      opens: 'B',
    },
    {
      name: 'a link in a quote opens from its title on the next quoted line',
      source: '> [Plan](./A%20(1).md\n> "See [Archive](./B.md)")',
      markText: 'Archive',
      marks: ['[Plan](./A%20(1).md', '> "See [Archive](./B.md)")'],
      position: nearRightEnd,
      opens: 'A (1)',
    },
    {
      name: 'a quoted link on the line after a heading in a quote opens its own page',
      source: '> # [Left](./A%20(1).md\n"[Right](./B.md)")',
      markText: 'Right',
      marks: ['[Right](./B.md)'],
      position: atMiddle,
      opens: 'B',
    },
    {
      name: 'a quoted link on the line after indented code opens its own page',
      source: '    [Left](./A%20(1).md\n"[Right](./B.md)")',
      markText: 'Right',
      marks: ['[Right](./B.md)'],
      position: atMiddle,
      opens: 'B',
    },
  ];

  for (const { name, source, markText, marks, position, opens } of clickCases) {
    test(name, async ({ page, api }) => {
      const root = `source-click-${randomUUID().slice(0, 8)}`;
      const home = `${root}/Home`;
      await api.seedDocs([
        { name: `${root}/A (1)`, markdown: 'Page A (1)\n' },
        { name: `${root}/B`, markdown: 'Page B\n' },
        { name: home, markdown: `${source}\n` },
      ]);
      await page.goto(`/#/${home}.md`);
      await waitForActiveProviderSynced(page);
      await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();

      if (marks) await expect(page.locator('.cm-content .cm-md-internal-link')).toHaveText(marks);
      const link = page
        .locator('.cm-content .cm-md-internal-link:not(.cm-md-link-broken)')
        .filter({ hasText: markText });
      await expect(link).toBeVisible();
      const width = await link.evaluate((element) => element.getBoundingClientRect().width);
      const [destination] = await Promise.all([
        page.context().waitForEvent('page'),
        link.click({ modifiers: ['ControlOrMeta'], position: position(width) }),
      ]);
      try {
        await waitForActiveProviderSynced(destination);
        await expect(
          destination.locator(`.cm-content, ${EDITOR}`).filter({ visible: true }),
        ).toContainText(`Page ${opens}`);
      } finally {
        await destination.close();
      }
    });
  }
});

test.describe('visual typing waits for the closing parenthesis of the link', () => {
  const cases = [
    {
      name: 'balanced',
      inner: '[Board](./Studio%20(Blue)',
      rest: '/Board.md)',
      href: './Studio%20(Blue)/Board.md',
      saved: '[Board](./Studio%20(Blue)/Board.md)',
    },
    {
      name: 'nested',
      inner: '[Board](./Shelf%20(Part%20(A))',
      rest: '/Board.md)',
      href: './Shelf%20(Part%20(A))/Board.md',
      saved: '[Board](./Shelf%20(Part%20(A))/Board.md)',
    },
    {
      name: 'escaped',
      inner: String.raw`[Board](./Odd%20\)`,
      rest: '/Board.md)',
      href: './Odd%20)/Board.md',
      saved: String.raw`[Board](./Odd%20\)/Board.md)`,
    },
    {
      name: 'angle-delimited',
      inner: '[Board](<./Odd%20)',
      rest: '/Board.md>)',
      href: './Odd%20)/Board.md',
      saved: String.raw`[Board](./Odd%20\)/Board.md)`,
    },
    {
      name: 'angle-delimited with spaces',
      inner: '[Board](<./Studio (Blue)',
      rest: '/Board.md>)',
      href: './Studio (Blue)/Board.md',
      saved: '[Board](<./Studio (Blue)/Board.md>)',
    },
    {
      name: 'angle-delimited with an escaped bracket',
      inner: String.raw`[Board](<./Odd Name\>)`,
      rest: '/Board.md>)',
      href: './Odd Name>)/Board.md',
      saved: String.raw`[Board](<./Odd Name\>)/Board.md>)`,
    },
    {
      name: 'angle-delimited with a leading bracket and a space',
      inner: String.raw`[Board](<\<Draft\>`,
      rest: '/Board Notes.md>)',
      href: '<Draft>/Board Notes.md',
      saved: String.raw`[Board](<\<Draft\>/Board Notes.md>)`,
    },
    {
      name: 'angle-delimited with a leading bracket and an unpaired parenthesis',
      inner: String.raw`[Board](<\<Draft\>`,
      rest: '/Board(Notes.md>)',
      href: '<Draft>/Board(Notes.md',
      saved: String.raw`[Board](<\<Draft\>/Board(Notes.md>)`,
    },
    {
      name: 'link-shaped',
      inner: '[Board](./[Draft](v1)',
      rest: '/Board.md)',
      href: './[Draft](v1)/Board.md',
      saved: '[Board](./[Draft](v1)/Board.md)',
    },
    {
      name: 'link-shaped angle-delimited',
      inner: '[Board](<./[Draft](v1)',
      rest: ' Notes/Board.md>)',
      href: './[Draft](v1) Notes/Board.md',
      saved: '[Board](<./[Draft](v1) Notes/Board.md>)',
    },
    {
      name: 'plain',
      inner: '[Board](./Studio%20Blue',
      rest: '/Board.md)',
      href: './Studio%20Blue/Board.md',
      saved: '[Board](./Studio%20Blue/Board.md)',
    },
  ];

  for (const { name, inner, rest, href, saved } of cases) {
    test(`a typed ${name} destination is linked and saved whole`, async ({
      page,
      api,
      workerServer,
    }) => {
      const documentPath = `visual-parens-${name.replaceAll(' ', '-')}-${randomUUID().slice(0, 8)}`;
      await startParagraphAfterOpening(page, api, documentPath);
      await page.keyboard.type(inner);
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText(inner);
      await expect(page.locator(LINK_CHIP)).toHaveCount(0);

      await page.keyboard.type(rest);

      const chip = page.locator(LINK_CHIP);
      await expect(chip).toHaveText('Board');
      await expect(chip).toHaveAttribute('aria-label', `Link: ${href}`);
      await pollPublishedFile(join(workerServer.contentDir, `${documentPath}.md`)).toBe(
        `${OPENING}\n\n${saved}\n`,
      );
    });
  }

  const textBeforeTheLink = [
    {
      name: 'an unfinished angle destination',
      before: '[Draft](<unfinished ',
      link: '[Board](<./Board.md>)',
    },
    { name: 'escaped text', before: String.raw`\[draft\] `, link: '[Board](./Board.md)' },
    { name: 'an escaped bracket', before: String.raw`[a \] `, link: '[Board](./Board.md)' },
    {
      name: 'an unfinished destination in inline code',
      before: '`[Draft](<unfinished` see ',
      shown: '[Draft](<unfinished see ',
      code: '[Draft](<unfinished',
      link: '[Board](./Board.md)',
    },
    {
      name: 'an unfinished angle destination on the line above',
      before: '[Draft](<unfinished',
      press: 'Shift+Enter',
      shown: '[Draft](<unfinished',
      link: '[Board](./Board.md)',
    },
    {
      name: 'an unfinished angle destination and inline code',
      before: '[Draft](<unfinished `sample` ',
      shown: '[Draft](<unfinished sample ',
      code: 'sample',
      link: '[Board](./Board>)',
      href: './Board>',
    },
  ];

  for (const {
    name,
    before,
    press,
    shown = before,
    code,
    link,
    href = './Board.md',
  } of textBeforeTheLink) {
    test(`a link typed after ${name} leaves that text alone`, async ({ page, api }) => {
      const documentPath = `visual-before-${randomUUID().slice(0, 8)}`;
      await startParagraphAfterOpening(page, api, documentPath);
      await page.keyboard.type(before);
      if (press) await page.keyboard.press(press);
      const codeSpan = page.locator(`${EDITOR} p code`);
      if (code) await expect(codeSpan).toHaveText(code);
      await page.keyboard.type(link);

      const chip = page.locator(LINK_CHIP);
      await expect(chip).toHaveText('Board');
      await expect(chip).toHaveAttribute('aria-label', `Link: ${href}`);
      await expect(page.locator(`${EDITOR} p br`)).toHaveCount(press ? 1 : 0);
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText(`${shown}Board`);
      if (code) await expect(codeSpan).toHaveText(code);
    });
  }

  test('a link closed over a selected character converts', async ({ page, api }) => {
    const documentPath = `visual-selection-${randomUUID().slice(0, 8)}`;
    await startParagraphAfterOpening(page, api, documentPath);
    await page.keyboard.type('[Board](./Board.mdX');
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.type(')');

    const chip = page.locator(LINK_CHIP);
    await expect(chip).toHaveText('Board');
    await expect(chip).toHaveAttribute('aria-label', 'Link: ./Board.md');
    await expect(page.locator(`${EDITOR} p`).last()).toHaveText('Board');
  });

  test('a text replacement that expands into a link converts', async ({ page, api }) => {
    const documentPath = `visual-replacement-${randomUUID().slice(0, 8)}`;
    await startParagraphAfterOpening(page, api, documentPath);
    await page.keyboard.type('see ref');
    await expect(page.locator(`${EDITOR} p`).last()).toHaveText('see ref');
    await page.evaluate((editor) => {
      const text = document.querySelector(editor)?.lastElementChild?.lastChild;
      if (!(text instanceof Text)) throw new Error('the typed paragraph has no text node');
      text.replaceData(text.length - 'ref'.length, 'ref'.length, '[Board](./Board.md)');
    }, EDITOR);

    const chip = page.locator(LINK_CHIP);
    await expect(chip).toHaveText('Board');
    await expect(chip).toHaveAttribute('aria-label', 'Link: ./Board.md');
    await expect(page.locator(`${EDITOR} p`).last()).toHaveText('see Board');
  });

  const longBold = 'x'.repeat(501);
  const openAngleDestinations = [
    { name: 'an open angle destination', seeded: '[Draft](<notes then', bold: '' },
    {
      name: 'an open angle destination before a long bold run',
      seeded: `[Draft](<notes **${longBold}** then`,
      bold: longBold,
    },
  ];

  for (const { name, seeded, bold } of openAngleDestinations) {
    test(`a link typed inside ${name} stays literal`, async ({ page, api, workerServer }) => {
      const documentPath = `visual-open-angle-${randomUUID().slice(0, 8)}`;
      const shown = `${seeded.replaceAll('**', '')} [Board](./Board.md)`;
      await api.seedDocs([{ name: documentPath, markdown: `${OPENING}\n\n${seeded}\n` }]);
      await page.goto(`/#/${documentPath}.md`);
      await waitForActiveProviderSynced(page);
      await expect(page.locator(`${EDITOR} p`).last()).toContainText('then');
      if (bold) await expect(page.locator(`${EDITOR} p strong`)).toHaveText(bold);

      await placeCaretAtEndOfText(page, ' then');
      await page.keyboard.type(' [Board](./Board.md)');

      await pollPublishedFile(join(workerServer.contentDir, `${documentPath}.md`)).toContain(
        'then [Board](./Board.md)',
      );
      await expect(page.locator(LINK_CHIP)).toHaveCount(0);
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText(shown);
    });
  }

  test('a closing parenthesis committed by an input method links the text', async ({
    page,
    api,
  }) => {
    const documentPath = `visual-ime-commit-${randomUUID().slice(0, 8)}`;
    await startParagraphAfterOpening(page, api, documentPath);
    await page.keyboard.type('[Board](./Shelf(v1).md');
    await withInputMethod(page, async (cdp) => {
      await cdp.send('Input.imeSetComposition', { text: ')', selectionStart: 1, selectionEnd: 1 });
      await cdp.send('Input.insertText', { text: ')' });
    });

    const chip = page.locator(LINK_CHIP);
    await expect(chip).toHaveText('Board');
    await expect(chip).toHaveAttribute('aria-label', 'Link: ./Shelf(v1).md');
    await expect(page.locator(`${EDITOR} p`).last()).toHaveText('Board');
  });

  test('a revised input method candidate that keeps the closing parenthesis links the text', async ({
    page,
    api,
  }) => {
    const documentPath = `visual-ime-revise-${randomUUID().slice(0, 8)}`;
    await startParagraphAfterOpening(page, api, documentPath);
    await page.keyboard.type('[Board](./');
    await withInputMethod(page, async (cdp) => {
      await cdp.send('Input.imeSetComposition', { text: 'a)', selectionStart: 2, selectionEnd: 2 });
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText('[Board](./a)');
      await cdp.send('Input.imeSetComposition', { text: 'b)', selectionStart: 2, selectionEnd: 2 });
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText('[Board](./b)');
      await cdp.send('Input.insertText', { text: 'b)' });
    });

    const chip = page.locator(LINK_CHIP);
    await expect(chip).toHaveText('Board');
    await expect(chip).toHaveAttribute('aria-label', 'Link: ./b');
  });

  test('a peer edit above an open composition leaves the editor without errors', async ({
    page,
    api,
  }) => {
    const documentPath = `visual-ime-peer-${randomUUID().slice(0, 8)}`;
    const longOpening = 'Visual authoring fixture with a long opening paragraph.';
    const typed = '[Board](./Shelf(v1).md';
    await api.seedDocs([{ name: documentPath, markdown: `${longOpening}\n` }]);
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const peer = await page.context().newPage();
    try {
      await page.goto(`/#/${documentPath}.md`);
      await waitForActiveProviderSynced(page);
      await expect(page.locator(EDITOR)).toContainText(longOpening);
      await placeCaretAtEndOfText(page, longOpening);
      await page.keyboard.press('Enter');
      await page.keyboard.type(typed);

      await peer.goto(`/#/${documentPath}.md`);
      await waitForActiveProviderSynced(peer);
      await expect(peer.locator(`${EDITOR} p`).last()).toHaveText(typed);

      await withInputMethod(page, async (cdp) => {
        await cdp.send('Input.imeSetComposition', {
          text: ')',
          selectionStart: 1,
          selectionEnd: 1,
        });
        await expect
          .poll(() =>
            page.evaluate(() => {
              const editor = window.__activeEditor;
              return editor?.view.composing ? editor.state.doc.lastChild?.textContent : null;
            }),
          )
          .toBe(`${typed})`);
        await peer.locator(`${EDITOR} p`).first().click({ clickCount: 3 });
        await peer.keyboard.press('Backspace');
        await expect(page.locator(`${EDITOR} p`).first()).toHaveText('');
        await cdp.send('Input.insertText', { text: ')' });
      });
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));

      await expect(page.locator(`${EDITOR} p`).last()).toHaveText(`${typed})`);
      expect(pageErrors).toEqual([]);
    } finally {
      await peer.close();
    }
  });

  async function undoTypedLink(page: Page, api: ApiHelpers, documentPath: string, typed: string) {
    await startParagraphAfterOpening(page, api, documentPath);
    await page.keyboard.type(typed);
    await expect(page.locator(LINK_CHIP)).toHaveText('Board');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.locator(`${EDITOR} p`).last()).toHaveText(typed);
    await placeCaretAtEndOfText(page, typed);
  }

  test('a canceled composition after an undone link keeps it literal', async ({ page, api }) => {
    const documentPath = `visual-ime-cancel-${randomUUID().slice(0, 8)}`;
    const typed = '[Board](./Shelf(v1).md)';
    await undoTypedLink(page, api, documentPath, typed);

    await withInputMethod(page, async (cdp) => {
      await cdp.send('Input.imeSetComposition', {
        text: '日本',
        selectionStart: 2,
        selectionEnd: 2,
      });
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText(`${typed}日本`);
      await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    });
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));

    await expect(page.locator(`${EDITOR} p`).last()).toHaveText(typed);
    await expect(page.locator(LINK_CHIP)).toHaveCount(0);
  });

  test('a canceled reconversion of the end of an undone link keeps it literal', async ({
    page,
    api,
  }) => {
    const documentPath = `visual-ime-reconvert-${randomUUID().slice(0, 8)}`;
    const typed = '[Board](./Shelf(v1).md)';
    await undoTypedLink(page, api, documentPath, typed);
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft');

    await withInputMethod(page, async (cdp) => {
      await cdp.send('Input.imeSetComposition', {
        text: '日本',
        selectionStart: 2,
        selectionEnd: 2,
      });
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText('[Board](./Shelf(v1)日本');
      await cdp.send('Input.imeSetComposition', {
        text: '.md)',
        selectionStart: 4,
        selectionEnd: 4,
      });
      await cdp.send('Input.insertText', { text: '.md)' });
    });
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));

    await expect(page.locator(`${EDITOR} p`).last()).toHaveText(typed);
    await expect(page.locator(LINK_CHIP)).toHaveCount(0);
  });

  test('a reconversion that changes only prose before an undone link keeps it literal', async ({
    page,
    api,
  }) => {
    const typed = '日本 [Board](./Shelf(v1).md)';
    await undoTypedLink(page, api, `visual-ime-reprose-${randomUUID().slice(0, 8)}`, typed);
    for (let i = 0; i < typed.length; i++) await page.keyboard.press('Shift+ArrowLeft');

    const revised = typed.replace('日本', 'にほん');
    await withInputMethod(page, async (cdp) => {
      await cdp.send('Input.imeSetComposition', {
        text: revised,
        selectionStart: revised.length,
        selectionEnd: revised.length,
      });
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText(revised);
      await cdp.send('Input.insertText', { text: revised });
    });
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));

    await expect(page.locator(`${EDITOR} p`).last()).toHaveText(revised);
    await expect(page.locator(LINK_CHIP)).toHaveCount(0);
  });

  test('a reconversion that changes the end of an undone link links the new destination', async ({
    page,
    api,
  }) => {
    const typed = '[Board](./Shelf(v1).md)';
    await undoTypedLink(page, api, `visual-ime-rechange-${randomUUID().slice(0, 8)}`, typed);
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft');

    await withInputMethod(page, async (cdp) => {
      await cdp.send('Input.imeSetComposition', {
        text: '.txt)',
        selectionStart: 5,
        selectionEnd: 5,
      });
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText('[Board](./Shelf(v1).txt)');
      await cdp.send('Input.insertText', { text: '.txt)' });
    });

    const chip = page.locator(LINK_CHIP);
    await expect(chip).toHaveText('Board');
    await expect(chip).toHaveAttribute('aria-label', 'Link: ./Shelf(v1).txt');
  });

  test('a reconversion canceled after a wider preview keeps the undone link literal', async ({
    page,
    api,
  }) => {
    const typed = '[Board](./Shelf(v1).md)';
    await undoTypedLink(page, api, `visual-ime-rewiden-${randomUUID().slice(0, 8)}`, typed);
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft');

    await withInputMethod(page, async (cdp) => {
      await cdp.send('Input.imeSetComposition', {
        text: '.MD)',
        selectionStart: 4,
        selectionEnd: 4,
      });
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText('[Board](./Shelf(v1).MD)');
      await cdp.send('Input.imeSetComposition', {
        text: '日本',
        selectionStart: 2,
        selectionEnd: 2,
      });
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText('[Board](./Shelf(v1)日本');
      await cdp.send('Input.imeSetComposition', {
        text: '.md)',
        selectionStart: 4,
        selectionEnd: 4,
      });
      await cdp.send('Input.insertText', { text: '.md)' });
    });
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));

    await expect(page.locator(`${EDITOR} p`).last()).toHaveText(typed);
    await expect(page.locator(LINK_CHIP)).toHaveCount(0);
  });

  test('an input method commit that drops a previewed character after the closing parenthesis links the text', async ({
    page,
    api,
  }) => {
    const documentPath = `visual-ime-trim-${randomUUID().slice(0, 8)}`;
    await startParagraphAfterOpening(page, api, documentPath);
    await page.keyboard.type('[Board](./');
    await withInputMethod(page, async (cdp) => {
      await cdp.send('Input.imeSetComposition', {
        text: 'a)x',
        selectionStart: 3,
        selectionEnd: 3,
      });
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText('[Board](./a)x');
      await cdp.send('Input.insertText', { text: 'a)' });
    });

    const chip = page.locator(LINK_CHIP);
    await expect(chip).toHaveText('Board');
    await expect(chip).toHaveAttribute('aria-label', 'Link: ./a');
  });

  test('closing a link after inline code leaves the code text alone', async ({
    page,
    api,
    workerServer,
  }) => {
    const documentPath = `visual-code-${randomUUID().slice(0, 8)}`;
    const code = '[Draft](<unfinished [Board]';
    await startParagraphAfterOpening(page, api, documentPath);
    await page.keyboard.type(`\`${code}\``);
    await expect(page.locator(`${EDITOR} p code`).last()).toHaveText(code);
    await page.keyboard.type('(./Board.md)');

    await pollPublishedFile(join(workerServer.contentDir, `${documentPath}.md`)).toContain(
      '(./Board.md)',
    );
    await expect(page.locator(`${EDITOR} p code`).last()).toHaveText(code);
    await expect(page.locator(LINK_CHIP)).toHaveCount(0);
    expect(readPublishedFile(join(workerServer.contentDir, `${documentPath}.md`))).toContain(
      `\`${code}\``,
    );
  });

  const literals = [
    { name: 'image', typed: '![Sketch](<./Sketch (draft).png>)' },
    { name: 'linked image', typed: '[![Sketch](<./Sketch draft.png>)](./Board.md)' },
    { name: 'disallowed scheme', typed: '[Board](<javascript:alert(1)>)' },
    {
      name: 'bracketed path',
      typed: String.raw`[Board](<\<Draft\>>)`,
      saved: String.raw`[Board](<\\<Draft\\>>)`,
    },
  ];

  for (const { name, typed, saved = typed } of literals) {
    test(`a typed ${name} in angle brackets stays literal`, async ({ page, api, workerServer }) => {
      const documentPath = `visual-literal-${randomUUID().slice(0, 8)}`;
      await startParagraphAfterOpening(page, api, documentPath);
      await page.keyboard.type(typed);

      await pollPublishedFile(join(workerServer.contentDir, `${documentPath}.md`)).toBe(
        `${OPENING}\n\n${saved}\n`,
      );
      await expect(page.locator(`${EDITOR} p`).last()).toHaveText(typed);
      await expect(page.locator(LINK_CHIP)).toHaveCount(0);
    });
  }
});

test('a page move rewrites a whole angle destination with an escaped bracket', async ({
  page,
  api,
  workerServer,
}) => {
  const root = `move-angle-${randomUUID().slice(0, 8)}`;
  const home = `${root}/Home`;
  const folder = `${root}/Odd Name>)`;
  const existing = join(workerServer.contentDir, folder);
  await api.seedDocs([
    { name: home, markdown: `See [Odd](<./Odd Name\\>)/Board.md> "notes") here.\n` },
  ]);
  await withCleanup(async () => {
    await mkdir(existing, { recursive: true });
    await writeFile(join(existing, 'Board.md'), 'Page Board\n');
    expect((await page.request.post('/api/test-rescan-files')).ok()).toBe(true);
    if (!runsOnConvergedHost())
      expect((await page.request.post('/api/test-rescan-backlinks')).ok()).toBe(true);
    await page.goto(`/#/${home}.md`);
    await waitForActiveProviderSynced(page);

    const moved = await brainFileActions(new URL(page.url()).origin).move({
      kind: 'file',
      fromPath: `${folder}/Board.md`,
      toPath: `${root}/Odd Name)/Shelf.md`,
    });
    expect(moved.status).toBe(200);

    await pollPublishedFile(join(workerServer.contentDir, `${home}.md`)).toBe(
      `See [Odd](<Odd%20Name%29/Shelf.md> "notes") here.\n`,
    );
  }, [() => rm(join(workerServer.contentDir, root), { recursive: true, force: true })]);
});

test('a page move leaves a link whose destination starts with a nonbreaking space alone', async ({
  page,
  api,
  workerServer,
}) => {
  const root = `move-nbsp-${randomUUID().slice(0, 8)}`;
  const home = `${root}/Home`;
  const spaced = '[Spaced](\u00a0Board.md)';
  await api.seedDocs([
    { name: `${root}/Board`, markdown: 'Page Board\n' },
    { name: home, markdown: `See ${spaced} and [Plain](./Board.md) here.\n` },
  ]);
  await page.goto(`/#/${home}.md`);
  await waitForActiveProviderSynced(page);

  const moved = await brainFileActions(new URL(page.url()).origin).move({
    kind: 'file',
    fromPath: `${root}/Board.md`,
    toPath: `${root}/Shelf.md`,
  });
  expect(moved.status).toBe(200);

  const saved = pollPublishedFile(join(workerServer.contentDir, `${home}.md`));
  await saved.toContain('Shelf.md) here.');
  await saved.toContain(spaced);
});
