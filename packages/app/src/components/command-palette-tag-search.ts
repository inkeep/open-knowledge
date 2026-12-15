import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import type { TagsDocEntry as TaggedDocument } from '@inkeep/openknowledge-core/schemas/api';
import { brainSearchBasename } from '@inkeep/openknowledge-core/search/brain-search';
import type { BrainSearchEntry } from '@/components/command-palette-search';
import { treeFilePathToDocName } from '@/components/file-tree-adapter';
import { listTaggedDocuments } from '@/lib/link-graph-client';
import {
  fetchTags,
  rankTagsByQuery,
  type TagSummaryEntry,
} from '../editor/extensions/tag-suggestion.ts';
import { pickedValueFilter, TAG_QUERY_PREFIX } from './command-palette-filters.ts';

export { TAG_QUERY_PREFIX };

type TagPaletteMode =
  | { kind: 'normal'; query: string }
  | { kind: 'tag-list'; query: string }
  | { kind: 'tag-docs'; tagName: string; filter: string };

export function parseTagPaletteQuery(
  query: string,
  knownTagNames: ReadonlySet<string>,
  pickedTag: string | null = null,
): TagPaletteMode {
  if (!query.toLowerCase().startsWith(TAG_QUERY_PREFIX)) {
    return { kind: 'normal', query };
  }
  const rest = query.slice(TAG_QUERY_PREFIX.length);
  const pickedFilter = pickedValueFilter(rest, pickedTag);
  if (pickedTag !== null && pickedFilter !== null) {
    return { kind: 'tag-docs', tagName: pickedTag, filter: pickedFilter.trim() };
  }
  const suffix = rest.replace(/^\s+/, '').trim();
  if (suffix && knownTagNames.has(suffix)) {
    return { kind: 'tag-docs', tagName: suffix, filter: '' };
  }
  return { kind: 'tag-list', query: suffix };
}

export function filterTagDocs(docs: readonly TagDocEntry[], filter: string): TagDocEntry[] {
  const needle = filter.trim().toLowerCase();
  if (needle === '') return [...docs];
  return docs.filter(
    (doc) => doc.title.toLowerCase().includes(needle) || doc.docName.toLowerCase().includes(needle),
  );
}

export function filterTagList(tags: readonly TagSummaryEntry[], query: string): TagSummaryEntry[] {
  return rankTagsByQuery(tags, query);
}

export interface TagDocEntry {
  docName: string;
  path: DocumentPath;
  title: string;
  matchingTags: string[];
}

export function tagDocEntryOf(row: TaggedDocument): TagDocEntry {
  return {
    docName: treeFilePathToDocName(row.path),
    path: DocumentPathSchema.parse(row.path),
    title: row.title,
    matchingTags: row.matchingTags,
  };
}

export function tagPageEntryOf(row: TaggedDocument): BrainSearchEntry {
  const docName = treeFilePathToDocName(row.path);
  return {
    kind: 'file',
    path: docName,
    documentPath: DocumentPathSchema.parse(row.path),
    name: brainSearchBasename(docName),
    bodyIndexed: true,
    ...(row.title === '' ? {} : { title: row.title }),
  };
}

export const fetchTagsList = fetchTags;

export async function fetchDocsForTag(name: string): Promise<TagDocEntry[]> {
  const { items } = await listTaggedDocuments(name);
  return items.map(tagDocEntryOf);
}
