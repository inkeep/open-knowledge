import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { readListedDocumentNames } from '../brain-listing.test-helper';
import {
  agentWriteMdRequest,
  createInspectableServer,
  createPageRequest,
  fetchDocumentContent,
  type InspectableServer,
} from './test-harness';

const TEST_TIMEOUT_MS = 60_000;
const CREATED_STATUS = 201;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function bootLocal(): Promise<InspectableServer> {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-dotted-local-')));
  cleanups.push(() => rmSync(contentDir, { recursive: true, force: true }));
  const server = await createInspectableServer({
    contentDir,
    keepContentDir: true,
  });
  cleanups.push(() => server.shutdown());
  return server;
}

async function createPage(port: number, path: string): Promise<{ status: number; body: unknown }> {
  const res = await createPageRequest(port, { path });
  return { status: res.status, body: await res.json() };
}

async function readDocument(
  port: number,
  path: string,
): Promise<{ status: number; content?: string }> {
  const res = await fetchDocumentContent(port, path);
  if (!res.ok) return { status: res.status };
  const body = (await res.json()) as { content: string };
  return { status: res.status, content: body.content };
}

function pageNames(port: number): Promise<string[]> {
  return readListedDocumentNames(port);
}

describe('exact dotted document names on a local brain', () => {
  test(
    'creating x.md.md beside x.md makes a separate document named x.md',
    async () => {
      const server = await bootLocal();
      expect(await createPage(server.port, 'notes/beta.md')).toMatchObject({
        status: CREATED_STATUS,
        body: { document: { path: 'notes/beta.md' } },
      });
      expect(await createPage(server.port, 'notes/beta.md.md')).toMatchObject({
        status: CREATED_STATUS,
        body: { document: { path: 'notes/beta.md.md' } },
      });
      for (const [docName, markdown] of [
        ['notes/beta', '# Plain\n'],
        ['notes/beta.md', '# Dotted\n'],
      ]) {
        const written = await agentWriteMdRequest(server.port, {
          docName,
          extension: '.md',
          markdown,
          position: 'replace',
        });
        expect(written.status, await written.clone().text()).toBe(200);
      }

      expect(await pageNames(server.port)).toEqual(
        expect.arrayContaining(['notes/beta', 'notes/beta.md']),
      );
      expect(await readDocument(server.port, 'notes/beta.md')).toEqual({
        status: 200,
        content: '# Plain\n',
      });
      expect(await readDocument(server.port, 'notes/beta.md.md')).toEqual({
        status: 200,
        content: '# Dotted\n',
      });
      expect(existsSync(join(server.contentDir, 'notes/beta.md.md'))).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a file written to disk is readable once the test rescan answers',
    async () => {
      const server = await bootLocal();
      mkdirSync(join(server.contentDir, 'sub'));
      writeFileSync(join(server.contentDir, 'sub/q.md.md'), '# Q\n\nDisk dotted.\n');
      writeFileSync(join(server.contentDir, 'sub/plain.md'), '# Plain\n\nDisk plain.\n');
      const rescan = await fetch(`http://127.0.0.1:${server.port}/api/test-rescan-files`, {
        method: 'POST',
      });
      expect(rescan.status).toBe(200);

      expect(await readDocument(server.port, 'sub/q.md.md')).toEqual({
        status: 200,
        content: '# Q\n\nDisk dotted.\n',
      });
      expect(await readDocument(server.port, 'sub/plain.md')).toEqual({
        status: 200,
        content: '# Plain\n\nDisk plain.\n',
      });
    },
    TEST_TIMEOUT_MS,
  );
});
