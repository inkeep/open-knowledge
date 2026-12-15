import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { SYSTEM_DOC_NAME } from '../cc1-broadcast.ts';
import { parseDocId } from './doc-id.ts';
import { NotImplementedError } from './not-implemented-error.ts';
import { makeUnimplementedProviderBundle } from './unimplemented-provider-bundle.ts';

function expectNotImplemented(fn: () => unknown, provider: string, method: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(NotImplementedError);
  const err = caught as NotImplementedError;
  expect(err.provider).toBe(provider);
  expect(err.method).toBe(method);
  expect(err.message).toContain(provider);
  expect(err.message).toContain(method);
}

describe('makeUnimplementedProviderBundle()', () => {
  test('declares the cloud grains: checkpoint history, store-binary identity, no inode aliasing', () => {
    const bundle = makeUnimplementedProviderBundle();
    expect(bundle.historyStore.capability).toBe('checkpoint-history');
    expect(bundle.collaborationPersistence.seedStrategy).toBe('store-binary-is-identity');
    expect(bundle.docRegistry.capabilities.symlinkInodeAliasing).toBe(false);
  });

  test('every registry method throws NotImplementedError naming the provider and method', () => {
    const r = makeUnimplementedProviderBundle().docRegistry;
    const id = parseDocId('x');
    expectNotImplemented(() => r.resolvePath('x'), 'docRegistry', 'resolvePath');
    expectNotImplemented(() => r.pathForId(id), 'docRegistry', 'pathForId');
    expectNotImplemented(() => r.pathForId(id), 'docRegistry', 'pathForId');
    expectNotImplemented(() => r.idForPath(storedDocumentPath('x.md')), 'docRegistry', 'idForPath');
    expectNotImplemented(() => r.list(), 'docRegistry', 'list');
    expectNotImplemented(() => r.enumerate(), 'docRegistry', 'enumerate');
    expectNotImplemented(() => r.folderGraph(), 'docRegistry', 'folderGraph');
  });

  test('the asset stream and change-signal reads throw NotImplementedError', () => {
    const bundle = makeUnimplementedProviderBundle();
    expectNotImplemented(() => bundle.assetStore.put('a.png', {} as never), 'assetStore', 'put');
    expectNotImplemented(() => bundle.assetStore.head('a.png'), 'assetStore', 'head');
    expectNotImplemented(() => bundle.assetStore.delete('a.png'), 'assetStore', 'delete');
    expectNotImplemented(() => bundle.assetStore.get('a.png'), 'assetStore', 'get');
    expect(bundle.assetStore.findDuplicate).toBeUndefined();
    expectNotImplemented(
      () => bundle.changeSignal.getGeneration(),
      'changeSignal',
      'getGeneration',
    );
    expectNotImplemented(
      () => bundle.changeSignal.getContentGeneration(),
      'changeSignal',
      'getContentGeneration',
    );
    expectNotImplemented(() => bundle.changeSignal.getIndex(), 'changeSignal', 'getIndex');
    expectNotImplemented(
      () => bundle.changeSignal.subscribe(() => {}),
      'changeSignal',
      'subscribe',
    );
  });

  test('every history operation throws NotImplementedError naming the provider and method', () => {
    const h = makeUnimplementedProviderBundle().historyStore;
    expectNotImplemented(
      () => h.listHistory({ doc: storedDocumentPath('notes/x.md'), limit: 50, offset: 0 }),
      'historyStore',
      'listHistory',
    );
    expectNotImplemented(
      () => h.readVersionContent({ doc: storedDocumentPath('notes/x.md'), version: 'v1' }),
      'historyStore',
      'readVersionContent',
    );
    expect(h).not.toHaveProperty('safetyCheckpoint');
  });

  test('the persistence extension exists at construction and its hooks throw on a real doc', () => {
    const { extension } = makeUnimplementedProviderBundle().collaborationPersistence;
    expect(typeof extension.onLoadDocument).toBe('function');
    expect(typeof extension.beforeSync).toBe('function');
    expect(extension.onStoreDocument).toBeUndefined();

    expectNotImplemented(
      () => extension.onLoadDocument?.({ documentName: 'notes/real' } as never),
      'collaborationPersistence',
      'onLoadDocument',
    );
    expectNotImplemented(
      () => extension.beforeSync?.({ documentName: 'notes/real' } as never),
      'collaborationPersistence',
      'beforeSync',
    );
  });

  test('the documentName-keyed hooks pass the synthetic system doc through benign', async () => {
    const { extension } = makeUnimplementedProviderBundle().collaborationPersistence;
    await expect(
      extension.onLoadDocument?.({ documentName: SYSTEM_DOC_NAME } as never),
    ).resolves.toBeUndefined();
    await expect(
      extension.beforeSync?.({ documentName: SYSTEM_DOC_NAME } as never),
    ).resolves.toBeUndefined();
  });

  test('the teardown surfaces are benign no-ops so the server can tear down', async () => {
    const persistence = makeUnimplementedProviderBundle().collaborationPersistence;
    await expect(persistence.drain?.(1000)).resolves.toBe(true);
    expect(persistence.extension.beforeUnloadDocument).toBeUndefined();
  });

  test('the direct-connection capture methods throw NotImplementedError, named', () => {
    const { captureAgentWrite, captureUndoWrite } =
      makeUnimplementedProviderBundle().collaborationPersistence;
    expectNotImplemented(
      () => captureAgentWrite?.({} as never),
      'collaborationPersistence',
      'captureAgentWrite',
    );
    expectNotImplemented(
      () => captureUndoWrite?.({} as never),
      'collaborationPersistence',
      'captureUndoWrite',
    );
  });
});
