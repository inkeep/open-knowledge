import { expect, test } from 'vitest';
import { createBrainAssetInventory } from './brain-asset-inventory.ts';
import type { FolderAssetNode, FolderNode } from './storage/providers.ts';

function stored(path: string, byteLength = 1): FolderAssetNode {
  return {
    path,
    ext: path.slice(path.lastIndexOf('.')),
    byteLength,
    updatedAt: 0,
    contentModifiedAt: 0,
  };
}

function registry(assets: FolderAssetNode[]) {
  const listeners = new Set<() => void>();
  let reads = 0;
  return {
    assets,
    get reads() {
      return reads;
    },
    folderGraph: (): FolderNode[] => {
      reads += 1;
      return [
        { path: '', childFolders: ['media', 'notes'], docs: [], assets: [] },
        { path: 'media', childFolders: [], docs: [], assets },
      ];
    },
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    change() {
      for (const listener of listeners) listener();
    },
  };
}

test('wiki embeds resolve by basename or by path, and sizes follow', () => {
  const store = registry([stored('media/pic.png', 42), stored('media/deep/pic.png', 7)]);
  const inventory = createBrainAssetInventory(store);

  expect(inventory.resolveEmbed('pic.png', 'notes/page')).toBe('media/pic.png');
  expect(inventory.resolveEmbed('media/deep/pic.png', 'notes/page')).toBe('media/deep/pic.png');
  expect(inventory.resolveEmbed('absent.png', 'notes/page')).toBeNull();
  expect(inventory.resolveSize('pic.png', 'notes/page')).toBe(42);
  expect(inventory.resolveSize('./media/deep/pic.png', 'notes/page')).toBe(7);
  expect(inventory.folderPaths()).toEqual(['media']);
});

test('an upload still in flight is not a target', () => {
  const store = registry([{ ...stored('media/held.png'), state: 'uploading' }]);
  const inventory = createBrainAssetInventory(store);
  expect(inventory.resolveEmbed('held.png', 'page')).toBeNull();
  expect(inventory.resolveSize('held.png', 'page')).toBeNull();
  expect(inventory.fileTargets().resolve('media/held.png')).toBeUndefined();
});

test('the inventory is rebuilt after a catalog change and reused until then', () => {
  const store = registry([]);
  const inventory = createBrainAssetInventory(store);
  expect(inventory.resolveEmbed('pic.png', 'page')).toBeNull();
  inventory.resolveEmbed('pic.png', 'page');
  expect(store.reads).toBe(1);

  store.assets.push(stored('media/pic.png'));
  store.change();
  expect(inventory.resolveEmbed('pic.png', 'page')).toBe('media/pic.png');
  expect(store.reads).toBe(2);
});

test('after close the inventory serves the catalog as of close and never rebuilds', () => {
  const store = registry([stored('media/pic.png')]);
  const inventory = createBrainAssetInventory(store);
  expect(inventory.resolveEmbed('pic.png', 'page')).toBe('media/pic.png');
  inventory.close();
  store.assets.push(stored('media/late.png'));
  store.change();
  expect(inventory.resolveEmbed('late.png', 'page')).toBeNull();
  expect(inventory.resolveEmbed('pic.png', 'page')).toBe('media/pic.png');
  expect(store.reads).toBe(1);
});
