import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, test, vi } from 'vitest';
import {
  bootFolderHostRig,
  deletePage,
  type FolderHostRig,
} from './folder-host-rig.test-helper.ts';

const PNG = '\x89PNG\r\n\x1a\n';
const SETTLED = { timeout: 15_000, interval: 100 };

async function withRig(
  files: Record<string, string>,
  run: (rig: FolderHostRig, api: PublicApiClient, brainId: string) => Promise<void>,
) {
  const rig = await bootFolderHostRig(files);
  try {
    await run(
      rig,
      createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: rig.url,
      }),
      rig.host.localBrain.project.projectId,
    );
  } finally {
    await rig.close();
  }
}

test('a read that names the brain by the local alias answers the brain ID on every document', async () => {
  await withRig({ 'notes/plan.md': '# Scope\n' }, async (_rig, api, brainId) => {
    expect(brainId).toMatch(/^brn_/);
    const metadata = await vi.waitFor(
      () => api.brains.documents.lookup({ brainId: 'local', path: 'notes/plan.md' }),
      SETTLED,
    );
    const named = { brainId: 'local', documentId: metadata.id };
    expect(metadata.brainId).toBe(brainId);
    expect((await api.brains.documents.get(named)).brainId).toBe(brainId);
    expect((await api.brains.documents.content.get(named)).document.brainId).toBe(brainId);
    expect((await api.brains.documents.headings.list(named)).document.brainId).toBe(brainId);
  });
}, 60_000);

test('a local read answers a document without capabilities, since a local server has no roles or sharing', async () => {
  await withRig({ 'notes/plan.md': '# Scope\n' }, async (_rig, api, brainId) => {
    const metadata = await vi.waitFor(
      () => api.brains.documents.lookup({ brainId, path: 'notes/plan.md' }),
      SETTLED,
    );
    expect(metadata.brainId).toBe(brainId);
    expect(metadata).not.toHaveProperty('capabilities');
    expect(
      (await api.brains.documents.content.get({ brainId, documentId: metadata.id })).document,
    ).not.toHaveProperty('capabilities');
  });
}, 60_000);

test('a document reads by its ID or by its full path, and its content and headings nest the document its single read answers', async () => {
  const source = '---\ntitle: Release plan\n---\n\n# Scope\n\nBody.\n\n## Dates\n';
  await withRig(
    { 'notes/plan.md': source, 'config.yaml': 'a: 1\n' },
    async (_rig, api, brainId) => {
      const metadata = await vi.waitFor(
        () => api.brains.documents.lookup({ brainId, path: 'notes/plan.md' }),
        SETTLED,
      );
      expect(metadata).toMatchObject({
        kind: 'document',
        brainId,
        path: 'notes/plan.md',
        documentType: 'markdown',
        executable: false,
      });
      expect(metadata.size).toBe(new TextEncoder().encode(source).byteLength);
      expect(metadata.version).toMatch(/^[^:.]+[.:][0-9]+$/);
      const single = await api.brains.documents.get({ brainId, documentId: metadata.id });
      expect(single).toEqual(metadata);

      const byPath = await api.brains.documents.content.lookup({ brainId, path: 'notes/plan.md' });
      expect(byPath).toEqual({ document: single, content: source, etag: expect.any(String) });
      expect(await api.brains.documents.content.get({ brainId, documentId: metadata.id })).toEqual(
        byPath,
      );

      expect(
        await api.brains.documents.headings.list({ brainId, documentId: metadata.id }),
      ).toEqual({
        document: single,
        items: [
          { level: 1, text: 'Scope', slug: 'scope' },
          { level: 2, text: 'Dates', slug: 'dates' },
        ],
        nextCursor: null,
      });

      const text = await vi.waitFor(
        () => api.brains.documents.lookup({ brainId, path: 'config.yaml' }),
        SETTLED,
      );
      expect(text).toMatchObject({ path: 'config.yaml', documentType: 'text' });
      expect(await api.brains.documents.headings.list({ brainId, documentId: text.id })).toEqual({
        document: await api.brains.documents.get({ brainId, documentId: text.id }),
        items: [],
        nextCursor: null,
      });
    },
  );
}, 60_000);

test('a missing ID, a path with no document, an extensionless name and an asset path answer 404', async () => {
  await withRig({ 'alpha.md': '# Alpha\n', 'images/logo.png': PNG }, async (rig, api, brainId) => {
    await vi.waitFor(() => api.brains.documents.lookup({ brainId, path: 'alpha.md' }), SETTLED);
    const base = `${rig.url}/v1/brains/${brainId}/documents`;
    for (const path of ['missing.md', 'alpha', 'alpha.mdx', 'images/logo.png', 'images']) {
      for (const route of ['lookup', 'content']) {
        const response = await fetch(`${base}/${route}?path=${encodeURIComponent(path)}`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        });
        expect(response.status, `${route} ${path}`).toBe(404);
        expect(await response.json(), `${route} ${path}`).toMatchObject({
          code: 'NOT_FOUND',
          data: { resource: 'document' },
        });
      }
    }
    const missingId = 'doc_01jcx3r7m8e9fq2v5w6yz0zzzz';
    for (const route of [missingId, `${missingId}/content`, `${missingId}/headings`]) {
      const response = await fetch(`${base}/${route}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      expect(response.status, route).toBe(404);
      expect(await response.json(), route).toMatchObject({ data: { resource: 'document' } });
    }
  });
}, 60_000);

test('headings page by cursor and limit in document order', async () => {
  const headings = Array.from({ length: 7 }, (_, index) => `## Part ${index}\n\nText.\n`).join(
    '\n',
  );
  await withRig({ 'long.md': headings }, async (_rig, api, brainId) => {
    const { id } = await vi.waitFor(
      () => api.brains.documents.lookup({ brainId, path: 'long.md' }),
      SETTLED,
    );
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await api.brains.documents.headings.list({
        brainId,
        documentId: id,
        limit: 3,
        ...(cursor === undefined ? {} : { cursor }),
      });
      pages.push(page.items.map(({ text }) => text));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(pages).toEqual([
      ['Part 0', 'Part 1', 'Part 2'],
      ['Part 3', 'Part 4', 'Part 5'],
      ['Part 6'],
    ]);
    await expect(
      api.brains.documents.headings.list({ brainId, documentId: id, limit: 101 }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
}, 60_000);

test('another document at the same path with the same source answers another content etag', async () => {
  const source = '# Same\n\nSame body.\n';
  await withRig({ 'same.md': source }, async (rig, api, brainId) => {
    const before = await vi.waitFor(
      () => api.brains.documents.content.lookup({ brainId, path: 'same.md' }),
      SETTLED,
    );
    expect(await deletePage(rig.host, 'same.md')).toBe(200);
    await rig.write('same.md', source);
    const after = await vi.waitFor(async () => {
      const read = await api.brains.documents.content.lookup({ brainId, path: 'same.md' });
      expect(read.document.id).not.toBe(before.document.id);
      return read;
    }, SETTLED);
    expect(after.content).toBe(before.content);
    expect(after.etag).not.toBe(before.etag);
    await expect(
      api.brains.documents.content.get({ brainId, documentId: before.document.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
}, 60_000);

test('a path names exactly one document, beside a page with a doubled extension, and a symlink path holds none', async () => {
  await withRig(
    {
      'notes/beta.md': '# Beta\n',
      'notes/beta.md.md': '# Beta twice\n',
      'target.md': '# Target\n',
      'upper.MD': '# Upper\n',
    },
    async (rig, api, brainId) => {
      for (const [path, content] of [
        ['notes/beta.md', '# Beta\n'],
        ['notes/beta.md.md', '# Beta twice\n'],
      ] as const) {
        const read = await vi.waitFor(
          () => api.brains.documents.content.lookup({ brainId, path }),
          SETTLED,
        );
        expect(read, path).toMatchObject({ document: { path }, content });
      }
      const upper = await vi.waitFor(
        () => api.brains.documents.content.lookup({ brainId, path: 'upper.MD' }),
        SETTLED,
      );
      expect(upper).toMatchObject({ document: { path: 'upper.MD' }, content: '# Upper\n' });
      const otherCase = await fetch(
        `${rig.url}/v1/brains/${brainId}/documents/content?path=upper.md`,
        { headers: { 'openknowledge-connection-type': 'cli' } },
      );
      expect(otherCase.status).toBe(404);
      symlinkSync('target.md', join(rig.folder, 'alias.md'));
      await vi.waitFor(async () => {
        const listed = await fetch(`${rig.url}/v1/brains/${brainId}/files?limit=50`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        });
        const { items } = (await listed.json()) as { items: { path?: string }[] };
        expect(items.map((item) => item.path)).toContain('alias.md');
      }, SETTLED);
      for (const route of ['lookup', 'content']) {
        const response = await fetch(
          `${rig.url}/v1/brains/${brainId}/documents/${route}?path=alias.md`,
          { headers: { 'openknowledge-connection-type': 'cli' } },
        );
        expect(response.status, route).toBe(404);
      }
    },
  );
}, 60_000);
