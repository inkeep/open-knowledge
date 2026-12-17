import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { DocumentSchema } from '@inkeep/openknowledge-core/schemas/api';
import { expect, test, vi } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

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

async function readAt(api: PublicApiClient, brainId: string, path: string) {
  return vi.waitFor(() => api.brains.documents.content.lookup({ brainId, path }), SETTLED);
}

async function postJson(rig: FolderHostRig, brainId: string, route: string, body: string) {
  const response = await fetch(`${rig.url}/v1/brains/${brainId}/documents/${route}`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      origin: rig.url,
    },
    body,
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test('a write by ID answers the whole document, its session and the etag of the source after it', async () => {
  await withRig({ 'notes/plan.md': '# Plan\n\nFirst.\n' }, async (rig, api, brainId) => {
    const before = await readAt(api, brainId, 'notes/plan.md');
    const byId = await api.brains.documents.content.write({
      brainId,
      documentId: before.document.id,
      content: 'Second.\n',
      mode: 'append',
    });
    const afterId = await api.brains.documents.content.get({
      brainId,
      documentId: before.document.id,
    });
    expect(afterId.content).toBe('# Plan\n\nFirst.\n\nSecond.\n');
    expect(byId.etag).toBe(afterId.etag);
    expect(byId.etag).not.toBe(before.etag);
    expect(byId.document.size).toBe(new TextEncoder().encode(afterId.content).byteLength);
    expect(byId.document.size).not.toBe(before.document.size);
    expect(byId).toMatchObject({ outcome: 'applied', saved: true, hints: [] });
    expect(byId.sessionId).toEqual(expect.any(String));
    expect(byId).not.toHaveProperty('documentPath');
    expect(byId).not.toHaveProperty('subscriberCount');
    expect(byId).not.toHaveProperty('systemSubscriberCount');

    const single = await api.brains.documents.get({ brainId, documentId: before.document.id });
    expect(DocumentSchema.parse(byId.document)).toEqual(byId.document);
    expect(Object.keys(byId.document).sort()).toEqual(Object.keys(single).sort());
    expect(byId.document).toMatchObject({
      id: single.id,
      path: single.path,
      title: single.title,
      kind: 'document',
      documentType: 'markdown',
      createdAt: single.createdAt,
    });

    const noMode = await postJson(
      rig,
      brainId,
      `${encodeURIComponent(before.document.id)}/content/write`,
      JSON.stringify({ content: 'More.\n' }),
    );
    expect(noMode.status).toBe(400);
  });
}, 60_000);

test('every edit with a stale ifMatch answers 412 with the current etag and changes nothing', async () => {
  const source = '---\ntags: [a]\n---\n\nOne line.\n';
  await withRig({ 'stale.md': source }, async (_rig, api, brainId) => {
    const read = await readAt(api, brainId, 'stale.md');
    const { id } = read.document;
    const edited = await api.brains.documents.content.write({
      brainId,
      documentId: id,
      content: 'Two.\n',
      mode: 'append',
    });
    const stale = read.etag;
    const refused = { code: 'PRECONDITION_FAILED', data: { etag: edited.etag } };
    await expect(
      api.brains.documents.content.write({
        brainId,
        documentId: id,
        content: 'x',
        mode: 'replace',
        ifMatch: stale,
      }),
    ).rejects.toMatchObject(refused);
    await expect(
      api.brains.documents.content.findReplace({
        brainId,
        documentId: id,
        find: 'One',
        replace: 'Uno',
        ifMatch: stale,
      }),
    ).rejects.toMatchObject(refused);
    await expect(
      api.brains.documents.content.frontmatter.patch({
        brainId,
        documentId: id,
        listChanges: { tags: { add: ['b'] } },
        ifMatch: stale,
      }),
    ).rejects.toMatchObject(refused);
    expect((await api.brains.documents.content.get({ brainId, documentId: id })).etag).toBe(
      edited.etag,
    );
  });
}, 60_000);

test('find and replace needs a unique match in the body, or an occurrence with ifMatch', async () => {
  const source = '---\ntitle: alpha\n---\n\nalpha one\nbeta\nalpha two alpha\n';
  await withRig({ 'match.md': source }, async (rig, api, brainId) => {
    const read = await readAt(api, brainId, 'match.md');
    const { id } = read.document;

    await expect(
      api.brains.documents.content.findReplace({
        brainId,
        documentId: id,
        find: 'alpha',
        replace: 'gamma',
      }),
    ).rejects.toMatchObject({
      code: 'SEVERAL_MATCHES',
      data: {
        matchCount: 3,
        lines: [5, 7, 7],
        etag: read.etag,
      },
    });
    expect((await api.brains.documents.content.get({ brainId, documentId: id })).content).toBe(
      source,
    );

    const withoutIfMatch = await postJson(
      rig,
      brainId,
      `${id}/content/find-replace`,
      JSON.stringify({ find: 'alpha', replace: 'gamma', occurrence: 2 }),
    );
    expect(withoutIfMatch.status).toBe(400);

    const second = await api.brains.documents.content.findReplace({
      brainId,
      documentId: id,
      find: 'alpha',
      replace: 'gamma',
      occurrence: 2,
      ifMatch: read.etag,
    });
    const afterSecond = await api.brains.documents.content.get({ brainId, documentId: id });
    expect(afterSecond.content).toBe(
      '---\ntitle: alpha\n---\n\nalpha one\nbeta\ngamma two alpha\n',
    );
    expect(second.etag).toBe(afterSecond.etag);
    expect(second).toMatchObject({
      document: {
        id,
        path: 'match.md',
        size: new TextEncoder().encode(afterSecond.content).byteLength,
      },
    });
    expect(second).not.toHaveProperty('hints');

    await expect(
      api.brains.documents.content.findReplace({
        brainId,
        documentId: id,
        find: 'alpha',
        replace: 'gamma',
        occurrence: 3,
        ifMatch: afterSecond.etag,
      }),
    ).rejects.toMatchObject({ code: 'TARGET_NOT_FOUND' });

    await api.brains.documents.content.findReplace({
      brainId,
      documentId: id,
      find: 'beta',
      replace: 'delta',
    });
    await expect(
      api.brains.documents.content.findReplace({
        brainId,
        documentId: id,
        find: 'title: alpha',
        replace: 'title: omega',
      }),
    ).rejects.toMatchObject({ code: 'FRONTMATTER_EDIT_NOT_SUPPORTED' });
    expect((await api.brains.documents.content.get({ brainId, documentId: id })).content).toBe(
      '---\ntitle: alpha\n---\n\nalpha one\ndelta\ngamma two alpha\n',
    );
  });
}, 60_000);

test('a frontmatter edit of a page whose frontmatter repeats a key applies and answers the stored properties', async () => {
  const source = '---\ntitle: A\ntitle: B\n---\n\nBody.\n';
  await withRig({ 'twice.md': source }, async (_rig, api, brainId) => {
    const { id } = (await readAt(api, brainId, 'twice.md')).document;
    const changed = await api.brains.documents.content.frontmatter.patch({
      brainId,
      documentId: id,
      set: { status: 'draft' },
    });
    expect(changed.changedKeys).toEqual(['status']);
    expect(changed.properties).toMatchObject({ status: 'draft' });
    expect((await api.brains.documents.content.get({ brainId, documentId: id })).content).toContain(
      'status: draft',
    );
  });
}, 60_000);

test('removing a property the page does not have leaves the page and its etag as they were', async () => {
  const source = '---\n---\n\nBody.\n';
  await withRig({ 'empty.md': source }, async (_rig, api, brainId) => {
    const { id } = (await readAt(api, brainId, 'empty.md')).document;
    const before = await api.brains.documents.content.get({ brainId, documentId: id });
    const answer = await api.brains.documents.content.frontmatter.patch({
      brainId,
      documentId: id,
      remove: ['absent'],
    });
    expect(answer.changedKeys).toEqual([]);
    expect(answer.etag).toBe(before.etag);
    const after = await api.brains.documents.content.get({ brainId, documentId: id });
    expect(after.content).toBe(before.content);
    expect(after.etag).toBe(before.etag);
  });
}, 60_000);

test('removing a property the page repeats removes every entry of it', async () => {
  const source = '---\ntitle: A\nstatus: draft\ntitle: B\n---\n\nBody.\n';
  await withRig({ 'twice.md': source }, async (_rig, api, brainId) => {
    const { id } = (await readAt(api, brainId, 'twice.md')).document;
    const answer = await api.brains.documents.content.frontmatter.patch({
      brainId,
      documentId: id,
      remove: ['title'],
    });
    expect(answer.changedKeys).toEqual(['title']);
    expect(answer.properties).toEqual({ status: 'draft' });
    expect((await api.brains.documents.content.get({ brainId, documentId: id })).content).toBe(
      '---\nstatus: draft\n---\n\nBody.\n',
    );
  });
}, 60_000);

test('a frontmatter edit takes set, remove and listChanges together and answers what changed and what is stored', async () => {
  const source = '---\ntitle: Old\ntags:\n  - draft\n  - api\n---\n\nBody.\n';
  await withRig({ 'props.md': source, 'config.yaml': 'a: 1\n' }, async (rig, api, brainId) => {
    const { id } = (await readAt(api, brainId, 'props.md')).document;
    const changed = await api.brains.documents.content.frontmatter.patch({
      brainId,
      documentId: id,
      set: { title: 'New', year: 2026, aliases: [1, true, 'x'] },
      listChanges: { tags: { add: ['q3'], remove: ['draft'] } },
    });
    expect(changed.changedKeys).toEqual(['title', 'year', 'aliases', 'tags']);
    expect(changed.properties).toEqual({
      title: 'New',
      tags: ['api', 'q3'],
      year: 2026,
      aliases: ['1', 'true', 'x'],
    });
    expect(changed).not.toHaveProperty('appliedKeys');
    const after = await api.brains.documents.content.get({ brainId, documentId: id });
    expect(changed.etag).toBe(after.etag);
    expect(after.content.endsWith('\nBody.\n')).toBe(true);

    const unchanged = await api.brains.documents.content.frontmatter.patch({
      brainId,
      documentId: id,
      set: { title: 'New' },
      remove: ['absent'],
      listChanges: { tags: { add: ['api'] } },
    });
    expect(unchanged.changedKeys).toEqual([]);
    expect(unchanged.properties).toEqual(changed.properties);

    const removed = await api.brains.documents.content.frontmatter.patch({
      brainId,
      documentId: id,
      remove: ['year', 'absent'],
    });
    expect(removed.changedKeys).toEqual(['year']);
    expect(removed.properties).toEqual({
      title: 'New',
      tags: ['api', 'q3'],
      aliases: ['1', 'true', 'x'],
    });

    const mixed = await api.brains.documents.content.frontmatter.patch({
      brainId,
      documentId: id,
      set: { title: 'Final' },
      remove: ['aliases'],
      listChanges: { tags: { add: ['beta'] } },
    });
    expect(mixed.changedKeys).toEqual(['title', 'aliases', 'tags']);
    expect(mixed.properties).toEqual({ title: 'Final', tags: ['api', 'q3', 'beta'] });

    for (const body of [
      '{"set":{"__proto__":{"polluted":true}}}',
      '{"set":{"key":{"__proto__":"x"}}}',
      '{"remove":["__proto__"]}',
      '{"frontmatter":{"title":"x"}}',
      '{"listChanges":{"__proto__":{"add":["a"]}}}',
    ]) {
      const refused = await postJson(rig, brainId, `${id}/content/frontmatter/patch`, body);
      expect(refused.status, body).toBe(400);
    }
    expect((await api.brains.documents.content.get({ brainId, documentId: id })).etag).toBe(
      mixed.etag,
    );

    const text = (await readAt(api, brainId, 'config.yaml')).document;
    await expect(
      api.brains.documents.content.frontmatter.patch({
        brainId,
        documentId: text.id,
        set: { a: 2 },
      }),
    ).rejects.toMatchObject({ code: 'FRONTMATTER_EDIT_NOT_SUPPORTED' });
  });
}, 60_000);
