export interface ArrivalLatch {
  readonly headingRequestedFor: string | null;
  readonly focusKeptOn: string | null;
  readonly movedBySwitch: boolean;
  readonly passingThrough: string | null;
  readonly announced: string | null;
}

export type ArrivalEvent =
  | { readonly kind: 'heading-requested'; readonly path: string }
  | { readonly kind: 'current-focus-kept'; readonly path: string | null }
  | { readonly kind: 'focus-kept-on'; readonly path: string | null }
  | { readonly kind: 'scope-moved' }
  | { readonly kind: 'workspace-shown-changed' }
  | { readonly kind: 'leaving-for-unknown-page'; readonly through: string }
  | { readonly kind: 'announced'; readonly path: string }
  | { readonly kind: 'reset' };

export const NO_ARRIVAL: ArrivalLatch = {
  headingRequestedFor: null,
  focusKeptOn: null,
  movedBySwitch: false,
  passingThrough: null,
  announced: null,
};

export function transitionArrival(latch: ArrivalLatch, event: ArrivalEvent): ArrivalLatch {
  switch (event.kind) {
    case 'heading-requested':
      return {
        ...latch,
        headingRequestedFor: event.path,
        announced: latch.announced === event.path ? null : latch.announced,
      };
    case 'current-focus-kept':
      return { ...latch, headingRequestedFor: null, focusKeptOn: event.path };
    case 'focus-kept-on':
      return { ...latch, focusKeptOn: event.path };
    case 'scope-moved':
      return { ...latch, movedBySwitch: true, announced: null };
    case 'workspace-shown-changed':
      return { ...latch, movedBySwitch: true };
    case 'leaving-for-unknown-page':
      return {
        ...latch,
        headingRequestedFor: null,
        focusKeptOn: null,
        movedBySwitch: true,
        passingThrough: event.through,
      };
    case 'announced':
      return { ...latch, announced: event.path };
    case 'reset':
      return NO_ARRIVAL;
    default:
      return assertNeverArrivalEvent(event);
  }
}

export type ArrivalFocus = 'heading' | 'kept' | 'unmoved';

export function takeArrival(
  latch: ArrivalLatch,
  path: string | null,
): { readonly focus: ArrivalFocus; readonly latch: ArrivalLatch } {
  const requested = latch.headingRequestedFor;
  const dropped = { ...latch, headingRequestedFor: null };
  const spent = { ...dropped, movedBySwitch: false, focusKeptOn: null, passingThrough: null };
  if (requested !== null && requested === path) return { focus: 'heading', latch: spent };
  if (!latch.movedBySwitch) return { focus: 'unmoved', latch: dropped };
  if (path !== null && latch.passingThrough === path) return { focus: 'heading', latch: dropped };
  const keep = path !== null && latch.focusKeptOn === path;
  return { focus: keep ? 'kept' : 'heading', latch: spent };
}

export function arrivalExpected(latch: ArrivalLatch, path: string): boolean {
  return latch.movedBySwitch || latch.headingRequestedFor === path;
}

function assertNeverArrivalEvent(event: never): never {
  throw new Error(`Unhandled arrival event: ${JSON.stringify(event)}`);
}
