import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { FILE_TREE_DENSITY_OPTIONS } from '@/components/file-tree-density';
import { coarsePointer } from '@/lib/coarse-pointer';

const TOUCH_ROW_HEIGHT_PX = 40;
const ROW_MENU_TOUCH_SLOP_PX = 10;
const ROW_MENU_ANCHOR_WIDTH_PX = 18;
const TOUCHED_ATTR = 'data-ok-file-tree-touched';
const NO_ROW_MENU_ATTR = 'data-ok-file-tree-no-row-menu';

export const FILE_TREE_TOUCH_CSS = `
  :host([${TOUCHED_ATTR}]) [data-type='context-menu-anchor'] {
    pointer-events: none;
  }
  :host([${TOUCHED_ATTR}]) [data-type='context-menu-trigger'] {
    opacity: 0;
  }
  [${NO_ROW_MENU_ATTR}] [data-item-action-affordance] {
    visibility: hidden;
  }
`;

export function setFileTreeRowHasMenu(row: HTMLElement, hasMenu: boolean): void {
  row.toggleAttribute(NO_ROW_MENU_ATTR, !hasMenu);
}

export function noteFileTreePointer(event: ReactPointerEvent): void {
  const touched = event.pointerType === 'touch' && coarsePointer();
  event.currentTarget.toggleAttribute(TOUCHED_ATTR, touched);
}

export function fileTreeRowHeight(pointerRowHeight: number = FILE_TREE_DENSITY_OPTIONS.itemHeight) {
  return coarsePointer() ? Math.max(TOUCH_ROW_HEIGHT_PX, pointerRowHeight) : pointerRowHeight;
}

export function fileTreeRowMenuComposition() {
  return {
    contextMenu: {
      enabled: true,
      triggerMode: 'both',
      buttonVisibility: coarsePointer() ? 'always' : 'when-needed',
    },
  } as const;
}

export function openFileTreeRowMenuOnTouch(event: ReactMouseEvent): boolean {
  if (!event.currentTarget.hasAttribute(TOUCHED_ATTR)) return false;
  const { clientX, clientY } = event;
  const row = event.nativeEvent
    .composedPath()
    .find(
      (entry): entry is HTMLElement =>
        entry instanceof HTMLElement && entry.dataset.itemPath !== undefined,
    );
  const button = row?.querySelector('[data-item-action-affordance]');
  if (!row || !button || row.hasAttribute(NO_ROW_MENU_ATTR)) return false;
  const { left, right } = button.getBoundingClientRect();
  if (clientX < left - ROW_MENU_TOUCH_SLOP_PX || clientX > right + ROW_MENU_TOUCH_SLOP_PX) {
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  row.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: left - ROW_MENU_ANCHOR_WIDTH_PX / 2,
      clientY,
    }),
  );
  return true;
}
