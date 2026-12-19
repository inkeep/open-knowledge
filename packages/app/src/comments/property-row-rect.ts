import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';

function escapeAttr(value: string): string {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : value;
}

export function findPropertyRow(key: string): HTMLElement | null {
  if (key === '') return null;
  return document.querySelector<HTMLElement>(
    `[data-testid="property-row"][data-key="${escapeAttr(key)}"]`,
  );
}

export function propertyRowRect(key: string): DOMRect | null {
  const row = findPropertyRow(key);
  if (row === null) return null;
  const rect = row.getBoundingClientRect();
  return rect.height === 0 && rect.width === 0 ? null : rect;
}

export function scrollPropertyRowIntoView(
  key: string,
  { instant = false }: { readonly instant?: boolean } = {},
): HTMLElement | null {
  const row = findPropertyRow(key);
  row?.scrollIntoView({
    block: 'center',
    behavior: instant ? 'auto' : smoothScrollBehavior(),
  });
  return row;
}
