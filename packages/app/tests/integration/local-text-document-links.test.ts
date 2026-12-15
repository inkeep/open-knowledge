import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import {
  type LocalHostProbe,
  readLoadedDocument,
  withHarnessLocalHost,
} from './local-kind-characterization.test-helper';
import { cliFetch, fetchBacklinks, pollUntil } from './test-harness';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const BacklinksSchema = z.object({ items: z.array(z.object({ path: z.string() })) });
const RenameResponseSchema = z.object({
  renamed: z.array(z.object({ fromPath: z.string(), toPath: z.string() })),
});

async function readBody<T>(response: Promise<Response>, schema: z.ZodType<T>): Promise<T> {
  const answered = await response;
  const body = await answered.text();
  if (!answered.ok) throw new Error(`${answered.url} answered ${answered.status}: ${body}`);
  return schema.parse(JSON.parse(body));
}

async function backlinkSources(probe: LocalHostProbe, path: string): Promise<string[]> {
  const { items } = await readBody(fetchBacklinks(probe.port, path), BacklinksSchema);
  return items.map((link) => link.path).sort();
}

async function appendLive(probe: LocalHostProbe, docName: string, text: string): Promise<void> {
  const connection = await probe.server.serverInstance.hocuspocus.openDirectConnection(docName);
  try {
    await connection.transact((document) => {
      const source = document.getText('source');
      source.insert(source.length, text);
    });
  } finally {
    await connection.disconnect();
  }
}

async function renamePage(probe: LocalHostProbe, fromPath: string, toPath: string) {
  return readBody(
    cliFetch(`http://127.0.0.1:${probe.port}/api/rename-path`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'file', fromPath, toPath }),
    }),
    RenameResponseSchema,
  );
}

const LINK_FORMS = ' [x](notes.md) [[notes]] #shared-tag\n';

const LINKING_TEXT_DOCUMENTS = new Map([
  ['notes.md', utf8('# Notes\n\nPlain notes.\n')],
  ['journal.md', utf8('# Journal\n\nNothing linked yet.\n')],
  ['config.yaml', utf8(`# links:${LINK_FORMS}name: fixture\n`)],
  ['src/app.ts', utf8(`//${LINK_FORMS}export const answer = 42;\n`)],
]);

const CONVERTED_TEXT_DOCUMENT = new Map([
  ['other.md', utf8('# Other\n\nThe page ideas links to.\n')],
  ['ideas.txt', utf8('See [x](other.md) for more.\n')],
]);

const MOVED_CODE = '// see [c](config.yaml)\nexport {};\n';

const LINKED_CODE_FILES = new Map([
  [
    'page.md',
    utf8(
      '# Page\n\n[c](config.yaml)\n\n[[config.yaml]]\n\n![[data.json]]\n\n<File src="report.csv" />\n',
    ),
  ],
  ['config.yaml', utf8('mode: on\n')],
  ['data.json', utf8('{"rows": 1}\n')],
  ['report.csv', utf8('a,b\n1,2\n')],
  ['app.ts', utf8(MOVED_CODE)],
]);

describe('text documents in the local link index', () => {
  test('renaming a page leaves a text document that names it in link form byte-identical', async () => {
    await withHarnessLocalHost(LINKING_TEXT_DOCUMENTS, async (probe) => {
      await appendLive(probe, 'config.yaml', `#${LINK_FORMS}`);
      await appendLive(probe, 'journal.md', `\nNow linked:${LINK_FORMS}`);
      await pollUntil(
        async () => (await backlinkSources(probe, 'notes.md')).includes('journal.md'),
        15_000,
        50,
        'the live edit of journal to reach the link index',
      );
      const textBefore = (await readLoadedDocument(probe, 'config.yaml')).source;
      const folder = probe.server.localBrain.project.folder;
      await pollUntil(
        async () => (await readFile(join(folder, 'config.yaml'), 'utf8')) === textBefore,
        15_000,
        50,
        'the live edit of config.yaml to reach disk',
      );
      const diskBefore = await readFile(join(folder, 'config.yaml'));

      const { renamed } = await renamePage(probe, 'notes.md', 'renamed.md');

      expect(renamed).toEqual([{ fromPath: 'notes.md', toPath: 'renamed.md' }]);
      expect((await readLoadedDocument(probe, 'journal.md')).source).toContain('[x](renamed.md)');
      expect((await readLoadedDocument(probe, 'config.yaml')).source).toBe(textBefore);
      expect(await readFile(join(folder, 'config.yaml'))).toEqual(diskBefore);
    });
  }, 60_000);

  test('renaming code files rewrites each link a page holds to them once, in file form', async () => {
    await withHarnessLocalHost(LINKED_CODE_FILES, async (probe) => {
      await pollUntil(
        async () => (await backlinkSources(probe, 'config.yaml')).includes('page.md'),
        15_000,
        50,
        'the page to reach the link index',
      );

      await renamePage(probe, 'config.yaml', 'settings.yaml');
      await renamePage(probe, 'data.json', 'rows.json');
      await renamePage(probe, 'report.csv', 'summary.csv');

      expect((await readLoadedDocument(probe, 'page.md')).source).toBe(
        '# Page\n\n[c](settings.yaml)\n\n[[settings.yaml]]\n\n![[rows.json]]\n\n<File src="summary.csv" />\n',
      );
      expect((await readLoadedDocument(probe, 'app.ts')).source).toBe(MOVED_CODE);
      const folder = probe.server.localBrain.project.folder;
      expect(await readFile(join(folder, 'app.ts'), 'utf8')).toBe(MOVED_CODE);
    });
  }, 60_000);

  test('a text document renamed to a page has its links rewritten when the page it links to is renamed', async () => {
    await withHarnessLocalHost(CONVERTED_TEXT_DOCUMENT, async (probe) => {
      const persistence = probe.server.localBrain.storage.collaborationPersistence;
      await pollUntil(
        async () =>
          (await persistence.readMirroredHead?.(storedDocumentPath('ideas.txt')))?.ok === true,
        15_000,
        50,
        'the head mirror of ideas.txt to be written',
      );

      expect((await renamePage(probe, 'ideas.txt', 'ideas.md')).renamed).toEqual([
        { fromPath: 'ideas.txt', toPath: 'ideas.md' },
      ]);
      expect(probe.server.serverInstance.hocuspocus.documents.has('ideas.md')).toBe(false);

      const { renamed } = await renamePage(probe, 'other.md', 'renamed.md');

      expect(renamed).toEqual([{ fromPath: 'other.md', toPath: 'renamed.md' }]);
      expect((await readLoadedDocument(probe, 'ideas.md')).source).toBe(
        'See [x](renamed.md) for more.\n',
      );
    });
  }, 60_000);
});
