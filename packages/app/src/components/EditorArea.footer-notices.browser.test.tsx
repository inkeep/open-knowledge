import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { hashFromDocPath, hashFromStudioDocName } from '@/lib/doc-hash';
import { openPaneWindow } from './pane-window.test-helper';

function pageHash(docName: string, anchor?: string | null): string {
  return hashFromDocPath(storedDocumentPath(`${docName}.md`), anchor);
}

function renderedTextWidth(element: Element) {
  const text = document.createRange();
  text.selectNodeContents(element);
  return text.getBoundingClientRect().width;
}

test('a modified skill keeps its source by Ask AI and folds its pane actions at 383px', async ({
  onTestFinished,
}) => {
  const skillDoc = '.agents/skills/review/SKILL';
  const sourceName = 'example-organization/long-name-for-an-imported-skill-collection';
  const skill: PublicApiOutputs['brains']['skills']['list']['items'][number] = {
    name: 'review',
    path: `${skillDoc}.md`,
    description: null,
    hosts: ['agents'],
    symlinkedHosts: [],
    forks: [],
    filePaths: [],
    size: null,
    unservableReason: null,
    managed: false,
    origin: {
      source: sourceName,
      publisher: null,
      skill: null,
      marketplaceUrl: null,
      importedAt: '2026-11-01T00:00:00.000Z',
    },
    modified: true,
    revertable: true,
    plugin: null,
  };
  const revertResponse = Promise.withResolvers<Response>();
  onTestFinished(() => revertResponse.resolve(Response.error()));
  let reverts = 0;
  await openPaneWindow({
    viewport: { width: 1900, height: 900 },
    documents: ['first', skillDoc],
    answerRequest: (url) => {
      if (/^\/v1\/brains\/[^/]+\/skills$/.test(url.pathname)) {
        return Response.json({ items: [skill], nextCursor: null, etag: null, hostAliases: {} });
      }
      if (url.pathname.endsWith('/skills/review/upstream')) {
        return Response.json({
          updateAvailable: true,
          source: sourceName,
          localBody: null,
          upstreamBody: null,
        });
      }
      if (url.pathname.endsWith('/skills/review/revert')) {
        reverts += 1;
        return revertResponse.promise;
      }
    },
  });

  await page.getByRole('treeitem', { name: 'first.md', exact: true }).dblClick();
  window.location.hash = hashFromStudioDocName(skillDoc);
  const skillTab = page.getByRole('button', { name: 'review', exact: true });
  await expect.element(skillTab).toBeVisible();
  const source = page.getByRole('link', { name: sourceName, exact: true });
  await expect.element(source).toBeVisible();

  const footerName = /Document statistics|Editor status bar/;
  const footer = page.getByRole('region', { name: footerName });
  const sourceInFooter = footer.getByRole('link', { name: sourceName, exact: true });
  expect(sourceInFooter.query()).toBe(source.element());
  await expect.element(sourceInFooter).toHaveAccessibleDescription(/^Imported .+ Modified$/);

  const skillActions = page.getByRole('group', { name: 'pane 1 review', exact: true });
  const addProperty = skillActions.getByRole('button', { name: 'Add properties' });
  const markdown = skillActions.getByRole('button', { name: 'Markdown editor' });
  await expect
    .element(skillActions.getByRole('button', { name: 'Update', exact: true }))
    .toBeEnabled();
  await expect
    .element(skillActions.getByRole('button', { name: 'Revert', exact: true }))
    .toBeEnabled();
  await expect.element(addProperty).toBeVisible();
  await markdown.click();
  await expect.element(markdown).toHaveAttribute('aria-pressed', 'true');
  expect(addProperty.query()).toBeNull();
  await markdown.click();
  await expect.element(addProperty).toBeVisible();

  await skillTab.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  const pane = page.getByRole('region', { name: 'pane 2', exact: true });
  const skillFooter = pane.getByRole('region', { name: footerName });
  const modified = skillFooter.getByText('Modified', { exact: true });
  await expect.element(modified).toBeVisible();
  await pane.getByRole('button', { name: 'Collapse Ask AI' }).click();
  const ask = skillFooter.getByRole('button', { name: 'Ask AI', exact: true });
  await expect.element(ask).toBeEnabled();

  const wideSource = sourceInFooter.element();
  expect(renderedTextWidth(wideSource)).toBeGreaterThan(wideSource.getBoundingClientRect().width);
  const wideModified = modified.element();
  expect(wideModified.scrollWidth).toBeLessThanOrEqual(wideModified.clientWidth);

  const splitGroup = page.getByRole('group', { name: 'pane 2 review' });
  const inlineUpdate = splitGroup.getByRole('button', { name: 'Update', exact: true });
  await expect.element(inlineUpdate).toBeEnabled();
  inlineUpdate.element().focus();
  const width = 383;
  await page.viewport(1440, 900);
  await expect.element(skillFooter).toBeVisible();
  const difference = width - pane.element().getBoundingClientRect().width;
  if (Math.abs(difference) >= 1) await page.viewport(Math.round(1440 + 2 * difference), 900);
  await expect.poll(() => Math.round(pane.element().getBoundingClientRect().width)).toBe(width);

  const more = splitGroup.getByRole('button', { name: 'More actions' });
  await expect.element(more).toHaveFocus();
  await expect.element(inlineUpdate).not.toBeInTheDocument();
  await expect.element(skillFooter.getByText('5 words', { exact: true })).toBeVisible();

  const line = skillFooter.element().getBoundingClientRect();
  const askBox = ask.element().getBoundingClientRect();
  const sourceBox = sourceInFooter.element().getBoundingClientRect();
  const modifiedBox = modified.element().getBoundingClientRect();

  expect(line.height).toBe(24);
  expect(askBox.left + askBox.width / 2).toBeCloseTo(line.left + line.width / 2, 0);
  expect(renderedTextWidth(sourceInFooter.element())).toBeGreaterThan(sourceBox.width);
  expect(sourceInFooter.element()).toHaveAttribute('href', `https://github.com/${sourceName}`);
  expect(
    sourceInFooter
      .element()
      .contains(
        document.elementFromPoint(
          sourceBox.left + sourceBox.width / 2,
          sourceBox.top + sourceBox.height / 2,
        ),
      ),
  ).toBe(true);
  expect(sourceBox.right).toBeLessThanOrEqual(modifiedBox.left);
  expect(modifiedBox.right).toBeLessThan(askBox.left);
  for (const target of [sourceBox, modifiedBox, askBox]) {
    expect(target.top).toBeGreaterThanOrEqual(line.top);
    expect(target.bottom).toBeLessThanOrEqual(line.bottom);
  }

  await ask.click();
  await expect.element(pane.getByRole('textbox', { name: 'Ask AI' })).toHaveFocus();
  await pane.getByRole('button', { name: 'Collapse Ask AI' }).click();
  await more.click();
  const menu = page.getByRole('menu');
  const update = menu.getByRole('menuitem', { name: 'Update', exact: true });
  const revert = menu.getByRole('menuitem', { name: 'Revert', exact: true });
  await expect.element(revert).toBeEnabled();
  await update.click();
  const confirmation = page.getByRole('alertdialog', { name: 'Update review over your edits?' });
  await expect.element(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: 'Keep mine' }).click();
  await expect.element(confirmation).not.toBeInTheDocument();

  await expect.element(more).toHaveFocus();
  await more.click();
  await revert.click();
  await expect.element(menu).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'first.md', exact: true }).click();
  await expect.element(skillFooter).not.toBeInTheDocument();
  await more.click();
  await expect
    .element(menu.getByRole('menuitem', { name: 'Reverting' }))
    .toHaveAttribute('aria-disabled', 'true');
  await expect.element(update).toHaveAttribute('aria-disabled', 'true');
  skill.modified = false;
  revertResponse.resolve(Response.json({ restoredFiles: ['SKILL.md'], warnings: [] }));
  await expect.element(pane.getByText('Modified', { exact: true })).not.toBeInTheDocument();
  expect(reverts).toBe(1);
  await userEvent.keyboard('{Escape}');

  await page.getByRole('button', { name: 'first.md', exact: true }).click();
  await expect.element(pane.getByText(sourceName, { exact: true })).not.toBeInTheDocument();
  await skillTab.click();
  await expect.element(sourceInFooter).toBeVisible();
  window.location.hash = pageHash(skillDoc);
  await expect.element(footer.getByRole('button', { name: 'Show hidden files' })).toBeVisible();
  await expect.element(sourceInFooter).not.toBeInTheDocument();
});
