import { sortableList } from './list-sort.ts';

export const BRAIN_LIST_SORT = sortableList({
  fields: {
    createdAt: { means: 'creation time.', backedBy: ['createdAt'] },
    lastOpenedAt: {
      means: 'your last open; never-opened last either way.',
      backedBy: ['lastOpenedAt'],
    },
    size: {
      means: '`usage.documentStorage.used` plus `usage.assetStorage.used`.',
      backedBy: ['usage.documentStorage.used', 'usage.assetStorage.used'],
    },
    documentStorage: {
      means: '`usage.documentStorage.used`.',
      backedBy: ['usage.documentStorage.used'],
    },
    assetStorage: {
      means: '`usage.assetStorage.used`.',
      backedBy: ['usage.assetStorage.used'],
    },
  },
  defaultField: 'createdAt',
  defaultOrder: 'desc',
  tieBreak: 'id',
  ties: 'Byte sorts work without `includeUsage`; uncounted is `0`. Ties by `id`.',
});

export const BRAIN_SORT_FIELDS = BRAIN_LIST_SORT.fields;

export type BrainSortField = (typeof BRAIN_SORT_FIELDS)[number];
