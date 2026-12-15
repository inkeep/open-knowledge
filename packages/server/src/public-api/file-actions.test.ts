import { randomUUID } from 'node:crypto';
import type { Document } from '@hocuspocus/server';
import { pageGrowthLimitDetail } from '@inkeep/openknowledge-core/constants/document-open';
import { expect, test } from 'vitest';
import { DocumentClosingError } from '../agent-sessions.ts';
import type { BrainApplication } from '../brain-application.ts';
import { corpusOf, head } from '../brain-asset-reference.test-helper.ts';
import { createDocExtensions } from '../doc-extensions.ts';
import type { KnownDocumentItem } from '../document-listing.ts';
import { INTERNAL_BUNDLE_SKILL_NAMES } from '../skill-bundles.ts';
import { type DocId, parseDocId } from '../storage/doc-id.ts';
import {
  AgentWriteRefusedError,
  type AssetRecordRenameRequest,
  type CatalogTrash,
  type DocRenameRequest,
  type FolderNode,
} from '../storage/providers.ts';
import {
  type BrainFileActionsPublicApiOptions,
  createBrainFileActionsPublicApi,
} from './file-actions.ts';

const resolved = async () => ({
  outcome: 'resolved' as const,
  context: { workspaceId: 'local', actor: { kind: 'principal' as const, id: 'person' } },
});

const GRAPH: readonly FolderNode[] = [
  { path: '', childFolders: ['notes'], docs: [] },
  { path: 'notes', childFolders: [], docs: ['notes/plan'] },
];

function brainWithPlan() {
  const id = parseDocId(randomUUID());
  const docExtensions = createDocExtensions();
  docExtensions.registerDocExtension('notes/plan', '.md');
  const names = new Map<DocId, string>([[id, 'notes/plan']]);
  const item = { kind: 'document', id, path: 'notes/plan.md' } as unknown as KnownDocumentItem;
  const documentItem = async (docName: string) => (docName === 'notes/plan' ? item : undefined);
  const registry = {
    folderGraph: () => GRAPH,
    idForName: (name: string) => (name === 'notes/plan' ? id : undefined),
    pathForId: () => undefined,
    nameForId: (docId: DocId) => names.get(docId),
  };
  return { id, names, docExtensions, documentItem, registry };
}

function fileActionsApi(options: Omit<BrainFileActionsPublicApiOptions, 'projectId'>) {
  const handle = createBrainFileActionsPublicApi({ projectId: 'local', ...options });
  return (path: string, init: RequestInit) =>
    handle(new Request(`https://project.example/v1/brains/local/${path}`, init), resolved);
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
  body: JSON.stringify(body),
});

test('duplicating an oversized document reports its byte limit without creating a copy', async () => {
  const brain = brainWithPlan();
  const application = {
    docExtensions: brain.docExtensions,
    readOnlySkillNames: INTERNAL_BUNDLE_SKILL_NAMES,
    docRegistry: brain.registry,
    duplicatePath: async () => ({
      ok: false,
      reason: 'too-large',
      size: { bytes: 64, maxBytes: 32 },
    }),
  } as unknown as BrainApplication;
  const send = fileActionsApi({ application, documentItem: brain.documentItem });
  const response = await send(
    `documents/${brain.id}/duplicate`,
    json('POST', { idempotencyKey: randomUUID() }),
  );
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({
    code: 'PAYLOAD_TOO_LARGE',
    data: { committed: false, bytes: 64, maxBytes: 32 },
  });
});

test('a keyed move whose moved document cannot be read back answers committed, and a repeat replays that answer without moving again', async () => {
  const brain = brainWithPlan();
  const renames: DocRenameRequest[] = [];
  const application = {
    docExtensions: brain.docExtensions,
    readOnlySkillNames: INTERNAL_BUNDLE_SKILL_NAMES,
    docRegistry: brain.registry,
    renameDocuments: async (request: DocRenameRequest) => {
      renames.push(request);
      brain.names.delete(brain.id);
      return { ok: true, renamed: [{ id: brain.id, from: request.from, to: request.to }] };
    },
  } as unknown as BrainApplication;
  const send = fileActionsApi({ application, documentItem: brain.documentItem });
  const request = json('POST', { path: 'notes/roadmap.md', idempotencyKey: randomUUID() });

  const first = await send(`documents/${brain.id}/move`, request);
  const firstBody = await first.json();
  const repeat = await send(`documents/${brain.id}/move`, request);

  expect({ status: first.status, body: firstBody }).toMatchObject({
    status: 503,
    body: { code: 'STORAGE_ERROR', data: { committed: true } },
  });
  expect({ status: repeat.status, body: await repeat.json() }).toEqual({
    status: first.status,
    body: firstBody,
  });
  expect(renames.map(({ from, to }) => ({ from, to }))).toEqual([
    { from: 'notes/plan', to: 'notes/roadmap' },
  ]);
});

test('a delete whose trash entry cannot be read after the delete landed answers committed, without an entry to restore', async () => {
  const brain = brainWithPlan();
  const deleted: string[] = [];
  const application = {
    docExtensions: brain.docExtensions,
    readOnlySkillNames: INTERNAL_BUNDLE_SKILL_NAMES,
    docRegistry: brain.registry,
    deleteDocuments: async ({ name }: { readonly name: string }) => {
      deleted.push(name);
      return { ok: true, deleted: [{ name }], trashEntryId: 'entry-1' };
    },
  } as unknown as BrainApplication;
  const catalogTrash = {
    list: async () => {
      throw new Error('the trash table could not be read');
    },
  } as unknown as CatalogTrash;
  const send = fileActionsApi({ application, documentItem: brain.documentItem, catalogTrash });

  const answer = await send(`documents/${brain.id}`, {
    method: 'DELETE',
    headers: { 'openknowledge-connection-type': 'cli' },
  });

  const body = await answer.json();
  expect({ status: answer.status, body }).toMatchObject({
    status: 503,
    body: {
      code: 'STORAGE_ERROR',
      data: { committed: true },
    },
  });
  expect(body.data).not.toHaveProperty('trashEntryId');
  expect(deleted).toEqual(['notes/plan']);
});

test('a move names each linking page by its ID: a page renamed since the rewrite at its new path, and a page deleted since not at all, even when another page took its name', async () => {
  const [planId, indexId, homeId, otherId] = [1, 2, 3, 4].map(() => parseDocId(randomUUID()));
  const docExtensions = createDocExtensions();
  docExtensions.registerDocExtension('notes/plan', '.md');
  const names = new Map<DocId, string>([
    [planId, 'notes/plan'],
    [indexId, 'index'],
    [homeId, 'home'],
  ]);
  const idForName = (name: string) => [...names].find(([, held]) => held === name)?.[0];
  const itemOf = (id: DocId, docName: string) =>
    ({
      kind: 'document',
      id,
      path: `${docName}.md`,
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      title: docName,
      documentType: 'markdown',
      size: 1,
      version: 'e1.1',
      executable: false,
    }) as unknown as KnownDocumentItem;
  const application = {
    docExtensions,
    readOnlySkillNames: INTERNAL_BUNDLE_SKILL_NAMES,
    docRegistry: {
      folderGraph: () => GRAPH,
      idForName,
      pathForId: () => undefined,
      nameForId: (docId: DocId) => names.get(docId),
    },
    renameDocuments: async (request: DocRenameRequest) => {
      names.set(planId, request.to);
      return {
        ok: true,
        renamed: [{ id: planId, from: request.from, to: request.to }],
        links: {
          rewritten: [
            { docName: 'index', rewrites: 1 },
            { docName: 'home', rewrites: 1 },
          ],
          skipped: [],
        },
      };
    },
  } as unknown as BrainApplication;
  const documentItem = async (docName: string) => {
    if (docName === 'notes/roadmap') {
      names.set(indexId, 'start');
      names.delete(homeId);
      names.set(otherId, 'home');
    }
    const id = idForName(docName);
    return id === undefined ? undefined : itemOf(id, docName);
  };
  const send = fileActionsApi({ application, documentItem });

  const answer = await send(`documents/${planId}/move`, json('POST', { path: 'notes/roadmap.md' }));

  const body = await answer.json();
  expect(answer.status, JSON.stringify(body)).toBe(200);
  const { links } = body;
  expect(
    links.rewritten.map(
      ({ document, rewrites }: { document: { id: string; path: string }; rewrites: number }) => ({
        id: document.id,
        path: document.path,
        rewrites,
      }),
    ),
  ).toEqual([{ id: indexId, path: 'start.md', rewrites: 1 }]);
});

function strandingAssetMove(refuseSecond: () => Error) {
  const assetId = randomUUID();
  const graph: readonly FolderNode[] = [
    { path: '', childFolders: ['img', 'notes'], docs: [] },
    {
      path: 'img',
      childFolders: [],
      docs: [],
      assets: [
        { path: 'img/beach.png', ext: '.png', byteLength: 1, updatedAt: 0, contentModifiedAt: 0 },
      ],
    },
    { path: 'notes', childFolders: [], docs: ['notes/first', 'notes/second'] },
  ];
  const corpus = corpusOf(
    [head('notes/first', '![x](/img/beach.png)'), head('notes/second', '![x](/img/beach.png)')],
    { 'notes/first': '![x](/img/beach.png)', 'notes/second': '![x](/img/beach.png)' },
  );
  const live = corpus.hocuspocus.documents;
  const getSession = async (docName: string) => {
    const document = live.get(docName);
    if (document === undefined) throw new Error(`${docName} is not resident`);
    return { dc: { document } };
  };
  const recordRenames: { fromPath: string; toPath: string }[] = [];
  const application = {
    docExtensions: createDocExtensions(),
    readOnlySkillNames: INTERNAL_BUNDLE_SKILL_NAMES,
    docRegistry: {
      folderGraph: () => graph,
      idForName: () => undefined,
      pathForId: () => undefined,
      renameAssetRecord: async ({ fromPath, toPath }: AssetRecordRenameRequest) => {
        recordRenames.push({ fromPath, toPath });
        return { ok: true, from: fromPath, to: toPath };
      },
    },
    hocuspocus: { documents: live, loadingDocuments: new Map() },
    documentCorpusReadService: corpus.documentCorpusReadService,
    renameCandidateBudget: { pages: 100 },
    sessionManager: {
      getSession,
      withSessions: <T>(run: (open: typeof getSession) => Promise<T>) => run(getSession),
    },
    writeContent: async (
      session: Awaited<ReturnType<typeof getSession>>,
      docName: string,
      _attribution: unknown,
      mutate: (document: Document) => void,
    ) => {
      if (docName === 'notes/second') throw refuseSecond();
      mutate(session.dc.document);
    },
  } as unknown as BrainApplication;
  const files = {
    namespace: {
      fileById: async (kind: string, id: string) =>
        kind === 'asset' && id === assetId
          ? { kind: 'asset', id: assetId, path: 'img/beach.png' }
          : undefined,
    },
    items: {},
  } as unknown as NonNullable<BrainFileActionsPublicApiOptions['files']>;
  const send = fileActionsApi({ application, files });
  return { assetId, live, recordRenames, send };
}

test('an asset move refused for size on its second linking page answers 413 with the moved-back path and the page already rewritten', async () => {
  const { assetId, live, recordRenames, send } = strandingAssetMove(
    () =>
      new AgentWriteRefusedError('document-too-large', pageGrowthLimitDetail(700, 512), {
        bytes: 700,
        limit: 512,
      }),
  );

  const answer = await send(
    `assets/${assetId}/move`,
    json('POST', { path: 'img/dusk.png', idempotencyKey: randomUUID() }),
  );

  const body = await answer.json();
  expect(recordRenames).toEqual([
    { fromPath: 'img/beach.png', toPath: 'img/dusk.png' },
    { fromPath: 'img/dusk.png', toPath: 'img/beach.png' },
  ]);
  expect(live.get('notes/first')?.getText('source').toString()).toBe('![x](/img/dusk.png)');
  expect({ status: answer.status, code: body.code, data: body.data }).toEqual({
    status: 413,
    code: 'PAYLOAD_TOO_LARGE',
    data: {
      type: 'urn:openknowledge:error:payload-too-large',
      bytes: 700,
      maxBytes: 512,
      assetPath: 'img/beach.png',
      strandedDocs: ['notes/first'],
    },
  });
});

test('a keyed asset move that stranded a linking page replays its answer for the same key, without retry guidance', async () => {
  const { assetId, recordRenames, send } = strandingAssetMove(
    () => new DocumentClosingError('notes/second'),
  );
  const idempotencyKey = randomUUID();
  const move = async () => {
    const answer = await send(
      `assets/${assetId}/move`,
      json('POST', { path: 'img/dusk.png', idempotencyKey }),
    );
    const body = await answer.json();
    return {
      status: answer.status,
      code: body.code,
      strandedDocs: body.data?.strandedDocs,
      retryAfter: answer.headers.get('retry-after'),
    };
  };
  const stranded = {
    status: 429,
    code: 'BRAIN_BUSY',
    strandedDocs: ['notes/first'],
    retryAfter: null,
  };

  expect(await move()).toEqual(stranded);
  const renamed = recordRenames.length;
  expect(await move()).toEqual(stranded);
  expect(recordRenames).toHaveLength(renamed);
});
