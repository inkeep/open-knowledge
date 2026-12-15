import { onTestFinished } from 'vitest';

export const LIVE_REGION =
  ':is([role="status"], [role="alert"], [role="log"], [aria-live]:not([aria-live="off"]))';

export const AFTER_EMPTY_FRAME =
  'held the copy only after staying exposed and empty for a whole frame';
export type Arrival =
  | 'never held the copy as text'
  | 'held the copy while hidden or busy'
  | 'held the copy without first staying exposed and empty for a whole frame'
  | typeof AFTER_EMPTY_FRAME;

interface LiveRegionState {
  readonly text: string;
  readonly exposed: boolean;
  readonly busy: boolean;
}

export interface LiveRegionEvent {
  readonly kind: 'frame' | 'write';
  readonly element: Element;
  readonly state: LiveRegionState;
}

export function textOf(element: Element): string {
  return (element.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function stateOf(element: Element): LiveRegionState {
  return {
    text: textOf(element),
    exposed:
      element.closest('[inert], [aria-hidden="true"]') === null &&
      element.checkVisibility({ checkVisibilityCSS: true }),
    busy: element.closest('[aria-busy="true"]') !== null,
  };
}

export function recordLiveRegions(): () => readonly LiveRegionEvent[] {
  const events: LiveRegionEvent[] = [];
  const lastText = new Map<Element, string>();
  const recordWrites = () => {
    for (const element of document.querySelectorAll(LIVE_REGION)) {
      const state = stateOf(element);
      if (lastText.get(element) === state.text) continue;
      lastText.set(element, state.text);
      events.push({ kind: 'write', element, state });
    }
  };
  const observer = new MutationObserver(recordWrites);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['role', 'aria-live'],
  });
  let nextSample = 0;
  const sample = () => {
    observer.takeRecords();
    recordWrites();
    for (const element of document.querySelectorAll(LIVE_REGION))
      events.push({ kind: 'frame', element, state: stateOf(element) });
    nextSample = requestAnimationFrame(sample);
  };
  recordWrites();
  nextSample = requestAnimationFrame(sample);
  onTestFinished(() => {
    cancelAnimationFrame(nextSample);
    observer.disconnect();
  });
  return () => [...events];
}

function exposedAndEmpty(state: LiveRegionState): boolean {
  return state.exposed && !state.busy && state.text === '';
}

export function arrivalOf(
  events: readonly LiveRegionEvent[],
  element: Element,
  copy: string,
): Arrival {
  const own = events.filter((event) => event.element === element);
  const arrival = own.findIndex((event) => event.kind === 'write' && event.state.text === copy);
  const written = own[arrival];
  if (written === undefined) return 'never held the copy as text';
  if (!written.state.exposed || written.state.busy) return 'held the copy while hidden or busy';
  const before = own.slice(0, arrival);
  const stayedEmpty = before.some((event, index) => {
    const next = before[index + 1];
    return (
      event.kind === 'frame' &&
      next?.kind === 'frame' &&
      exposedAndEmpty(event.state) &&
      exposedAndEmpty(next.state)
    );
  });
  return stayedEmpty
    ? AFTER_EMPTY_FRAME
    : 'held the copy without first staying exposed and empty for a whole frame';
}

export const EMPTY_FRAMES_PAST_LIVE_REGION_HOLD = 4;

export function emptyFramesOf(events: readonly LiveRegionEvent[], element: Element): number {
  return events.filter(
    (event) => event.element === element && event.kind === 'frame' && exposedAndEmpty(event.state),
  ).length;
}
