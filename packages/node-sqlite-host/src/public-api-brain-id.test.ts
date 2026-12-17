import {
  createPublicApiClient,
  knownRows,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { isResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

let rig: FolderHostRig;
let api: PublicApiClient;
let brainId: string;

beforeAll(async () => {
  rig = await bootFolderHostRig({ 'alpha.md': '# Alpha\n\nBody.\n' });
  api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: rig.url,
  });
  brainId = rig.host.localBrain.project.projectId;
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

const SEARCH_INDEXED = { timeout: 15_000, interval: 100 };

async function brainOperations(id: string) {
  const settings = await api.brains.settings.get({ brainId: id });
  const page = await api.brains.files.list({ params: { brainId: id }, query: {} });
  const document = await api.brains.documents.content.lookup({ brainId: id, path: 'alpha.md' });
  const search = await vi.waitFor(
    () => api.brains.search({ brainId: id, query: 'Alpha' }),
    SEARCH_INDEXED,
  );
  const comments = await api.brains.comments.list({ brainId: id });
  return { settings, page, document, search, comments };
}

describe('folder host brain ID', () => {
  test('settings and data answer to local and to the brain ID', async () => {
    expect(isResourceId('brain', brainId), brainId).toBe(true);
    for (const id of ['local', brainId]) {
      const answered = await brainOperations(id);
      expect(answered.settings, id).toMatchObject({
        settings: { 'validation.links': { value: 'on', source: 'default' } },
      });
      expect(
        answered.page.status === 200
          ? knownRows(answered.page.body.items).map((item) => item.path)
          : [],
        id,
      ).toContain('alpha.md');
      expect(answered.document.content, id).toContain('Body.');
      expect(answered.search.items, id).toContainEqual(
        expect.objectContaining({ kind: 'document', path: 'alpha.md' }),
      );
      expect(answered.comments.items, id).toEqual([]);
    }
  }, 60_000);

  test('any other ID is not found on settings or data', async () => {
    const other = '11111111-2222-4333-8444-555555555555';
    for (const operation of [
      () => api.brains.settings.get({ brainId: other }),
      () => api.brains.files.list({ params: { brainId: other }, query: {} }),
      () => api.brains.search({ brainId: other, query: 'Alpha' }),
      () => api.brains.comments.list({ brainId: other }),
    ]) {
      await expect(operation()).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'Project not found',
      });
    }
  }, 60_000);
});
