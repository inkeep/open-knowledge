import { randomUUID } from 'node:crypto';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type FolderSyncOperation,
  FolderSyncOperationSchema,
  FolderSyncReceiptSchema,
} from '@inkeep/openknowledge-core/public-api';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { stageFileContentInto } from '../staged-file-content.ts';
import { type DocId, parseDocId } from '../storage/doc-id.ts';
import type {
  FolderSyncDocumentObservation,
  FolderSyncOperationRecord,
} from '../storage/folder-sync-store.ts';
import type { ExecCatalogPlan, ExecCatalogRequest } from '../storage/providers.ts';
import { DOCUMENT_FOLDER_SYNC_EXECUTORS } from './document-operations.ts';
import { DOCUMENT_FOLDER_SYNC_EXECUTION } from './execution.ts';
import {
  createFolderSyncOperations,
  type FolderSyncHost,
  type FolderSyncJob,
  type FolderSyncTerminalRecord,
  sourceDigest,
} from './operations.ts';
import { documentVersion, pathVersion } from './versions.ts';

const OLD_DOCUMENT = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01';
const IMPORTED_ASSET = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a02';
const REPLACEMENT_PAGE = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a04';

const BRAIN = 'project';
const REF = {
  bindingId: 'binding',
  incarnationId: 'incarnation',
  batchId: 'batch',
  operationId: 'operation',
  operationHash: `sha256:${'b'.repeat(64)}`,
};

function snapshot(version: string) {
  return { kind: 'snapshot' as const, version };
}

async function runSourceOnlyTransition(input: {
  readonly initialPath: string;
  readonly operationPath?: string;
  readonly destinationPath?: string;
  readonly initialSource: string;
  readonly intendedSource?: string;
}) {
  const persisted = new Y.Doc();
  onTestFinished(() => persisted.destroy());
  stageFileContentInto(persisted, input.initialSource);
  let observed = {
    docId: OLD_DOCUMENT,
    epoch: 'epoch',
    headSeq: 1,
    pathRevision: 1,
    deleted: false,
    parentFolderId: null,
    path: input.initialPath,
  };
  const emptyPath = { parent: { kind: 'root' as const }, occupant: null };
  const operation: FolderSyncOperation = FolderSyncOperationSchema.parse(
    input.destinationPath === undefined
      ? {
          operationId: REF.operationId,
          kind: 'document_update',
          dependsOn: [],
          guards: [],
          path: input.operationPath ?? input.initialPath,
          item: {
            resource: { kind: 'document', itemId: OLD_DOCUMENT },
            expected: snapshot(documentVersion(BRAIN, observed)),
          },
          content: sourceDigest(input.intendedSource ?? input.initialSource),
        }
      : {
          operationId: REF.operationId,
          kind: 'document_rename',
          dependsOn: [],
          guards: [],
          fromPath: input.initialPath,
          toPath: input.destinationPath,
          item: {
            resource: { kind: 'document', itemId: OLD_DOCUMENT },
            expected: snapshot(documentVersion(BRAIN, observed)),
          },
          destination: {
            resource: { kind: 'path', path: input.destinationPath, parent: { kind: 'root' } },
            predicate: 'absent',
            expected: snapshot(pathVersion(BRAIN, emptyPath)),
          },
          effects: { createsFolders: [] },
        },
  );
  let outcome: FolderSyncTerminalRecord | undefined;
  const writes: string[] = [];
  const runExecCommit: FolderSyncHost['registry']['runExecCommit'] = async (commit, request) =>
    commit({
      ok: true,
      docIds: new Map([
        [
          request.renamedDocs[0]?.to ?? storedDocumentPath(observed.path),
          { id: OLD_DOCUMENT, epoch: 'epoch' },
        ],
      ]),
      sql: () => {
        const rename = request.renamedDocs[0];
        if (rename)
          observed = {
            ...observed,
            path: input.destinationPath ?? observed.path,
            pathRevision: observed.pathRevision + 1,
          };
      },
      settle: () => ({
        removedDocs: [],
        deletedDocs: [],
        deletedAssets: [],
        discardedUploads: [],
        movedDocs: [],
      }),
    });
  const commitStagedWrites: FolderSyncHost['persistence']['commitStagedWrites'] = async (
    commit,
  ) => {
    for (const write of commit.writes) {
      writes.push(write.documentName);
      Y.applyUpdate(persisted, write.update);
    }
    commit.catalog?.sql(undefined);
    commit.catalog?.complete?.(undefined);
    return { kind: 'committed', committed: [], unsettled: [] };
  };
  const conditional: FolderSyncHost['conditional'] = async (_request, work) => ({
    ok: true,
    value: await work({
      owner: {},
      witness: () => ({
        ok: true,
        witness: { head: { epoch: 'epoch', seq: 1 }, persistence: 'settled' },
      }),
      resident: () => undefined,
      unload: async () => {},
    } as never),
  });
  const host = {
    projectId: BRAIN,
    store: {
      observe: async (read: (transaction: unknown) => unknown) => read(undefined),
      write: async (_authority: unknown, body: (transaction: unknown) => unknown) =>
        body(undefined),
      catalog: {
        document: () => observed,
        asset: () => undefined,
        path: (_transaction: unknown, path: string) => {
          if (path === observed.path)
            return {
              parent: { kind: 'root' as const },
              occupant: { kind: 'document' as const, itemId: OLD_DOCUMENT },
            };
          return emptyPath;
        },
        ancestors: () => [],
      },
      fence: {
        assertOperationExecutable: () => ({
          ref: REF,
          kind: operation.kind,
          descriptor: JSON.stringify(operation),
          sequence: 1,
          executionGeneration: 1,
          dependencies: [],
          produced: [],
        }),
        recordOperationReceipt: (_transaction: unknown, record: { receipt: unknown }) => {
          outcome = {
            operationId: REF.operationId,
            operationHash: REF.operationHash,
            kind: operation.kind,
            state: 'applied',
            cleanup: 'complete',
            receipt: FolderSyncReceiptSchema.parse(record.receipt),
          };
        },
        readOperationOutcome: () => outcome,
        completeOperationCleanup: () => {},
        recordOperationRefusal: () => {},
        readPredecessorPostState: () => {
          throw new Error('No predecessor is expected');
        },
      },
    },
    registry: {
      idForPath: () => OLD_DOCUMENT,
      pathForId: () => observed.path,
      resolvePath: () => undefined,
      runExecCommit,
    },
    persistence: {
      replayStoredState: async (_name: string, into: Y.Doc) => {
        Y.applyUpdate(into, Y.encodeStateAsUpdate(persisted));
        return { ok: true as const, version: { epoch: 'epoch', seq: 1 } };
      },
      commitStagedWrites,
    },
    conditional,
    settle: async () => [],
    settleReceivedEdits: async () => {},
    residentName: () => undefined,
    unloadResident: async () => {},
  } as unknown as FolderSyncHost;
  const executor = DOCUMENT_FOLDER_SYNC_EXECUTORS[operation.kind];
  if (executor === undefined) throw new Error(`${operation.kind} executor is unavailable`);
  const result = await executor.run({
    host,
    ref: REF,
    executable: host.store.fence.assertOperationExecutable(undefined, REF),
    operation,
    source: input.intendedSource,
    content:
      input.intendedSource === undefined
        ? undefined
        : { kind: 'document', source: input.intendedSource },
    principalId: 'owner',
    authority: undefined,
    isAuthorityRefusal: () => false,
    attribution: { actor: 'owner', session: 'folder-sync', summary: undefined },
  } as FolderSyncJob);
  expect(result.kind).toBe('outcome');
  return { persisted, writes, outcome };
}

test('a nonresident text update clears stale Markdown state without changing source bytes', async () => {
  const intended = '\uFEFF# Configuration\r\n\tprint("exact")';
  const run = await runSourceOnlyTransition({
    initialPath: 'script.py',
    initialSource: '# Old Markdown\n',
    intendedSource: intended,
  });
  expect(run.persisted.getText('source').toString()).toBe(intended);
  expect(run.persisted.getXmlFragment('default').length).toBe(0);
  expect(run.writes).toEqual(['script.py']);
});

test('an update of a page stored under its decomposed (NFD) name reports the composed (NFC) path', async () => {
  const run = await runSourceOnlyTransition({
    initialPath: 'Café.md'.normalize('NFD'),
    operationPath: 'Café.md'.normalize('NFC'),
    initialSource: '# Café\n',
    intendedSource: '# Café\n\nedited\n',
  });
  expect(run.outcome?.state).toBe('applied');
  expect(run.outcome?.state === 'applied' && run.outcome.receipt.result).toMatchObject({
    state: 'present',
    path: 'Café.md'.normalize('NFC'),
  });
});

test('a nonresident Markdown-to-text rename clears stale Markdown state without changing source bytes', async () => {
  const source = '\uFEFF# Heading\r\n\r\n\tBody';
  const run = await runSourceOnlyTransition({
    initialPath: 'script.md',
    destinationPath: 'script.py',
    initialSource: source,
  });
  expect(run.persisted.getText('source').toString()).toBe(source);
  expect(run.persisted.getXmlFragment('default').length).toBe(0);
  expect(run.writes).toEqual(['script.py']);
});

test('document-create cleanup owns the old text resident without unloading a replacement page', async () => {
  let oldResident = true;
  let replacementResident = false;
  const ownedUnload = vi.fn(async (id: string) => {
    if (id === OLD_DOCUMENT) oldResident = false;
  });
  const unloadResident = vi.fn();
  const completeOperationCleanup = vi.fn();
  let conditionalRequest: Parameters<FolderSyncHost['conditional']>[0] | undefined;
  const conditional: FolderSyncHost['conditional'] = async (request, work) => {
    conditionalRequest = request;
    const value = await work({ unload: ownedUnload } as never);
    replacementResident = true;
    return { ok: true, value };
  };
  const host = {
    registry: {
      pathForId: (id: string) => (id === REPLACEMENT_PAGE ? 'README.md' : undefined),
    },
    conditional,
    residentName: (id: string) => {
      if (id === OLD_DOCUMENT && oldResident) return 'README';
      if (id === REPLACEMENT_PAGE && replacementResident) return 'README.md';
      return undefined;
    },
    unloadResident,
    store: {
      write: async (_authority: unknown, body: (transaction: unknown) => unknown) =>
        body(undefined),
      fence: { completeOperationCleanup },
    },
  } as FolderSyncHost;
  const record: Extract<FolderSyncTerminalRecord, { readonly state: 'applied' }> = {
    operationId: 'operation',
    operationHash: `sha256:${'a'.repeat(64)}`,
    kind: 'document_create',
    state: 'applied',
    cleanup: 'pending',
    receipt: FolderSyncReceiptSchema.parse({
      item: { kind: 'asset', itemId: IMPORTED_ASSET },
      result: { state: 'present', path: 'README', version: 'asset-version' },
      produced: [
        {
          resource: { kind: 'document', itemId: OLD_DOCUMENT },
          version: 'document-version',
        },
        {
          resource: { kind: 'path', path: 'README', parent: { kind: 'root' } },
          version: 'asset-path-version',
        },
        {
          resource: { kind: 'path', path: 'README.md', parent: { kind: 'root' } },
          version: 'path-version',
        },
      ],
      commitId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a03',
    }),
  };
  const executor = DOCUMENT_FOLDER_SYNC_EXECUTORS.document_create;
  if (executor === undefined) throw new Error('document-create executor is unavailable');
  await executor.retryCleanup(
    host,
    {
      bindingId: 'binding',
      incarnationId: 'incarnation',
      batchId: 'batch',
      operationId: 'operation',
      operationHash: record.operationHash,
    },
    record,
  );
  expect(conditionalRequest).toEqual({
    docs: [{ id: OLD_DOCUMENT, name: 'README' }],
    namespaces: ['README.md'],
  });
  expect(ownedUnload).toHaveBeenCalledWith(OLD_DOCUMENT);
  expect(unloadResident).not.toHaveBeenCalled();
  expect(host.residentName(REPLACEMENT_PAGE)).toBe('README.md');
  expect(completeOperationCleanup).toHaveBeenCalledWith(undefined, {
    bindingId: 'binding',
    batchId: 'batch',
    operationId: 'operation',
  });
});

const LINE = 100;
const CAP = 1_000;
const EXISTING = parseDocId(randomUUID());
const ref = {
  bindingId: randomUUID(),
  incarnationId: randomUUID(),
  batchId: randomUUID(),
  operationId: 'operation',
  operationHash: 'hash',
};

interface Limits {
  readonly pageGrowthLimit?: number;
  readonly maxDocBytes?: number;
  readonly quarantined?: true;
}

interface StoredDocument {
  observation: FolderSyncDocumentObservation;
  state: Uint8Array;
}

function sourceState(source: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('source').insert(0, source);
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return state;
}

function cloud(existingSource: string | undefined, limits: Limits, existingPath = 'note.md') {
  const documents = new Map<string, StoredDocument>();
  if (existingSource !== undefined)
    documents.set(EXISTING, {
      observation: {
        docId: EXISTING,
        epoch: 'epoch',
        headSeq: 1,
        pathRevision: 0,
        deleted: false,
        parentFolderId: null,
        path: existingPath,
      },
      state: sourceState(existingSource),
    });
  const byPath = (path: string) =>
    [...documents.values()].find(({ observation }) => observation.path === path);
  let outcome: FolderSyncOperationRecord | undefined;
  let descriptor = '';
  const identity = () => ({
    operationId: ref.operationId,
    operationHash: ref.operationHash,
    kind: JSON.parse(descriptor).kind,
  });
  const catalog = {
    document: (_: unknown, docId: string) => documents.get(docId)?.observation,
    asset: () => undefined,
    path: (_: unknown, path: string) => {
      const occupant = byPath(path)?.observation.docId;
      return {
        parent: { kind: 'root' as const },
        occupant: occupant === undefined ? null : { kind: 'document' as const, itemId: occupant },
      };
    },
    ancestors: () => [],
  };
  const host = {
    projectId: BRAIN,
    ...(limits.maxDocBytes === undefined ? {} : { maxDocBytes: limits.maxDocBytes }),
    store: {
      catalog,
      readBinding: async () => ({ incarnationId: ref.incarnationId }),
      observe: async <T>(read: (transaction: unknown) => T) => read(undefined),
      write: async <T>(_: unknown, body: (transaction: unknown) => T) => body(undefined),
      fence: {
        assertOperationExecutable: () => ({
          ref,
          kind: JSON.parse(descriptor).kind,
          descriptor,
          sequence: 1,
          executionGeneration: 1,
          dependencies: [],
          produced: [],
        }),
        recordOperationReceipt: (
          _: unknown,
          record: { receipt: never; cleanup: 'pending' | 'complete' },
        ) => {
          outcome = { ...identity(), state: 'applied', ...record };
        },
        recordOperationRefusal: (
          _: unknown,
          record: { reason: Extract<FolderSyncOperationRecord, { state: 'refused' }>['reason'] },
        ) => {
          outcome = { ...identity(), state: 'refused', reason: record.reason, cleanup: 'none' };
        },
        readOperationOutcome: () => outcome,
        completeOperationCleanup: () => {},
      },
    },
    registry: {
      idForPath: (path: DocumentPath) => byPath(path)?.observation.docId as DocId | undefined,
      pathForId: (id: DocId) => documents.get(id)?.observation.path as DocumentPath | undefined,
      runExecCommit: async <T>(
        commit: (plan: ExecCatalogPlan) => Promise<T>,
        request: ExecCatalogRequest,
      ) => {
        for (const path of request.createdDocs)
          if (!validateDestinationPath(path).ok)
            return commit({ ok: false, reason: 'invalid-name', subject: path });
        const created = request.createdDocs.map((path) => ({
          path,
          id: parseDocId(randomUUID()),
        }));
        return commit({
          ok: true,
          docIds: new Map(created.map(({ path, id }) => [path, { id, epoch: 'epoch' }])),
          sql: () => {
            for (const { path, id } of created)
              documents.set(id, {
                observation: {
                  docId: id,
                  epoch: 'epoch',
                  headSeq: 0,
                  pathRevision: 0,
                  deleted: false,
                  parentFolderId: null,
                  path,
                },
                state: sourceState(''),
              });
          },
          settle: () => ({}) as never,
        });
      },
    },
    persistence: {
      ...(limits.pageGrowthLimit === undefined ? {} : { pageGrowthLimit: limits.pageGrowthLimit }),
      readStoredHead: async () => undefined,
      replayStoredState: async (name: DocumentPath, into: Y.Doc) => {
        const stored = byPath(name);
        if (stored === undefined) return { ok: false, reason: 'not-found' };
        if (limits.quarantined === true)
          return { ok: false, reason: 'version-unreadable', cause: 'quarantined' };
        Y.applyUpdate(into, stored.state);
        return {
          ok: true,
          version: { epoch: stored.observation.epoch, seq: stored.observation.headSeq },
        };
      },
      commitStagedWrites: async (commit: {
        writes: readonly { documentName: DocumentPath; update: Uint8Array }[];
        catalog?: { sql(t: unknown): void; complete?(t: unknown): void };
      }) => {
        commit.catalog?.sql(undefined);
        for (const { documentName, update } of commit.writes) {
          const stored = byPath(documentName);
          if (stored === undefined) throw new Error(`no document named ${documentName}`);
          stored.state = Y.mergeUpdates([stored.state, update]);
          stored.observation = {
            ...stored.observation,
            headSeq: stored.observation.headSeq + 1,
          };
        }
        commit.catalog?.complete?.(undefined);
        return { kind: 'committed', committed: [], unsettled: [] };
      },
    },
    conditional: async <T>(_: unknown, work: (owned: unknown) => Promise<T>) => ({
      ok: true,
      value: await work({
        witness: (id: DocId) => ({
          ok: true,
          witness: {
            head: {
              epoch: 'epoch',
              seq: documents.get(id)?.observation.headSeq ?? 0,
            },
          },
        }),
        resident: () => undefined,
      }),
    }),
    settle: async () => [],
    settleReceivedEdits: async () => {},
    residentName: () => undefined,
    unloadResident: async () => {},
  } as unknown as FolderSyncHost;

  const operations = createFolderSyncOperations(
    host,
    DOCUMENT_FOLDER_SYNC_EXECUTION,
    DOCUMENT_FOLDER_SYNC_EXECUTORS,
  );
  const execute = async (operation: FolderSyncOperation, source: string) => {
    descriptor = JSON.stringify(operation);
    outcome = undefined;
    return operations.execute({
      principalId: 'owner',
      ref,
      content: { kind: 'document', source },
    });
  };
  const sourceAt = (path: string) => {
    const stored = byPath(path);
    if (stored === undefined) return undefined;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, stored.state);
    const source = doc.getText('source').toString();
    doc.destroy();
    return source;
  };

  return {
    sourceAt,
    update: (source: string) => {
      const stored = documents.get(EXISTING);
      if (stored === undefined) throw new Error('no existing document to update');
      return execute(
        {
          kind: 'document_update',
          operationId: ref.operationId,
          dependsOn: [],
          guards: [],
          path: stored.observation.path,
          item: {
            resource: { kind: 'document', itemId: EXISTING },
            expected: { kind: 'snapshot', version: documentVersion(BRAIN, stored.observation) },
          },
          content: sourceDigest(source),
        },
        source,
      );
    },
    textSiblingGuards: (): FolderSyncOperation['guards'] => {
      const sibling = documents.get(EXISTING);
      if (sibling === undefined) throw new Error('no text sibling to replace');
      const { path } = sibling.observation;
      return [
        {
          resource: { kind: 'document', itemId: EXISTING },
          expected: { kind: 'snapshot', version: documentVersion(BRAIN, sibling.observation) },
        },
        {
          resource: { kind: 'path', path, parent: { kind: 'root' } },
          expected: {
            kind: 'snapshot',
            version: pathVersion(BRAIN, catalog.path(undefined, path)),
          },
        },
      ];
    },
    create: (path: string, source: string, guards: FolderSyncOperation['guards'] = []) =>
      execute(
        {
          kind: 'document_create',
          operationId: ref.operationId,
          dependsOn: [],
          guards,
          path,
          destination: {
            resource: { kind: 'path', path, parent: { kind: 'root' } },
            predicate: 'absent',
            expected: {
              kind: 'snapshot',
              version: pathVersion(BRAIN, { parent: { kind: 'root' }, occupant: null }),
            },
          },
          effects: { createsFolders: [] },
          content: sourceDigest(source),
        },
        source,
      ),
  };
}

const bytes = (count: number) => 'x'.repeat(count);

function stateOf(result: Awaited<ReturnType<ReturnType<typeof cloud>['update']>>) {
  if (result.kind !== 'outcome') throw new Error(`no terminal outcome: ${JSON.stringify(result)}`);
  return result.record.state === 'refused'
    ? { state: 'refused', reason: result.record.reason }
    : { state: result.record.state };
}

test('a new nonportable page is refused as an invalid name on an unoccupied path', async () => {
  const brain = cloud(undefined, {});
  expect(stateOf(await brain.create('CON.md', 'text'))).toEqual({
    state: 'refused',
    reason: 'invalid_name',
  });
  expect(brain.sourceAt('CON.md')).toBeUndefined();
});

describe('folder sync document size', () => {
  test('a create over the page line is refused and writes nothing', async () => {
    const brain = cloud(undefined, { pageGrowthLimit: LINE, maxDocBytes: CAP });
    expect(stateOf(await brain.create('big.md', bytes(LINE + 1)))).toEqual({
      state: 'refused',
      reason: 'document_too_large',
    });
    expect(brain.sourceAt('big.md')).toBeUndefined();
  });

  test('a text file create over the page line is refused and writes nothing', async () => {
    const brain = cloud(undefined, { pageGrowthLimit: LINE, maxDocBytes: CAP });
    expect(stateOf(await brain.create('big.txt', bytes(LINE + 1)))).toEqual({
      state: 'refused',
      reason: 'document_too_large',
    });
    expect(brain.sourceAt('big.txt')).toBeUndefined();
  });

  test('a page create that replaces a text sibling is refused over the line and keeps the text file', async () => {
    const brain = cloud(bytes(10), { pageGrowthLimit: LINE, maxDocBytes: CAP }, 'README');
    expect(
      stateOf(await brain.create('README.md', bytes(LINE + 1), brain.textSiblingGuards())),
    ).toEqual({ state: 'refused', reason: 'document_too_large' });
    expect(brain.sourceAt('README')).toBe(bytes(10));
    expect(brain.sourceAt('README.md')).toBeUndefined();
  });

  test('an update of a page quarantined after crashing the brain is refused as too large', async () => {
    const brain = cloud(bytes(10), {
      pageGrowthLimit: LINE,
      maxDocBytes: CAP,
      quarantined: true,
    });
    expect(stateOf(await brain.update(bytes(20)))).toEqual({
      state: 'refused',
      reason: 'document_too_large',
    });
    expect(brain.sourceAt('note.md')).toBe(bytes(10));
  });

  test('a create at the page line is applied', async () => {
    const brain = cloud(undefined, { pageGrowthLimit: LINE, maxDocBytes: CAP });
    expect(stateOf(await brain.create('fits.md', bytes(LINE)))).toEqual({ state: 'applied' });
    expect(brain.sourceAt('fits.md')).toBe(bytes(LINE));
  });

  test('an update that grows a page past the line is refused and keeps the cloud source', async () => {
    const brain = cloud(bytes(10), { pageGrowthLimit: LINE, maxDocBytes: CAP });
    expect(stateOf(await brain.update(bytes(LINE + 1)))).toEqual({
      state: 'refused',
      reason: 'document_too_large',
    });
    expect(brain.sourceAt('note.md')).toBe(bytes(10));
  });

  test('a text file update that grows past the line is refused and keeps the cloud source', async () => {
    const brain = cloud(bytes(10), { pageGrowthLimit: LINE, maxDocBytes: CAP }, 'notes.txt');
    expect(stateOf(await brain.update(bytes(LINE + 1)))).toEqual({
      state: 'refused',
      reason: 'document_too_large',
    });
    expect(brain.sourceAt('notes.txt')).toBe(bytes(10));
  });

  test('an update that grows an already oversized page is refused', async () => {
    const brain = cloud(bytes(LINE + 50), { pageGrowthLimit: LINE, maxDocBytes: CAP });
    expect(stateOf(await brain.update(bytes(LINE + 60)))).toEqual({
      state: 'refused',
      reason: 'document_too_large',
    });
    expect(brain.sourceAt('note.md')).toBe(bytes(LINE + 50));
  });

  test('an update that shrinks an oversized page is applied even while it stays over the line', async () => {
    const brain = cloud(bytes(LINE + 50), { pageGrowthLimit: LINE, maxDocBytes: CAP });
    expect(stateOf(await brain.update(bytes(LINE + 20)))).toEqual({ state: 'applied' });
    expect(brain.sourceAt('note.md')).toBe(bytes(LINE + 20));
  });

  test('an update at the line is applied', async () => {
    const brain = cloud(bytes(10), { pageGrowthLimit: LINE, maxDocBytes: CAP });
    expect(stateOf(await brain.update(bytes(LINE)))).toEqual({ state: 'applied' });
    expect(brain.sourceAt('note.md')).toBe(bytes(LINE));
  });

  test('an update over the document cap is refused even where no page line applies', async () => {
    const brain = cloud(bytes(CAP + 500), { maxDocBytes: CAP });
    expect(stateOf(await brain.update(bytes(CAP + 1)))).toEqual({
      state: 'refused',
      reason: 'document_too_large',
    });
    expect(brain.sourceAt('note.md')).toBe(bytes(CAP + 500));
  });

  test('without a page line or a cap the host applies any size, as local brains do', async () => {
    const brain = cloud(bytes(10), {});
    expect(stateOf(await brain.update(bytes(LINE * 3)))).toEqual({ state: 'applied' });
    expect(brain.sourceAt('note.md')).toBe(bytes(LINE * 3));
  });
});
