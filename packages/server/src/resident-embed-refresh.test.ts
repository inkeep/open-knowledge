import { setImmediate as nextTick } from 'node:timers/promises';
import type { JSONContent } from '@tiptap/core';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { createBrainAssetInventory } from './brain-asset-inventory.ts';
import { deriveFragmentFromYtext } from './bridge-intake.ts';
import { mdManager, schema } from './md-manager.ts';
import { createResidentEmbedRefresh } from './resident-embed-refresh.ts';
import { OBSERVER_SYNC_ORIGIN } from './server-observers.ts';

const failingComparison = vi.hoisted(() => new Set<string>());
vi.mock('./server-observer-extension.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./server-observer-extension.ts')>();
  return {
    ...actual,
    fragmentMatchesSource: (...args: Parameters<typeof actual.fragmentMatchesSource>) => {
      if (failingComparison.has(args[1])) throw new Error('comparison failed');
      return actual.fragmentMatchesSource(...args);
    },
  };
});

import { createDocExtensions } from './doc-extensions.ts';
import type { FolderAssetNode, FolderNode } from './storage/providers.ts';

const docExtensions = createDocExtensions();

function stored(path: string): FolderAssetNode {
  return {
    path,
    ext: path.slice(path.lastIndexOf('.')),
    byteLength: 1,
    updatedAt: 0,
    contentModifiedAt: 0,
  };
}

function registry(paths: string[]) {
  const listeners = new Set<() => void>();
  const state = { paths };
  return {
    state,
    folderGraph: (): FolderNode[] => [
      { path: '', childFolders: [], docs: [], assets: state.paths.map(stored) },
    ],
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    change(next: string[]) {
      state.paths = next;
      for (const listener of listeners) listener();
    },
  };
}

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length > 0) closers.pop()?.();
  failingComparison.clear();
});

function setup(paths: string[]) {
  const store = registry(paths);
  const inventory = createBrainAssetInventory(store);
  const documents = new Map<string, Y.Doc>();
  const open = (name: string, markdown: string): Y.Doc => {
    const doc = new Y.Doc();
    doc.getText('source').insert(0, markdown);
    doc.transact(() => {
      deriveFragmentFromYtext(doc, { ...inventory, sourcePath: name });
    });
    documents.set(name, doc);
    return doc;
  };
  const refresh = createResidentEmbedRefresh(docExtensions, {
    onChange: store.onChange,
    assetPaths: inventory.fileTargets,
    residentDocuments: () => documents,
    resolveEmbed: inventory.resolveEmbed,
    resolveSize: inventory.resolveSize,
  });
  closers.push(refresh.close, () => inventory.close());
  return { store, open, stop: refresh.close, refresh, documents };
}

function embedSrc(doc: Y.Doc): unknown {
  for (const node of doc
    .getXmlFragment('default')
    .createTreeWalker((item) => item instanceof Y.XmlElement && item.nodeName === 'jsxComponent'))
    return ((node as Y.XmlElement).getAttribute('props') as unknown as { src?: unknown }).src;
  throw new Error('no embed in the fragment');
}

test('a moved asset re-resolves the embed in a resident document', async () => {
  const { store, open } = setup(['photo.png']);
  const doc = open('page', '# Page\n\n![[photo.png]]\n');
  expect(embedSrc(doc)).toBe('/photo.png');

  store.change(['assets/photo.png']);
  await nextTick();

  expect(embedSrc(doc)).toBe('/assets/photo.png');
});

test('a deleted asset leaves the embed unresolved', async () => {
  const { store, open } = setup(['photo.png']);
  const doc = open('page', '![[photo.png]]\n');

  store.change([]);
  await nextTick();

  expect(embedSrc(doc)).toBe('photo.png');
});

test('an embed spelled with different case still follows its asset', async () => {
  const { store, open } = setup(['photo.png']);
  const doc = open('page', '![[Photo.PNG]]\n');
  expect(embedSrc(doc)).toBe('/photo.png');

  store.change(['assets/photo.png']);
  await nextTick();

  expect(embedSrc(doc)).toBe('/assets/photo.png');
});

test('documents that do not name a changed asset are left alone', async () => {
  const { store, open } = setup(['photo.png', 'logo.png']);
  const doc = open('page', '![[logo.png]]\n');
  let transactions = 0;
  doc.on('afterTransaction', () => {
    transactions += 1;
  });

  store.change(['logo.png']);
  await nextTick();

  expect(transactions).toBe(0);
});

test('closing stops further refreshes', async () => {
  const { store, open, stop } = setup(['photo.png']);
  const doc = open('page', '![[photo.png]]\n');
  stop();

  store.change(['assets/photo.png']);
  await nextTick();

  expect(embedSrc(doc)).toBe('/photo.png');
});

const STALE = 'Draft line';
const PENDING = 'Draft line, typed further.';

function renameText(node: JSONContent, from: string, to: string): boolean {
  if (node.text === from) {
    node.text = to;
    return true;
  }
  return (node.content ?? []).some((child) => renameText(child, from, to));
}

function typeInFragment(doc: Y.Doc): void {
  const json = yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema).toJSON();
  expect(renameText(json, STALE, PENDING)).toBe(true);
  doc.transact(() => {
    updateYFragment(doc, doc.getXmlFragment('default'), schema.nodeFromJSON(json), {
      mapping: new Map(),
      isOMark: new Map(),
    });
  }, 'wysiwyg-keystroke');
}

function drainToSource(doc: Y.Doc): void {
  const text = doc.getText('source');
  const at = text.toString().indexOf(STALE);
  doc.transact(() => {
    text.delete(at, STALE.length);
    text.insert(at, PENDING);
  }, OBSERVER_SYNC_ORIGIN);
}

const fragmentMarkdown = (doc: Y.Doc) =>
  mdManager.serialize(
    yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema).toJSON(),
  );

test('an un-drained fragment edit is kept, and the embed re-resolves once it settles', async () => {
  const { store, open } = setup(['photo.png']);
  const doc = open('page', `${STALE}\n\n![[photo.png]]\n`);
  typeInFragment(doc);

  store.change(['assets/photo.png']);
  await nextTick();

  expect(fragmentMarkdown(doc)).toContain(PENDING);
  expect(embedSrc(doc)).toBe('/photo.png');

  drainToSource(doc);
  await nextTick();

  expect(fragmentMarkdown(doc)).toContain(PENDING);
  expect(doc.getText('source').toString()).toContain(PENDING);
  expect(embedSrc(doc)).toBe('/assets/photo.png');
});

test('a refresh that waits through many unsettled settlements still lands once the edit converges', async () => {
  const { store, open, refresh } = setup(['photo.png']);
  const doc = open('page', `${STALE}\n\n![[photo.png]]\n\nTail\n`);
  typeInFragment(doc);
  store.change(['assets/photo.png']);
  await nextTick();
  expect(refresh.waitingDocuments()).toEqual(['page']);

  const text = doc.getText('source');
  for (let i = 0; i < 40; i += 1) {
    doc.transact(() => text.insert(text.length, ' '), OBSERVER_SYNC_ORIGIN);
    await nextTick();
  }
  expect(refresh.waitingDocuments()).toEqual(['page']);
  expect(embedSrc(doc)).toBe('/photo.png');

  drainToSource(doc);
  await nextTick();

  expect(refresh.waitingDocuments()).toEqual([]);
  expect(embedSrc(doc)).toBe('/assets/photo.png');
  expect(fragmentMarkdown(doc)).toContain(PENDING);
});

test('a move then a delete while a document waits re-renders against the final catalog', async () => {
  const { store, open } = setup(['photo.png']);
  const doc = open('page', `${STALE}\n\n![[photo.png]]\n`);
  typeInFragment(doc);
  store.change(['assets/photo.png']);
  await nextTick();
  store.change([]);
  await nextTick();

  drainToSource(doc);
  await nextTick();

  expect(embedSrc(doc)).toBe('photo.png');
  expect(fragmentMarkdown(doc)).toContain(PENDING);
});

test('unloading a waiting document removes it from the waiting set', async () => {
  const { store, open, refresh, documents } = setup(['photo.png']);
  const doc = open('page', `${STALE}\n\n![[photo.png]]\n`);
  typeInFragment(doc);
  store.change(['assets/photo.png']);
  await nextTick();
  expect(refresh.waitingDocuments()).toEqual(['page']);

  documents.delete('page');
  doc.destroy();
  await nextTick();

  expect(refresh.waitingDocuments()).toEqual([]);
});

test('catalog changes in one tick produce one re-render against the final catalog', async () => {
  const { store, open } = setup(['photo.png']);
  const doc = open('page', '![[photo.png]]\n');
  let writes = 0;
  doc.on('afterTransaction', () => {
    writes += 1;
  });

  store.change(['tmp/photo.png']);
  store.change(['assets/photo.png']);
  await nextTick();

  expect(writes).toBe(1);
  expect(embedSrc(doc)).toBe('/assets/photo.png');
});

test('closing cancels a refresh still waiting for a document to settle', async () => {
  const { store, open, stop } = setup(['photo.png']);
  const doc = open('page', `${STALE}\n\n![[photo.png]]\n`);
  typeInFragment(doc);
  store.change(['assets/photo.png']);
  await nextTick();

  stop();
  drainToSource(doc);
  await nextTick();

  expect(embedSrc(doc)).toBe('/photo.png');
});

test('closing drops a refresh already queued for the next tick', async () => {
  const { store, open, stop } = setup(['photo.png']);
  const doc = open('page', '![[photo.png]]\n');

  store.change(['assets/photo.png']);
  stop();
  await nextTick();

  expect(embedSrc(doc)).toBe('/photo.png');
});

test('a text-only document that names the asset is neither re-rendered nor left waiting', async () => {
  const { store, refresh, documents } = setup(['photo.png']);
  const doc = new Y.Doc();
  doc.getText('source').insert(0, 'graph TD\n  A["![[photo.png]]"]\n');
  documents.set('diagram.mmd', doc);
  let transactions = 0;
  doc.on('afterTransaction', () => {
    transactions += 1;
  });

  store.change(['assets/photo.png']);
  await nextTick();

  expect(refresh.waitingDocuments()).toEqual([]);
  expect(transactions).toBe(0);
});

test('a document whose comparison throws is skipped and the other documents still re-render', async () => {
  const { store, open, refresh } = setup(['photo.png']);
  const broken = open('broken', '![[photo.png]]\n');
  const healthy = open('healthy', '![[photo.png]]\n');
  failingComparison.add('broken');

  store.change(['assets/photo.png']);
  await nextTick();

  expect(embedSrc(broken)).toBe('/photo.png');
  expect(embedSrc(healthy)).toBe('/assets/photo.png');
  expect(refresh.waitingDocuments()).toEqual([]);
});

test('a waiting document whose later comparison throws is dropped and not re-rendered', async () => {
  const { store, open, refresh } = setup(['photo.png']);
  const doc = open('page', `${STALE}\n\n![[photo.png]]\n`);
  typeInFragment(doc);
  store.change(['assets/photo.png']);
  await nextTick();
  expect(refresh.waitingDocuments()).toEqual(['page']);

  failingComparison.add('page');
  drainToSource(doc);
  await nextTick();
  expect(refresh.waitingDocuments()).toEqual([]);

  failingComparison.clear();
  const text = doc.getText('source');
  doc.transact(() => text.insert(text.length, ' '), OBSERVER_SYNC_ORIGIN);
  await nextTick();

  expect(refresh.waitingDocuments()).toEqual([]);
  expect(embedSrc(doc)).toBe('/photo.png');
});

test('a catalog change never reads the source of system or text-only documents', async () => {
  const { store, open, documents } = setup(['photo.png']);
  for (const name of ['__system__', 'diagram.mmd']) {
    const doc = new Y.Doc();
    doc.getText('source').insert(0, '![[photo.png]]\n');
    doc.getText = () => {
      throw new Error(`read the source of ${name}`);
    };
    documents.set(name, doc);
  }
  const page = open('page', '![[photo.png]]\n');

  store.change(['assets/photo.png']);
  await nextTick();

  expect(embedSrc(page)).toBe('/assets/photo.png');
});
