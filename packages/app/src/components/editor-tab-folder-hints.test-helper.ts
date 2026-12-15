import { expect } from 'vitest';
import { page } from 'vitest/browser';

export function specTab(folder: string) {
  return page.getByRole('button', { name: `${folder}/shared/SPEC.md`, exact: true });
}

export async function openSpec(folder: string) {
  const tree = page.getByRole('tree');
  await tree.getByRole('treeitem', { name: folder, exact: true }).click();
  await tree.getByRole('treeitem', { name: 'shared', exact: true }).click();
  await tree.getByRole('treeitem', { name: 'SPEC.md', exact: true }).dblClick();
  await expect.element(specTab(folder)).toBeVisible();
}
