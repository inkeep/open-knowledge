import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { DocumentSchema } from '@inkeep/openknowledge-core/schemas/api';
import { expect, test } from 'vitest';
import { bootFolderHostRig } from './folder-host-rig.test-helper.ts';

test('a create answers the new document, the etag of its content and the advice a write answers', async () => {
  const rig = await bootFolderHostRig({ 'notes/README.md': '# Notes\n' });
  try {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: rig.url,
    });
    const brainId = rig.host.localBrain.project.projectId;
    const content = '# Fresh\n\nSee [the missing page](missing.md).\n';

    const created = await api.brains.documents.create({
      brainId,
      path: 'notes/fresh.md',
      content,
      summary: 'Started the fresh page',
    });

    expect(DocumentSchema.parse(created.document)).toMatchObject({
      kind: 'document',
      path: 'notes/fresh.md',
      documentType: 'markdown',
      size: new TextEncoder().encode(content).byteLength,
    });
    const read = await api.brains.documents.content.get({
      brainId,
      documentId: created.document.id,
    });
    expect(read.content).toBe(content);
    expect(created.etag).toBe(read.etag);
    expect(created.summary).toEqual({
      value: 'Started the fresh page',
      truncatedFrom: null,
      hint: null,
    });
    expect(created).not.toHaveProperty('warnings');
    expect(created.brokenLinks).toEqual([
      { href: 'missing.md', resolvedTo: 'notes/missing.md', reason: 'no_such_document' },
    ]);
    expect(created.brokenLinkSuppression).toBeNull();
    expect(created.hints).toEqual([
      expect.objectContaining({
        kind: 'orphan',
        candidates: [expect.objectContaining({ kind: 'document', path: 'notes/README.md' })],
      }),
    ]);
    expect(created).not.toHaveProperty('documentPath');
    expect(created).not.toHaveProperty('sessionId');
    expect(created).not.toHaveProperty('outcome');
  } finally {
    await rig.close();
  }
});

test('a create at a path that already holds a document answers 409 and changes nothing', async () => {
  const rig = await bootFolderHostRig({ 'notes/plan.md': '# Plan\n' });
  try {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: rig.url,
    });
    const brainId = rig.host.localBrain.project.projectId;
    await expect(
      api.brains.documents.create({ brainId, path: 'notes/plan.md', content: 'Again.\n' }),
    ).rejects.toMatchObject({ code: 'DOCUMENT_ALREADY_EXISTS' });
    const read = await api.brains.documents.content.lookup({ brainId, path: 'notes/plan.md' });
    expect(read.content).toBe('# Plan\n');
  } finally {
    await rig.close();
  }
});
