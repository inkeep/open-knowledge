import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { documentPathOf, fetchBrainListing } from './files-listing.test-helper.ts';
import {
  bootFolderHostRig,
  documentIdOf,
  type FolderHostRig,
} from './folder-host-rig.test-helper.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

let rig: FolderHostRig;
let contentDir: string;

async function writeTo(route: string, markdown: string): Promise<number> {
  const res = await rawRequest(rig.port, `/v1/brains/local/documents/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ content: markdown, mode: 'replace' }),
  });
  return res.status;
}

async function writeDoc(path: string, markdown: string): Promise<number> {
  const response = await writeDocumentAt(
    `${rig.url}/v1/brains/local`,
    path,
    { content: markdown, mode: 'replace' },
    { create: false },
  );
  return response.status;
}

async function readDoc(path: string): Promise<string> {
  const res = await rawRequest(
    rig.port,
    `/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
  );
  return res.body;
}

beforeAll(async () => {
  rig = await bootFolderHostRig({
    'notes.md': '# original\n',
  });
  contentDir = rig.folder;
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

describe('one file is backed by one collaboration document', () => {
  test('a write by the document ID and a write found by its full path land in the same document', async () => {
    const id = await documentIdOf(rig.host, 'notes.md');
    expect(await writeTo(`${encodeURIComponent(id)}/content/write`, 'CONTENT-A')).toBe(200);
    expect(await readDoc('notes.md')).toContain('CONTENT-A');

    expect(await writeDoc('notes.md', 'CONTENT-B')).toBe(200);

    expect(await readDoc('notes.md')).toContain('CONTENT-B');
    expect(await readDoc('notes.md')).not.toContain('CONTENT-A');
  }, 30_000);

  test('both spellings resolve to the same document, and it reaches disk', async () => {
    await writeDoc('notes.md', 'CONVERGED');

    expect(await readDoc('notes.md')).toContain('CONVERGED');
    expect(await readDoc('notes.md')).toContain('"path":"notes.md"');

    await expect
      .poll(() => readFile(resolve(contentDir, 'notes.md'), 'utf-8'), { timeout: 15_000 })
      .toContain('CONVERGED');
  }, 30_000);

  test('no shadow file is created for the extension-qualified name', async () => {
    await writeDoc('notes.md', 'NO-SHADOW');
    await expect(readFile(resolve(contentDir, 'notes.md.md'), 'utf-8')).rejects.toThrow();
  }, 30_000);
});

describe('the file index is not polluted by an extension-qualified write', () => {
  test('a write addressed with the extension leaves one page row, not two', async () => {
    await writeDoc('notes.md', 'INDEX-CHECK');
    const { items } = await fetchBrainListing(rig.port);
    const rows = items.flatMap((entry) => {
      const documentPath = documentPathOf(entry);
      return documentPath === 'notes' || documentPath === 'notes.md' ? [documentPath] : [];
    });
    expect(rows).toContain('notes');
    expect(rows).not.toContain('notes.md');
  }, 30_000);
});
