import { createPublicApiClient, knownRows } from '@inkeep/openknowledge-core/public-api';
import { expect, test, vi } from 'vitest';
import { bootFolderHostRig } from './folder-host-rig.test-helper.ts';

const SEARCH_INDEXED = { timeout: 15_000, interval: 100 };

test('open-knowledge start serves the document source through public HTTP', async () => {
  const rig = await bootFolderHostRig({ 'alpha.md': '# Alpha\n\nBody.\n' });
  try {
    const brainId = rig.host.localBrain.project.projectId;
    const origin = rig.url;
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin,
    });
    const publicRead = await api.brains.documents.content.lookup({ brainId, path: 'alpha.md' });
    expect(publicRead).toMatchObject({
      document: { path: 'alpha.md', title: 'Alpha' },
      content: '# Alpha\n\nBody.\n',
    });
    const page = await api.brains.files.list({ params: { brainId }, query: {} });
    expect(
      page.status === 200 ? knownRows(page.body.items).map((item) => item.path) : [],
    ).toContain('alpha.md');
    const metadata = await api.brains.documents.lookup({ brainId, path: 'alpha.md' });
    expect(metadata).toMatchObject({
      kind: 'document',
      id: publicRead.document.id,
      path: 'alpha.md',
      documentType: 'markdown',
    });
    expect(await api.brains.documents.get({ brainId, documentId: metadata.id })).toEqual(metadata);
    const search = await vi.waitFor(
      () => api.brains.search({ brainId, query: 'Alpha' }),
      SEARCH_INDEXED,
    );
    expect(search.items).toContainEqual(
      expect.objectContaining({ kind: 'document', path: 'alpha.md' }),
    );
    const content = await fetch(`${origin}/v1/brains/${brainId}/documents/content?path=alpha.md`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(content.status).toBe(200);
    expect(content.headers.get('cache-control')).toBe('no-store');
    const missing = await fetch(
      `${origin}/v1/brains/${brainId}/documents/content?path=missing.md`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect(await missing.json()).toEqual({
      code: 'NOT_FOUND',
      message: 'Document not found',
      data: { resource: 'document', type: 'urn:openknowledge:error:document-not-found' },
    });
  } finally {
    await rig.close();
  }
}, 60_000);
