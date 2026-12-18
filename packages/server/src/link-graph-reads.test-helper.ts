import type { LinkGraphReads } from './link-graph-reads.ts';
import { keysetRowsOf } from './link-list-keyset.ts';

function named<Item extends { readonly path: string }>(items: readonly Item[]) {
  return items.map((item) => ({ name: item.path, item }));
}

type DerivedReads =
  | 'backlinkPaths'
  | 'hasBacklinks'
  | 'backlinksPage'
  | 'orphansPage'
  | 'tagsPage'
  | 'taggedDocumentsPage';

export function pagedFromWholeLists(reads: Omit<LinkGraphReads, DerivedReads>): LinkGraphReads {
  return {
    ...reads,
    hasBacklinks: async (path) => (await reads.backlinks(path)).items.length > 0,
    backlinkPaths: async (path) => (await reads.backlinks(path)).items.map((entry) => entry.path),
    backlinksPage: async (documentPath, page) => {
      const whole = await reads.backlinks(documentPath);
      return { ...whole, items: keysetRowsOf(named(whole.items), (row) => row.name, page) };
    },
    orphansPage: async (mode, page) => {
      const whole = await reads.orphans(mode);
      return { ...whole, items: keysetRowsOf(named(whole.items), (row) => row.name, page) };
    },
    tagsPage: async (page) => {
      const whole = await reads.tags();
      return { ...whole, items: keysetRowsOf(whole.items, (entry) => entry.name, page) };
    },
    taggedDocumentsPage: async (name, page) => {
      const whole = await reads.taggedDocuments(name);
      return { ...whole, items: keysetRowsOf(named(whole.items), (row) => row.name, page) };
    },
  };
}
