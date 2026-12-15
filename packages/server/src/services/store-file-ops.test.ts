import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  assertBrainMutationAuthority,
  type BrainActionAuthority,
  withBrainActionScope,
} from '../brain-action-authority.ts';
import { createDocExtensions } from '../doc-extensions.ts';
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

const docExtensions = createDocExtensions();

const attribution = { actor: 'principal-test', session: 'test', summary: undefined };

afterEach(() => {
  docExtensions.forgetDocExtension('a');
  docExtensions.forgetDocExtension('b');
  docExtensions.forgetDocExtension('docs/deep/page');
  docExtensions.forgetDocExtension('archive/deep/page');
});
function fixture(
  registry: Omit<StoreRegistry, 'pathForId' | 'idForName'> &
    Partial<Pick<StoreRegistry, 'pathForId' | 'idForName'>>,
) {
  const cleanup = {
    docExtensions,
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
      { pathForId: () => undefined, idForName: () => undefined, ...registry },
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
      await rig.operations.createFolder?.({ name, attribution });
      await rig.operations.rename?.({
        scope: 'subtree',
        from: name,
        to: `moved/${name}`,
        attribution,
      });
      await rig.operations.delete?.({ scope: 'subtree', name: `moved/${name}`, attribution });
      expect(createFolder).toHaveBeenCalledWith({ name, attribution });
      expect(rename).toHaveBeenCalledWith({
        scope: 'subtree',
        from: name,
        to: `moved/${name}`,
        attribution,
      });
      expect(remove).toHaveBeenCalledWith({ scope: 'subtree', name: `moved/${name}`, attribution });
    },
  );

  it.each(['../escape', '/absolute', 'bad\\path', '__system__'])(
    'refuses unsafe folder path %s',
    async (name) => {
      const createFolder = vi.fn<NonNullable<StoreRegistry['createFolder']>>();
      const rename = vi.fn<NonNullable<StoreRegistry['rename']>>();
      const remove = vi.fn<NonNullable<StoreRegistry['delete']>>();
      const rig = fixture({ createFolder, rename, delete: remove });
      await expect(rig.operations.createFolder?.({ name, attribution })).rejects.toThrow();
      await expect(
        rig.operations.rename?.({ scope: 'subtree', from: 'valid', to: name, attribution }),
      ).rejects.toThrow();
      await expect(
        rig.operations.delete?.({ scope: 'subtree', name, attribution }),
      ).rejects.toThrow();
      expect(createFolder).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    },
  );

  it('registers a new document extension and clears old removal state after create', async () => {
    const rig = fixture({
      create: async (name) => ({ ok: true, name, id: parseDocId('id-a') }),
      pathForId: () => 'a.mdx',
    });
    rig.recentlyRemovedDocs.setDeleted('a');
    await rig.operations.createDocument?.('a', '.mdx', attribution);
    expect(docExtensions.getDocExtension('a')).toBe('.mdx');
    expect(rig.recentlyRemovedDocs.has('a')).toBe(false);
    expect(rig.signalFiles).toHaveBeenCalledOnce();
  });

  it.each([
    ['a text document', 'src/app.ts', '', 0],
    ['a page', 'notes', '.md', 1],
  ] as const)(
    '%s created with content holds exactly that source and a fragment only if it is a page',
    async (_kind, name, suffix, fragmentLength) => {
      const source = '# Heading\r\n- item\r\n\tindented 😀\r\n';
      const seeds: Uint8Array[] = [];
      const rig = fixture({
        create: async () => ({ ok: false, reason: 'duplicate' }),
        createSeeded: async (_name, _suffix, _attribution, seed) => {
          seeds.push(seed);
          return { ok: true, name, id: parseDocId('id-seeded') };
        },
      });
      const created = await rig.operations.createDocumentWithContent?.(
        name,
        suffix,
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

  it('a created page takes the extension the catalog stored, not the one requested', async () => {
    const rig = fixture({
      create: async (name) => ({ ok: true, name, id: parseDocId('id-a') }),
      pathForId: () => 'a.md',
    });
    await rig.operations.createDocument?.('a', '', attribution);
    expect(docExtensions.getDocExtension('a')).toBe('.md');
  });

  it('a restored page takes the extension of the file the catalog holds for it', async () => {
    const rig = fixture({
      restoreDeleted: async () => ({
        ok: true,
        restored: [{ id: parseDocId('id-a'), name: 'a' }],
        state: 'restored',
      }),
      pathForId: () => 'a.mdx',
    });
    rig.recentlyRemovedDocs.setDeleted('a');
    await rig.operations.restore?.({
      tombstone: { scope: 'doc', id: parseDocId('id-a'), deletedAt: 1 },
      attribution,
    });
    expect(docExtensions.getDocExtension('a')).toBe('.mdx');
    expect(rig.recentlyRemovedDocs.has('a')).toBe(false);
    expect(rig.signalFiles).toHaveBeenCalledWith(['a']);
  });

  it('a restore that finds its pages already live registers and signals nothing', async () => {
    docExtensions.registerDocExtension('b', '.md');
    const rig = fixture({
      restoreDeleted: async () => ({
        ok: true,
        restored: [{ id: parseDocId('id-b'), name: 'b' }],
        state: 'already-live',
      }),
      pathForId: () => 'b.mdx',
    });
    expect(
      await rig.operations.restore?.({
        tombstone: { scope: 'doc', id: parseDocId('id-b'), deletedAt: 1 },
        attribution,
      }),
    ).toMatchObject({ ok: true, state: 'already-live' });
    expect(docExtensions.getDocExtension('b')).toBe('.md');
    expect(rig.signalFiles).not.toHaveBeenCalled();
    expect(rig.signalContent).not.toHaveBeenCalled();
  });

  it('clears destination extension precedence so a rename can change md to mdx', async () => {
    docExtensions.registerDocExtension('a', '.md');
    docExtensions.registerDocExtension('b', '.md');
    const rig = fixture({
      rename: async () => ({ ok: true, renamed: [{ id: parseDocId('id-a'), from: 'a', to: 'b' }] }),
      pathForId: () => 'b.mdx',
    });
    await rig.operations.rename?.({
      scope: 'doc',
      from: 'a',
      to: 'b',
      suffix: '.mdx',
      attribution,
    });
    expect(docExtensions.getDocExtension('b')).toBe('.mdx');
  });

  it('leaves sessions, removal state and extensions untouched on rename refusal', async () => {
    docExtensions.registerDocExtension('a', '.mdx');
    const rig = fixture({ rename: async () => ({ ok: false, reason: 'duplicate' }) });
    expect(
      await rig.operations.rename?.({ scope: 'doc', from: 'a', to: 'b', attribution }),
    ).toEqual({ ok: false, reason: 'duplicate' });
    expect(rig.captureAndCloseDocuments).not.toHaveBeenCalled();
    expect(rig.deleteDerivedDocumentsBestEffort).not.toHaveBeenCalled();
    expect(rig.recentlyRemovedDocs.has('a')).toBe(false);
    expect(docExtensions.getDocExtension('a')).toBe('.mdx');
  });

  it('returns a committed rename as applied and finishes bookkeeping when derived cleanup fails', async () => {
    const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async () => ({
      ok: true,
      renamed: [{ id: parseDocId('id-a'), from: 'a', to: 'b' }],
    }));
    const rig = fixture({ rename, pathForId: () => 'b.mdx' });
    docExtensions.registerDocExtension('a', '.mdx');
    rig.deleteDerivedDocumentsBestEffort.mockRejectedValueOnce(new Error('index unavailable'));
    const result = await rig.operations.rename?.({ scope: 'doc', from: 'a', to: 'b', attribution });
    expect(result).toMatchObject({ ok: true, renamed: [{ from: 'a', to: 'b' }] });
    expect(result?.ok ? result.cleanupFailures : []).toMatchObject([
      { step: 'derived-index', cause: new Error('index unavailable') },
    ]);
    expect(rig.captureAndCloseDocuments).toHaveBeenCalledWith(['a'], 'renamed');
    expect(docExtensions.getDocExtension('b')).toBe('.mdx');
    expect(rig.recentlyRemovedDocs.peek('a')).toMatchObject({ kind: 'renamed', newDocName: 'b' });
    expect(rig.signalFiles).toHaveBeenCalledOnce();
  });

  it.each([
    [true, 'notes/beta.md'],
    [false, 'notes/beta'],
  ])(
    'with exact create names %s, creating notes/beta.md asks the registry for %s',
    async (exactCreateNames, expected) => {
      const create = vi.fn<NonNullable<StoreRegistry['create']>>(async (name) => ({
        ok: true,
        name,
        id: parseDocId('id-dotted'),
      }));
      const operations = createStoreFileOps(
        { create, pathForId: () => undefined, idForName: () => undefined },
        {
          docExtensions,
          recentlyRemovedDocs: new RecentlyRemovedDocs(),
          captureAndCloseDocuments: vi.fn(async () => {}),
          closeUnboundDestinations: vi.fn(async () => {}),
          deleteDerivedDocumentsBestEffort: vi.fn(async () => {}),
          signalFiles: vi.fn(),
          signalComments: () => {},
          signalContent: vi.fn(),
          exactCreateNames,
        },
      );
      try {
        await operations.createDocument?.('notes/beta.md', '.md', attribution);
        expect(create).toHaveBeenCalledWith(expected, '.md', attribution, undefined);
      } finally {
        docExtensions.forgetDocExtension(expected);
      }
    },
  );

  it('rejects reserved document names before invoking the registry', async () => {
    const create = vi.fn<NonNullable<StoreRegistry['create']>>();
    const rig = fixture({ create });
    await expect(
      rig.operations.createDocument?.('__system__', '.md', attribution),
    ).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });
});

it('tallies before changing the catalog and serializes through reference persistence', async () => {
  const order: string[] = [];
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async ({ from, to }) => {
    order.push(`catalog:${from}`);
    return { ok: true, renamed: [{ id: parseDocId('id-a'), from, to }] };
  });
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForName: () => undefined },
    {
      docExtensions,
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
        if (mapping?.from === 'a') await blocked;
        return { rewritten: [], skipped: [] };
      },
    },
  );
  const first = operations.rename?.({ scope: 'doc', from: 'a', to: 'b', attribution });
  const second = operations.rename?.({ scope: 'doc', from: 'b', to: 'c', attribution });
  await vi.waitFor(() => expect(order).toContain('rewrite:a'));
  expect(order).toEqual(['tally:a', 'catalog:a', 'rewrite:a']);
  release();
  await Promise.all([first, second]);
  expect(order).toEqual(['tally:a', 'catalog:a', 'rewrite:a', 'tally:b', 'catalog:b', 'rewrite:b']);
});

it('a retryable links-not-ready tally never commits a rename', async () => {
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>();
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForName: () => undefined },
    {
      docExtensions,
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
    operations.rename?.({ scope: 'doc', from: 'a', to: 'b', attribution }),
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
    renamed: [{ id: parseDocId('id-a'), from: 'a', to: 'b' }],
  }));
  const rewriteReferences = vi.fn(async () => ({ rewritten: [], skipped: [] }));
  const windows = recordingWindows();
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForName: () => undefined },
    {
      docExtensions,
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

  const result = await operations.rename?.({ scope: 'doc', from: 'a', to: 'b', attribution });

  expect(result).toEqual({
    ok: true,
    renamed: [{ id: parseDocId('id-a'), from: 'a', to: 'b' }],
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
    renamed: [{ id: parseDocId('id-a'), from: 'a', to: 'b' }],
  }));
  const windows = recordingWindows();
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForName: () => undefined },
    {
      docExtensions,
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
        return { rewritten: [{ docName: 'linked', rewrites: 1 }], skipped: [] };
      },
    },
  );

  const result = await operations.rename?.({ scope: 'doc', from: 'a', to: 'b', attribution });

  expect(result).toMatchObject({
    ok: true,
    links: { rewritten: [{ docName: 'linked', rewrites: 1 }], skipped: [] },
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
      return [name, source];
    }),
  );
  const text = (name: string) => sources.get(name)?.getText('source').toString();
  let commits = 0;
  const deps: StoreRenameReferenceDeps = {
    docExtensions: createDocExtensions(),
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
  const rename = vi.fn<NonNullable<StoreRegistry['rename']>>(async ({ from, to }) => {
    const moved = sources.get(from);
    if (moved === undefined) throw new Error(`missing page ${from}`);
    sources.set(to, moved);
    sources.delete(from);
    return { ok: true, renamed: [{ id: parseDocId('moved-page'), from, to }] };
  });
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForName: () => undefined },
    {
      docExtensions,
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
      ['docs/page', '# Page\n'],
      ['docs/second', '# Second\n'],
      ['notes/linked', 'see [[docs/page]]\n'],
      ['notes/other', 'see [[docs/second]]\n'],
    ],
    failCommits: 1,
  });

  const first = await rig.operations.rename?.({
    scope: 'doc',
    from: 'docs/page',
    to: 'docs/moved',
    attribution,
  });
  const second = await rig.operations.rename?.({
    scope: 'doc',
    from: 'docs/second',
    to: 'docs/final',
    attribution,
  });

  expect(first).toMatchObject({
    ok: true,
    renamed: [{ from: 'docs/page', to: 'docs/moved' }],
    links: {
      rewritten: [],
      skipped: [],
      notRewritten: { reason: 'storage_full', message: 'no room left' },
    },
  });
  expect(second).toMatchObject({
    ok: true,
    renamed: [{ from: 'docs/second', to: 'docs/final' }],
    links: { rewritten: [{ docName: 'notes/other', rewrites: 1 }], skipped: [] },
  });
  expect(rig.rename).toHaveBeenCalledTimes(2);
  expect([rig.text('notes/linked'), rig.text('notes/other')]).toEqual([
    'see [[docs/page]]\n',
    'see [[docs/final|docs/second]]\n',
  ]);
});

it('a rename after one that skipped an unreadable linking page proceeds and rewrites the rest', async () => {
  const rig = linkedPagesRig({
    pages: [
      ['docs/page', '# Page\n'],
      ['notes/linked', 'see [[docs/page]]\n'],
      ['notes/other', 'see [[docs/page]]\n'],
    ],
    failCommits: 0,
    unreadable: 'notes/linked',
  });

  const first = await rig.operations.rename?.({
    scope: 'doc',
    from: 'docs/page',
    to: 'docs/moved',
    attribution,
  });
  const second = await rig.operations.rename?.({
    scope: 'doc',
    from: 'notes/other',
    to: 'notes/elsewhere',
    attribution,
  });

  expect(first).toMatchObject({
    ok: true,
    links: {
      rewritten: [{ docName: 'notes/other', rewrites: 1 }],
      skipped: [{ docName: 'notes/linked', reason: 'unreadable' }],
    },
  });
  expect(second).toMatchObject({
    ok: true,
    renamed: [{ from: 'notes/other', to: 'notes/elsewhere' }],
    links: { rewritten: [], skipped: [] },
  });
  expect(rig.rename).toHaveBeenCalledTimes(2);
  expect(rig.text('notes/linked')).toBe('see [[docs/page]]\n');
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
    () => rig.operations.createDocument?.('a', '.md', attribution),
    () => rig.operations.createDocumentWithContent?.('a', '.md', attribution, '# A'),
    () => rig.operations.createFolder?.({ name: 'folder', attribution }),
    () => rig.operations.delete?.({ scope: 'doc', name: 'a', attribution }),
    () => rig.operations.rename?.({ scope: 'doc', from: 'a', to: 'b', attribution }),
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
    renamed: [{ id: parseDocId('id-a'), from: 'a', to: 'b' }],
  }));
  const presented: (BrainActionAuthority | undefined)[] = [];
  const operations = createStoreFileOps(
    { rename, pathForId: () => undefined, idForName: () => undefined },
    {
      docExtensions,
      recentlyRemovedDocs: undefined,
      captureAndCloseDocuments: async () => {},
      closeUnboundDestinations: async () => {},
      deleteDerivedDocumentsBestEffort: async () => {},
      signalFiles: () => {},
      signalComments: () => {},
      signalContent: () => {},
      rewriteReferences: async (_mappings, _assets, _folders, _attribution, authority) => {
        presented.push(authority);
        return { rewritten: [{ docName: 'linked', rewrites: 1 }], skipped: [] };
      },
    },
  );
  const authority = { assertCurrent: vi.fn() };
  const access = { require: async () => authority };
  const request = { scope: 'doc' as const, from: 'a', to: 'b', attribution, authority };

  await expect(
    withBrainActionScope(access, async () =>
      operations.rename?.({ ...request, authority: undefined }),
    ),
  ).rejects.toThrow('missing action authority');
  await expect(
    withBrainActionScope(access, async () => operations.rename?.(request)),
  ).resolves.toMatchObject({
    ok: true,
    links: { rewritten: [{ docName: 'linked', rewrites: 1 }], skipped: [] },
  });
  expect(rename).toHaveBeenCalledOnce();
  expect(presented).toEqual([authority]);
});

it('rewrites links after a bound exec move under the authority its caller presents, and reports a refusal instead of throwing', async () => {
  const pages = new Map([
    ['b', '# Page\n'],
    ['linked', 'see [[a]]\n'],
  ]);
  const deps: StoreRenameReferenceDeps = {
    docExtensions: createDocExtensions(),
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
    { pathForId: () => undefined, idForName: () => undefined },
    {
      docExtensions,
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
        [{ from: 'a', to: 'b' }],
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
    rewritten: [{ docName: 'linked', rewrites: 1 }],
    skipped: [],
  });
});

it('a subtree rename rewrites a page whose only link names the moved folder', async () => {
  const oldName = 'docs/deep/page';
  const newName = 'archive/deep/page';
  const linkedName = 'notes/linked';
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
    docExtensions: createDocExtensions(),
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
    { rename, pathForId: () => undefined, idForName: () => undefined },
    {
      docExtensions,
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
    links: { rewritten: [{ docName: linkedName, rewrites: 2 }], skipped: [] },
  });

  expect(sources.get(linkedName)?.getText('source').toString()).toBe(
    '[d](../archive/) [e](/archive)\n',
  );
});
