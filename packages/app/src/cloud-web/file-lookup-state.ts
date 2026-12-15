export type FileLookupRefusal =
  | { readonly kind: 'account-changed' }
  | { readonly kind: 'file-refused'; readonly name: string };

export interface FileLookup<Data> {
  readonly refusal: FileLookupRefusal | null;
  readonly announceArrivalOf: string | null;
  readonly handoff: { readonly from: string; readonly to: string; readonly data: Data } | null;
}

export type FileLookupEvent<Data> =
  | { readonly kind: 'account-changed' }
  | { readonly kind: 'file-refused'; readonly name: string }
  | { readonly kind: 'retry-requested'; readonly name: string }
  | { readonly kind: 'retry-failed'; readonly name: string }
  | {
      readonly kind: 'rename-followed';
      readonly from: string;
      readonly to: string;
      readonly data: Data;
      readonly announce: boolean;
    }
  | { readonly kind: 'shown'; readonly name: string | null; readonly loaded: boolean };

export type FileLookupRefusalCause = 'session-ended' | 'no-file' | FileLookupRefusal['kind'];

export type FileLookupView<Data> =
  | { readonly kind: 'refused'; readonly cause: FileLookupRefusalCause }
  | { readonly kind: 'could-not-connect'; readonly name: string; readonly retryPending: boolean }
  | { readonly kind: 'opening'; readonly name: string }
  | {
      readonly kind: 'open';
      readonly name: string;
      readonly data: Data;
      readonly announceArrival: boolean;
    };

export interface FileLookupInput<Data> {
  readonly name: string | null;
  readonly ended: boolean;
  readonly lookup: FileLookup<Data>;
  readonly data: Data | undefined;
  readonly failed: boolean;
  readonly fetching: boolean;
}

export function noFileLookup<Data>(): FileLookup<Data> {
  return { refusal: null, announceArrivalOf: null, handoff: null };
}

export function transitionFileLookup<Data>(
  lookup: FileLookup<Data>,
  event: FileLookupEvent<Data>,
): FileLookup<Data> {
  switch (event.kind) {
    case 'account-changed':
      return lookup.refusal?.kind === 'account-changed'
        ? lookup
        : { ...lookup, refusal: { kind: 'account-changed' } };
    case 'file-refused':
      if (lookup.refusal?.kind === 'account-changed') return lookup;
      return lookup.refusal?.kind === 'file-refused' && lookup.refusal.name === event.name
        ? lookup
        : { ...lookup, refusal: { kind: 'file-refused', name: event.name } };
    case 'retry-requested':
      return lookup.announceArrivalOf === event.name
        ? lookup
        : { ...lookup, announceArrivalOf: event.name };
    case 'retry-failed':
      return lookup.announceArrivalOf === event.name
        ? { ...lookup, announceArrivalOf: null }
        : lookup;
    case 'rename-followed':
      return {
        ...lookup,
        handoff: { from: event.from, to: event.to, data: event.data },
        announceArrivalOf: event.announce ? event.to : null,
      };
    case 'shown': {
      const handoff =
        lookup.handoff !== null && event.name !== lookup.handoff.from ? null : lookup.handoff;
      const announceArrivalOf =
        lookup.announceArrivalOf !== null &&
        (event.loaded || event.name !== lookup.announceArrivalOf)
          ? null
          : lookup.announceArrivalOf;
      return handoff === lookup.handoff && announceArrivalOf === lookup.announceArrivalOf
        ? lookup
        : { ...lookup, handoff, announceArrivalOf };
    }
  }
}

type FileLookupStanding =
  | { readonly kind: 'session-ended' }
  | { readonly kind: 'no-file' }
  | { readonly kind: 'refused'; readonly refusal: FileLookupRefusal }
  | { readonly kind: 'clear'; readonly name: string };

function fileLookupStanding<Data>(
  name: string | null,
  ended: boolean,
  lookup: FileLookup<Data>,
): FileLookupStanding {
  if (ended) return { kind: 'session-ended' };
  const { refusal } = lookup;
  if (
    refusal?.kind === 'account-changed' ||
    (refusal?.kind === 'file-refused' && refusal.name === name)
  )
    return { kind: 'refused', refusal };
  return name === null ? { kind: 'no-file' } : { kind: 'clear', name };
}

export function fileLookupHandoff<Data>(
  lookup: FileLookup<Data>,
  name: string | null,
): Data | undefined {
  return lookup.handoff !== null && lookup.handoff.to === name ? lookup.handoff.data : undefined;
}

export function fileLookupQueries<Data>(
  name: string | null,
  ended: boolean,
  lookup: FileLookup<Data>,
): boolean {
  const standing = fileLookupStanding(name, ended, lookup);
  switch (standing.kind) {
    case 'clear':
      return true;
    case 'refused':
    case 'session-ended':
    case 'no-file':
      return false;
  }
}

export function fileLookupView<Data>(input: FileLookupInput<Data>): FileLookupView<Data> {
  const standing = fileLookupStanding(input.name, input.ended, input.lookup);
  switch (standing.kind) {
    case 'session-ended':
    case 'no-file':
      return { kind: 'refused', cause: standing.kind };
    case 'refused':
      return { kind: 'refused', cause: standing.refusal.kind };
    case 'clear': {
      const { name } = standing;
      if (input.data === undefined)
        return input.failed
          ? { kind: 'could-not-connect', name, retryPending: input.fetching }
          : { kind: 'opening', name };
      return {
        kind: 'open',
        name,
        data: input.data,
        announceArrival: input.lookup.announceArrivalOf === name,
      };
    }
  }
}

export type FileLookupLabel = FileLookupView<unknown>['kind'] | 'retrying';

export function fileLookupLabel<Data>(view: FileLookupView<Data>): FileLookupLabel {
  if (view.kind === 'could-not-connect' && view.retryPending) return 'retrying';
  return view.kind;
}
