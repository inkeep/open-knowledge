import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { createBrainDocumentsPublicApi } from '@inkeep/openknowledge-server/brain-public-api';
import { afterEach, expect, test } from 'vitest';
import { NULL_ARCHIVE } from '../archive/archive.ts';
import { ArchivedReadGate } from '../doclog/archived-reads.ts';
import { createSealDoc, openSealFixture, type SealFixture } from '../doclog/seal.test-helper.ts';
import { SqliteHistoryStore } from './history-store.ts';
import { LOCAL_HISTORY_LINEAGE } from './lineage-policy.ts';
import { encodeSqliteVersionId } from './version-id.ts';

const attribution = { actor: 'tester', session: 'history-holder', summary: undefined };
const T0 = 1_800_000_000_000;
const NEVER_HELD_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0zzzz';

let fixture: SealFixture | undefined;

afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

function versionsApi(opened: SealFixture) {
  const handler = createBrainDocumentsPublicApi({
    projectId: opened.brainId,
    history: new SqliteHistoryStore({
      archivedReads: new ArchivedReadGate(),
      archive: NULL_ARCHIVE,
      db: opened.db,
      registry: opened.registry,
      lineage: LOCAL_HISTORY_LINEAGE,
    }),
    documents: {
      exists: (name) => opened.registry.lookupForLoad(name) !== undefined,
      readDoc: async () => ({ ok: false, reason: 'not-found' }),
    },
    registry: opened.registry,
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: opened.brainId, actor: { kind: 'principal', id: 'tester' } },
    }),
  });
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://project.example',
    validation: 'full',
    fetch: (url, init) => handler(new Request(url, init)),
  });
}

test('a trashed page that was never written keeps an empty history under its ID, unlike an ID no page ever had', async () => {
  const opened = await openSealFixture({ now: () => T0, trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS });
  fixture = opened;
  const page = await createSealDoc(opened, storedDocumentPath('draft.md'));
  expect(
    await opened.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('draft.md'),
      attribution,
    }),
  ).toMatchObject({
    ok: true,
  });
  const api = versionsApi(opened);
  const version = encodeSqliteVersionId(page.epoch, 1);

  const trashed = { brainId: opened.brainId, documentId: page.docId };
  expect(await api.brains.documents.versions.list(trashed)).toMatchObject({ items: [] });
  await expect(api.brains.documents.versions.get({ ...trashed, version })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'version' },
  });

  const neverHeld = { brainId: opened.brainId, documentId: NEVER_HELD_ID };
  await expect(api.brains.documents.versions.list(neverHeld)).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'document' },
  });
  await expect(api.brains.documents.versions.get({ ...neverHeld, version })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'document' },
  });
});
