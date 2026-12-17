import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, placeCaretAtEndOfText, test, waitForActiveProviderSynced } from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';

const MARKDOWN = `# Index

## Reference

- ownership-areas
- usage

## Subdirectories

- one-on-ones
- all-hands

> A quoted line

Closing paragraph
`;

const SETTLE_MAX_FRAMES = 120;

const CLICK_TARGETS = ['usage', 'all-hands', 'A quoted line', 'Closing paragraph', 'Index'];

interface BlockBox {
  text: string;
  top: number;
  height: number;
}

async function openDoc(page: Page, documentPath: string): Promise<void> {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(EDITOR)).toContainText('Closing paragraph');
  await expect(page.locator('.ok-agent-insert-flash')).toHaveCount(0);
}

async function settledBlockBoxes(page: Page): Promise<BlockBox[]> {
  return page.evaluate(
    async ({ editor, maxFrames }) => {
      const wrappers = () =>
        Array.from(document.querySelectorAll<HTMLElement>(`${editor} > .ok-chunk-wrapper`));
      const round = (value: number) => Math.round(value * 100) / 100;
      const boxes = () =>
        wrappers().map((wrapper) => {
          const rect = wrapper.getBoundingClientRect();
          return {
            text: (wrapper.textContent ?? '').slice(0, 20),
            top: round(rect.top),
            height: round(rect.height),
          };
        });
      const transitionRunningInNextFrame = () =>
        new Promise<boolean>((resolve) => {
          requestAnimationFrame(() => {
            const running = wrappers().some((wrapper) => wrapper.getAnimations().length > 0);
            setTimeout(() => resolve(running), 0);
          });
        });
      for (let frame = 0; frame < maxFrames; frame++) {
        if (!(await transitionRunningInNextFrame())) return boxes();
      }
      throw new Error(`a top-level block was still in a transition after ${maxFrames} frames`);
    },
    { editor: EDITOR, maxFrames: SETTLE_MAX_FRAMES },
  );
}

test('placing the caret in a block does not move or resize any block', async ({ page, api }) => {
  const documentPath = `caret-block-layout-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: MARKDOWN }]);
  await openDoc(page, documentPath);
  const baseline = await settledBlockBoxes(page);
  expect(baseline.map((box) => box.text)).toEqual([
    'Index',
    'Reference',
    'ownership-areasusage',
    'Subdirectories',
    'one-on-onesall-hands',
    'A quoted line',
    'Closing paragraph',
  ]);

  for (const target of CLICK_TARGETS) {
    await page.locator(EDITOR).getByText(target, { exact: true }).click();
    await expect(
      page.locator(`${EDITOR} > [data-ok-selection-block]`),
      `the caret is in the block holding "${target}"`,
    ).toContainText(target);
    expect(await settledBlockBoxes(page), `block boxes with the caret in "${target}"`).toEqual(
      baseline,
    );
  }
});

async function expectRemoteCaretOverText(page: Page, text: string): Promise<void> {
  await expect(page.locator('.collaboration-cursor__caret')).toHaveCount(1);
  await expect
    .poll(() =>
      page.evaluate(
        ({ editor, targetText }) => {
          const caret = document.querySelector<HTMLElement>('.collaboration-cursor__caret');
          const root = document.querySelector(editor);
          if (!caret || !root || getComputedStyle(caret).visibility === 'hidden') return false;
          const target = Array.from(root.querySelectorAll<HTMLElement>('*')).find(
            (el) => el.childElementCount === 0 && el.textContent?.includes(targetText),
          );
          if (!target) return false;
          const c = caret.getBoundingClientRect();
          const t = target.getBoundingClientRect();
          return (
            c.height > 0 &&
            c.left >= t.left - 4 &&
            c.left <= t.right + 4 &&
            c.top >= t.top - 4 &&
            c.bottom <= t.bottom + 4
          );
        },
        { editor: EDITOR, targetText: text },
      ),
    )
    .toBe(true);
}

test('a remote caret in a list does not move or resize any block', async ({ page, api }) => {
  const documentPath = `remote-caret-block-layout-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: MARKDOWN }]);
  const remoteTab = await page.context().newPage();
  await Promise.all([openDoc(page, documentPath), openDoc(remoteTab, documentPath)]);
  await placeCaretAtEndOfText(page, 'Closing paragraph');
  const baseline = await settledBlockBoxes(page);

  await placeCaretAtEndOfText(remoteTab, 'usage');
  await expectRemoteCaretOverText(page, 'usage');
  await expect(page.locator(`${EDITOR} .collaboration-cursor__caret`)).toHaveCount(0);
  expect(await settledBlockBoxes(page), 'block boxes with a remote caret in the list').toEqual(
    baseline,
  );

  await remoteTab.close();
});

test('a remote caret entering a line does not shift following text at subpixel scale (PRD-12725)', async ({
  page,
  api,
}) => {
  const documentPath = `remote-caret-subpixel-${randomUUID()}`;
  const textBeforeCaret = 'The quick br';
  const textAfterCaret = 'own fox jumps over the lazy dog in a plain sentence.';
  const markdown = [
    '# Typography',
    '',
    textBeforeCaret + textAfterCaret,
    '',
    'Closing paragraph',
    '',
  ].join('\n');
  await api.seedDocs([{ name: documentPath, markdown }]);
  const remoteTab = await page.context().newPage();
  try {
    await Promise.all([openDoc(page, documentPath), openDoc(remoteTab, documentPath)]);
    await placeCaretAtEndOfText(page, 'Closing paragraph');
    await page.evaluate(() => document.fonts.ready);
    await placeCaretAtEndOfText(remoteTab, 'Closing paragraph');
    await expectRemoteCaretOverText(page, 'Closing paragraph');
    await settledBlockBoxes(page);

    const measureFollowingText = () =>
      page.evaluate(
        ({ editor, followingText }) => {
          const block = document.querySelectorAll<HTMLElement>(`${editor} > .ok-chunk-wrapper`)[1];
          if (!block) throw new Error('target paragraph missing');
          const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
          let textNodes = 0;
          let targetNode: Text | null = null;
          let offset = -1;
          let current = walker.nextNode() as Text | null;
          while (current) {
            textNodes += 1;
            const idx = current.data.indexOf(followingText);
            if (idx >= 0) {
              targetNode = current;
              offset = idx;
            }
            current = walker.nextNode() as Text | null;
          }
          if (!targetNode) throw new Error('following text missing');
          const range = document.createRange();
          const end = offset + followingText.length;
          range.setStart(targetNode, end - 'sentence.'.length);
          range.setEnd(targetNode, end);
          const { left, right, top } = range.getBoundingClientRect();

          const characterPositions = [];
          for (let i = offset; i < end; i++) {
            range.setStart(targetNode, i);
            range.setEnd(targetNode, i + 1);
            const { x, y } = range.getBoundingClientRect();
            characterPositions.push({ x, y });
          }
          return { left, right, top, textNodes, characterPositions };
        },
        { editor: EDITOR, followingText: textAfterCaret },
      );

    const before = await measureFollowingText();

    await remoteTab.evaluate((caretOffset) => {
      const editor = window.__activeEditor;
      if (!editor) throw new Error('remote editor missing');
      let targetPos = -1;
      let index = 0;
      editor.state.doc.forEach((_node, pos) => {
        if (index === 1) targetPos = pos + 1 + caretOffset;
        index += 1;
      });
      editor.commands.focus();
      editor.commands.setTextSelection(targetPos);
    }, textBeforeCaret.length);

    await expectRemoteCaretOverText(page, 'The quick brown fox');
    await settledBlockBoxes(page);
    const after = await measureFollowingText();

    expect(after.textNodes).toBe(1);
    expect(after.left).toBe(before.left);
    expect(after.right).toBe(before.right);
    expect(after.top).toBe(before.top);
    expect(after.characterPositions).toEqual(before.characterPositions);
  } finally {
    await remoteTab.close();
  }
});
