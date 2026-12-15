import type { AssetPutResult, AssetSource, AssetStore } from './providers.ts';

export type AssetStoreOverrides = Partial<Pick<AssetStore, 'put' | 'head' | 'delete' | 'get'>>;

export function delegatingAssetStore(
  delegate: AssetStore,
  overrides: AssetStoreOverrides = {},
): AssetStore {
  const listNames = delegate.listNames?.bind(delegate);
  return {
    put: overrides.put ?? ((path, source) => delegate.put(path, source)),
    head: overrides.head ?? ((path) => delegate.head(path)),
    delete: overrides.delete ?? ((path) => delegate.delete(path)),
    get: overrides.get ?? ((path, options) => delegate.get(path, options)),
    ...(listNames === undefined ? {} : { listNames }),
  };
}

export interface RecordingAssetStore extends AssetStore {
  readonly requested: string[];
  readonly sources: AssetSource[];
}

export function recordingAssetStore(answer: (path: string) => AssetPutResult): RecordingAssetStore {
  const requested: string[] = [];
  const sources: AssetSource[] = [];
  return {
    requested,
    sources,
    async put(path, source) {
      requested.push(path);
      sources.push(source);
      return answer(path);
    },
    async head() {
      return null;
    },
    async delete() {
      return { ok: true };
    },
    async get() {
      return { ok: false, reason: 'not-found' };
    },
  };
}
