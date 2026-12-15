import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';

import { type bindPaneActionSlot, paneActionRoom } from './pane-action-slot';

export const foldOrder = {
  page: 1,
  move: 2,
  level: 3,
  properties: 4,
  download: 5,
  find: 6,
  primary: 7,
} as const;

export interface PageAction {
  key: string;
  priority: (typeof foldOrder)[keyof typeof foldOrder];
  reserveIconSpace?: boolean;
  inline: ReactNode;
  menu: ReactNode;
}

export interface PageActionHost {
  element: HTMLDivElement;
  slot?: Omit<ReturnType<typeof bindPaneActionSlot>, 'dispose'>;
}

type ActionWidth = { priority: number; width: number };
const allPriorities = Object.values(foldOrder);

function foldForRoom(
  room: number,
  actions: readonly ActionWidth[],
  gap: number,
  moreWidth: number,
) {
  const visible = actions.filter(({ width }) => width > 0);
  const width = (items: readonly ActionWidth[]) =>
    items.reduce((sum, item) => sum + item.width + gap, 0);
  const full = Math.max(0, width(visible) - gap);
  if (visible.length === 0 || full <= room) return { fold: 0, width: full };
  for (const priority of allPriorities) {
    const remaining = visible.filter((item) => item.priority > priority);
    if (remaining.length === visible.length) continue;
    const foldedWidth = moreWidth + width(remaining);
    if (remaining.length === 0 || foldedWidth <= room)
      return { fold: priority, width: foldedWidth };
  }
  return { fold: 0, width: full };
}

function rowRoom(host: HTMLElement, row: HTMLElement) {
  const style = getComputedStyle(row);
  const gap = parseFloat(style.columnGap) || 0;
  let room =
    row.getBoundingClientRect().width -
    parseFloat(style.paddingInlineStart) -
    parseFloat(style.paddingInlineEnd);
  for (const sibling of row.children) {
    if (sibling === host || sibling.getClientRects().length === 0) continue;
    room -= sibling.getBoundingClientRect().width + gap;
  }
  return room;
}

function actionRoom(host: HTMLElement, group: HTMLElement) {
  const row = host.parentElement;
  if (row?.hasAttribute('data-tabless-pane-header')) return rowRoom(host, row);
  if (row?.hasAttribute('data-stacked-pane-header')) return host.getBoundingClientRect().width;
  if (host.hasAttribute('data-pane-action-mount') && row) {
    return paneActionRoom(host, row);
  }
  const title = host.firstElementChild;
  const titleFloor =
    title && title !== group ? parseFloat(getComputedStyle(title).minInlineSize) : 0;
  return host.getBoundingClientRect().width - (titleFloor || 0);
}

export function usePageActionFold(
  group: HTMLFieldSetElement | null,
  host: HTMLElement | null,
  held: boolean,
  actions: readonly PageAction[],
  page: string | null,
  slot?: PageActionHost['slot'],
) {
  const [fold, setFold] = useState(0);
  const focusAfterFold = useRef<{ fold: number; target: HTMLElement } | null>(null);
  const heldTrigger = useRef<{ trigger: HTMLElement; popup: string | null } | null>(null);
  useLayoutEffect(() => {
    if (!group || !host) return;
    if (held) {
      const recordOpenTrigger = () => {
        const trigger = group.querySelector<HTMLElement>('[data-action] [aria-expanded="true"]');
        if (trigger)
          heldTrigger.current = { trigger, popup: trigger.getAttribute('aria-controls') };
      };
      recordOpenTrigger();
      const opened = new MutationObserver(recordOpenTrigger);
      opened.observe(group, { subtree: true, attributeFilter: ['aria-expanded'] });
      return () => opened.disconnect();
    }
    let closedTrigger = heldTrigger.current;
    heldTrigger.current = null;
    const slots = actions.flatMap(({ key, priority, reserveIconSpace }) => {
      const element = group.querySelector<HTMLElement>(`[data-action="${key}"]`);
      return element ? [{ element, priority, reserveIconSpace }] : [];
    });
    const more = group.querySelector<HTMLElement>('[data-more-width]');
    if (!more) return;
    const measure = () => {
      const gap = parseFloat(getComputedStyle(group).columnGap);
      const widthOf = (node: HTMLElement) => node.getBoundingClientRect().width;
      const room = actionRoom(host, group);
      const padding = parseFloat(getComputedStyle(group).paddingInlineEnd);
      const fixed = [...group.querySelectorAll<HTMLElement>(':scope > [data-fixed-action]')]
        .map(widthOf)
        .filter((width) => width > 0)
        .reduce((sum, width) => sum + width + gap, 0);
      const budget = (slot?.foldRoom(room) ?? room) - padding - fixed;
      const iconWidth = widthOf(more);
      const widths = slots.map(({ element, priority, reserveIconSpace }) => ({
        priority,
        width: widthOf(element),
        reserveIconSpace,
      }));
      const { fold: next, width } = foldForRoom(budget, widths, gap, iconWidth);
      if (slot && page !== null) {
        const reserved = widths.some((item) => item.reserveIconSpace)
          ? foldForRoom(
              budget,
              widths.map((item) => (item.reserveIconSpace ? { ...item, width: iconWidth } : item)),
              gap,
              iconWidth,
            ).width
          : width;
        const allocation = Math.max(width, reserved);
        slot.allocate(page, room, allocation > 0 ? allocation + padding : 0);
      }
      const active = group.ownerDocument.activeElement;
      const closedPopup = closedTrigger?.popup
        ? group.ownerDocument.getElementById(closedTrigger.popup)
        : null;
      const focused =
        closedTrigger &&
        (active === null || active === group.ownerDocument.body || closedPopup?.contains(active))
          ? closedTrigger.trigger
          : active;
      closedTrigger = null;
      if (next === 0 && more.contains(focused)) {
        const returning = group.querySelector<HTMLElement>('[data-action][inert] button');
        focusAfterFold.current = returning && { fold: next, target: returning };
      } else if (
        slots.some(({ priority, element }) => priority <= next && element.contains(focused))
      ) {
        focusAfterFold.current = { fold: next, target: more };
      }
      setFold(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    if (host.hasAttribute('data-pane-action-mount') && host.parentElement) {
      observer.observe(host.parentElement);
      for (const sibling of host.parentElement.children) observer.observe(sibling);
    }
    observer.observe(group);
    observer.observe(more);
    for (const { element } of slots) observer.observe(element);
    const unsubscribe = slot?.onRelease(measure);
    return () => {
      unsubscribe?.();
      observer.disconnect();
    };
  }, [group, host, held, actions, page, slot]);
  useLayoutEffect(() => {
    const pending = focusAfterFold.current;
    if (pending?.fold !== fold) return;
    const { target } = pending;
    focusAfterFold.current = null;
    const button = target.matches('button') ? target : target.querySelector('button');
    button?.focus();
  }, [fold]);
  return fold;
}
