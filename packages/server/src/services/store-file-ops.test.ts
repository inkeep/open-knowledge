import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  assertBrainMutationAuthority,
  type BrainActionAuthority,
  withBrainActionScope,
} from '../brain-action-authority.ts';
import { RecentlyRemovedDocs } from '../recently-removed-docs.ts';
import { parseDocId } from '../storage/doc-id.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import { AgentWriteRefusedError, type LinkRenameWindows } from '../storage/providers.ts';
import { createStoreFileOps, type StoreRegistry } from './store-file-ops.ts';
import {
  rewriteStoreRenameReferences,
  type StoreRenameReferenceDeps,
  tallyStoreRenameReferences,
} from './store-rename-references.ts';

const attribution = { actor: 'principal-test', session: 'test', summary: undefined };

function fixture(
  registry: Omit<StoreRegistry, 'pathForId' | 'idForPath'> &
    Partial<Pick<StoreRegistry, 'pathForId' | 'idForPath'>>,
) {
  const cleanup = {
    recentlyRemovedDocs: new RecentlyRemovedDocs(),
    captureAndCloseDocuments: vi.fn(async () => {}),
    closeUnboundDestinations: vi.fn(async () => {}),
    deleteDerivedDocumentsBestEffort: vi.fn(async () => {}),
    signalFiles: vi.fn(),
    signalComments: () => {},
    signalContent: vi.fn(),
  };
  return {
    ...cleanup,
    operations: createStoreFileOps(
      { pathForId: () => undefined, idForPath: () => undefined, ...registry },
      cleanup,
    ),
  };
}

describe('shared store file operations', () => {
  it.each(['notes.md', 'notes.mdx'])(
    'preserves folder path %s across lifecycle operations',
    async (name) => {
      const createFolder = vi.fn<NonNullable<StoreRegistry['createFolder']>>(async () => ({
        ok: false,
        reason: 'duplicate',
      }));
      const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async () => ({
        ok: true,
        renamed: [],
      }));
      const remove = vi.fn<NonNullable<StoreRegistry['delete']>>(async () => ({
        ok: true,
        deleted: [],
      }));
      const rig = fixture({ createFolder, rename, delete: remove });
      await rig.operations.createFolder?.({ path: name, attribution });
      await rig.operations.rename?.({
        scope: 'subtree',
        from: name,
        to: `moved/${name}`,
        attribution,
      });
      await rig.operations.delete?.({ scope: 'subtree', path: `moved/${name}`, attribution });
      expect(createFolder).toHaveBeenCalledWith({ path: name, attribution });
      expect(rename).toHaveBeenCalledWith({
        scope: 'subtree',
        from: name,
        to: `moved/${name}`,
        attribution,
      });
      expect(remove).toHaveBeenCalledWith({ scope: 'subtree', path: `moved/${name}`, attribution });
    },
  );

  it.each(['../escape', '/absolute', 'bad\\path', '__system__'])(
    'refuses unsafe folder path %s',
    async (name) => {
      const createFolder = vi.fn<NonNullable<StoreRegistry['createFolder']>>();
      const rename = vi.fn<NonNullable<StoreRegistry['rename']>>();
      const remove = vi.fn<NonNullable<StoreRegistry['delete']>>();
      const rig = fixture({ createFolder, rename, delete: remove });
      await expect(rig.operations.createFolder?.({ path: name, attribution })).rejects.toThrow();
      await expect(
        rig.operations.rename?.({ scope: 'subtree', from: 'valid', to: name, attribution }),
      ).rejects.toThrow();
      await expect(
        rig.operations.delete?.({ scope: 'subtree', path: name, attribution }),
      ).rejects.toThrow();
      expect(createFolder).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    },
  );

  it('clears old removal state after create', async () => {
    const rig = fixture({
      create: async (path) => ({ ok: true, path, id: parseDocId('id-a') }),
    });
    rig.recentlyRemovedDocs.setDeleted(storedDocumentPath('a.mdx'));
    await rig.operations.createDocument?.(storedDocumentPath('a.mdx'), attribution);
    expect(rig.recentlyRemovedDocs.has(storedDocumentPath('a.mdx'))).toBe(false);
    expect(rig.signalFiles).toHaveBeenCalledExactlyOnceWith(['a.mdx']);
  });

  it.each([
    ['a text document', 'src/app.ts', 0],
    ['a page', 'notes.md', 1],
  ] as const)(
    '%s created with content holds exactly that source and a fragment only if it is a page',
    async (_kind, path, fragmentLength) => {
      const source = '# Heading\r\n- item\r\n\tindented 😀\r\n';
      const seeds: Uint8Array[] = [];
      const rig = fixture({
        create: async () => ({ ok: false, reason: 'duplicate' }),
        createSeeded: async (_path, _attribution, seed) => {
          seeds.push(seed);
          return { ok: true, path: storedDocumentPath(path), id: parseDocId('id-seeded') };
        },
      });
      const created = await rig.operations.createDocumentWithContent?.(
        storedDocumentPath(path),
        attribution,
        source,
      );
      expect(created?.ok).toBe(true);
      const seeded = new Y.Doc();
      Y.applyUpdate(seeded, seeds[0] ?? new Uint8Array());
      expect(seeded.getText('source').toString()).toBe(source);
      expect(seeded.getXmlFragment('default').length > 0 ? 1 : 0).toBe(fragmentLength);
      seeded.destroy();
    },
  );

  it('a created page takes the path the catalog stored, not the one requested', async () => {
    const rig = fixture({
      create: async () => ({ ok: true, path: storedDocumentPath('a.md'), id: parseDocId('id-a') }),
    });
    rig.recentlyRemovedDocs.setDeleted(storedDocumentPath('a.md'));
    await expect(
      rig.operations.createDocument?.(storedDocumentPath('a.mdx'), attribution),
    ).resolves.toEqual({ ok: true, path: 'a.md', id: parseDocId('id-a') });
    expect(rig.recentlyRemovedDocs.has(storedDocumentPath('a.md'))).toBe(false);
    expect(rig.signalFiles).toHaveBeenCalledExactlyOnceWith(['a.md']);
  });

  it('a restored page clears its removal state and signals the path the catalog holds for it', async () => {
    const rig = fixture({
      restoreDeleted: async () => ({
        ok: true,
        restored: [{ id: parseDocId('id-a'), path: storedDocumentPath('a.mdx') }],
        state: 'restored',
      }),
    });
    rig.recentlyRemovedDocs.setDeleted(storedDocumentPath('a.mdx'));
    await rig.operations.restore?.({
      tombstone: { scope: 'doc', id: parseDocId('id-a'), deletedAt: 1 },
      attribution,
    });
    expect(rig.recentlyRemovedDocs.has(storedDocumentPath('a.mdx'))).toBe(false);
    expect(rig.signalFiles).toHaveBeenCalledWith(['a.mdx']);
  });

  it('a restore that finds its pages already live signals nothing', async () => {
    const rig = fixture({
      restoreDeleted: async () => ({
        ok: true,
        restored: [{ id: parseDocId('id-b'), path: storedDocumentPath('b.md') }],
        state: 'already-live',
      }),
    });
    expect(
      await rig.operations.restore?.({
        tombstone: { scope: 'doc', id: parseDocId('id-b'), deletedAt: 1 },
        attribution,
      }),
    ).toMatchObject({ ok: true, state: 'already-live' });
    expect(rig.signalFiles).not.toHaveBeenCalled();
    expect(rig.signalContent).not.toHaveBeenCalled();
  });

  it('leaves sessions and removal state untouched on rename refusal', async () => {
    const rig = fixture({ rename: async () => ({ ok: false, reason: 'duplicate' }) });
    expect(
      await rig.operations.rename?.({
        scope: 'doc',
        from: storedDocumentPath('a.md'),
        to: storedDocumentPath('b.md'),
        attribution,
      }),
    ).toEqual({ ok: false, reason: 'duplicate' });
    expect(rig.captureAndCloseDocuments).not.toHaveBeenCalled();
    expect(rig.deleteDerivedDocumentsBestEffort).not.toHaveBeenCalled();
    expect(rig.recentlyRemovedDocs.has(storedDocumentPath('a.md'))).toBe(false);
  });

  it('returns a committed rename as applied and finishes bookkeeping when derived cleanup fails', async () => {
    const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async () => ({
      ok: true,
      renamed: [
        {
          id: parseDocId('id-a'),
          from: storedDocumentPath('a.md'),
          to: storedDocumentPath('b.md'),
        },
      ],
    }));
    const rig = fixture({ rename });
    rig.deleteDerivedDocumentsBestEffort.mockRejectedValueOnce(new Error('index unavailable'));
    const result = await rig.operations.rename?.({
      scope: 'doc',
      from: storedDocumentPath('a.md'),
      to: storedDocumentPath('b.md'),
      attribution,
    });
    expect(result).toMatchObject({ ok: true, renamed: [{ from: 'a.md', to: 'b.md' }] });
    expect(result?.ok ? result.cleanupFailures : []).toMatchObject([
      { step: 'derived-index', cause: new Error('index unavailable') },
    ]);
    expect(rig.captureAndCloseDocuments).toHaveBeenCalledWith(['a.md'], 'renamed');
    expect(rig.recentlyRemovedDocs.peek(storedDocumentPath('a.md'))).toMatchObject({
      kind: 'renamed',
      newDocumentPath: 'b.md',
    });
    expect(rig.signalFiles).toHaveBeenCalledOnce();
  });

  it('rejects reserved document names before invoking the registry', async () => {
    const create = vi.fn<NonNullable<StoreRegistry['create']>>();
    const rig = fixture({ create });
    await expect(
      rig.operations.createDocument?.(storedDocumentPath('__system__'), attribution),
    ).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });
});

it('tallies before changing the catalog and serializes through reference persistence', async () => {
  const order: string[] = [];
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async ({ from, to }) => {
    order.push(`catalog:${from}`);
    return {
      ok: true,
      renamed: [
        { id: parseDocId('id-a'), from: storedDocumentPath(from), to: storedDocumentPath(to) },
      ],
    };
  });
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForPath: () => undefined },
    {
      recentlyRemovedDocs: undefined,
      captureAndCloseDocuments: async () => {},
      closeUnboundDestinations: async () => {},
      deleteDerivedDocumentsBestEffort: async () => {},
      signalFiles: () => {},
      signalComments: () => {},
      signalContent: () => {},
      tallyReferences: async (input) => {
        order.push(`tally:${input.requests[0]?.from}`);
        return undefined;
      },
      rewriteReferences: async ([mapping]) => {
        order.push(`rewrite:${mapping?.from}`);
        if (mapping?.from === 'a.md') await blocked;
        return { rewritten: [], skipped: [] };
      },
    },
  );
  const first = operations.rename?.({
    scope: 'doc',
    from: storedDocumentPath('a.md'),
    to: storedDocumentPath('b.md'),
    attribution,
  });
  const second = operations.rename?.({
    scope: 'doc',
    from: storedDocumentPath('b.md'),
    to: storedDocumentPath('c.md'),
    attribution,
  });
  await vi.waitFor(() => expect(order).toContain('rewrite:a.md'));
  expect(order).toEqual(['tally:a.md', 'catalog:a.md', 'rewrite:a.md']);
  release();
  await Promise.all([first, second]);
  expect(order).toEqual([
    'tally:a.md',
    'catalog:a.md',
    'rewrite:a.md',
    'tally:b.md',
    'catalog:b.md',
    'rewrite:b.md',
  ]);
});

it('a retryable links-not-ready tally never commits a rename', async () => {
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>();
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForPath: () => undefined },
    {
      recentlyRemovedDocs: undefined,
      captureAndCloseDocuments: async () => {},
      closeUnboundDestinations: async () => {},
      deleteDerivedDocumentsBestEffort: async () => {},
      signalFiles: () => {},
      signalComments: () => {},
      signalContent: () => {},
      tallyReferences: async () => {
        throw new LinkCandidatesOverCapError('link-index-incomplete', 5_000);
      },
    },
  );
  await expect(
    operations.rename?.({
      scope: 'doc',
      from: storedDocumentPath('a.md'),
      to: storedDocumentPath('b.md'),
      attribution,
    }),
  ).rejects.toBeInstanceOf(LinkCandidatesOverCapError);
  expect(rename).not.toHaveBeenCalled();
});

function recordingWindows(): LinkRenameWindows & { readonly events: string[] } {
  const events: string[] = [];
  return {
    events,
    async open() {
      events.push('open');
      return 'window-1';
    },
    async close(renameId) {
      events.push(`close:${renameId}`);
    },
  };
}

it('a rename over the cap lands without opening a rename window and reports links not rewritten', async () => {
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async () => ({
    ok: true,
    renamed: [
      { id: parseDocId('id-a'), from: storedDocumentPath('a.md'), to: storedDocumentPath('b.md') },
    ],
  }));
  const rewriteReferences = vi.fn(async () => ({ rewritten: [], skipped: [] }));
  const windows = recordingWindows();
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForPath: () => undefined },
    {
      recentlyRemovedDocs: undefined,
      captureAndCloseDocuments: async () => {},
      closeUnboundDestinations: async () => {},
      deleteDerivedDocumentsBestEffort: async () => {},
      signalFiles: () => {},
      signalComments: () => {},
      signalContent: () => {},
      linkRenameWindows: windows,
      tallyReferences: async () => ({ reason: 'too_many_linking_documents', cap: 3 }),
      rewriteReferences,
    },
  );

  const result = await operations.rename?.({
    scope: 'doc',
    from: storedDocumentPath('a.md'),
    to: storedDocumentPath('b.md'),
    attribution,
  });

  expect(result).toEqual({
    ok: true,
    renamed: [{ id: parseDocId('id-a'), from: 'a.md', to: 'b.md' }],
    renamedAssets: [],
    cleanupFailures: [],
    links: {
      rewritten: [],
      skipped: [],
      notRewritten: { reason: 'too_many_linking_documents', cap: 3 },
    },
  });
  expect(rewriteReferences).not.toHaveBeenCalled();
  expect(windows.events).toEqual([]);
});

it('a rename within the cap opens one rename window and closes it after the rewrite', async () => {
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async () => ({
    ok: true,
    renamed: [
      { id: parseDocId('id-a'), from: storedDocumentPath('a.md'), to: storedDocumentPath('b.md') },
    ],
  }));
  const windows = recordingWindows();
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForPath: () => undefined },
    {
      recentlyRemovedDocs: undefined,
      captureAndCloseDocuments: async () => {},
      closeUnboundDestinations: async () => {},
      deleteDerivedDocumentsBestEffort: async () => {},
      signalFiles: () => {},
      signalComments: () => {},
      signalContent: () => {},
      linkRenameWindows: windows,
      tallyReferences: async () => undefined,
      rewriteReferences: async () => {
        windows.events.push('rewrite');
        return {
          rewritten: [{ documentPath: storedDocumentPath('linked.md'), rewrites: 1 }],
          skipped: [],
        };
      },
    },
  );

  const result = await operations.rename?.({
    scope: 'doc',
    from: storedDocumentPath('a.md'),
    to: storedDocumentPath('b.md'),
    attribution,
  });

  expect(result).toMatchObject({
    ok: true,
    links: { rewritten: [{ documentPath: 'linked.md', rewrites: 1 }], skipped: [] },
  });
  expect(windows.events).toEqual(['open', 'rewrite', 'close:window-1']);
});

function linkedPagesRig(options: {
  readonly pages: readonly (readonly [string, string])[];
  readonly failCommits: number;
  readonly unreadable?: string;
}) {
  const sources = new Map(
    options.pages.map(([name, content]) => {
      const source = new Y.Doc();
      source.getText('source').insert(0, content);
      return [storedDocumentPath(name), source];
    }),
  );
  const text = (name: string) =>
    sources.get(storedDocumentPath(name))?.getText('source').toString();
  let commits = 0;
  const deps: StoreRenameReferenceDeps = {
    documents: new Map(),
    documentNames: () => sources.keys(),
    filePaths: () => [],
    textDocumentNames: () => [],
    readStoredHeads: async () =>
      [...sources.keys()].map((name) => ({ name, content: text(name) ?? '', changeKey: '1' })),
    replayStoredState: async (name, into) => {
      if (name === options.unreadable)
        return { ok: false, reason: 'unavailable', cause: 'archive-unreachable' };
      const source = sources.get(name);
      if (source === undefined) return { ok: false, reason: 'not-found' };
      Y.applyUpdate(into, Y.encodeStateAsUpdate(source));
      return { ok: true, version: { epoch: 'test', seq: 1 } };
    },
    commitStagedWrites: async (commit) => {
      commits++;
      if (commits <= options.failCommits)
        throw new AgentWriteRefusedError('project-storage-full', 'no room left');
      for (const write of commit.writes) {
        const source = sources.get(write.documentName);
        if (source === undefined) throw new Error(`unknown page ${write.documentName}`);
        Y.applyUpdate(source, write.update);
      }
      return { kind: 'committed', committed: [], unsettled: [] };
    },
    unloadResidents: async () => {},
  };
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async (request) => {
    const from = storedDocumentPath(request.from);
    const to = storedDocumentPath(request.to);
    const moved = sources.get(from);
    if (moved === undefined) throw new Error(`missing page ${from}`);
    sources.set(to, moved);
    sources.delete(from);
    return { ok: true, renamed: [{ id: parseDocId('moved-page'), from, to }] };
  });
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForPath: () => undefined },
    {
      recentlyRemovedDocs: undefined,
      captureAndCloseDocuments: async () => {},
      closeUnboundDestinations: async () => {},
      deleteDerivedDocumentsBestEffort: async () => {},
      signalFiles: () => {},
      signalComments: () => {},
      signalContent: () => {},
      tallyReferences: (input, renamedAssets, renamedFolders) =>
        tallyStoreRenameReferences(deps, input, renamedAssets, renamedFolders),
      rewriteReferences: (mappings, renamedAssets, renamedFolders, writer, authority) =>
        rewriteStoreRenameReferences(
          deps,
          mappings,
          renamedAssets,
          renamedFolders,
          writer,
          authority,
        ),
    },
  );
  return { text, rename, operations };
}

it('a rename whose link rewrite stopped on full storage lands, reports it, and leaves the next rename free to proceed', async () => {
  const rig = linkedPagesRig({
    pages: [
      ['docs/page.md', '# Page\n'],
      ['docs/second.md', '# Second\n'],
      ['notes/linked.md', 'see [[docs/page]]\n'],
      ['notes/other.md', 'see [[docs/second]]\n'],
    ],
    failCommits: 1,
  });

  const first = await rig.operations.rename?.({
    scope: 'doc',
    from: storedDocumentPath('docs/page.md'),
    to: storedDocumentPath('docs/moved.md'),
    attribution,
  });
  const second = await rig.operations.rename?.({
    scope: 'doc',
    from: storedDocumentPath('docs/second.md'),
    to: storedDocumentPath('docs/final.md'),
    attribution,
  });

  expect(first).toMatchObject({
    ok: true,
    renamed: [{ from: 'docs/page.md', to: 'docs/moved.md' }],
    links: {
      rewritten: [],
      skipped: [],
      notRewritten: { reason: 'storage_full', message: 'no room left' },
    },
  });
  expect(second).toMatchObject({
    ok: true,
    renamed: [{ from: 'docs/second.md', to: 'docs/final.md' }],
    links: { rewritten: [{ documentPath: 'notes/other.md', rewrites: 1 }], skipped: [] },
  });
  expect(rig.rename).toHaveBeenCalledTimes(2);
  expect([rig.text('notes/linked.md'), rig.text('notes/other.md')]).toEqual([
    'see [[docs/page]]\n',
    'see [[docs/final|docs/second]]\n',
  ]);
});

it('a rename after one that skipped an unreadable linking page proceeds and rewrites the rest', async () => {
  const rig = linkedPagesRig({
    pages: [
      ['docs/page.md', '# Page\n'],
      ['notes/linked.md', 'see [[docs/page]]\n'],
      ['notes/other.md', 'see [[docs/page]]\n'],
    ],
    failCommits: 0,
    unreadable: 'notes/linked.md',
  });

  const first = await rig.operations.rename?.({
    scope: 'doc',
    from: storedDocumentPath('docs/page.md'),
    to: storedDocumentPath('docs/moved.md'),
    attribution,
  });
  const second = await rig.operations.rename?.({
    scope: 'doc',
    from: storedDocumentPath('notes/other.md'),
    to: storedDocumentPath('notes/elsewhere.md'),
    attribution,
  });

  expect(first).toMatchObject({
    ok: true,
    links: {
      rewritten: [{ documentPath: 'notes/other.md', rewrites: 1 }],
      skipped: [{ documentPath: 'notes/linked.md', reason: 'unreadable' }],
    },
  });
  expect(second).toMatchObject({
    ok: true,
    renamed: [{ from: 'notes/other.md', to: 'notes/elsewhere.md' }],
    links: { rewritten: [], skipped: [] },
  });
  expect(rig.rename).toHaveBeenCalledTimes(2);
  expect(rig.text('notes/linked.md')).toBe('see [[docs/page]]\n');
});

it('refuses missing authority before generic lifecycle providers and preserves unbound ingress', async () => {
  const create = vi.fn<NonNullable<StoreRegistry['create']>>(async () => ({
    ok: false,
    reason: 'duplicate',
  }));
  const createSeeded = vi.fn<NonNullable<StoreRegistry['createSeeded']>>(async () => ({
    ok: false,
    reason: 'duplicate',
  }));
  const createFolder = vi.fn<NonNullable<StoreRegistry['createFolder']>>(async () => ({
    ok: false,
    reason: 'duplicate',
  }));
  const remove = vi.fn<NonNullable<StoreRegistry['delete']>>(async () => ({
    ok: false,
    reason: 'not-found',
  }));
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async () => ({
    ok: false,
    reason: 'not-found',
  }));
  const restoreDeleted = vi.fn<NonNullable<StoreRegistry['restoreDeleted']>>(async () => ({
    ok: false,
    reason: 'stale',
  }));
  const rig = fixture({
    create,
    createSeeded,
    createFolder,
    delete: remove,
    rename,
    restoreDeleted,
  });
  const access = { require: vi.fn(async () => ({ assertCurrent() {} })) };
  const attempts = [
    () => rig.operations.createDocument?.(storedDocumentPath('a.md'), attribution),
    () =>
      rig.operations.createDocumentWithContent?.(storedDocumentPath('a.md'), attribution, '# A'),
    () => rig.operations.createFolder?.({ path: 'folder', attribution }),
    () => rig.operations.delete?.({ scope: 'doc', path: storedDocumentPath('a.md'), attribution }),
    () =>
      rig.operations.rename?.({
        scope: 'doc',
        from: storedDocumentPath('a.md'),
        to: storedDocumentPath('b.md'),
        attribution,
      }),
    () =>
      rig.operations.restore?.({
        tombstone: { scope: 'doc', id: parseDocId('id-a'), deletedAt: 1 },
        attribution,
      }),
  ];
  for (const attempt of attempts)
    await expect(withBrainActionScope(access, async () => attempt())).rejects.toThrow(
      'missing action authority',
    );
  for (const effect of [create, createSeeded, createFolder, remove, rename, restoreDeleted])
    expect(effect).not.toHaveBeenCalled();
  for (const attempt of attempts) await attempt();
  for (const effect of [create, createSeeded, createFolder, remove, rename, restoreDeleted])
    expect(effect).toHaveBeenCalledOnce();
});

it('a bound rename rewrites links under the authority the request presents', async () => {
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async () => ({
    ok: true,
    renamed: [
      { id: parseDocId('id-a'), from: storedDocumentPath('a.md'), to: storedDocumentPath('b.md') },
    ],
  }));
  const presented: (BrainActionAuthority | undefined)[] = [];
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForPath: () => undefined },
    {
      recentlyRemovedDocs: undefined,
      captureAndCloseDocuments: async () => {},
      closeUnboundDestinations: async () => {},
      deleteDerivedDocumentsBestEffort: async () => {},
      signalFiles: () => {},
      signalComments: () => {},
      signalContent: () => {},
      rewriteReferences: async (_mappings, _assets, _folders, _attribution, authority) => {
        presented.push(authority);
        return {
          rewritten: [{ documentPath: storedDocumentPath('linked.md'), rewrites: 1 }],
          skipped: [],
        };
      },
    },
  );
  const authority = { assertCurrent: vi.fn() };
  const access = { require: async () => authority };
  const request = {
    scope: 'doc' as const,
    from: storedDocumentPath('a.md'),
    to: storedDocumentPath('b.md'),
    attribution,
    authority,
  };

  await expect(
    withBrainActionScope(access, async () =>
      operations.rename?.({ ...request, authority: undefined }),
    ),
  ).rejects.toThrow('missing action authority');
  await expect(
    withBrainActionScope(access, async () => operations.rename?.(request)),
  ).resolves.toMatchObject({
    ok: true,
    links: { rewritten: [{ documentPath: 'linked.md', rewrites: 1 }], skipped: [] },
  });
  expect(rename).toHaveBeenCalledOnce();
  expect(presented).toEqual([authority]);
});

it('rewrites links after a bound exec move under the authority its caller presents, and reports a refusal instead of throwing', async () => {
  const pages = new Map([
    [storedDocumentPath('b.md'), '# Page\n'],
    [storedDocumentPath('linked.md'), 'see [[a]]\n'],
  ]);
  const deps: StoreRenameReferenceDeps = {
    documents: new Map(),
    documentNames: () => pages.keys(),
    filePaths: () => [],
    textDocumentNames: () => [],
    readStoredHeads: async () =>
      [...pages].map(([name, content]) => ({ name, content, changeKey: '1' })),
    replayStoredState: async (name, into) => {
      const source = new Y.Doc();
      source.getText('source').insert(0, pages.get(name) ?? '');
      Y.applyUpdate(into, Y.encodeStateAsUpdate(source));
      source.destroy();
      return { ok: true, version: { epoch: 'test', seq: 1 } };
    },
    commitStagedWrites: async (commit) => {
      assertBrainMutationAuthority(commit.authority);
      return { kind: 'committed', committed: [], unsettled: [] };
    },
    unloadResidents: async () => {},
  };
  const operations = createStoreFileOps(
    { pathForId: () => undefined, idForPath: () => undefined },
    {
      recentlyRemovedDocs: undefined,
      captureAndCloseDocuments: async () => {},
      closeUnboundDestinations: async () => {},
      deleteDerivedDocumentsBestEffort: async () => {},
      signalFiles: () => {},
      signalComments: () => {},
      signalContent: () => {},
      rewriteReferences: (mappings, assets, folders, writer, authority, keepOwnLinks) =>
        rewriteStoreRenameReferences(
          deps,
          mappings,
          assets,
          folders,
          writer,
          authority,
          keepOwnLinks,
        ),
    },
  );
  const authority = { assertCurrent() {} };
  const revoked = new Error('authority revoked');
  const revokedAuthority = {
    assertCurrent() {
      throw revoked;
    },
  };
  const access = { require: async () => authority };
  const relink = (presented: { assertCurrent(): void } | undefined) =>
    withBrainActionScope(access, async () =>
      operations.rewriteRenameReferences?.(
        [{ from: storedDocumentPath('a.md'), to: storedDocumentPath('b.md') }],
        [],
        [],
        attribution,
        new Set(),
        presented,
      ),
    );

  await expect(relink(undefined)).resolves.toEqual({
    rewritten: [],
    skipped: [],
    notRewritten: {
      reason: 'failed',
      message: 'Bound project mutation is missing action authority',
    },
  });
  await expect(relink(revokedAuthority)).resolves.toEqual({
    rewritten: [],
    skipped: [],
    notRewritten: { reason: 'access_refused', refusal: revoked },
  });
  await expect(relink(authority)).resolves.toEqual({
    rewritten: [{ documentPath: 'linked.md', rewrites: 1 }],
    skipped: [],
  });
});

it('a subtree rename rewrites a page whose only link names the moved folder', async () => {
  const oldName = storedDocumentPath('docs/deep/page.md');
  const newName = storedDocumentPath('archive/deep/page.md');
  const linkedName = storedDocumentPath('notes/linked.md');
  const openDoc = (content: string) => {
    const doc = new Y.Doc();
    doc.getText('source').insert(0, content);
    return doc;
  };
  const sources = new Map([
    [oldName, openDoc('# Page\n')],
    [linkedName, openDoc('[d](../docs/) [e](/docs)\n')],
  ]);
  const deps: StoreRenameReferenceDeps = {
    documents: new Map(),
    documentNames: () => sources.keys(),
    filePaths: () => [],
    textDocumentNames: () => [],
    readStoredHeads: async () =>
      [...sources].map(([name, doc]) => ({
        name,
        content: doc.getText('source').toString(),
        changeKey: '1',
      })),
    replayStoredState: async (name, into) => {
      const source = sources.get(name);
      if (source === undefined) return { ok: false, reason: 'not-found' };
      Y.applyUpdate(into, Y.encodeStateAsUpdate(source));
      return { ok: true, version: { epoch: 'test', seq: 1 } };
    },
    commitStagedWrites: async (commit) => {
      for (const write of commit.writes) {
        const source = sources.get(write.documentName);
        if (source === undefined) throw new Error(`unknown page ${write.documentName}`);
        Y.applyUpdate(source, write.update);
      }
      return { kind: 'committed', committed: [], unsettled: [] };
    },
    unloadResidents: async () => {},
  };
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async () => {
    const moved = sources.get(oldName);
    if (moved === undefined) throw new Error('missing page');
    sources.set(newName, moved);
    sources.delete(oldName);
    return { ok: true, renamed: [{ id: parseDocId('moved-page'), from: oldName, to: newName }] };
  });
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForPath: () => undefined },
    {
      recentlyRemovedDocs: undefined,
      captureAndCloseDocuments: async () => {},
      closeUnboundDestinations: async () => {},
      deleteDerivedDocumentsBestEffort: async () => {},
      signalFiles: () => {},
      signalComments: () => {},
      signalContent: () => {},
      renamedAssetsForFolder: () => [],
      tallyReferences: (input, renamedAssets, renamedFolders) =>
        tallyStoreRenameReferences(deps, input, renamedAssets, renamedFolders),
      rewriteReferences: (mappings, renamedAssets, renamedFolders, writer, authority) =>
        rewriteStoreRenameReferences(
          deps,
          mappings,
          renamedAssets,
          renamedFolders,
          writer,
          authority,
        ),
    },
  );

  await expect(
    operations.rename?.({ scope: 'subtree', from: 'docs', to: 'archive', attribution }),
  ).resolves.toMatchObject({
    ok: true,
    links: { rewritten: [{ documentPath: linkedName, rewrites: 2 }], skipped: [] },
  });

  expect(sources.get(linkedName)?.getText('source').toString()).toBe(
    '[d](../archive/) [e](/archive)\n',
  );
});
