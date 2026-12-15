type LocalFileChangeTarget = (relPaths: readonly string[]) => void;

export interface LocalFileChangeRelay {
  deliver(relPaths: readonly string[]): void;
  bind(target: LocalFileChangeTarget): void;
}

export function createLocalFileChangeRelay(): LocalFileChangeRelay {
  let bound: LocalFileChangeTarget | undefined;
  const held = new Set<string>();
  return {
    deliver(relPaths) {
      if (bound !== undefined) {
        bound(relPaths);
        return;
      }
      for (const relPath of relPaths) held.add(relPath);
    },
    bind(target) {
      bound = target;
      if (held.size === 0) return;
      const pending = [...held];
      held.clear();
      target(pending);
    },
  };
}
