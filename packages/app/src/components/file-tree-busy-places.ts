export interface BusyClaim {
  readonly waitsFor: Promise<void> | null;
  release(): void;
}

export interface BusyPlacesSnapshot {
  readonly claimed: readonly string[];
  readonly shown: ReadonlySet<string>;
}

export interface TreeBusyPlaces {
  claim(
    treePaths: readonly string[],
    options?: { readonly shown?: boolean; readonly alsoShown?: readonly string[] },
  ): BusyClaim;
  overlaps(treePaths: readonly string[]): boolean;
  othersThan(claim: BusyClaim): boolean;
  subscribe(listener: () => void): () => void;
  snapshot(): BusyPlacesSnapshot;
}

interface HeldClaim {
  readonly treePaths: readonly string[];
  readonly shownPaths: readonly string[];
  readonly released: Promise<void>;
}

const NOTHING_BUSY: BusyPlacesSnapshot = { claimed: [], shown: new Set() };

export function treePathsOverlap(left: string, right: string): boolean {
  return (
    left === right ||
    (left.endsWith('/') && right.startsWith(left)) ||
    (right.endsWith('/') && left.startsWith(right))
  );
}

export function anyTreePathOverlaps(
  claimed: readonly string[],
  treePaths: readonly string[],
): boolean {
  return treePaths.some((treePath) => claimed.some((busy) => treePathsOverlap(busy, treePath)));
}

export function treeBusyPlaces(): TreeBusyPlaces {
  const held = new Map<BusyClaim, HeldClaim>();
  const listeners = new Set<() => void>();
  let snapshot = NOTHING_BUSY;

  function publish(): void {
    snapshot =
      held.size === 0
        ? NOTHING_BUSY
        : {
            claimed: [...held.values()].flatMap((claim) => claim.treePaths),
            shown: new Set([...held.values()].flatMap((claim) => claim.shownPaths)),
          };
    for (const listener of listeners) listener();
  }

  return {
    claim(treePaths, { shown = true, alsoShown = [] } = {}) {
      const earlier = [...held.values()].filter((claim) =>
        anyTreePathOverlaps(claim.treePaths, treePaths),
      );
      const released = Promise.withResolvers<void>();
      const handle: BusyClaim = {
        waitsFor:
          earlier.length === 0
            ? null
            : Promise.all(earlier.map((claim) => claim.released)).then(() => undefined),
        release() {
          if (!held.delete(handle)) return;
          released.resolve();
          publish();
        },
      };
      held.set(handle, {
        treePaths: [...treePaths],
        shownPaths: [...(shown ? treePaths : []), ...alsoShown],
        released: released.promise,
      });
      publish();
      return handle;
    },
    overlaps(treePaths) {
      return [...held.values()].some((claim) => anyTreePathOverlaps(claim.treePaths, treePaths));
    },
    othersThan(claim) {
      return [...held.keys()].some((other) => other !== claim);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => snapshot,
  };
}

export function rowActionsHeld(busyPlaces: TreeBusyPlaces, treePaths: readonly string[]): boolean {
  const { shown } = busyPlaces.snapshot();
  return busyPlaces.overlaps(treePaths) || treePaths.some((treePath) => shown.has(treePath));
}

export function releaseWhenSettled<T>(claim: BusyClaim, work: Promise<T>): Promise<T> {
  return work.finally(() => claim.release());
}
