import { describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { createDocExtensions } from '../doc-extensions.ts';
import type {
  CatalogSnapshotEntry,
  DocFileSuffix,
  DocMutationAttribution,
  ExecCatalogPlan,
  ExecCatalogRequest,
  FolderNode,
  StagedWritesCommit,
} from '../storage/providers.ts';
import { createStoreDuplicate, type StoreDuplicateDeps } from './store-duplicate.ts';
import { createStoreFileOps } from './store-file-ops.ts';

const docExtensions = createDocExtensions();

const attribution: DocMutationAttribution = {
  actor: 'principal-tester',
  session: 'test-session',
  summary: undefined,
};

interface FakeStore {
  readonly docs: Map<string, { suffix: DocFileSuffix; content: string }>;
  readonly folders: Set<string>;
  readonly assets: Map<string, { ext: string; byteLength: number }>;
}

interface Recorded {
  readonly catalog: ExecCatalogRequest;
  readonly commit: StagedWritesCommit;
}

function textOf(update: Uint8Array): string {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    return doc.getText('source').toString();
  } finally {
    doc.destroy();
  }
}

function harness(
  store: FakeStore,
  overrides: {
    planRefusal?: Extract<ExecCatalogPlan, { ok: false }>['reason'];
    commitDuplicate?: boolean;
    maxDocBytes?: number;
    maxDocs?: number;
    settleThrows?: boolean;
    settle?: StoreDuplicateDeps['settle'];
    idOf?: Map<string, string>;
    beforeCommit?: () => void;
  } = {},
): {
  duplicate: ReturnType<typeof createStoreDuplicate>;
  recorded: Recorded[];
  settled: string[][];
} {
  const recorded: Recorded[] = [];
  const settled: string[][] = [];

  const deps: StoreDuplicateDeps = {
    registry: {
      idForName: (name) =>
        store.docs.has(name) ? (overrides.idOf?.get(name) ?? `id-${name}`) : undefined,
      folderGraph: (): readonly FolderNode[] =>
        [...store.folders].map((path) => {
          const assets = [...store.assets].filter(
            ([assetPath]) =>
              assetPath.startsWith(`${path}/`) && !assetPath.slice(path.length + 1).includes('/'),
          );
          return {
            path,
            childFolders: [...store.folders].filter(
              (candidate) =>
                candidate.startsWith(`${path}/`) && !candidate.slice(path.length + 1).includes('/'),
            ),
            docs: [...store.docs.keys()].filter(
              (name) => name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes('/'),
            ),
            ...(assets.length === 0
              ? {}
              : {
                  assets: assets.map(([assetPath, entry]) => ({
                    path: assetPath,
                    ext: entry.ext,
                    byteLength: entry.byteLength,
                    updatedAt: 1_700_000_000_000,
                  })),
                }),
          };
        }),
      catalogSnapshot: (): readonly CatalogSnapshotEntry[] =>
        [...store.docs].map(([name, entry]) => ({
          id: `id-${name}`,
          name,
          suffix: entry.suffix,
          canonicalPath: `${name}${entry.suffix}`,
        })),
      runExecCommit: async (commit, catalog) => {
        overrides.beforeCommit?.();
        if (overrides.planRefusal)
          return commit({ ok: false, reason: overrides.planRefusal, subject: 'subject' });
        return commit({
          ok: true,
          docIds: new Map(
            catalog.createdDocs.map(({ name }) => [name, { id: `id-${name}`, epoch: 'e1' }]),
          ),
          sql: () => {},
          settle: () => ({
            removedDocs: [],
            deletedDocs: [],
            deletedAssets: [],
            discardedUploads: [],
            movedDocs: [],
          }),
        });
      },
    },
    readService: {
      readDoc: async (name) => {
        const entry = store.docs.get(name);
        if (!entry) return { ok: false, reason: 'not-found' };
        return { ok: true, content: entry.content, docExt: entry.suffix, lifecycle: null };
      },
    },
    persistence: {
      commitStagedWrites: async (commit) => {
        recorded.push({ catalog: lastCatalog, commit });
        if (overrides.commitDuplicate)
          return {
            kind: 'duplicate',
            duplicateOf: { committedAt: 0, command: commit.command, documentNames: [] },
          };
        for (const write of commit.writes)
          store.docs.set(write.documentName, {
            suffix: '.md',
            content: textOf(write.update),
          });
        return { kind: 'committed', committed: [], unsettled: [] };
      },
    },
    residents: { open: async () => undefined, unload: async () => {} },
    agentCreates: { recordAgentCreate: () => {} },
    settle: async (settlement) => {
      settled.push([...settlement.created]);
      if (overrides.settleThrows) throw new Error('settle exploded');
      return (await overrides.settle?.(settlement)) ?? [];
    },
    ...(overrides.maxDocBytes === undefined ? {} : { maxDocBytes: overrides.maxDocBytes }),
    ...(overrides.maxDocs === undefined ? {} : { maxDocs: overrides.maxDocs }),
  };

  let lastCatalog: ExecCatalogRequest = {
    deletedDocs: [],
    deletedFolders: [],
    renamedDocs: [],
    createdFolders: [],
    createdDocs: [],
    createdAssets: [],
    attribution,
  };
  const registry = deps.registry;
  const wrapped: StoreDuplicateDeps = {
    ...deps,
    registry: {
      ...registry,
      runExecCommit: (commit, catalog) => {
        lastCatalog = catalog;
        return registry.runExecCommit(commit, catalog);
      },
    },
  };
  return { duplicate: createStoreDuplicate(wrapped), recorded, settled };
}

function storeWith(
  docs: readonly [string, DocFileSuffix, string][],
  folders: readonly string[] = [],
  assets: readonly [string, string, number][] = [],
): FakeStore {
  return {
    docs: new Map(docs.map(([name, suffix, content]) => [name, { suffix, content }])),
    folders: new Set(folders),
    assets: new Map(assets.map(([path, ext, byteLength]) => [path, { ext, byteLength }])),
  };
}

describe('store-backed duplicate', () => {
  test('duplicates a file into a copy that carries the source content and suffix', async () => {
    const store = storeWith([['notes/guide', '.md', '# Guide']]);
    const { duplicate, recorded, settled } = harness(store);

    const outcome = await duplicate('file', 'notes/guide', attribution);

    expect(outcome).toEqual({
      ok: true,
      kind: 'file',
      path: 'notes/guide copy',
      duplicatedDocNames: ['notes/guide copy'],
    });
    const [only] = recorded;
    expect(only?.catalog.createdDocs).toEqual([{ name: 'notes/guide copy', suffix: '.md' }]);
    expect(only?.catalog.createdFolders).toEqual([]);
    expect(only?.commit.writes.map((write) => write.documentName)).toEqual(['notes/guide copy']);
    expect(textOf(only?.commit.writes[0]?.update ?? new Uint8Array())).toBe('# Guide');
    expect(settled).toEqual([['notes/guide copy']]);
  });

  test('preserves an .mdx suffix on the duplicate', async () => {
    const store = storeWith([['notes/page', '.mdx', '<Callout />']]);
    const { duplicate, recorded } = harness(store);

    const outcome = await duplicate('file', 'notes/page', attribution);

    expect(outcome.ok).toBe(true);
    expect(recorded[0]?.catalog.createdDocs).toEqual([{ name: 'notes/page copy', suffix: '.mdx' }]);
  });

  test.each([
    ['scripts/run.sh', '', 'scripts/run copy.sh'],
    ['LICENSE', '', 'LICENSE copy.txt'],
    ['notes/report.v1', '.md', 'notes/report.v1 copy'],
  ] as const)(
    'duplicates %s beside its extension while preserving its stored kind',
    async (source, suffix, destination) => {
      const store = storeWith([[source, suffix, 'exact bytes\r\n']]);
      const { duplicate, recorded } = harness(store);

      const outcome = await duplicate('file', source, attribution);

      expect(outcome).toMatchObject({ ok: true, path: destination });
      expect(recorded[0]?.catalog.createdDocs).toEqual([{ name: destination, suffix }]);
      expect(textOf(recorded[0]?.commit.writes[0]?.update ?? new Uint8Array())).toBe(
        'exact bytes\r\n',
      );
    },
  );

  test('numbers repeated bare-name text copies before the generated text extension', async () => {
    const store = storeWith([
      ['LICENSE', '', 'original\r\n'],
      ['LICENSE copy.txt', '', 'first\r\n'],
    ]);
    const { duplicate, recorded } = harness(store);

    const outcome = await duplicate('file', 'LICENSE', attribution);

    expect(outcome).toMatchObject({ ok: true, path: 'LICENSE copy 2.txt' });
    expect(recorded[0]?.catalog.createdDocs).toEqual([{ name: 'LICENSE copy 2.txt', suffix: '' }]);
    expect(textOf(recorded[0]?.commit.writes[0]?.update ?? new Uint8Array())).toBe('original\r\n');
    expect(store.docs.get('LICENSE')?.content).toBe('original\r\n');
  });

  test('allocates the next free copy name when earlier copies exist', async () => {
    const store = storeWith([
      ['notes/guide', '.md', 'a'],
      ['notes/guide copy', '.md', 'b'],
      ['notes/guide copy 2', '.md', 'c'],
    ]);
    const { duplicate } = harness(store);

    const outcome = await duplicate('file', 'notes/guide', attribution);

    expect(outcome).toMatchObject({ ok: true, path: 'notes/guide copy 3' });
  });

  test('duplicates a folder subtree including nested and empty folders', async () => {
    const store = storeWith(
      [
        ['space/top', '.md', 'top'],
        ['space/nested/leaf', '.mdx', 'leaf'],
      ],
      ['space', 'space/nested', 'space/empty'],
    );
    const { duplicate, recorded } = harness(store);

    const outcome = await duplicate('folder', 'space', attribution);

    expect(outcome).toEqual({
      ok: true,
      kind: 'folder',
      path: 'space copy',
      duplicatedDocNames: ['space copy/nested/leaf', 'space copy/top'],
    });
    expect(recorded[0]?.catalog.createdFolders).toEqual([
      'space copy',
      'space copy/nested',
      'space copy/empty',
    ]);
    expect(recorded[0]?.catalog.createdDocs).toEqual([
      { name: 'space copy/top', suffix: '.md' },
      { name: 'space copy/nested/leaf', suffix: '.mdx' },
    ]);
  });

  test('a duplicated folder with no documents still refreshes the listing that shows it', async () => {
    const store = storeWith([], ['space', 'space/empty']);
    const signalFiles = vi.fn();
    const signalContent = vi.fn();
    const fileOps = createStoreFileOps(
      { pathForId: () => undefined, idForName: () => undefined },
      {
        docExtensions,
        recentlyRemovedDocs: undefined,
        captureAndCloseDocuments: async () => {},
        closeUnboundDestinations: async () => {},
        deleteDerivedDocumentsBestEffort: async () => {},
        signalFiles,
        signalContent,
      },
    );
    const { duplicate } = harness(store, { settle: fileOps.settleExecCommit });

    const outcome = await duplicate('folder', 'space', attribution);

    expect(outcome).toMatchObject({ ok: true, path: 'space copy', duplicatedDocNames: [] });
    expect(signalFiles).toHaveBeenCalledOnce();
    expect(signalFiles.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining(['space copy', 'space copy/empty']),
    );
    expect(signalContent).not.toHaveBeenCalled();
  });

  test('a duplicated folder carries its asset rows as copies, staging no bytes for them', async () => {
    const store = storeWith(
      [['space/top', '.md', 'top']],
      ['space', 'space/nested'],
      [
        ['space/beach.png', 'png', 2048],
        ['space/nested/deck.pptx', 'pptx', 9],
      ],
    );
    const { duplicate, recorded } = harness(store);

    const outcome = await duplicate('folder', 'space', attribution);

    expect(outcome).toEqual({
      ok: true,
      kind: 'folder',
      path: 'space copy',
      duplicatedDocNames: ['space copy/top'],
    });
    expect(recorded[0]?.catalog.createdAssets).toEqual([
      { from: 'space/beach.png', to: 'space copy/beach.png' },
      { from: 'space/nested/deck.pptx', to: 'space copy/nested/deck.pptx' },
    ]);
    expect(recorded[0]?.commit.writes.map((write) => write.documentName)).toEqual([
      'space copy/top',
    ]);
  });

  test('a duplicated folder refreshes the listings that show its copied assets', async () => {
    const store = storeWith(
      [],
      ['space', 'space/nested'],
      [
        ['space/beach.png', 'png', 2048],
        ['space/nested/deck.pptx', 'pptx', 9],
      ],
    );
    const signalFiles = vi.fn();
    const fileOps = createStoreFileOps(
      {},
      {
        recentlyRemovedDocs: undefined,
        captureAndCloseDocuments: async () => {},
        closeUnboundDestinations: async () => {},
        deleteDerivedDocumentsBestEffort: async () => {},
        signalFiles,
        signalContent: () => {},
      },
    );
    const { duplicate } = harness(store, { settle: fileOps.settleExecCommit });

    await expect(duplicate('folder', 'space', attribution)).resolves.toMatchObject({ ok: true });
    expect(signalFiles).toHaveBeenCalledOnce();
    expect(signalFiles.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining(['space copy/beach.png', 'space copy/nested/deck.pptx']),
    );
  });

  test('a duplicated file never carries an asset copy', async () => {
    const store = storeWith(
      [['space/top', '.md', 'top']],
      ['space'],
      [['space/beach.png', 'png', 2048]],
    );
    const { duplicate, recorded } = harness(store);

    await expect(duplicate('file', 'space/top', attribution)).resolves.toMatchObject({ ok: true });
    expect(recorded[0]?.catalog.createdAssets).toEqual([]);
  });

  test('refuses a by-ID file duplicate when another document takes the path before the commit', async () => {
    const store: FakeStore = {
      docs: new Map([['notes', { suffix: '.md', content: 'replacement body' }]]),
      folders: new Set(),
      assets: new Map(),
    };
    const idOf = new Map<string, string>();
    const { duplicate, recorded } = harness(store, {
      idOf,
      beforeCommit: () => idOf.set('notes', 'id-replacement'),
    });

    const outcome = await duplicate('file', 'notes', attribution, undefined, undefined, 'id-notes');

    expect(outcome).toEqual({ ok: false, reason: 'not-found' });
    expect(recorded).toEqual([]);
    expect([...store.docs.keys()]).toEqual(['notes']);
  });

  test('refuses a by-ID file duplicate whose content was read while another document held the path', async () => {
    const store: FakeStore = {
      docs: new Map([['notes', { suffix: '.md', content: 'replacement body' }]]),
      folders: new Set(),
      assets: new Map(),
    };
    const idOf = new Map<string, string>([['notes', 'id-replacement']]);
    const { duplicate, recorded } = harness(store, {
      idOf,
      beforeCommit: () => idOf.set('notes', 'id-notes'),
    });

    const outcome = await duplicate('file', 'notes', attribution, undefined, undefined, 'id-notes');

    expect(outcome).toEqual({ ok: false, reason: 'not-found' });
    expect(recorded).toEqual([]);
  });

  test('duplicates a by-ID file whose path still holds that document', async () => {
    const store: FakeStore = {
      docs: new Map([['notes', { suffix: '.md', content: 'body' }]]),
      folders: new Set(),
      assets: new Map(),
    };
    const { duplicate } = harness(store);

    const outcome = await duplicate('file', 'notes', attribution, undefined, undefined, 'id-notes');

    expect(outcome).toMatchObject({ ok: true, path: 'notes copy' });
  });

  test('refuses a missing source', async () => {
    const { duplicate } = harness(storeWith([]));
    await expect(duplicate('file', 'nope', attribution)).resolves.toEqual({
      ok: false,
      reason: 'not-found',
    });
  });

  test('refuses when the kind does not match what the store holds', async () => {
    const store = storeWith([['notes/guide', '.md', 'a']], ['space']);
    const { duplicate } = harness(store);

    await expect(duplicate('folder', 'notes/guide', attribution)).resolves.toEqual({
      ok: false,
      reason: 'type-mismatch',
    });
    await expect(duplicate('file', 'space', attribution)).resolves.toEqual({
      ok: false,
      reason: 'type-mismatch',
    });
  });

  test('refuses a document larger than the per-doc byte budget', async () => {
    const store = storeWith([['notes/big', '.md', 'x'.repeat(64)]]);
    const { duplicate, recorded } = harness(store, { maxDocBytes: 32 });

    await expect(duplicate('file', 'notes/big', attribution)).resolves.toEqual({
      ok: false,
      reason: 'too-large',
      size: { bytes: 64, maxBytes: 32 },
    });
    expect(recorded).toEqual([]);
  });

  test('refuses a folder whose subtree exceeds the doc-count cap', async () => {
    const store = storeWith(
      [
        ['space/a', '.md', 'a'],
        ['space/b', '.md', 'b'],
        ['space/c', '.md', 'c'],
      ],
      ['space'],
    );
    const { duplicate, recorded } = harness(store, { maxDocs: 2 });

    await expect(duplicate('folder', 'space', attribution)).resolves.toEqual({
      ok: false,
      reason: 'too-large',
    });
    expect(recorded).toEqual([]);
  });

  test('maps a catalog refusal onto the matching outcome and stages nothing', async () => {
    const store = storeWith([['notes/guide', '.md', 'a']]);
    for (const [refusal, reason] of [
      ['duplicate', 'already-exists'],
      ['name-collision', 'already-exists'],
      ['reserved-name', 'reserved-name'],
      ['not-found', 'not-found'],
    ] as const) {
      const { duplicate, recorded } = harness(store, { planRefusal: refusal });
      await expect(duplicate('file', 'notes/guide', attribution)).resolves.toEqual({
        ok: false,
        reason,
      });
      expect(recorded).toEqual([]);
    }
  });

  test('reports a replayed command as already-exists rather than a fresh copy', async () => {
    const store = storeWith([['notes/guide', '.md', 'a']]);
    const { duplicate, settled } = harness(store, { commitDuplicate: true });

    await expect(duplicate('file', 'notes/guide', attribution)).resolves.toEqual({
      ok: false,
      reason: 'already-exists',
    });
    expect(settled).toEqual([]);
  });

  test('reports success when post-commit settling fails, because the copies exist', async () => {
    const store = storeWith([['notes/guide', '.md', 'a']]);
    const { duplicate } = harness(store, { settleThrows: true });

    await expect(duplicate('file', 'notes/guide', attribution)).resolves.toEqual({
      ok: true,
      kind: 'file',
      path: 'notes/guide copy',
      duplicatedDocNames: ['notes/guide copy'],
    });
    expect(store.docs.has('notes/guide copy')).toBe(true);
  });

  test('names the command so the ledger records what produced the copies', async () => {
    const store = storeWith([['notes/guide', '.md', 'a']]);
    const { duplicate, recorded } = harness(store);

    await duplicate('file', 'notes/guide', attribution);

    expect(recorded[0]?.commit.command).toBe('duplicate file notes/guide');
    expect(recorded[0]?.commit.attribution).toBe(attribution);
  });
});
