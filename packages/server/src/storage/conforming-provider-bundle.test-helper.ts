import type { StorageProviders } from './providers.ts';

function inert(method: string): never {
  throw new Error(`conforming provider bundle is inert: ${method} must not be invoked`);
}

export function makeConformingProviderBundle(): StorageProviders {
  return {
    docRegistry: {
      capabilities: { symlinkInodeAliasing: false },
      resolvePath: () => inert('docRegistry.resolvePath'),
      pathForId: () => inert('docRegistry.pathForId'),
      nameForId: () => inert('docRegistry.nameForId'),
      idForName: () => inert('docRegistry.idForName'),
      list: () => inert('docRegistry.list'),
      enumerate: () => inert('docRegistry.enumerate'),
      admittedNames: () => inert('docRegistry.admittedNames'),
      folderGraph: () => inert('docRegistry.folderGraph'),
      recordedTimes: () => inert('docRegistry.recordedTimes'),
    },
    collaborationPersistence: {
      extension: {
        onLoadDocument: () => Promise.resolve(),
        onStoreDocument: () => Promise.resolve(),
      },
      seedStrategy: 'store-binary-is-identity',
      readStoredHead: () => inert('collaborationPersistence.readStoredHead'),
      readStoredHeads: () => inert('collaborationPersistence.readStoredHeads'),
    },
    historyStore: {
      capability: 'checkpoint-history',
      listHistory: () => inert('historyStore.listHistory'),
      readVersionContent: () => inert('historyStore.readVersionContent'),
    },
    assetStore: {
      put: () => inert('assetStore.put'),
      head: () => inert('assetStore.head'),
      delete: () => inert('assetStore.delete'),
      get: () => inert('assetStore.get'),
    },
    changeSignal: {
      getGeneration: () => 0,
      getContentGeneration: () => 0,
      getIndex: () => new Map(),
      subscribe: () => () => {},
    },
    lease: {
      acquire: () =>
        Promise.resolve({
          markDraining: () => Promise.resolve(),
          release: () => Promise.resolve(),
        }),
    },
  };
}
