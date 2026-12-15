import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import type { BrainApplication } from '../../../server/src/brain-application.ts';
import { createDocExtensions } from '../../../server/src/doc-extensions.ts';
import { createBrainDocumentsPublicApi } from '../../../server/src/public-api/documents.ts';
import { createStoreFileOps } from '../../../server/src/services/store-file-ops.ts';
import { MAX_DOCUMENT_STATE_BYTES } from '../../../server/src/storage/document-size.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { readBinaryPayload } from '../persistence/payloads.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const docExtensions = createDocExtensions();

const noWriteAdvice: BrainApplication['writeAdvice'] = async () => ({
  appliedAt: new Date(0).toISOString(),
  summary: null,
  detail: null,
  warnings: [],
  brokenLinks: [],
  brokenLinkSuppression: null,
});

const attribution = { actor: 'person', session: 'recovery-copy', summary: undefined };
let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-atomic-create-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId, maxDocBytes: 600_000 });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function create(path: string, content: string, maxDocBytes?: number) {
  const application = createStoreFileOps(registry, {
    docExtensions,
    recentlyRemovedDocs: undefined,
    maxDocBytes,
    captureAndCloseDocuments: async () => {},
    closeUnboundDestinations: async () => {},
    deleteDerivedDocumentsBestEffort: async () => {},
    signalFiles: () => {},
    signalComments: () => {},
    signalContent: () => {},
  });
  const handler = createBrainDocumentsPublicApi({
    docExtensions,
    projectId: brainId,
    documents: {
      exists: (name) => registry.idForName(name) !== undefined,
      readDoc: async () => ({ ok: false, reason: 'not-found' }),
    },
    registry,
    application: {
      ...application,
      docExtensions,
      writeAdvice: noWriteAdvice,
    } as BrainApplication,
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
    }),
  });
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://atomic.example',
    fetch: (url, init) => handler(new Request(url, init)),
  });
  return api.brains.documents.create({ brainId, path, content });
}

async function expectEmpty() {
  expect(registry.catalogSnapshot()).toEqual([]);
  expect(registry.folderGraph()).toEqual([{ path: '', docs: [], childFolders: [] }]);
  for (const table of ['docs', 'folders', 'doc_updates']) {
    expect((await db.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows).toEqual([{ n: 0 }]);
  }
}

test('regular initial content above the browser editing limit is stored exactly without a resident editor', async () => {
  const content = 'é'.repeat(270_000);
  await expect(create('recovery/large.md', content)).resolves.toMatchObject({
    document: { path: 'recovery/large.md' },
  });
  const id = registry.idForName('recovery/large');
  const rows = await db.query<{ epoch: string; seq: number }>(
    'SELECT epoch, seq FROM doc_updates WHERE doc_id = ?',
    [id],
  );
  const doc = new Y.Doc();
  try {
    for (const row of rows.rows) {
      const bytes = await db.transaction((tx) =>
        readBinaryPayload(tx, 'update', { docId: String(id), epoch: row.epoch, seq: row.seq }),
      );
      Y.applyUpdate(doc, bytes);
    }
    expect(doc.getText('source').toString()).toBe(content);
  } finally {
    doc.destroy();
  }
});

test('a source limit refusal leaves neither a page nor its planned folders or initial log', async () => {
  await expect(create('recovery/large.md', 'é'.repeat(300_001))).rejects.toMatchObject({
    code: 'PAYLOAD_TOO_LARGE',
    data: { committed: false, bytes: 600_002, maxBytes: 600_000 },
  });
  await expectEmpty();
});

test('the seeded registry rejects excessive encoded state even with short source before catalog mutation', async () => {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, 'small');
    doc.getMap('payload').set('large', 'x'.repeat(MAX_DOCUMENT_STATE_BYTES));
    await expect(
      registry.createSeeded('recovery/encoded', '.md', attribution, Y.encodeStateAsUpdate(doc)),
    ).rejects.toMatchObject({ reason: 'document-too-large' });
  } finally {
    doc.destroy();
  }
  await expectEmpty();
});

test('storage capacity refusal leaves no empty recovery page or folder', async () => {
  db.close();
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), { capacityLimitBytes: 1 });
  registry = await createSqliteDocRegistry({ db, brainId });
  await expect(create('recovery/full.md', '# preserved')).rejects.toMatchObject({
    code: 'STORAGE_FULL',
  });
  await expectEmpty();
});

test('the application host source limit applies before the more permissive storage backend', async () => {
  await expect(create('recovery/host.md', 'é'.repeat(17), 32)).rejects.toMatchObject({
    code: 'PAYLOAD_TOO_LARGE',
    data: {
      type: 'urn:openknowledge:error:payload-too-large',
      bytes: 34,
      maxBytes: 32,
    },
  });
  await expectEmpty();
});

test('regular initial content follows new Markdown control admission without creating a page', async () => {
  await expect(create('recovery/control.md', 'before\u0000after')).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  await expectEmpty();
});

test('an existing destination is not overwritten by recovery content', async () => {
  await create('recovery/existing.md', '# First');
  await expect(create('recovery/existing.md', '# Second')).rejects.toMatchObject({
    code: 'DOC_ALREADY_EXISTS',
  });
  expect((await db.query('SELECT COUNT(*) AS n FROM doc_updates')).rows).toEqual([{ n: 1 }]);
});
