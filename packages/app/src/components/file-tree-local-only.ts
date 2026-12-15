import { t } from '@lingui/core/macro';
import { toast } from '@/lib/toast';

const LOCAL_ONLY_ROW_ATTR = 'data-ok-local-only';
export const FILE_TREE_DESCRIPTION_OWNER_ATTR = 'data-ok-description-owner';

export const FILE_TREE_LOCAL_ONLY_CSS = `
  [data-type='item'][${LOCAL_ONLY_ROW_ATTR}] [data-item-section='content'] {
    color: var(--muted-foreground);
  }
  [data-type='item'][${LOCAL_ONLY_ROW_ATTR}]:is(:hover, [data-item-context-hover='true']) [data-item-section='content'] {
    color: var(--sidebar-hover-muted-foreground);
  }
  [data-type='item'][${LOCAL_ONLY_ROW_ATTR}][data-item-selected='true'] [data-item-section='content'] {
    color: var(--sidebar-selected-muted-foreground);
  }
`;

export function applyLocalOnlyDescriptions(
  root: ParentNode,
  localOnly: ReadonlySet<string>,
  description: string,
): void {
  for (const row of root.querySelectorAll<HTMLElement>('[data-type="item"][data-item-path]')) {
    const treePath = row.dataset.itemPath;
    if (treePath !== undefined && localOnly.has(treePath)) {
      if (row.getAttribute('aria-description') !== description)
        row.setAttribute('aria-description', description);
      if (row.getAttribute(FILE_TREE_DESCRIPTION_OWNER_ATTR) !== LOCAL_ONLY_ROW_ATTR)
        row.setAttribute(FILE_TREE_DESCRIPTION_OWNER_ATTR, LOCAL_ONLY_ROW_ATTR);
      if (!row.hasAttribute(LOCAL_ONLY_ROW_ATTR)) row.setAttribute(LOCAL_ONLY_ROW_ATTR, '');
    } else if (row.hasAttribute(LOCAL_ONLY_ROW_ATTR)) {
      row.removeAttribute(LOCAL_ONLY_ROW_ATTR);
      if (row.getAttribute(FILE_TREE_DESCRIPTION_OWNER_ATTR) === LOCAL_ONLY_ROW_ATTR) {
        row.removeAttribute('aria-description');
        row.removeAttribute(FILE_TREE_DESCRIPTION_OWNER_ATTR);
      }
    }
  }
}

export async function openLocalOnlyFile(relPath: string): Promise<void> {
  const open = typeof window === 'undefined' ? undefined : window.okDesktop?.cloud?.openLocalOnly;
  if (typeof open !== 'function') return;
  const result = await open({ relPath }).catch((error: unknown) => {
    console.error('[local-only] open failed', error);
    return null;
  });
  if (result?.ok) return;
  sayFileDidNotOpen();
}

export function sayFileDidNotOpen(): void {
  toast.show({ title: t`Couldn't open this file from your computer.`, tone: 'error' });
}
