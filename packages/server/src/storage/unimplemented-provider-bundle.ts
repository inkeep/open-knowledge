import { isSystemDoc } from '../cc1-broadcast.ts';
import { notImplemented } from './not-implemented-error.ts';
import type { StorageProviders } from './providers.ts';

export function makeUnimplementedProviderBundle(): StorageProviders {
  return {
    docRegistry: {
      capabilities: { symlinkInodeAliasing: false },
      resolvePath: () => notImplemented('docRegistry', 'resolvePath'),
      pathForId: () => notImplemented('docRegistry', 'pathForId'),
      nameForId: () => notImplemented('docRegistry', 'nameForId'),
      idForName: () => notImplemented('docRegistry', 'idForName'),
      list: () => notImplemented('docRegistry', 'list'),
      enumerate: () => notImplemented('docRegistry', 'enumerate'),
      admittedNames: () => notImplemented('docRegistry', 'admittedNames'),
      folderGraph: () => notImplemented('docRegistry', 'folderGraph'),
      recordedTimes: () => notImplemented('docRegistry', 'recordedTimes'),
    },
    collaborationPersistence: {
      extension: {
        onLoadDocument: ({ documentName }) =>
          isSystemDoc(documentName)
            ? Promise.resolve()
            : notImplemented('collaborationPersistence', 'onLoadDocument'),
        beforeSync: ({ documentName }) =>
          isSystemDoc(documentName)
            ? Promise.resolve()
            : notImplemented('collaborationPersistence', 'beforeSync'),
      },
      seedStrategy: 'store-binary-is-identity',
      readStoredHead: () => notImplemented('collaborationPersistence', 'readStoredHead'),
      readStoredHeads: () => notImplemented('collaborationPersistence', 'readStoredHeads'),
      captureAgentWrite: () => notImplemented('collaborationPersistence', 'captureAgentWrite'),
      captureUndoWrite: () => notImplemented('collaborationPersistence', 'captureUndoWrite'),
      drain: () => Promise.resolve(true),
    },
    historyStore: {
      capability: 'checkpoint-history',
      listHistory: () => notImplemented('historyStore', 'listHistory'),
      readVersionContent: () => notImplemented('historyStore', 'readVersionContent'),
    },
    assetStore: {
      put: () => notImplemented('assetStore', 'put'),
      head: () => notImplemented('assetStore', 'head'),
      delete: () => notImplemented('assetStore', 'delete'),
      get: () => notImplemented('assetStore', 'get'),
    },
    changeSignal: {
      getGeneration: () => notImplemented('changeSignal', 'getGeneration'),
      getContentGeneration: () => notImplemented('changeSignal', 'getContentGeneration'),
      getIndex: () => notImplemented('changeSignal', 'getIndex'),
      subscribe: () => notImplemented('changeSignal', 'subscribe'),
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
