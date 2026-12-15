import type { Bounds, Perch } from './blob-body';

export const PERCH_ATTRIBUTE = 'data-blob-perch';

// precedent #project-scope-as-one-unit app-wide: keys are the perch objects each frame reads off the stage, so entries die with that stage and hold no project data
const owners = new WeakMap<Perch, Element>();

export interface Perches {
  readonly perches: readonly Perch[];
  readonly elements: readonly Element[];
}

export function readPerches(stage: HTMLElement, origin: DOMRect, inset: number): Perches {
  const marked = [...stage.querySelectorAll(`[${PERCH_ATTRIBUTE}]`)];
  const elements = marked.length > 0 ? marked : [stage];
  const perches = elements.map((element) => {
    const rect = element.getBoundingClientRect();
    const perch = {
      left: rect.left - origin.left + inset,
      right: rect.right - origin.left - inset,
      top: rect.top - origin.top,
      name: element.getAttribute(PERCH_ATTRIBUTE),
    };
    owners.set(perch, element);
    return perch;
  });
  return { perches, elements };
}

export function elementOf(perch: Perch): Element | null {
  return owners.get(perch) ?? null;
}

export function perchFromRect(rect: DOMRect, origin: DOMRect): Perch {
  return {
    left: rect.left - origin.left,
    right: rect.right - origin.left,
    top: rect.bottom - origin.top,
    name: null,
  };
}

export function middleOf(perch: Perch): number {
  return (perch.left + perch.right) / 2;
}

export function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(node);
    if (overflowX !== 'visible' || overflowY !== 'visible') return node;
  }
  return null;
}

export function clientRectOf(element: HTMLElement): DOMRect {
  const border = element.getBoundingClientRect();
  return new DOMRect(
    border.left + element.clientLeft,
    border.top + element.clientTop,
    element.clientWidth,
    element.clientHeight,
  );
}

export function boundsWithin(
  view: DOMRect | null,
  origin: DOMRect,
  half: number,
  size: number,
): Bounds {
  const left = Math.max(view?.left ?? 0, 0);
  const right = Math.min(view?.right ?? window.innerWidth, window.innerWidth);
  const top = Math.max(view?.top ?? 0, 0);
  const bottom = Math.min(view?.bottom ?? window.innerHeight, window.innerHeight);
  return {
    left: left + half - origin.left,
    right: right - half - origin.left,
    top: top + size - origin.top,
    floor: bottom - origin.top,
  };
}
