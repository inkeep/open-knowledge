import { DocumentListEntrySchema } from '@inkeep/openknowledge-core/schemas/api';
import { fireEvent } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

async function openHiddenDocument() {
  const hiddenDoc = '.drafts/outline';
  const paths: Record<string, string> = {
    note: 'note.md',
    [hiddenDoc]: '.drafts/outline.mdx',
    'work/plan': 'work/plan.md',
  };
  const names = Object.keys(paths);
  const documents = names.map((docName) =>
    DocumentListEntrySchema.parse({
      kind: 'document',
      docName,
      docExt: docName === hiddenDoc ? '.mdx' : '.md',
      path: paths[docName],
      size: 1,
      modified: '2026-11-01T00:00:00.000Z',
    }),
  );
  await openPaneWindow({
    documents: names,
    answerRequest: (url, init) => {
      const request = parseNamespaceRequest(url.href, init);
      return request && namespaceListingResponse(request, documents);
    },
  });
  window.location.hash = '#/.drafts/outline.mdx';
  const marker = page.getByRole('button', { name: 'Show hidden files', exact: true });
  const row = page.getByRole('treeitem', { name: 'outline.mdx', exact: true });
  await expect.element(marker).toBeEnabled();
  const footer = page.getByRole('region', { name: /Document statistics|Editor status bar/ });
  expect(footer.getByRole('button', { name: 'Show hidden files', exact: true }).query()).toBe(
    marker.element(),
  );
  await expect.element(row).not.toBeInTheDocument();
  return { marker, row };
}

test('the marker reveals and selects the open document in a dot folder, and hiding it clears the row', async () => {
  const { marker, row } = await openHiddenDocument();
  await marker.click();
  await expect.element(row).toBeVisible();
  await expect.element(row).toHaveAttribute('aria-selected', 'true');
  await expect.element(marker).not.toBeInTheDocument();

  await page.getByRole('button', { name: 'Tree view options' }).click();
  await page.getByTestId('tree-options-show-hidden-files').click();
  await expect.element(marker).toBeVisible();
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(page.getByRole('treeitem', { selected: true })).not.toBeInTheDocument();
});

test('revealing the open MDX page from the marker selects its row and preserves focus on another folder', async () => {
  const { marker, row } = await openHiddenDocument();
  const folder = page.getByRole('treeitem', { name: 'work', exact: true });
  folder.element().focus();
  expect(folder.element().matches(':focus')).toBe(true);
  fireEvent.click(marker.element());
  await expect.element(row).toHaveAttribute('aria-selected', 'true');
  expect(folder.element().matches(':focus')).toBe(true);
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(folder).toHaveAttribute('aria-expanded', 'true');
});
