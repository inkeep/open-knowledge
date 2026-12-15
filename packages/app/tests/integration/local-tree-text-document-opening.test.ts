import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { fileEntryToTreePath } from '../../src/components/file-tree-adapter';
import {
  DIRECTORY_PAGE_SIZE,
  type DirectoryPageRequest,
} from '../../src/components/file-tree-listing-source';
import { createNamespaceListingSource } from '../../src/components/file-tree-listing-sources';
import {
  previewTabIdForTreePath,
  resolveFileTreeSelectionAction,
} from '../../src/components/file-tree-selection';
import type { FileEntry } from '../../src/components/file-tree-utils';
import { docTabId } from '../../src/editor/editor-tabs';
import { brainCapabilities } from '../../src/lib/brain-capabilities';
import { withHarnessLocalHost } from './local-kind-characterization.test-helper';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const BARE_NAME_TEXT_DOCUMENTS = [
  'Makefile',
  'bare/README',
  'bare/Makefile',
  'bare/LICENSE',
  'bare/Dockerfile',
  'bare/.gitignore',
] as const;

const FOLDER = new Map<string, Uint8Array>([
  ['index.md', utf8('# Index\n')],
  ['Makefile', utf8('all:\n\techo root\n')],
  ['bare/README', utf8('Plain readme text\n')],
  ['bare/Makefile', utf8('build:\n\techo building\n')],
  ['bare/LICENSE', utf8('MIT License\n')],
  ['bare/Dockerfile', utf8('FROM node:24\n')],
  ['bare/.gitignore', utf8('node_modules/\n')],
  ['bare/notes.txt', utf8('notes text\n')],
  ['bare/page.md', utf8('# Page\n\nbody\n')],
]);

const TREE_FOLDERS = ['', 'bare'] as const;

function directoryRequest(path: string, cursor: string | undefined): DirectoryPageRequest {
  return {
    path,
    sort: { order: 'default', lexicographic: 'default', reverse: false },
    limit: DIRECTORY_PAGE_SIZE,
    ...(cursor === undefined ? {} : { cursor }),
    showOk: false,
    signal: new AbortController().signal,
    messages: { fallbackErrorTitle: 'Could not load files' },
  };
}

async function sidebarTreeEntries(port: number): Promise<FileEntry[]> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: `http://127.0.0.1:${port}`,
    validation: 'full',
  });
  const source = createNamespaceListingSource(
    async () => client,
    () => 'local',
  );
  const entries: FileEntry[] = [];
  for (const folder of TREE_FOLDERS) {
    let cursor: string | undefined;
    do {
      const result = await source.listPage(directoryRequest(folder, cursor));
      if (result.kind !== 'page') {
        throw new Error(`the tree listing of '${folder}' answered ${result.kind}`);
      }
      entries.push(...result.page.entries);
      cursor = result.page.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
  return entries;
}

async function withLocalSidebarTree(
  inspect: (entries: readonly FileEntry[]) => void,
): Promise<void> {
  await withHarnessLocalHost(FOLDER, async ({ port }) => {
    expect(brainCapabilities().textDocuments).toBe('by-name');
    const entries = await sidebarTreeEntries(port);
    expect(entries.map(fileEntryToTreePath)).toEqual(
      expect.arrayContaining([...BARE_NAME_TEXT_DOCUMENTS, 'bare/notes.txt', 'bare/page.md']),
    );
    inspect(entries);
  });
}

describe('the local sidebar tree', () => {
  test('a click on a bare-name text document that no page claims opens that document', async () => {
    await withLocalSidebarTree((entries) => {
      const opened = Object.fromEntries(
        BARE_NAME_TEXT_DOCUMENTS.map((path) => [
          path,
          resolveFileTreeSelectionAction(path, entries),
        ]),
      );
      expect(opened).toEqual(
        Object.fromEntries(
          BARE_NAME_TEXT_DOCUMENTS.map((path) => [path, { kind: 'document', path }]),
        ),
      );
    });
  });

  test('the hover preview of a bare-name text document is its document tab', async () => {
    await withLocalSidebarTree((entries) => {
      const previews = Object.fromEntries(
        BARE_NAME_TEXT_DOCUMENTS.map((path) => [
          path,
          previewTabIdForTreePath(path, entries, new Set()),
        ]),
      );
      expect(previews).toEqual(
        Object.fromEntries(BARE_NAME_TEXT_DOCUMENTS.map((path) => [path, docTabId(path)])),
      );
    });
  });

  test('a click on a dotted text document or a page beside them opens that document', async () => {
    await withLocalSidebarTree((entries) => {
      expect(resolveFileTreeSelectionAction('bare/notes.txt', entries)).toEqual({
        kind: 'document',
        path: 'bare/notes.txt',
      });
      expect(resolveFileTreeSelectionAction('bare/page.md', entries)).toEqual({
        kind: 'document',
        path: 'bare/page.md',
      });
    });
  });
});
