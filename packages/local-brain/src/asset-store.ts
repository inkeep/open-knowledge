import type { AssetStore } from '@inkeep/openknowledge-server/storage-runtime';

const CONTENT_ADDRESSED_KEY = /^assets\/sha256-([0-9a-f]{64})\.[^/]+$/;

export function diskBackedCatalogAssetStore(
  base: AssetStore,
  pathsForSha256: (sha256: string) => Promise<readonly string[]>,
): AssetStore {
  const { findDuplicate, listNames, readSha256 } = base;
  return {
    put: (path, source) => base.put(path, source),
    ...(base.replace === undefined ? {} : { replace: base.replace.bind(base) }),
    head: (path) => base.head(path),
    delete: (path) => base.delete(path),
    async get(path, options) {
      const sha256 = CONTENT_ADDRESSED_KEY.exec(path)?.[1];
      if (sha256 !== undefined)
        for (const candidate of await pathsForSha256(sha256)) {
          const found = await base.get(candidate, options);
          if (found.ok) return found;
        }
      return base.get(path, options);
    },
    ...(findDuplicate ? { findDuplicate: findDuplicate.bind(base) } : {}),
    ...(listNames ? { listNames: listNames.bind(base) } : {}),
    ...(readSha256 ? { readSha256: readSha256.bind(base) } : {}),
  };
}
