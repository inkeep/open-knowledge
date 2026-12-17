import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import {
  type LocalHostProbe,
  withHarnessLocalHost,
} from './local-kind-characterization.test-helper';
import { fetchBacklinks, fetchForwardLinks, fetchTaggedDocuments, pollUntil } from './test-harness';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const BacklinksSchema = z.object({ items: z.array(z.object({ path: z.string() })) });
const ForwardLinksSchema = z.object({
  items: z.array(z.object({ kind: z.string(), target: z.string().optional() })),
});
const TaggedDocumentsSchema = z.object({ items: z.array(z.object({ path: z.string() })) });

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

async function forwardDocuments(probe: LocalHostProbe, path: string): Promise<string[]> {
  const { items } = await readBody(fetchForwardLinks(probe.port, path), ForwardLinksSchema);
  return items
    .filter((link) => link.kind === 'document' || link.kind === 'missing_document')
    .map((link) => `${link.kind === 'document' ? 'resolved' : 'missing'}:${link.target ?? ''}`)
    .sort();
}

async function taggedDocuments(probe: LocalHostProbe, tag: string): Promise<string[]> {
  const { items } = await readBody(fetchTaggedDocuments(probe.port, tag), TaggedDocumentsSchema);
  return items.map((document) => document.path).sort();
}

async function appendLive(
  probe: LocalHostProbe,
  documentPath: string,
  text: string,
): Promise<void> {
  const connection =
    await probe.server.serverInstance.hocuspocus.openDirectConnection(documentPath);
  try {
    await connection.transact((document) => {
      const source = document.getText('source');
      source.insert(source.length, text);
    });
  } finally {
    await connection.disconnect();
  }
}

const LINKED_TEXT_DOCUMENTS = new Map([
  ['guide.md', utf8('# Guide\n\nThe code lives in [[src/app.ts]].\n')],
  ['manual.md', utf8('# Manual\n\nSettings live in [the config](config.yaml).\n')],
  ['src/app.ts', utf8('export const answer = 42;\n')],
  ['config.yaml', utf8('name: fixture\n')],
]);

const LINK_FORMS = ' [x](notes.md) [[notes]] #shared-tag\n';

const LINKING_TEXT_DOCUMENTS = new Map([
  ['notes.md', utf8('# Notes\n\nPlain notes.\n')],
  ['journal.md', utf8('# Journal\n\nNothing linked yet.\n')],
  ['config.yaml', utf8(`# links:${LINK_FORMS}name: fixture\n`)],
  ['src/app.ts', utf8(`//${LINK_FORMS}export const answer = 42;\n`)],
]);

describe('text documents in the local link index', () => {
  test('a page links to a text document by wiki link or Markdown link and is listed as its backlink', async () => {
    await withHarnessLocalHost(LINKED_TEXT_DOCUMENTS, async (probe) => {
      expect(await backlinkSources(probe, 'src/app.ts')).toEqual(['guide.md']);
      expect(await backlinkSources(probe, 'config.yaml')).toEqual(['manual.md']);
      expect(await forwardDocuments(probe, 'guide.md')).toEqual(['resolved:src/app.ts']);
      expect(await forwardDocuments(probe, 'manual.md')).toEqual(['resolved:config.yaml']);
    });
  }, 60_000);

  test('a text document that appears on disk after the page that links to it gains the backlink', async () => {
    const pageFirst = new Map([...LINKED_TEXT_DOCUMENTS].filter(([path]) => path !== 'src/app.ts'));
    await withHarnessLocalHost(pageFirst, async (probe) => {
      expect((await fetchBacklinks(probe.port, 'src/app.ts')).status).toBe(404);
      const folder = probe.server.localBrain.project.folder;
      await mkdir(join(folder, 'src'), { recursive: true });
      await writeFile(join(folder, 'src/app.ts'), 'export const late = true;\n');
      await pollUntil(
        async () => {
          const response = await fetchBacklinks(probe.port, 'src/app.ts');
          if (!response.ok) return false;
          return BacklinksSchema.parse(await response.json()).items.length > 0;
        },
        15_000,
        50,
        'src/app.ts to become a link target',
      );
      expect(await backlinkSources(probe, 'src/app.ts')).toEqual(['guide.md']);
      expect(await forwardDocuments(probe, 'guide.md')).toEqual(['resolved:src/app.ts']);
    });
  }, 60_000);

  test('link and tag forms inside a text document create no link, backlink or tag, also after a live edit', async () => {
    await withHarnessLocalHost(LINKING_TEXT_DOCUMENTS, async (probe) => {
      await appendLive(probe, 'config.yaml', `#${LINK_FORMS}`);
      await appendLive(probe, 'src/app.ts', `//${LINK_FORMS}`);
      await appendLive(probe, 'journal.md', `\nNow linked:${LINK_FORMS}`);
      await pollUntil(
        async () => (await backlinkSources(probe, 'notes.md')).includes('journal.md'),
        15_000,
        50,
        'the live edit of journal to reach the link index',
      );

      expect(await backlinkSources(probe, 'notes.md')).toEqual(['journal.md']);
      expect(await taggedDocuments(probe, 'shared-tag')).toEqual(['journal.md']);
      expect(await forwardDocuments(probe, 'config.yaml')).toEqual([]);
      expect(await forwardDocuments(probe, 'src/app.ts')).toEqual([]);
    });
  }, 60_000);
});
