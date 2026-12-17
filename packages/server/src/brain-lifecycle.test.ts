import { Document } from '@hocuspocus/server';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentSessionManager, DocumentClosingError } from './agent-sessions.ts';
import {
  type BrainLifecycleOptions,
  brainResidentUnload,
  closeBrainDocuments,
  closeRemovedResidents,
  closeUnboundResidents,
  createBrainLifecycle,
  type ResidentClosing,
} from './brain-lifecycle.ts';
import { RecentlyRemovedDocs } from './recently-removed-docs.ts';
import {
  createResidentRetirementOwner,
  isRecognizedResidentRetirement,
  ResidentRetirementError,
  type ResidentRetirementSessions,
} from './resident-retirement.ts';
import { HOSTED_READ_ONLY_SKILL_NAMES } from './skill-bundles.ts';
import { parseDocId } from './storage/doc-id.ts';
import type { DocLifetime, ResidentBinding } from './storage/providers.ts';

const attribution = { actor: 'principal-test', session: 'test', summary: undefined };
const documents = new Map<string, Document>();
afterEach(() => {
  for (const document of documents.values()) document.destroy();
  documents.clear();
});

function fixture() {
  const closeConnections = vi.fn();
  const unloadDocument = vi.fn(async (_document: Document) => {});
  const closeAllForDoc = vi.fn(async () => {});
  const signal = vi.fn();
  const removeDerivedDocument = vi.fn(async () => {});
  const rename = vi.fn<NonNullable<BrainLifecycleOptions['docRegistry']['rename']>>();
  const remove = vi.fn<NonNullable<BrainLifecycleOptions['docRegistry']['delete']>>();
  const create = vi.fn<NonNullable<BrainLifecycleOptions['docRegistry']['create']>>();
  const restoreDeleted =
    vi.fn<NonNullable<BrainLifecycleOptions['docRegistry']['restoreDeleted']>>();
  const swapAssetForDocument =
    vi.fn<NonNullable<BrainLifecycleOptions['docRegistry']['swapAssetForDocument']>>();
  const onDocumentsDeleted = vi.fn<NonNullable<BrainLifecycleOptions['onDocumentsDeleted']>>(
    async () => {},
  );
  const options: BrainLifecycleOptions = {
    hocuspocus: { documents, closeConnections, shouldUnloadDocument: () => true, unloadDocument },
    sessionManager: {
      closeAllForDoc,
      closeForDocument: async () => {},
      holdClosingDocuments: () => () => {},
    },
    docRegistry: {
      list: () => [...documents.keys()].map(storedDocumentPath),
      rename,
      delete: remove,
      create,
      restoreDeleted,
      swapAssetForDocument,
      pathForId: () => undefined,
      idForPath: () => undefined,
    },
    recentlyRemovedDocs: new RecentlyRemovedDocs(),
    signal,
    removeDerivedDocument,
    onDocumentsDeleted,
  };
  return {
    ...options,
    rename,
    remove,
    create,
    restoreDeleted,
    swapAssetForDocument,
    onDocumentsDeleted,
    closeConnections,
    unloadDocument,
    closeAllForDoc,
    signal,
    removeDerivedDocument,
    lifecycle: createBrainLifecycle(options),
  };
}

function signalledChannels(signal: ReturnType<typeof vi.fn>): string[] {
  return signal.mock.calls.map(([channel]) => String(channel));
}

function document(name: string) {
  const doc = new Document(name);
  documents.set(name, doc);
  return doc;
}

describe('brain lifecycle', () => {
  it('settles committed exec mutations through lifecycle cleanup without repeating catalog writes', async () => {
    const rig = fixture();
    const removed = document('a.md');
    const renamed = document('folder/a.md');
    await rig.lifecycle.settleExecCommit?.({
      deleted: [{ id: parseDocId('id-a'), path: storedDocumentPath('a.md') }],
      renamed: [{ from: storedDocumentPath('folder/a.md'), to: storedDocumentPath('target/a.md') }],
      created: [storedDocumentPath('b.md')],
      changedFolders: ['fresh/sub'],
    });
    expect(rig.rename).not.toHaveBeenCalled();
    expect(rig.remove).not.toHaveBeenCalled();
    expect(removed.getMap('lifecycle').get('status')).toBe('deleted-upstream');
    expect(renamed.getMap('lifecycle').get('status')).toBe('renamed');
    expect(rig.closeConnections).toHaveBeenCalledWith('a.md');
    expect(rig.closeConnections).toHaveBeenCalledWith('folder/a.md');
    expect(rig.removeDerivedDocument).toHaveBeenCalledWith('a.md');
    expect(rig.removeDerivedDocument).toHaveBeenCalledWith('folder/a.md');
    expect(rig.signal).toHaveBeenCalledWith('files', { dirs: ['', 'folder', 'target', 'fresh'] });
  });

  it('does not close a replacement page by name after its old document was retired under ownership', async () => {
    const rig = fixture();
    const replacement = document('a.md');
    const retired = { id: parseDocId('id-old'), path: storedDocumentPath('a.md') };

    await rig.lifecycle.settleExecCommit?.({
      deleted: [retired],
      ownedRetirements: [retired],
      renamed: [],
      created: [storedDocumentPath('a.md')],
      changedAssets: ['a'],
    });

    expect(rig.closeConnections).not.toHaveBeenCalled();
    expect(rig.closeAllForDoc).not.toHaveBeenCalled();
    expect(rig.unloadDocument).not.toHaveBeenCalled();
    expect(replacement.getMap('lifecycle').get('status')).toBeUndefined();
    expect(rig.removeDerivedDocument).toHaveBeenCalledWith('a.md');
  });

  it('settles a read-only exec without refreshing any view', async () => {
    const rig = fixture();
    await rig.lifecycle.settleExecCommit?.({
      deleted: [],
      renamed: [],
      created: [],
      changedFolders: [],
      written: [],
    });
    expect(rig.signal).not.toHaveBeenCalled();
  });

  it('refreshes link-derived views but no listing after an exec that only edits content', async () => {
    const rig = fixture();
    await rig.lifecycle.settleExecCommit?.({
      deleted: [],
      renamed: [],
      created: [],
      changedFolders: [],
      written: [storedDocumentPath('notes/standup.md'), storedDocumentPath('notes/plan.md')],
    });
    expect(signalledChannels(rig.signal)).toEqual([
      'backlinks',
      'graph',
      'tags',
      'session-activity',
    ]);
  });

  it('refreshes the files listing for the skill folder when an exec edits a skill bundle file', async () => {
    const rig = fixture();
    await rig.lifecycle.settleExecCommit?.({
      deleted: [],
      renamed: [],
      created: [],
      written: [
        storedDocumentPath('.agents/skills/pdf/SKILL.md'),
        storedDocumentPath('notes/plan.md'),
      ],
    });
    expect(rig.signal).toHaveBeenCalledWith('files', { dirs: ['.agents/skills/pdf'] });
    expect(signalledChannels(rig.signal)).not.toContain('comments');
  });

  it('refreshes the scoped files listing but not comments after an exec that only creates a document', async () => {
    const rig = fixture();
    await rig.lifecycle.settleExecCommit?.({
      deleted: [],
      renamed: [],
      created: [storedDocumentPath('notes/new.md')],
      written: [storedDocumentPath('notes/new.md')],
    });
    expect(rig.signal).toHaveBeenCalledWith('files', { dirs: ['notes'] });
    expect(signalledChannels(rig.signal)).toContain('backlinks');
    expect(signalledChannels(rig.signal)).not.toContain('comments');
  });

  it.each([
    [
      'a delete',
      { deleted: [{ id: parseDocId('id-old'), path: storedDocumentPath('notes/old.md') }] },
      ['notes'],
    ],
    [
      'a rename',
      {
        renamed: [
          { from: storedDocumentPath('notes/old.md'), to: storedDocumentPath('archive/old.md') },
        ],
      },
      ['notes', 'archive'],
    ],
    ['a new folder', { changedFolders: ['notes/sub'] }, ['notes']],
  ])('refreshes the scoped files listing and comments after %s', async (_label, change, dirs) => {
    const rig = fixture();
    await rig.lifecycle.settleExecCommit?.({ deleted: [], renamed: [], created: [], ...change });
    expect(rig.signal).toHaveBeenCalledWith('files', { dirs });
    expect(signalledChannels(rig.signal)).toEqual(
      expect.arrayContaining(['comments', 'backlinks', 'graph', 'tags', 'session-activity']),
    );
  });

  it.each([
    {
      change: 'creating a document',
      comments: false,
      run: async (rig: ReturnType<typeof fixture>) => {
        rig.create.mockResolvedValue({
          ok: true,
          path: storedDocumentPath('notes/new.md'),
          id: parseDocId('id-new'),
        });
        await rig.lifecycle.createDocument?.(storedDocumentPath('notes/new.md'), attribution);
      },
    },
    {
      change: 'creating a document from a file without reviving one',
      comments: false,
      run: async (rig: ReturnType<typeof fixture>) => {
        rig.swapAssetForDocument.mockResolvedValue({
          ok: true,
          id: parseDocId('id-new'),
          path: storedDocumentPath('notes/new.md'),
          state: 'created',
        });
        await rig.lifecycle.swapAssetForDocument?.({ path: 'notes/new.md', attribution });
      },
    },
    {
      change: 'renaming a document',
      comments: true,
      run: async (rig: ReturnType<typeof fixture>) => {
        rig.rename.mockResolvedValue({
          ok: true,
          renamed: [
            {
              id: parseDocId('id-a'),
              from: storedDocumentPath('notes/a.md'),
              to: storedDocumentPath('notes/b.md'),
            },
          ],
        });
        await rig.lifecycle.rename?.({
          scope: 'doc',
          from: storedDocumentPath('notes/a.md'),
          to: storedDocumentPath('notes/b.md'),
          attribution,
        });
      },
    },
    {
      change: 'deleting a document',
      comments: true,
      run: async (rig: ReturnType<typeof fixture>) => {
        rig.remove.mockResolvedValue({
          ok: true,
          deleted: [{ id: parseDocId('id-a'), path: storedDocumentPath('notes/a.md') }],
        });
        await rig.lifecycle.delete?.({
          scope: 'doc',
          path: storedDocumentPath('notes/a.md'),
          attribution,
        });
      },
    },
    {
      change: 'restoring a deleted document',
      comments: true,
      run: async (rig: ReturnType<typeof fixture>) => {
        rig.restoreDeleted.mockResolvedValue({
          ok: true,
          restored: [{ id: parseDocId('id-a'), path: storedDocumentPath('notes/a.md') }],
          state: 'restored',
        });
        await rig.lifecycle.restore?.({
          tombstone: { scope: 'doc', id: parseDocId('id-a'), deletedAt: 1 },
          attribution,
        });
      },
    },
    {
      change: 'reviving a deleted document from a file',
      comments: true,
      run: async (rig: ReturnType<typeof fixture>) => {
        rig.swapAssetForDocument.mockResolvedValue({
          ok: true,
          id: parseDocId('id-a'),
          path: storedDocumentPath('notes/a.md'),
          state: 'restored',
        });
        await rig.lifecycle.swapAssetForDocument?.({
          path: 'notes/a.md',
          restores: parseDocId('id-a'),
          attribution,
        });
      },
    },
  ])('$change refreshes comments: $comments', async ({ run, comments }) => {
    const rig = fixture();
    await run(rig);
    expect(signalledChannels(rig.signal)).toContain('files');
    expect(signalledChannels(rig.signal).includes('comments')).toBe(comments);
  });

  it.each([
    ['an asset move', ['img/logo.png', 'brand/logo.png'], ['img', 'brand']],
    ['an asset delete', ['img/logo.png'], ['img']],
    ['an asset copy', ['img/logo-2.png'], ['img']],
    ['a root asset', ['logo.png'], ['']],
  ])(
    'refreshes the files listing of the folders %s touched and leaves documents open',
    async (_label, changedAssets, dirs) => {
      const rig = fixture();
      const neighbour = document('img/logo');
      await rig.lifecycle.settleExecCommit?.({
        deleted: [],
        renamed: [],
        created: [],
        changedAssets,
      });
      expect(rig.signal).toHaveBeenCalledWith('files', { dirs });
      expect(rig.closeConnections).not.toHaveBeenCalled();
      expect(rig.removeDerivedDocument).not.toHaveBeenCalled();
      expect(neighbour.getMap('lifecycle').get('status')).toBeUndefined();
      for (const path of changedAssets)
        expect(rig.recentlyRemovedDocs.has(storedDocumentPath(path))).toBe(false);
    },
  );

  it('waits for catalog completion before freezing clients', async () => {
    const rig = fixture();
    const doc = document('a.md');
    let commit: (() => void) | undefined;
    rig.rename.mockImplementation(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      commit = resolve;
      await promise;
      return {
        ok: true,
        renamed: [
          {
            id: parseDocId('id-a'),
            from: storedDocumentPath('a.md'),
            to: storedDocumentPath('b.md'),
          },
        ],
      };
    });
    const pending = rig.lifecycle.rename?.({
      scope: 'doc',
      from: storedDocumentPath('a.md'),
      to: storedDocumentPath('b.md'),
      attribution,
    });
    expect(doc.getMap('lifecycle').get('status')).toBeUndefined();
    expect(rig.closeAllForDoc).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(rig.rename).toHaveBeenCalledOnce());
    commit?.();
    await pending;
    expect(doc.getMap('lifecycle').get('status')).toBe('renamed');
    expect(rig.recentlyRemovedDocs.peek(storedDocumentPath('a.md'))).toMatchObject({
      kind: 'renamed',
      newDocumentPath: 'b.md',
    });
    expect(rig.closeConnections).toHaveBeenCalledWith('a.md');
    expect(rig.removeDerivedDocument).toHaveBeenCalledWith('a.md');
    expect(rig.signal).toHaveBeenCalledWith('backlinks');
  });

  it('does not close clients or remove indexes when catalog commit fails', async () => {
    const rig = fixture();
    const doc = document('a.md');
    rig.remove.mockRejectedValue(new Error('storage unavailable'));
    await expect(
      rig.lifecycle.delete?.({ scope: 'doc', path: storedDocumentPath('a.md'), attribution }),
    ).rejects.toThrow('storage unavailable');
    expect(doc.getMap('lifecycle').get('status')).toBeUndefined();
    expect(rig.closeAllForDoc).not.toHaveBeenCalled();
    expect(rig.removeDerivedDocument).not.toHaveBeenCalled();
    expect(rig.recentlyRemovedDocs.has(storedDocumentPath('a.md'))).toBe(false);
  });

  it('reports a committed deletion as applied with the cleanup failure attached when one session fails to close', async () => {
    const rig = fixture();
    document('folder/a.md');
    document('folder/b.md');
    rig.remove.mockResolvedValue({
      ok: true,
      deleted: [
        { id: parseDocId('id-a'), path: storedDocumentPath('folder/a.md') },
        { id: parseDocId('id-b'), path: storedDocumentPath('folder/b.md') },
      ],
    });
    rig.closeAllForDoc.mockRejectedValueOnce(new Error('session cleanup failed'));
    const result = await rig.lifecycle.delete?.({ scope: 'subtree', path: 'folder', attribution });
    expect(result).toMatchObject({ ok: true });
    expect(result?.ok ? result.deleted.map(({ path }) => path) : []).toEqual([
      'folder/a.md',
      'folder/b.md',
    ]);
    expect(result?.ok ? result.cleanupFailures.map(({ step }) => step) : []).toEqual([
      'close-documents',
    ]);
    expect(rig.closeConnections.mock.calls.map(([name]) => name)).toEqual([
      'folder/a.md',
      'folder/b.md',
    ]);
    expect(rig.unloadDocument).toHaveBeenCalledTimes(2);
    expect(rig.removeDerivedDocument).toHaveBeenCalledTimes(2);
    expect(rig.signal).toHaveBeenCalledWith('files', { dirs: [''] });
    expect(rig.recentlyRemovedDocs.peek(storedDocumentPath('folder/b.md'))).toMatchObject({
      kind: 'deleted',
    });
  });

  it('reports every document a committed deletion removed, by id, and nothing for a refused one', async () => {
    const rig = fixture();
    const deleted = [
      { id: parseDocId('id-a'), path: storedDocumentPath('folder/a.md') },
      { id: parseDocId('id-b'), path: storedDocumentPath('folder/b.md') },
    ];
    rig.remove.mockResolvedValueOnce({ ok: true, deleted });
    rig.remove.mockResolvedValueOnce({ ok: false, reason: 'not-found' });
    await rig.lifecycle.delete?.({ scope: 'subtree', path: 'folder', attribution });
    expect(rig.onDocumentsDeleted.mock.calls).toEqual([[deleted]]);
    await rig.lifecycle.delete?.({
      scope: 'doc',
      path: storedDocumentPath('missing.md'),
      attribution,
    });
    expect(rig.onDocumentsDeleted).toHaveBeenCalledOnce();
  });

  it('settles a deletion only after the removed documents have been reported', async () => {
    const rig = fixture();
    let reported: (() => void) | undefined;
    rig.onDocumentsDeleted.mockImplementation(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      reported = resolve;
      return promise;
    });
    rig.remove.mockResolvedValue({
      ok: true,
      deleted: [{ id: parseDocId('id-a'), path: storedDocumentPath('a.md') }],
    });
    let settled = false;
    const pending = rig.lifecycle
      .delete?.({ scope: 'doc', path: storedDocumentPath('a.md'), attribution })
      .then((result) => {
        settled = true;
        return result;
      });
    await vi.waitFor(() => expect(reported).toBeDefined());
    await Promise.resolve();
    expect(settled).toBe(false);
    reported?.();
    expect(await pending).toMatchObject({ ok: true });
  });

  it('reports the documents an exec command deleted and nothing for one that deleted none', async () => {
    const rig = fixture();
    const deleted = [{ id: parseDocId('id-old'), path: storedDocumentPath('notes/old.md') }];
    await rig.lifecycle.settleExecCommit?.({
      deleted: [],
      renamed: [{ from: storedDocumentPath('notes/a.md'), to: storedDocumentPath('notes/b.md') }],
      created: [storedDocumentPath('notes/c.md')],
    });
    expect(rig.onDocumentsDeleted).not.toHaveBeenCalled();
    await rig.lifecycle.settleExecCommit?.({ deleted, renamed: [], created: [] });
    expect(rig.onDocumentsDeleted.mock.calls).toEqual([[deleted]]);
  });

  it('freezes every affected document before asynchronous session shutdown begins', async () => {
    const rig = fixture();
    document('a.md');
    const other = document('b.md');
    rig.closeAllForDoc.mockImplementation(async () => {
      expect(other.getMap('lifecycle').get('status')).toBe('deleted-upstream');
    });
    await closeBrainDocuments(
      rig.hocuspocus,
      rig.sessionManager,
      [storedDocumentPath('a.md'), storedDocumentPath('b.md')],
      'deleted-upstream',
    );
  });

  it('refuses agent sessions on the documents it closes until it finishes, even when it fails', async () => {
    const rig = fixture();
    document('a.md');
    const sessions = new AgentSessionManager(rig.hocuspocus as never);
    let refusal: unknown;
    rig.unloadDocument.mockImplementationOnce(async () => {
      refusal = await sessions.getSession('a.md', 'agent-racing').catch((error: unknown) => error);
      throw new Error('unload failed');
    });
    await expect(
      closeBrainDocuments(
        rig.hocuspocus,
        sessions,
        [storedDocumentPath('a.md')],
        'deleted-upstream',
      ),
    ).rejects.toBeInstanceOf(AggregateError);
    expect(refusal).toBeInstanceOf(DocumentClosingError);
    expect(sessions.isClosingDocument('a.md')).toBe(false);
  });

  it('a resident unload closes the document and forces its unload while connections remain', async () => {
    const rig = fixture();
    const target = document('a.md');
    rig.hocuspocus.shouldUnloadDocument = () => false;
    let unloadAllowed: boolean | undefined;
    rig.unloadDocument.mockImplementationOnce(async () => {
      unloadAllowed = rig.hocuspocus.shouldUnloadDocument(target);
    });
    await brainResidentUnload(rig.hocuspocus, rig.sessionManager)(storedDocumentPath('a.md'), {
      status: 'renamed',
      newPath: 'b.md',
    });
    expect(rig.closeAllForDoc).toHaveBeenCalledWith('a.md');
    expect(rig.closeConnections).toHaveBeenCalledWith('a.md');
    expect(unloadAllowed).toBe(true);
    expect(target.getMap('lifecycle').get('status')).toBe('renamed');
    expect(target.getMap('lifecycle').get('newPath')).toBe('b.md');
  });
});

describe('closing exact resident lifetimes', () => {
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  function ledger() {
    const bound = new Map<Document, DocLifetime>();
    const retired = new Set<Document>();
    return {
      retired,
      bind(document: Document, lifetime: DocLifetime) {
        bound.set(document, lifetime);
      },
      binding(document: Document): ResidentBinding {
        const lifetime = bound.get(document);
        if (lifetime === undefined) return { kind: 'invalid' };
        return { kind: retired.has(document) ? 'ended' : 'current', lifetime };
      },
      retire(document: Document) {
        retired.add(document);
      },
    };
  }

  function socket(document: Document) {
    const connection = {
      close: vi.fn(() => {
        document.removeConnection(connection as never);
      }),
    };
    document.addConnection(connection as never);
    return connection;
  }

  function unloads(rig: ReturnType<typeof fixture>, document: Document): void {
    if (!rig.hocuspocus.shouldUnloadDocument(document)) return;
    if (documents.get(document.name) !== document) return;
    documents.delete(document.name);
    document.destroy();
  }

  function closing(
    rig: ReturnType<typeof fixture>,
    lifetimes: ReturnType<typeof ledger>,
    sessions: ResidentRetirementSessions,
  ): ResidentClosing {
    rig.unloadDocument.mockImplementation(async (document) => unloads(rig, document));
    return {
      lifetimes,
      retirement: createResidentRetirementOwner({ host: rig.hocuspocus, sessions }),
    };
  }

  function detachSockets(document: Document | undefined) {
    for (const connection of document?.getConnections() ?? [])
      document?.removeConnection(connection);
  }

  it('closes a resident only when both the page and the epoch it removed match, never a later epoch of the same page', async () => {
    const rig = fixture();
    const lifetimes = ledger();
    const later = document('a.md');
    lifetimes.bind(later, { docId: parseDocId('id-a'), epoch: 'later' });
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    const owner = closing(rig, lifetimes, sessions);

    await closeRemovedResidents(
      rig.hocuspocus,
      sessions,
      owner,
      [storedDocumentPath('a.md')],
      'deleted-upstream',
      [{ id: parseDocId('id-a'), path: storedDocumentPath('a.md'), epoch: 'removed' }],
    );
    expect(later.getMap('lifecycle').get('status')).toBeUndefined();
    expect(lifetimes.retired.has(later)).toBe(false);
    expect(closeForDocument).not.toHaveBeenCalled();
    expect(rig.unloadDocument).not.toHaveBeenCalled();

    await closeRemovedResidents(
      rig.hocuspocus,
      sessions,
      owner,
      [storedDocumentPath('a.md')],
      'deleted-upstream',
      [{ id: parseDocId('id-a'), path: storedDocumentPath('a.md'), epoch: 'later' }],
    );
    expect(later.getMap('lifecycle').get('status')).toBe('deleted-upstream');
    expect(lifetimes.retired.has(later)).toBe(true);
    expect(closeForDocument).toHaveBeenCalledWith(later);
    expect(rig.unloadDocument).toHaveBeenCalledWith(later);
    expect(later.isDestroyed).toBe(true);
    expect(owner.retirement.report()).toEqual({ retired: [], blocked: [] });
    expect(rig.closeConnections).not.toHaveBeenCalled();
  });

  it("closing one lifetime leaves a later lifetime's sessions and closings alone", async () => {
    const rig = fixture();
    const lifetimes = ledger();
    const later = document('a.md');
    lifetimes.bind(later, { docId: parseDocId('id-a'), epoch: 'later' });
    const disconnected: string[] = [];
    const gate = Promise.withResolvers<void>();
    const sessions = new AgentSessionManager({
      ...rig.hocuspocus,
      openDirectConnection: async (_name: string, context: { session_id: string }) => ({
        document: later,
        disconnect: async () => {
          if (context.session_id === 'closing') await gate.promise;
          disconnected.push(context.session_id);
        },
      }),
    } as never);
    try {
      await sessions.getSession('a.md', 'agent-live');
      await sessions.getSession('a.md', 'agent-closing');
      const closingLater = sessions.closeSession('a.md', 'agent-closing');

      let closed = false;
      const pending = closeRemovedResidents(
        rig.hocuspocus,
        sessions,
        closing(rig, lifetimes, sessions),
        [storedDocumentPath('a.md')],
        'deleted-upstream',
        [{ id: parseDocId('id-a'), path: storedDocumentPath('a.md'), epoch: 'removed' }],
      ).then(() => {
        closed = true;
      });
      await settle();
      expect(closed).toBe(true);
      expect(sessions.hasSession('a.md', 'agent-live')).toBe(true);
      expect(disconnected).toEqual([]);
      expect(later.getMap('lifecycle').get('status')).toBeUndefined();
      expect(lifetimes.retired.has(later)).toBe(false);
      expect(rig.unloadDocument).not.toHaveBeenCalled();

      gate.resolve();
      await closingLater;
      await pending;
      expect(disconnected).toEqual(['closing']);
    } finally {
      gate.resolve();
      await sessions.closeAll();
    }
  });

  it('closing an old lifetime after its sessions settle never closes or unloads a replacement', async () => {
    const rig = fixture();
    const lifetimes = ledger();
    const old = document('a.md');
    lifetimes.bind(old, { docId: parseDocId('id-a'), epoch: 'old' });
    const oldSocket = socket(old);
    let replacementSocket: ReturnType<typeof socket> | undefined;
    let replacement: Document | undefined;
    const sessions = new AgentSessionManager({
      ...rig.hocuspocus,
      openDirectConnection: async () => ({
        document: old,
        disconnect: async () => {
          documents.delete('a.md');
          replacement = document('a.md');
          lifetimes.bind(replacement, { docId: parseDocId('id-a'), epoch: 'new' });
          replacementSocket = socket(replacement);
        },
      }),
    } as never);
    try {
      await sessions.getSession('a.md', 'agent-old');
      const owner = closing(rig, lifetimes, sessions);

      const pending = await closeRemovedResidents(
        rig.hocuspocus,
        sessions,
        owner,
        [storedDocumentPath('a.md')],
        'deleted-upstream',
        [{ id: parseDocId('id-a'), path: storedDocumentPath('a.md'), epoch: 'old' }],
      ).catch((error: unknown) => error);

      expect(pending).toBeInstanceOf(ResidentRetirementError);
      if (!(pending instanceof ResidentRetirementError)) throw pending;
      expect(pending.blocked).toEqual([
        expect.objectContaining({ name: 'a.md', docId: 'id-a', epoch: 'old', faults: 1 }),
      ]);
      expect(pending.message).toBe(
        'Documents could not close while their resident retirement is held (documents whose retirement is pending (retried by the next file sync pass): a.md)',
      );
      expect(replacement).toBeDefined();
      expect(documents.get('a.md')).toBe(replacement);
      expect(replacementSocket?.close).not.toHaveBeenCalled();
      expect(replacement?.getConnections()).toEqual([replacementSocket]);
      expect(replacement?.getMap('lifecycle').get('status')).toBeUndefined();
      expect(replacement && lifetimes.retired.has(replacement)).toBe(false);
      expect(rig.unloadDocument).not.toHaveBeenCalledWith(replacement);
      expect(rig.closeConnections).not.toHaveBeenCalled();
      expect(oldSocket.close).toHaveBeenCalledTimes(1);
      expect(old.getMap('lifecycle').get('status')).toBe('deleted-upstream');
      expect(lifetimes.retired.has(old)).toBe(true);

      old.destroy();
      await expect(owner.retirement.drain()).resolves.toEqual({ retired: ['a.md'], blocked: [] });
      expect(documents.get('a.md')).toBe(replacement);
      expect(replacement?.isDestroyed).toBe(false);
    } finally {
      await sessions.closeAll();
      detachSockets(replacement);
      detachSockets(old);
      old.destroy();
    }
  });

  it('a disk removal closes the exact lifetime it removed with its removal while connections remain', async () => {
    const rig = fixture();
    const lifetimes = ledger();
    const target = document('a.md');
    lifetimes.bind(target, { docId: parseDocId('id-a'), epoch: 'e1' });
    const connection = socket(target);
    rig.hocuspocus.shouldUnloadDocument = () => false;
    let unloadAllowed: boolean | undefined;
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    const owner = closing(rig, lifetimes, sessions);
    rig.unloadDocument.mockImplementationOnce(async (document) => {
      unloadAllowed = rig.hocuspocus.shouldUnloadDocument(target);
      unloads(rig, document);
    });
    try {
      await brainResidentUnload(rig.hocuspocus, sessions, owner)(
        storedDocumentPath('a.md'),
        { status: 'renamed', newPath: 'b.md' },
        { docId: parseDocId('id-a'), epoch: 'e1' },
      );

      expect(closeForDocument).toHaveBeenCalledWith(target);
      expect(rig.closeAllForDoc).not.toHaveBeenCalled();
      expect(connection.close).toHaveBeenCalledTimes(1);
      expect(rig.closeConnections).not.toHaveBeenCalled();
      expect(unloadAllowed).toBe(true);
      expect(lifetimes.retired.has(target)).toBe(true);
      expect(target.getMap('lifecycle').get('status')).toBe('renamed');
      expect(target.getMap('lifecycle').get('newPath')).toBe('b.md');
    } finally {
      detachSockets(target);
    }
  });

  it('a close without a removal still retires and unloads the document it captured', async () => {
    const rig = fixture();
    const lifetimes = ledger();
    const target = document('a.md');
    lifetimes.bind(target, { docId: parseDocId('id-a'), epoch: 'e1' });
    const connection = socket(target);
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    try {
      await brainResidentUnload(
        rig.hocuspocus,
        sessions,
        closing(rig, lifetimes, sessions),
      )(storedDocumentPath('a.md'));

      expect(lifetimes.retired.has(target)).toBe(true);
      expect(closeForDocument).toHaveBeenCalledWith(target);
      expect(connection.close).toHaveBeenCalledTimes(1);
      expect(rig.unloadDocument).toHaveBeenCalledWith(target);
      expect(target.getMap('lifecycle').get('status')).toBeUndefined();
      expect(rig.closeAllForDoc).not.toHaveBeenCalled();
      expect(rig.closeConnections).not.toHaveBeenCalled();
    } finally {
      detachSockets(target);
    }
  });

  it('an unload that carries the lifetime it settles leaves a replacement that took the name alone', async () => {
    const rig = fixture();
    const lifetimes = ledger();
    const replacement = document('a.md');
    lifetimes.bind(replacement, { docId: parseDocId('id-a'), epoch: 'replacement' });
    const connection = socket(replacement);
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    const unload = brainResidentUnload(rig.hocuspocus, sessions, closing(rig, lifetimes, sessions));
    try {
      await unload(storedDocumentPath('a.md'), undefined, {
        docId: parseDocId('id-a'),
        epoch: 'settled',
      });
      expect(lifetimes.retired.has(replacement)).toBe(false);
      expect(closeForDocument).not.toHaveBeenCalled();
      expect(connection.close).not.toHaveBeenCalled();
      expect(rig.unloadDocument).not.toHaveBeenCalled();

      await unload(storedDocumentPath('a.md'), undefined, {
        docId: parseDocId('id-a'),
        epoch: 'replacement',
      });
      expect(lifetimes.retired.has(replacement)).toBe(true);
      expect(closeForDocument).toHaveBeenCalledWith(replacement);
      expect(connection.close).toHaveBeenCalledTimes(1);
      expect(rig.unloadDocument).toHaveBeenCalledWith(replacement);
      expect(replacement.getMap('lifecycle').get('status')).toBeUndefined();
    } finally {
      detachSockets(replacement);
    }
  });

  it('a removal that does not carry the exact lifetime it removed is refused before it touches anything', async () => {
    const rig = fixture();
    const lifetimes = ledger();
    const target = document('a.md');
    lifetimes.bind(target, { docId: parseDocId('id-a'), epoch: 'e1' });
    const owner = closing(rig, lifetimes, rig.sessionManager);

    await expect(
      closeRemovedResidents(
        rig.hocuspocus,
        rig.sessionManager,
        owner,
        [storedDocumentPath('a.md')],
        'deleted-upstream',
        [{ id: parseDocId('id-a'), path: storedDocumentPath('a.md') }],
      ),
    ).rejects.toThrow('does not carry the exact lifetime it removed');
    await expect(
      brainResidentUnload(
        rig.hocuspocus,
        rig.sessionManager,
        owner,
      )(storedDocumentPath('a.md'), {
        status: 'deleted-upstream',
      }),
    ).rejects.toThrow('does not carry the exact lifetime it removed');
    expect(target.getMap('lifecycle').get('status')).toBeUndefined();
    expect(lifetimes.retired.has(target)).toBe(false);
    expect(rig.unloadDocument).not.toHaveBeenCalled();
    expect(rig.closeAllForDoc).not.toHaveBeenCalled();
  });

  it('closes and retires an unbound destination resident without marking it removed, while leaving a current destination resident alone', async () => {
    const rig = fixture();
    const lifetimes = ledger();
    const unbound = document('dest.md');
    const unboundSocket = socket(unbound);
    const current = document('already-live.md');
    lifetimes.bind(current, { docId: parseDocId('id-live'), epoch: 'e-live' });
    const currentSocket = socket(current);
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    const owner = closing(rig, lifetimes, sessions);
    try {
      await closeUnboundResidents(rig.hocuspocus, sessions, owner, [
        storedDocumentPath('dest.md'),
        storedDocumentPath('already-live.md'),
      ]);

      expect(lifetimes.retired.has(unbound)).toBe(true);
      expect(unbound.getMap('lifecycle').get('status')).toBeUndefined();
      expect(closeForDocument).toHaveBeenCalledWith(unbound);
      expect(unboundSocket.close).toHaveBeenCalledTimes(1);
      expect(rig.unloadDocument).toHaveBeenCalledWith(unbound);
      expect(unbound.isDestroyed).toBe(true);

      expect(lifetimes.retired.has(current)).toBe(false);
      expect(closeForDocument).not.toHaveBeenCalledWith(current);
      expect(currentSocket.close).not.toHaveBeenCalled();
      expect(rig.unloadDocument).not.toHaveBeenCalledWith(current);
      expect(current.isDestroyed).toBe(false);
    } finally {
      detachSockets(unbound);
      detachSockets(current);
    }
  });

  it('tracks a blocked unbound destination retirement without borrowing a moved page lineage', async () => {
    const rig = fixture();
    const lifetimes = ledger();
    const unbound = document('dest.md');
    const unboundSocket = socket(unbound);
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    const owner = closing(rig, lifetimes, sessions);
    let vetoed = true;
    rig.unloadDocument.mockImplementation(async (doc) => {
      if (!vetoed) unloads(rig, doc);
    });
    try {
      const failure = await closeUnboundResidents(rig.hocuspocus, sessions, owner, [
        storedDocumentPath('dest.md'),
      ]).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ResidentRetirementError);
      if (!(failure instanceof ResidentRetirementError)) throw failure;
      expect(isRecognizedResidentRetirement(failure)).toBe(true);
      expect(failure.blocked).toEqual([
        expect.objectContaining({
          name: 'dest.md',
          docId: undefined,
          epoch: undefined,
          removal: undefined,
          attempts: 1,
          faults: 0,
          failed: false,
        }),
      ]);
      expect(lifetimes.retired.has(unbound)).toBe(true);
      expect(unboundSocket.close).toHaveBeenCalledWith({ code: 4205, reason: 'Reset Connection' });

      vetoed = false;
      await expect(owner.retirement.drain()).resolves.toEqual({
        retired: ['dest.md'],
        blocked: [],
      });
      expect(unbound.isDestroyed).toBe(true);
    } finally {
      detachSockets(unbound);
    }
  });

  it('closes only unstamped destination residents when resident closing is absent', async () => {
    const rig = fixture();
    const unbound = document('dest.md');
    const stamped = document('already-live.md');
    stamped.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'id-live');

    await closeUnboundResidents(rig.hocuspocus, rig.sessionManager, undefined, [
      storedDocumentPath('dest.md'),
      storedDocumentPath('already-live.md'),
    ]);

    expect(rig.closeAllForDoc).toHaveBeenCalledWith('dest.md');
    expect(rig.closeConnections).toHaveBeenCalledWith('dest.md');
    expect(rig.unloadDocument).toHaveBeenCalledWith(unbound);
    expect(unbound.getMap('lifecycle').get('status')).toBeUndefined();
    expect(rig.closeAllForDoc).not.toHaveBeenCalledWith('already-live.md');
    expect(rig.closeConnections).not.toHaveBeenCalledWith('already-live.md');
    expect(rig.unloadDocument).not.toHaveBeenCalledWith(stamped);
  });
});

describe('creating a page inside the write-skill', () => {
  const path = storedDocumentPath('.agents/skills/openknowledge-write-skill/references/notes.md');

  it('is admitted on a brain whose read-only skills leave the write-skill editable', async () => {
    const rig = fixture();
    rig.create.mockImplementation(async (created) => ({
      ok: true,
      path: created,
      id: parseDocId('id-new'),
    }));
    const lifecycle = createBrainLifecycle({
      ...rig,
      exactCreateNames: true,
      readOnlySkillNames: HOSTED_READ_ONLY_SKILL_NAMES,
    });
    await lifecycle.createDocument?.(path, attribution);
    expect(rig.create).toHaveBeenCalledWith(path, attribution, undefined);
  });

  it('is refused on a brain that keeps both built-in skills read-only', async () => {
    const rig = fixture();
    const lifecycle = createBrainLifecycle({ ...rig, exactCreateNames: true });
    await expect(lifecycle.createDocument?.(path, attribution)).rejects.toMatchObject({
      problem: { status: 400, type: 'urn:openknowledge:error:reserved-document-name' },
    });
    expect(rig.create).not.toHaveBeenCalled();
  });
});
