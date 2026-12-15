import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DocumentContentSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const prefix = `suffix-${randomUUID()}`;
const documents = {
  'x.md': '# Plain\n\nPLAIN\n',
  'x.md.md': '# Dotted\n\nDOTTED\n',
  'lone.md.md': '# Lone\n\nLONE\n',
  'deep.md.md.MDX': '# Deep\n\nDEEP\n',
  'pair.md': '# Shadowed\n\nSHADOWED\n',
  'pair.mdx': '# Winner\n\nWINNER\n',
};
let contentDir: string;
let rig: FolderHostRig;

beforeAll(async () => {
  rig = await bootFolderHostRig(
    Object.fromEntries(
      Object.entries(documents).map(([file, content]) => [`${prefix}/${file}`, content]),
    ),
  );
  contentDir = rig.folder;
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

const readCases = [
  ['x', 'x', documents['x.md']],
  ['x.md', 'x.md', documents['x.md.md']],
  ['x.md.md', 'x.md', documents['x.md.md']],
  ['lone.md', 'lone.md', documents['lone.md.md']],
  ['lone.md.md', 'lone.md', documents['lone.md.md']],
  ['deep.md.md', 'deep.md.md', documents['deep.md.md.MDX']],
  ['deep.md.md.MDX', 'deep.md.md', documents['deep.md.md.MDX']],
  ['pair', 'pair', documents['pair.mdx']],
  ['pair.mdx', 'pair', documents['pair.mdx']],
] as const;

const pathCases = [
  ['x.md', documents['x.md']],
  ['x.md.md', documents['x.md.md']],
  ['lone.md.md', documents['lone.md.md']],
  ['deep.md.md.MDX', documents['deep.md.md.MDX']],
  ['pair.mdx', documents['pair.mdx']],
] as const;

describe('dotted document identities over real serving boundaries', () => {
  test.each(pathCases)(
    'HTTP read of the full path %s answers that file and its bytes',
    async (path, content) => {
      const response = await fetch(
        `${rig.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${prefix}/${path}` })}`,
        { headers: { 'openknowledge-connection-type': 'cli' } },
      );
      expect(response.status).toBe(200);
      const body = DocumentContentSchema.parse(await response.json());
      expect(body.document.path).toBe(`${prefix}/${path.replace(/\.MDX$/, '.mdx')}`);
      expect(body.content).toBe(content);
    },
  );

  test.each(['x', 'lone.md', 'deep.md.md', 'pair.md'])(
    'HTTP read of %s, which names no file of its own, is not found',
    async (path) => {
      const response = await fetch(
        `${rig.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${prefix}/${path}` })}`,
        { headers: { 'openknowledge-connection-type': 'cli' } },
      );
      expect(response.status).toBe(404);
    },
  );

  test.each(readCases)(
    'direct connection for %s loads identity %s and its bytes',
    async (input, name, content) => {
      const connection = await rig.host.runtime.hocuspocus.openDirectConnection(
        `${prefix}/${input}`,
      );
      try {
        expect(connection.document?.name).toBe(`${prefix}/${name}`);
        expect(connection.document?.getText('source').toString()).toBe(content);
      } finally {
        await connection.disconnect();
      }
    },
  );

  test('an agent write to the dotted identity persists only its own physical file', async () => {
    const replacement = '# Dotted updated\n\nUPDATED DOTTED\n';
    const response = await writeDocumentAt(
      `${rig.url}/v1/brains/local`,
      `${prefix}/x.md.md`,
      { content: replacement, mode: 'replace' },
      { create: false },
    );
    expect(response.status, await response.text()).toBe(200);
    await expect
      .poll(() => readFile(join(contentDir, prefix, 'x.md.md'), 'utf8'))
      .toBe(replacement);
    expect(await readFile(join(contentDir, prefix, 'x.md'), 'utf8')).toBe(documents['x.md']);
  });
});
