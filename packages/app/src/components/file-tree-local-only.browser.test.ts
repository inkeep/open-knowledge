import { afterEach, describe, expect, test } from 'vitest';
import { applyLocalOnlyDescriptions } from './file-tree-local-only';

const DESCRIPTION = 'Only on this computer';

function treeWithRow(treePath: string, title: string): { root: HTMLElement; row: HTMLElement } {
  const root = document.createElement('div');
  const row = document.createElement('div');
  row.dataset.type = 'item';
  row.dataset.itemPath = treePath;
  row.title = title;
  root.append(row);
  document.body.append(root);
  return { root, row };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('applyLocalOnlyDescriptions', () => {
  test('leaves a local-only row title to the row title writer', () => {
    const { root, row } = treeWithRow('notes/draft.md', 'Only on this computer (row title)');

    applyLocalOnlyDescriptions(root, new Set(['notes/draft.md']), DESCRIPTION);

    expect(row.getAttribute('aria-description')).toBe(DESCRIPTION);
    expect(row.title).toBe('Only on this computer (row title)');
  });

  test('keeps the path title when a row leaves the local-only set', () => {
    const { root, row } = treeWithRow('notes/draft.md', 'notes/draft.md');
    applyLocalOnlyDescriptions(root, new Set(['notes/draft.md']), DESCRIPTION);
    row.title = 'notes/draft.md';

    applyLocalOnlyDescriptions(root, new Set(), DESCRIPTION);

    expect(row.hasAttribute('aria-description')).toBe(false);
    expect(row.title).toBe('notes/draft.md');
  });
});
