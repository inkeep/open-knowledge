import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { type ApiHelpers, expect, selectText, test, waitForActiveEditor } from './_helpers';

const CALLOUT_MARKDOWN = `> [!question] Should the closing tag work on the next line?
> **Why it's open:** A pasted block should work when the closing tag follows the last sentence on the next line without a blank line in between.
> **Who decides:** Alex.

after
`;

const FOOTNOTE_CALLOUT_MARKDOWN = `> [!question] Should the closing tag work on the next line?
> **Why it's open:** A pasted block should work when the closing tag follows the last sentence on the next line without a blank line in between.[^1]
> **Who decides:** Alex.[^1][^2]

after

[^1]: First note.
[^2]: Second note.
`;

const CALLOUT_MOVE_MARKDOWN = `> [!question] Test question
> **Who decides:** Orchid.

after

End of note
`;

const PARAGRAPH_MOVE_MARKDOWN = `Who decides: Orchid.

after

End of note
`;

interface DragProbe {
  wrapperDragStarts: number;
  otherDragStarts: number;
  dropTargets: string[];
  copyModifier?: 'Alt' | 'Control';
}

declare global {
  interface Window {
    __wrapperDragProbe?: DragProbe;
  }
}

async function openDoc(page: Page, api: ApiHelpers, markdown: string) {
  const documentPath = `drag-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveEditor(page, documentPath);
}

async function openCallout(page: Page, api: ApiHelpers, markdown = CALLOUT_MARKDOWN) {
  await page.setViewportSize({ width: 1400, height: 1000 });
  await openDoc(page, api, markdown);
  const wrapper = page.locator('.jsx-component-wrapper[data-component-type="gfmcallout"]').first();
  await wrapper.waitFor({ state: 'visible' });
  await wrapper.scrollIntoViewIfNeeded();
  await observeDrag(page);
  return wrapper;
}

async function observeDrag(page: Page) {
  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('Active editor is missing');
    const probe: DragProbe = { wrapperDragStarts: 0, otherDragStarts: 0, dropTargets: [] };
    window.__wrapperDragProbe = probe;
    editor.view.dom.addEventListener(
      'dragstart',
      (event) => {
        if (!event.isTrusted) return;
        if (event.target instanceof Element && event.target.matches('.jsx-component-wrapper')) {
          probe.wrapperDragStarts += 1;
        } else {
          probe.otherDragStarts += 1;
        }
      },
      true,
    );
    editor.view.dom.addEventListener(
      'drop',
      (event) => {
        if (!event.isTrusted || !(event.target instanceof Node)) return;
        const element = event.target instanceof Element ? event.target : event.target.parentElement;
        probe.dropTargets.push(element?.closest('p')?.textContent ?? '');
        if (event.altKey) probe.copyModifier = 'Alt';
        if (event.ctrlKey) probe.copyModifier = 'Control';
      },
      true,
    );
  });
}

async function bodyPoints(page: Page) {
  return page.evaluate(() => {
    const paragraph = document.querySelector('.jsx-component-wrapper .callout-body p');
    if (!paragraph) throw new Error('callout body paragraph not found');
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const lines = Array.from(range.getClientRects()).filter((rect) => rect.width > 0);
    const lastLine = lines.at(-1);
    if (!lastLine) throw new Error('callout body has no text lines');
    const box = paragraph.getBoundingClientRect();
    const blankRightOfLastLine = {
      x: Math.min(lastLine.right + 80, box.right - 4),
      y: lastLine.top + lastLine.height / 2,
    };
    const hit = document.elementFromPoint(blankRightOfLastLine.x, blankRightOfLastLine.y);
    if (hit !== paragraph)
      throw new Error(`press point hits ${hit?.tagName ?? 'nothing'}, not the body paragraph`);
    return {
      blankRightOfLastLine,
      bodyStart: { x: box.left + 2, y: lines[0].top + lines[0].height / 2 },
    };
  });
}

async function pressAndDrag(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x - 40, from.y - 10, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

async function expectBodyTextSelected(page: Page) {
  const result = await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    const { selection, doc } = editor.state;
    return {
      wrapperDragStarts: window.__wrapperDragProbe?.wrapperDragStarts,
      selectionType: selection.constructor.name,
      selectedText: doc.textBetween(selection.from, selection.to, '\n'),
    };
  });
  expect(result.wrapperDragStarts).toBe(0);
  expect(result.selectionType).toBe('TextSelection');
  expect(result.selectedText).toContain('Why it');
  expect(result.selectedText).toContain('Who decides');
}

test('dragging from blank space beside a callout body line selects text instead of moving the callout', async ({
  page,
  api,
}) => {
  await openCallout(page, api);
  const { blankRightOfLastLine, bodyStart } = await bodyPoints(page);

  await pressAndDrag(page, blankRightOfLastLine, bodyStart);

  await expectBodyTextSelected(page);
});

test('dragging from blank space after footnote marks that end a callout line selects text', async ({
  page,
  api,
}) => {
  await openCallout(page, api, FOOTNOTE_CALLOUT_MARKDOWN);
  const { blankRightOfLastLine, bodyStart } = await bodyPoints(page);

  await pressAndDrag(page, blankRightOfLastLine, bodyStart);

  await expectBodyTextSelected(page);
});

async function afterParagraphEnd(page: Page) {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('Active editor is missing');
    const paragraph = Array.from(editor.view.dom.querySelectorAll(':scope > p')).find(
      (element) => element.textContent === 'after',
    );
    if (!paragraph) throw new Error('"after" paragraph not found');
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const rect = range.getBoundingClientRect();
    return { x: rect.right - 1, y: rect.top + rect.height / 2 };
  });
}

async function dragSelection(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  copyModifier?: 'Alt' | 'Control',
) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let step = 1; step <= 3; step += 1) await page.mouse.move(from.x + step * 2, from.y);
  if (copyModifier) await page.keyboard.down(copyModifier);
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.up();
  if (copyModifier) await page.keyboard.up(copyModifier);
}

async function editorDocument(page: Page) {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('Active editor is missing');
    return editor.getJSON();
  });
}

function paragraph(text: string) {
  return { type: 'paragraph', content: [{ type: 'text', text }] };
}

function questionCallout(textAfterLabel: string) {
  return {
    type: 'jsxComponent',
    attrs: { componentName: 'GFMCallout', props: { type: 'question', title: 'Test question' } },
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Who decides:', marks: [{ type: 'strong' }] },
          { type: 'text', text: textAfterLabel },
        ],
      },
    ],
  };
}

const LINE_END_KEY = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End';

async function selectOrchidWithKeyboard(page: Page) {
  await page.getByText('Who decides: Orchid.', { exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__activeEditor?.view.hasFocus())).toBe(true);
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.press('ArrowLeft');
  for (const _letter of 'Orchid') await page.keyboard.press('Shift+ArrowLeft');
  await expect
    .poll(() =>
      page.evaluate(() => {
        const editor = window.__activeEditor;
        if (!editor) throw new Error('Active editor is missing');
        const { from, to } = editor.state.selection;
        return editor.state.doc.textBetween(from, to);
      }),
    )
    .toBe('Orchid');
}

async function selectionCenter(page: Page, text: string) {
  await page.waitForFunction((expected) => window.getSelection()?.toString() === expected, text);
  return page.evaluate(() => {
    const selection = window.getSelection();
    if (selection?.rangeCount !== 1) throw new Error('no browser selection');
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
}

test('dragging selected callout text starts a text drag, not a callout drag', async ({
  page,
  api,
}) => {
  await openCallout(page, api);
  await selectText(page, 'Alex');
  const from = await selectionCenter(page, 'Alex');
  const to = await afterParagraphEnd(page);

  await dragSelection(page, from, to);

  const probe = await page.evaluate(() => window.__wrapperDragProbe);
  expect(probe).toMatchObject({ wrapperDragStarts: 0, otherDragStarts: 1 });
});

test('dropping dragged callout text moves it to the drop point', async ({ page, api }) => {
  await openCallout(page, api, CALLOUT_MOVE_MARKDOWN);
  await expect
    .poll(() => editorDocument(page))
    .toMatchObject({
      content: [questionCallout(' Orchid.'), paragraph('after'), paragraph('End of note')],
    });
  const to = await afterParagraphEnd(page);
  await selectOrchidWithKeyboard(page);
  const from = await selectionCenter(page, 'Orchid');

  await dragSelection(page, from, to);

  expect(await page.evaluate(() => window.__wrapperDragProbe)).toEqual({
    wrapperDragStarts: 0,
    otherDragStarts: 1,
    dropTargets: ['after'],
  });
  expect(
    await editorDocument(page),
    'The selected word moves out of the intact callout',
  ).toMatchObject({
    content: [questionCallout(' .'), paragraph('afterOrchid'), paragraph('End of note')],
  });
});

test('dragging the callout icon still drags the whole callout', async ({ page, api }) => {
  const wrapper = await openCallout(page, api, CALLOUT_MOVE_MARKDOWN);
  await expect
    .poll(() => editorDocument(page))
    .toMatchObject({
      content: [questionCallout(' Orchid.'), paragraph('after'), paragraph('End of note')],
    });
  const icon = await wrapper.locator('.callout-icon').first().boundingBox();
  if (!icon) throw new Error('callout icon has no box');
  const from = { x: icon.x + icon.width / 2, y: icon.y + icon.height / 2 };
  const to = await afterParagraphEnd(page);

  await pressAndDrag(page, from, to);

  expect(await page.evaluate(() => window.__wrapperDragProbe)).toEqual({
    wrapperDragStarts: 1,
    otherDragStarts: 0,
    dropTargets: ['after'],
  });
  expect(
    await editorDocument(page),
    'The intact callout lands after the target paragraph',
  ).toMatchObject({
    content: [paragraph('after'), questionCallout(' Orchid.'), paragraph('End of note')],
  });
});

test('dropping dragged paragraph text moves it to the drop point', async ({ page, api }) => {
  await openDoc(page, api, PARAGRAPH_MOVE_MARKDOWN);
  await expect
    .poll(() => editorDocument(page))
    .toMatchObject({
      content: [paragraph('Who decides: Orchid.'), paragraph('after'), paragraph('End of note')],
    });
  await observeDrag(page);
  const to = await afterParagraphEnd(page);
  await selectOrchidWithKeyboard(page);
  const from = await selectionCenter(page, 'Orchid');

  await dragSelection(page, from, to);

  expect(await page.evaluate(() => window.__wrapperDragProbe)).toEqual({
    wrapperDragStarts: 0,
    otherDragStarts: 1,
    dropTargets: ['after'],
  });
  expect(await editorDocument(page), 'The selected word moves between paragraphs').toMatchObject({
    content: [paragraph('Who decides: .'), paragraph('afterOrchid'), paragraph('End of note')],
  });
});

test('the copy modifier copies dragged callout text to the drop point', async ({ page, api }) => {
  await openCallout(page, api, CALLOUT_MOVE_MARKDOWN);
  const source = questionCallout(' Orchid.');
  const tail = paragraph('End of note');
  await expect
    .poll(() => editorDocument(page))
    .toMatchObject({
      content: [source, paragraph('after'), tail],
    });
  const to = await afterParagraphEnd(page);
  await selectOrchidWithKeyboard(page);
  const from = await selectionCenter(page, 'Orchid');
  const copyModifier = process.platform === 'darwin' ? 'Alt' : 'Control';

  await dragSelection(page, from, to, copyModifier);

  expect(await page.evaluate(() => window.__wrapperDragProbe)).toEqual({
    wrapperDragStarts: 0,
    otherDragStarts: 1,
    dropTargets: ['after'],
    copyModifier,
  });
  expect(
    await editorDocument(page),
    'The destination gains the word and the source stays intact',
  ).toMatchObject({ content: [source, paragraph('afterOrchid'), tail] });
});

test('a same-editor text drop carrying a window-local link is refused', async ({ page, api }) => {
  const link = 'ok-local-asset://example/staging/orchid.png';
  await openDoc(page, api, `Example: \`${link}\`.\n\nafter\n\nEnd of note\n`);
  await expect(page.getByText(link, { exact: true })).toBeVisible();
  await observeDrag(page);
  const to = await afterParagraphEnd(page);
  await selectText(page, link);
  const from = await selectionCenter(page, link);
  const before = await editorDocument(page);

  await dragSelection(page, from, to);

  expect(await page.evaluate(() => window.__wrapperDragProbe)).toEqual({
    wrapperDragStarts: 0,
    otherDragStarts: 1,
    dropTargets: ['after'],
  });
  expect(await editorDocument(page), 'Refusing the transfer preserves the entire document').toEqual(
    before,
  );
  await expect(page.getByText(/link that only works in the window it came from/)).toBeVisible();
});

async function readOnlyParagraph(page: Page, api: ApiHelpers) {
  await openDoc(page, api, 'A read-only paragraph with enough words to drag across.\n');
  await page.evaluate(() => window.__activeEditor?.setEditable(false));
  const line = await page.evaluate(() => {
    const paragraph = Array.from(
      document.querySelectorAll('.ProseMirror:not(.composer-prosemirror) p'),
    ).find((element) => element.textContent?.startsWith('A read-only paragraph'));
    if (!paragraph) throw new Error('read-only paragraph not found');
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const rect = range.getClientRects()[0];
    return { left: rect.left + 2, right: rect.right - 2, y: rect.top + rect.height / 2 };
  });
  return line;
}

async function expectReadOnly(page: Page) {
  expect(await page.evaluate(() => window.__activeEditor?.view.editable)).toBe(false);
}

async function nativeSelectedText(page: Page) {
  return page.evaluate(() => window.getSelection()?.toString() ?? '');
}

test('dragging across a paragraph in a read-only editor selects the text', async ({
  page,
  api,
}) => {
  const line = await readOnlyParagraph(page, api);
  await expectReadOnly(page);

  await pressAndDrag(page, { x: line.left, y: line.y }, { x: line.right, y: line.y });

  await expectReadOnly(page);
  expect(await nativeSelectedText(page)).toContain('read-only paragraph with enough words');
});

test('double-clicking and triple-clicking in a read-only editor highlight the word and the paragraph', async ({
  page,
  api,
}) => {
  const line = await readOnlyParagraph(page, api);
  const word = await page.evaluate(() => {
    const paragraph = Array.from(
      document.querySelectorAll('.ProseMirror:not(.composer-prosemirror) p'),
    ).find((element) => element.textContent?.startsWith('A read-only paragraph'));
    const text = paragraph?.firstChild;
    if (!text?.textContent) throw new Error('read-only paragraph text not found');
    const start = text.textContent.indexOf('enough');
    const range = document.createRange();
    range.setStart(text, start + 1);
    range.setEnd(text, start + 2);
    const rect = range.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await expectReadOnly(page);

  await page.mouse.dblclick(word.x, word.y);
  await expect.poll(() => nativeSelectedText(page)).toBe('enough');

  await page.mouse.click(line.left, line.y, { clickCount: 3 });
  await expect
    .poll(() => nativeSelectedText(page))
    .toContain('A read-only paragraph with enough words to drag across.');
  await expectReadOnly(page);
});
