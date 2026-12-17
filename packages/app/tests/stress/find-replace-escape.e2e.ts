import { randomUUID } from 'node:crypto';
import { expect, settleFrames, test, waitForActiveProviderSynced } from './_helpers';

test('Escape from find keeps the reading position when the caret is off-screen', async ({
  page,
  api,
}) => {
  const documentPath = `test-find-escape-scroll-${randomUUID()}`;
  const paragraphs = Array.from(
    { length: 160 },
    (_, index) => `Paragraph ${index} needle filler text that wraps across the reading column.`,
  );
  await api.seedDocs([{ name: documentPath, markdown: `# Top\n\n${paragraphs.join('\n\n')}` }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  await editor.getByRole('heading', { name: 'Top' }).click();
  await expect(editor).toBeFocused();

  const scroller = page.locator('[data-testid="editor-scroll-container"]:visible');
  const scrollTop = () => scroller.evaluate((element) => element.scrollTop);
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight / 2;
  });
  await settleFrames(page);
  expect(await scrollTop()).toBeGreaterThan(1000);

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+F' : 'Control+F');
  const bar = page.getByTestId('find-replace-bar');
  const find = bar.getByRole('textbox', { name: 'Find', exact: true });
  await expect(find).toBeFocused();
  await find.fill('needle');
  await expect(bar).toContainText('1 / 160');
  await settleFrames(page);
  const beforeEscape = await scrollTop();

  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
  await expect(editor).toBeFocused();
  await settleFrames(page);

  expect(Math.abs((await scrollTop()) - beforeEscape)).toBeLessThan(50);
});

for (const timing of ['during', 'after']) {
  test(`Escape closes find/replace ${timing} tooltip exit`, async ({ page, api }, testInfo) => {
    const documentPath = `test-find-escape-${randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: '# Find\n\nneedle one needle two.' }]);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);

    const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
    await expect(editor).toContainText('needle one needle two.');
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Alt+F' : 'Control+H');

    const bar = page.getByTestId('find-replace-bar');
    const find = bar.getByRole('textbox', { name: 'Find', exact: true });
    await expect(find).toBeFocused();
    await find.fill('needle');
    await expect(bar).toContainText('1 / 2');
    await bar.getByRole('textbox', { name: 'Replace', exact: true }).fill('marker');

    const replaceAll = bar.getByRole('button', { name: 'Replace all matches' });
    await replaceAll.hover();
    await expect(page.getByRole('tooltip')).toHaveText('Replace all matches');

    const tooltip = page.locator('[data-slot="tooltip-content"]');
    const exit = await tooltip.evaluateHandle((element) => {
      const animations: Animation[] = [];
      const pause = (event: Event) => {
        if (event.target !== element || !element.hasAttribute('data-closed')) return;
        for (const animation of element.getAnimations()) {
          animation.pause();
          animations.push(animation);
        }
      };
      element.addEventListener('animationstart', pause);
      return { element, animations, pause };
    });

    async function finishTooltipExit() {
      await exit.evaluate(({ animations }) => {
        for (const animation of animations) animation.play();
      });
      await expect(tooltip).toHaveCount(0);
    }

    try {
      await replaceAll.click();
      await expect(editor).toContainText('marker one marker two.');
      await expect(replaceAll).toBeDisabled();
      await expect
        .poll(() =>
          exit.evaluate(
            ({ element, animations }, detachedAllowed) =>
              (detachedAllowed && !element.isConnected) ||
              (element.isConnected &&
                element.hasAttribute('data-closed') &&
                animations.length > 0 &&
                animations.every((animation) => animation.playState === 'paused')),
            timing === 'after',
          ),
        )
        .toBe(true);

      if (timing === 'after') await finishTooltipExit();
      await testInfo.attach('tooltip-before-escape', {
        body: JSON.stringify(
          await exit.evaluate(({ element, animations }) => ({
            connected: element.isConnected,
            state: element.hasAttribute('data-closed') ? 'closed' : 'open',
            animations: animations.map((animation) => animation.playState),
            focusedTag: document.activeElement?.tagName,
          })),
        ),
        contentType: 'application/json',
      });
      await page.keyboard.press('Escape');
      if (timing === 'during') await finishTooltipExit();

      await expect(bar).toBeHidden();
      await expect(editor).toBeFocused();
    } finally {
      await exit.evaluate(({ element, animations, pause }) => {
        element.removeEventListener('animationstart', pause);
        for (const animation of animations) animation.play();
      });
      await exit.dispose();
    }
  });
}
