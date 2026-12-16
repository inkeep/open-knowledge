import { page } from 'vitest/browser';

export function sidebarBrainRowLocator(name: string) {
  return page.getByRole('treeitem', { name, exact: true });
}

function brainTreeRoot(): ShadowRoot | null {
  return (
    document.querySelector('[data-slot="shell-project-tree"] file-tree-container')?.shadowRoot ??
    null
  );
}

function sidebarBrainRows(): HTMLElement[] {
  const root = brainTreeRoot();
  if (root === null) return [];
  return [...root.querySelectorAll<HTMLElement>('[role="treeitem"][data-item-path]')].sort(
    (left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top,
  );
}

export function sidebarBrainNames(): string[] {
  return sidebarBrainRows().map((row) => row.dataset.itemPath ?? '');
}

export function sidebarBrainRow(name: string): HTMLElement {
  const row = sidebarBrainRows().find((candidate) => candidate.dataset.itemPath === name);
  if (row === undefined)
    throw new Error(`no project row "${name}"; rows: ${sidebarBrainNames().join(', ')}`);
  return row;
}

export function sidebarBrainMenuSlot(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    '[data-slot="shell-project-tree"] file-tree-container > [slot="context-menu"]',
  );
}

export function sidebarBrainMenuButton(): HTMLElement {
  const button = brainTreeRoot()?.querySelector<HTMLElement>(
    '[data-type="context-menu-anchor"][data-visible="true"] [data-type="context-menu-trigger"]',
  );
  if (button == null) throw new Error('no menu button on a hovered project row');
  return button;
}
