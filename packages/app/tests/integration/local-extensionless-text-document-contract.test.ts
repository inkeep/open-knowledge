import { describe, expect, test } from 'vitest';
import { fileEntryToTreePath } from '../../src/components/file-tree-adapter';
import { isDocumentEntry, toFileEntries } from '../../src/components/file-tree-utils';
import { readBrainListing } from '../brain-listing.test-helper.ts';
import {
  characterizeLocalHost,
  withHarnessLocalHost,
} from './local-kind-characterization.test-helper';
import { cliFetch, createTestClient } from './test-harness';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const TEXT_FILES = new Map([
  ['Makefile', 'build:\n\techo [[notes]]\n'],
  ['Dockerfile', 'FROM node:24\nRUN echo # not a heading\n'],
  ['LICENSE', 'MIT License\n\n# Copyright fixture\n'],
  ['.gitignore', 'node_modules/\n*.log\n'],
  ['docker/Dockerfile', 'FROM scratch\n'],
]);

const TEXT_FOLDER = new Map<string, Uint8Array>([
  ['notes.md', utf8('# Notes\n')],
  ['.env', utf8('FIXTURE_SETTING=placeholder\n')],
  ...[...TEXT_FILES].map(([path, text]) => [path, utf8(text)] as const),
]);

const PAGES = new Map([
  ['README.md', '# Readme page\n\nSome **bold** text.\n'],
  ['LICENSE.md', '# License page\n'],
  ['Makefile.md', '# Makefile notes\n'],
]);

const PAGE_FOLDER = new Map<string, Uint8Array>(
  [...PAGES].map(([path, text]) => [path, utf8(text)] as const),
);

describe('extensionless text files on the local host', () => {
  test('Makefile, Dockerfile, LICENSE and .gitignore import as unbridged text documents that open in the text editor', async () => {
    const rows = await characterizeLocalHost(TEXT_FOLDER);
    for (const path of TEXT_FILES.keys()) {
      expect(rows.find((row) => row.path === path)).toMatchObject({
        route: 'document',
        docName: path,
        suffix: '',
        markdownBridged: false,
        opensAs: { kind: 'document', docName: path, editor: 'text' },
      });
    }
    expect(rows.find((row) => row.path === '.env')).toMatchObject({
      route: 'unlisted',
      docName: null,
    });
  });

  test('README.md, LICENSE.md and Makefile.md stay bridged pages listed under their file names', async () => {
    const rows = await characterizeLocalHost(PAGE_FOLDER);
    for (const path of PAGES.keys()) {
      const docName = path.slice(0, -'.md'.length);
      expect(rows.find((row) => row.path === path)).toMatchObject({
        route: 'document',
        docName,
        suffix: '.md',
        markdownBridged: true,
        opensAs: { kind: 'document', docName, editor: 'markdown' },
      });
    }
    await withHarnessLocalHost(PAGE_FOLDER, async (probe) => {
      const treePaths = probe.entries.filter(isDocumentEntry).map(fileEntryToTreePath).sort();
      expect(treePaths).toEqual([...PAGES.keys()].sort());
    });
  });

  test('a LICENSE page opened before it exists keeps the Markdown bridge', async () => {
    await withHarnessLocalHost(PAGE_FOLDER, async (probe) => {
      const client = await createTestClient(probe.port, 'drafts/LICENSE', {
        createOnStoreBacked: false,
      });
      try {
        client.ytext.insert(0, '# Draft license\n');
        await expect
          .poll(() => client.fragment.length, { timeout: 10_000, interval: 50 })
          .toBeGreaterThan(0);
      } finally {
        await client.cleanup();
      }
    });
  });

  test('a page created as docs/README.md is a bridged page with the .md suffix', async () => {
    await withHarnessLocalHost(PAGE_FOLDER, async (probe) => {
      const response = await cliFetch(`http://127.0.0.1:${probe.port}/api/create-page`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'docs/README.md' }),
      });
      expect(response.status, await response.text()).toBeLessThan(300);
      const registry = probe.server.localBrain.storage.docRegistry;
      const id = registry.idForName('docs/README');
      expect(id === undefined ? undefined : registry.pathForId(id)).toBe('docs/README.md');
      const connection =
        await probe.server.serverInstance.hocuspocus.openDirectConnection('docs/README');
      try {
        const document = connection.document;
        if (document === null) throw new Error('docs/README did not load');
        document.transact(() => document.getText('source').insert(0, '# Docs readme\n'));
        await expect
          .poll(() => document.getXmlFragment('default').length, { timeout: 10_000, interval: 50 })
          .toBeGreaterThan(0);
      } finally {
        await connection.disconnect();
      }
      const listing = await readBrainListing(probe.port, { recursive: true });
      const created = toFileEntries(listing.items).find(
        (entry) => isDocumentEntry(entry) && entry.docName === 'docs/README',
      );
      expect(created === undefined ? undefined : fileEntryToTreePath(created)).toBe(
        'docs/README.md',
      );
    });
  });
});
