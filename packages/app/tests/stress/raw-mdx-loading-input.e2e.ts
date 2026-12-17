import { randomUUID } from 'node:crypto';
import {
  armRawMdxHandoffGate,
  test as base,
  deferredHostingSnapshot,
  expect,
  installDeferredHostingGate,
  releaseDeferredHostingGate,
  servedModuleCarrierRoute,
  waitForActiveProviderSynced,
} from './_helpers';

const test = base.extend<{
  rawMdxHandoff: {
    armImport(): Promise<void>;
    waitUntilHeld(): Promise<void>;
    releaseImport(): void;
    armScheduler(): Promise<void>;
    releaseScheduler(): Promise<void>;
  };
}>({
  rawMdxHandoff: async ({ page }, use) => {
    const { promise: released, resolve: releaseImport } = Promise.withResolvers<void>();
    let held = false;
    let schedulerArmed = false;
    const armImport = () =>
      page.route(
        servedModuleCarrierRoute('src/editor/extensions/RawMdxFallbackCMView.tsx'),
        async (route) => {
          held = true;
          await released;
          await route.continue();
        },
      );
    const releaseScheduler = async () => {
      if (!schedulerArmed) return;
      await releaseDeferredHostingGate(page);
      schedulerArmed = false;
    };
    await use({
      armImport,
      waitUntilHeld: () =>
        expect
          .poll(() => held, { message: 'The raw MDX editor import must be intercepted' })
          .toBe(true),
      releaseImport,
      async armScheduler() {
        schedulerArmed = true;
        await armRawMdxHandoffGate(page);
      },
      releaseScheduler,
    });

    releaseImport();
    const cleanup = await Promise.allSettled([
      page.unrouteAll({ behavior: 'wait' }),
      releaseScheduler(),
    ]);
    const errors = cleanup.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (errors.length > 0) throw new AggregateError(errors, 'Raw MDX handoff cleanup failed');
  },
});

test('typing into a loading raw MDX block survives the editor handoff', async ({
  page,
  api,
  rawMdxHandoff,
}) => {
  const documentPath = `raw-mdx-loading-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '' }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const modeToggle = page.getByRole('button', { name: 'Markdown editor' });
  await expect(modeToggle).toBeVisible();
  if ((await modeToggle.getAttribute('aria-pressed')) === 'true') await modeToggle.click();
  await expect(modeToggle).toHaveAttribute('aria-pressed', 'false');
  await rawMdxHandoff.armImport();

  const tail = ['', '</Step>', '', '</Steps>'];
  const seed = `## Heading\n\n<Steps>\n\n<Step>\n\nOriginal step body.\n${tail.join('\n')}\n\nClosing paragraph.\n`;
  const typed = ' EDITED\nSecond line.';
  const withTrailingLine = seed.replace('</Steps>', '</Steps>\n');
  const expected = withTrailingLine.replace('Original step body.', `Original step body.${typed}`);
  const readSource = () =>
    page.evaluate(() => window.__activeProvider?.document.getText('source').toString());

  await api.replaceDoc(documentPath, seed);
  await rawMdxHandoff.waitUntilHeld();
  const preview = page.locator('[data-raw-mdx-source-text]');
  await expect(preview).toHaveAttribute('aria-busy', 'true');
  await preview.getByText('Original step body.', { exact: false }).click();
  for (const _line of tail) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect.poll(readSource).toBe(withTrailingLine);
  await page.keyboard.press('ArrowUp');
  for (const _line of tail) await page.keyboard.press('ArrowUp');
  await page.keyboard.press('End');
  await page.keyboard.type(typed);
  rawMdxHandoff.releaseImport();

  const editor = page.locator('.raw-mdx-fallback-cm .cm-content');
  await expect(editor).toBeVisible();
  await expect.poll(readSource).toBe(expected);
  await expect(editor).toBeFocused();
  await page.keyboard.type(' STILL HERE');
  await page.keyboard.press('Escape');
  await expect.poll(readSource).toBe(expected.replace('Second line.', 'Second line. STILL HERE'));
});

test('typing during the raw MDX handoff keeps the first character in page source', async ({
  page,
  api,
  rawMdxHandoff,
}) => {
  await installDeferredHostingGate(page, { watchRawMdxHandoff: true });
  const documentPath = `raw-mdx-handoff-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '' }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const modeToggle = page.getByRole('button', { name: 'Markdown editor' });
  await expect(modeToggle).toBeVisible();
  if ((await modeToggle.getAttribute('aria-pressed')) === 'true') await modeToggle.click();
  await expect(modeToggle).toHaveAttribute('aria-pressed', 'false');
  await rawMdxHandoff.armImport();

  const seed = '## Heading\n\n<Steps>\n\n<Step>\n\nOriginal step body.\n\n</Step>\n\n</Steps>\n';
  await api.replaceDoc(documentPath, seed);
  await rawMdxHandoff.waitUntilHeld();
  const preview = page.locator('[data-raw-mdx-source-text]');
  await preview.getByText('Original step body.', { exact: false }).click();
  const textarea = preview.locator('textarea');
  await expect(textarea).toBeFocused();
  await page.keyboard.press('End');
  await expect
    .poll(() =>
      textarea.evaluate((input: HTMLTextAreaElement) => input.value.slice(0, input.selectionStart)),
    )
    .toMatch(/Original step body\.$/);

  await rawMdxHandoff.armScheduler();
  rawMdxHandoff.releaseImport();
  await expect
    .poll(async () => (await deferredHostingSnapshot(page)).pending, {
      message: 'The scheduler must be held after removing the loading raw MDX textarea',
    })
    .toBeGreaterThan(0);
  await page.keyboard.press('Space');
  expect(
    await deferredHostingSnapshot(page),
    'Native Space must reach the held raw MDX handoff before passive focus can mask the race',
  ).toMatchObject({ spaceReachedRawMdxHandoff: true });
  await rawMdxHandoff.releaseScheduler();
  await expect
    .poll(async () => (await deferredHostingSnapshot(page)).rawMdxPassiveEffectsFlushed)
    .toBe(true);

  await expect(page.locator('.raw-mdx-fallback-cm .cm-content')).toBeFocused();
  await page.keyboard.type('EDITED');
  await page.keyboard.press('Escape');
  await expect
    .poll(() => page.evaluate(() => window.__activeProvider?.document.getText('source').toString()))
    .toContain('Original step body. EDITED');
});
