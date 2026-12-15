import { useEffect, useState } from 'react';

export const MIN_SPLIT_PANE_WIDTH = 280;
export const MIN_SPLIT_PANE_HEIGHT = 240;

export interface SplitBox {
  readonly width: number;
  readonly height: number;
}

export type AgentsSplitLayout = 'side-by-side' | 'stacked' | 'single';

export function agentsSplitLayout(box: SplitBox | null): AgentsSplitLayout {
  if (box === null) return 'stacked';
  const sideBySideFits = box.width >= 2 * MIN_SPLIT_PANE_WIDTH;
  const stackedFits = box.height >= 2 * MIN_SPLIT_PANE_HEIGHT;
  if (box.width > box.height) {
    if (sideBySideFits) return 'side-by-side';
    return stackedFits ? 'stacked' : 'single';
  }
  return stackedFits ? 'stacked' : 'single';
}

export function useElementBox(): [(element: HTMLElement | null) => void, SplitBox | null] {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [box, setBox] = useState<SplitBox | null>(null);
  useEffect(() => {
    if (element === null) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries.at(-1)?.contentRect;
      if (rect === undefined) return;
      setBox((previous) =>
        previous?.width === rect.width && previous.height === rect.height
          ? previous
          : { width: rect.width, height: rect.height },
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [setElement, box];
}

export interface SplitPair {
  readonly first: string;
  readonly second: string;
}

export function splitPairHas(pair: SplitPair, id: string): boolean {
  return pair.first === id || pair.second === id;
}

export function otherInSplitPair(pair: SplitPair, id: string): string {
  return pair.first === id ? pair.second : pair.first;
}

export function replaceInSplitPair(pair: SplitPair, from: string, to: string): SplitPair {
  return pair.first === from
    ? { first: to, second: pair.second }
    : { first: pair.first, second: to };
}

export interface SplitOffer {
  readonly pair: SplitPair;
  readonly focus: keyof SplitPair;
}

export function offeredSplit(
  id: string,
  partner: string,
  active: string,
  current: SplitPair | null,
): SplitOffer {
  if (id === active) return { pair: { first: id, second: partner }, focus: 'first' };
  if (partner === active && current !== null && splitPairHas(current, active)) {
    const pair = replaceInSplitPair(current, otherInSplitPair(current, active), id);
    return { pair, focus: pair.first === id ? 'first' : 'second' };
  }
  return { pair: { first: partner, second: id }, focus: 'second' };
}

export function splitPairSurvivor(
  pair: SplitPair,
  isOpen: (id: string) => boolean,
): string | null | undefined {
  const firstOpen = isOpen(pair.first);
  const secondOpen = isOpen(pair.second);
  if (firstOpen && secondOpen) return undefined;
  if (firstOpen) return pair.first;
  return secondOpen ? pair.second : null;
}
