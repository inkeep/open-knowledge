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
  'pair.md': '# Markdown pair\n\nPAIR MD\n',
  'pair.mdx': '# MDX pair\n\nPAIR MDX\n',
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

const pathCases = [
  ['x.md', documents['x.md']],
  ['x.md.md', documents['x.md.md']],
  ['lone.md.md', documents['lone.md.md']],
  ['deep.md.md.MDX', documents['deep.md.md.MDX']],
  ['pair.md', documents['pair.md']],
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
      expect(body.document.path).toBe(`${prefix}/${path}`);
      expect(body.content).toBe(content);
    },
  );

  test.each(['x', 'lone.md', 'deep.md.md', 'pair'])(
    'HTTP read of %s, which names no file of its own, is not found',
    async (path) => {
      const response = await fetch(
        `${rig.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${prefix}/${path}` })}`,
        { headers: { 'openknowledge-connection-type': 'cli' } },
      );
      expect(response.status).toBe(404);
    },
  );

  test.each(pathCases)(
    'direct connection for the full path %s loads that document and its bytes',
    async (path, content) => {
      const connection = await rig.host.runtime.hocuspocus.openDirectConnection(
        `${prefix}/${path}`,
      );
      try {
        expect(connection.document?.name).toBe(`${prefix}/${path}`);
        expect(connection.document?.getText('source').toString()).toBe(content);
      } finally {
        await connection.disconnect();
      }
    },
  );

  test.each(['x', 'lone.md', 'deep.md.md', 'pair'])(
    'direct connection for %s, which names no file of its own, is refused',
    async (path) => {
      await expect(
        rig.host.runtime.hocuspocus.openDirectConnection(`${prefix}/${path}`),
      ).rejects.toThrow('Document is being renamed or deleted');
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
