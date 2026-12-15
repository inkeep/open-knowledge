interface CatalogFolder {
  readonly path: string;
  readonly childFolders: readonly string[];
  readonly docs: readonly string[];
  readonly assets?: readonly {
    readonly path: string;
    readonly state?: string;
    readonly sha256?: string;
  }[];
}

interface CatalogEntry {
  readonly name: string;
  readonly suffix: string;
}

export interface CatalogSource {
  folderGraph(): readonly CatalogFolder[];
  catalogSnapshot(): readonly CatalogEntry[];
  onChange(listener: () => void): () => void;
}

const CATALOG_DIFF_DELAY_MS = 50;

function catalogKeys(source: CatalogSource): Map<string, string> {
  const keys = new Map<string, string>();
  for (const folder of source.folderGraph()) {
    for (const child of folder.childFolders) keys.set(`folder\u0000${child}`, child);
    for (const asset of folder.assets ?? []) {
      keys.set(
        `asset\u0000${asset.path}\u0000${asset.state ?? ''}\u0000${asset.sha256 ?? ''}`,
        asset.path,
      );
    }
  }
  for (const entry of source.catalogSnapshot()) {
    keys.set(`doc\u0000${entry.name}\u0000${entry.suffix}`, entry.name);
  }
  return keys;
}

export function watchCatalogChangePaths(
  source: CatalogSource,
  onChangedPaths: (paths: readonly string[]) => void,
): () => void {
  let known = catalogKeys(source);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const compare = (): void => {
    timer = undefined;
    const next = catalogKeys(source);
    const changed = new Set<string>();
    for (const [key, path] of next) if (!known.has(key)) changed.add(path);
    for (const [key, path] of known) if (!next.has(key)) changed.add(path);
    known = next;
    if (changed.size > 0) onChangedPaths([...changed]);
  };
  const stopListening = source.onChange(() => {
    timer ??= setTimeout(compare, CATALOG_DIFF_DELAY_MS);
  });
  return () => {
    stopListening();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}
