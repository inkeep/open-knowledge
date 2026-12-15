import { Document } from '@hocuspocus/server';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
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
import { isTextOnlyDoc } from './cc1-broadcast.ts';
import { createDocExtensions } from './doc-extensions.ts';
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

const docExtensions = createDocExtensions();

const attribution = { actor: 'principal-test', session: 'test', summary: undefined };
const documents = new Map<string, Document>();
afterEach(() => {
  for (const document of documents.values()) document.destroy();
  documents.clear();
  for (const name of [
    'a',
    'b',
    'folder/a',
    'folder/b',
    'target/a',
    'target/b',
    'logo.png',
    'icon.svg',
  ])
    docExtensions.forgetDocExtension(name);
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
  const storedPaths = new Map<string, string>();
  const options: BrainLifecycleOptions = {
    docExtensions,
    hocuspocus: { documents, closeConnections, shouldUnloadDocument: () => true, unloadDocument },
    sessionManager: {
      closeAllForDoc,
      closeForDocument: async () => {},
      holdClosingDocuments: () => () => {},
    },
    docRegistry: {
      list: () => [...documents.keys()],
      rename,
      delete: remove,
      create,
      restoreDeleted,
      swapAssetForDocument,
      pathForId: (id) => storedPaths.get(id),
      idForName: (name) => (storedPaths.has(name) ? parseDocId(name) : undefined),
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
    storedPaths,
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
    const removed = document('a');
    const renamed = document('folder/a');
    docExtensions.registerDocExtension('folder/a', '.mdx');
    rig.storedPaths.set('target/a', 'target/a.mdx');
    await rig.lifecycle.settleExecCommit?.({
      deleted: [{ id: parseDocId('id-a'), name: 'a' }],
      renamed: [{ from: 'folder/a', to: 'target/a' }],
      created: ['b'],
      changedFolders: ['fresh/sub'],
    });
    expect(rig.rename).not.toHaveBeenCalled();
    expect(rig.remove).not.toHaveBeenCalled();
    expect(removed.getMap('lifecycle').get('status')).toBe('deleted-upstream');
    expect(renamed.getMap('lifecycle').get('status')).toBe('renamed');
    expect(rig.closeConnections).toHaveBeenCalledWith('a');
    expect(rig.closeConnections).toHaveBeenCalledWith('folder/a');
    expect(rig.removeDerivedDocument).toHaveBeenCalledWith('a');
    expect(rig.removeDerivedDocument).toHaveBeenCalledWith('folder/a');
    expect(docExtensions.getDocExtension('target/a')).toBe('.mdx');
    expect(rig.signal).toHaveBeenCalledWith('files', { dirs: ['', 'folder', 'target', 'fresh'] });
  });

  it('does not close a replacement page by name after its old document was retired under ownership', async () => {
    const rig = fixture();
    const replacement = document('a');
    rig.storedPaths.set('a', 'a.md');
    const retired = { id: parseDocId('id-old'), name: 'a' };

    await rig.lifecycle.settleExecCommit?.({
      deleted: [retired],
      ownedRetirements: [retired],
      renamed: [],
      created: ['a'],
      changedAssets: ['a'],
    });

    expect(rig.closeConnections).not.toHaveBeenCalled();
    expect(rig.closeAllForDoc).not.toHaveBeenCalled();
    expect(rig.unloadDocument).not.toHaveBeenCalled();
    expect(replacement.getMap('lifecycle').get('status')).toBeUndefined();
    expect(rig.removeDerivedDocument).toHaveBeenCalledWith('a');
    expect(docExtensions.isRegisteredMarkdownDocName('a')).toBe(true);
  });

  it('registers each renamed and created exec page under the suffix the registry stored', async () => {
    const rig = fixture();
    document('a');
    rig.storedPaths.set('logo.png', 'logo.png.md');
    rig.storedPaths.set('icon.svg', 'icon.svg.md');
    await rig.lifecycle.settleExecCommit?.({
      deleted: [],
      renamed: [{ from: 'a', to: 'logo.png' }],
      created: ['icon.svg'],
    });
    for (const name of ['logo.png', 'icon.svg']) {
      expect(docExtensions.isRegisteredMarkdownDocName(name)).toBe(true);
      expect(isTextOnlyDoc(docExtensions, name)).toBe(false);
    }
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
      written: ['notes/standup', 'notes/plan'],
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
      written: ['.agents/skills/pdf/SKILL', 'notes/plan'],
    });
    expect(rig.signal).toHaveBeenCalledWith('files', { dirs: ['.agents/skills/pdf'] });
    expect(signalledChannels(rig.signal)).not.toContain('comments');
  });

  it('refreshes the scoped files listing but not comments after an exec that only creates a document', async () => {
    const rig = fixture();
    await rig.lifecycle.settleExecCommit?.({
      deleted: [],
      renamed: [],
      created: ['notes/new'],
      written: ['notes/new'],
    });
    expect(rig.signal).toHaveBeenCalledWith('files', { dirs: ['notes'] });
    expect(signalledChannels(rig.signal)).toContain('backlinks');
    expect(signalledChannels(rig.signal)).not.toContain('comments');
  });

  it.each([
    ['a delete', { deleted: [{ id: parseDocId('id-old'), name: 'notes/old' }] }, ['notes']],
    ['a rename', { renamed: [{ from: 'notes/old', to: 'archive/old' }] }, ['notes', 'archive']],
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
        rig.create.mockResolvedValue({ ok: true, name: 'notes/new', id: parseDocId('id-new') });
        await rig.lifecycle.createDocument?.('notes/new', '', attribution);
      },
    },
    {
      change: 'creating a document from a file without reviving one',
      comments: false,
      run: async (rig: ReturnType<typeof fixture>) => {
        rig.swapAssetForDocument.mockResolvedValue({
          ok: true,
          id: parseDocId('id-new'),
          name: 'notes/new',
          path: 'notes/new.md',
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
          renamed: [{ id: parseDocId('id-a'), from: 'notes/a', to: 'notes/b' }],
        });
        await rig.lifecycle.rename?.({ scope: 'doc', from: 'notes/a', to: 'notes/b', attribution });
      },
    },
    {
      change: 'deleting a document',
      comments: true,
      run: async (rig: ReturnType<typeof fixture>) => {
        rig.remove.mockResolvedValue({
          ok: true,
          deleted: [{ id: parseDocId('id-a'), name: 'notes/a' }],
        });
        await rig.lifecycle.delete?.({ scope: 'doc', name: 'notes/a', attribution });
      },
    },
    {
      change: 'restoring a deleted document',
      comments: true,
      run: async (rig: ReturnType<typeof fixture>) => {
        rig.restoreDeleted.mockResolvedValue({
          ok: true,
          restored: [{ id: parseDocId('id-a'), name: 'notes/a' }],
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
          name: 'notes/a',
          path: 'notes/a.md',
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
      for (const path of changedAssets) expect(rig.recentlyRemovedDocs.has(path)).toBe(false);
    },
  );

  it('waits for catalog completion before freezing clients and preserves moved extensions', async () => {
    const rig = fixture();
    const doc = document('a');
    docExtensions.registerDocExtension('a', '.mdx');
    rig.storedPaths.set('id-a', 'b.mdx');
    let commit: (() => void) | undefined;
    rig.rename.mockImplementation(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      commit = resolve;
      await promise;
      return { ok: true, renamed: [{ id: parseDocId('id-a'), from: 'a', to: 'b' }] };
    });
    const pending = rig.lifecycle.rename?.({ scope: 'doc', from: 'a', to: 'b', attribution });
    expect(doc.getMap('lifecycle').get('status')).toBeUndefined();
    expect(rig.closeAllForDoc).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(rig.rename).toHaveBeenCalledOnce());
    commit?.();
    await pending;
    expect(doc.getMap('lifecycle').get('status')).toBe('renamed');
    expect(rig.recentlyRemovedDocs.peek('a')).toMatchObject({ kind: 'renamed', newDocName: 'b' });
    expect(docExtensions.getDocExtension('b')).toBe('.mdx');
    expect(rig.closeConnections).toHaveBeenCalledWith('a');
    expect(rig.removeDerivedDocument).toHaveBeenCalledWith('a');
    expect(rig.signal).toHaveBeenCalledWith('backlinks');
  });

  it('does not close clients or remove indexes when catalog commit fails', async () => {
    const rig = fixture();
    const doc = document('a');
    rig.remove.mockRejectedValue(new Error('storage unavailable'));
    await expect(rig.lifecycle.delete?.({ scope: 'doc', name: 'a', attribution })).rejects.toThrow(
      'storage unavailable',
    );
    expect(doc.getMap('lifecycle').get('status')).toBeUndefined();
    expect(rig.closeAllForDoc).not.toHaveBeenCalled();
    expect(rig.removeDerivedDocument).not.toHaveBeenCalled();
    expect(rig.recentlyRemovedDocs.has('a')).toBe(false);
  });

  it('reports a committed deletion as applied with the cleanup failure attached when one session fails to close', async () => {
    const rig = fixture();
    document('folder/a');
    document('folder/b');
    rig.remove.mockResolvedValue({
      ok: true,
      deleted: [
        { id: parseDocId('id-a'), name: 'folder/a' },
        { id: parseDocId('id-b'), name: 'folder/b' },
      ],
    });
    rig.closeAllForDoc.mockRejectedValueOnce(new Error('session cleanup failed'));
    const result = await rig.lifecycle.delete?.({ scope: 'subtree', name: 'folder', attribution });
    expect(result).toMatchObject({ ok: true });
    expect(result?.ok ? result.deleted.map(({ name }) => name) : []).toEqual([
      'folder/a',
      'folder/b',
    ]);
    expect(result?.ok ? result.cleanupFailures.map(({ step }) => step) : []).toEqual([
      'close-documents',
    ]);
    expect(rig.closeConnections.mock.calls.map(([name]) => name)).toEqual(['folder/a', 'folder/b']);
    expect(rig.unloadDocument).toHaveBeenCalledTimes(2);
    expect(rig.removeDerivedDocument).toHaveBeenCalledTimes(2);
    expect(rig.signal).toHaveBeenCalledWith('files', { dirs: [''] });
    expect(rig.recentlyRemovedDocs.peek('folder/b')).toMatchObject({ kind: 'deleted' });
  });

  it('reports every document a committed deletion removed, by id, and nothing for a refused one', async () => {
    const rig = fixture();
    const deleted = [
      { id: parseDocId('id-a'), name: 'folder/a' },
      { id: parseDocId('id-b'), name: 'folder/b' },
    ];
    rig.remove.mockResolvedValueOnce({ ok: true, deleted });
    rig.remove.mockResolvedValueOnce({ ok: false, reason: 'not-found' });
    await rig.lifecycle.delete?.({ scope: 'subtree', name: 'folder', attribution });
    expect(rig.onDocumentsDeleted.mock.calls).toEqual([[deleted]]);
    await rig.lifecycle.delete?.({ scope: 'doc', name: 'missing', attribution });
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
    rig.remove.mockResolvedValue({ ok: true, deleted: [{ id: parseDocId('id-a'), name: 'a' }] });
    let settled = false;
    const pending = rig.lifecycle
      .delete?.({ scope: 'doc', name: 'a', attribution })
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
    const deleted = [{ id: parseDocId('id-old'), name: 'notes/old' }];
    await rig.lifecycle.settleExecCommit?.({
      deleted: [],
      renamed: [{ from: 'notes/a', to: 'notes/b' }],
      created: ['notes/c'],
    });
    expect(rig.onDocumentsDeleted).not.toHaveBeenCalled();
    await rig.lifecycle.settleExecCommit?.({ deleted, renamed: [], created: [] });
    expect(rig.onDocumentsDeleted.mock.calls).toEqual([[deleted]]);
  });

  it('freezes every affected document before asynchronous session shutdown begins', async () => {
    const rig = fixture();
    document('a');
    const other = document('b');
    rig.closeAllForDoc.mockImplementation(async () => {
      expect(other.getMap('lifecycle').get('status')).toBe('deleted-upstream');
    });
    await closeBrainDocuments(rig.hocuspocus, rig.sessionManager, ['a', 'b'], 'deleted-upstream');
  });

  it('refuses agent sessions on the documents it closes until it finishes, even when it fails', async () => {
    const rig = fixture();
    document('a');
    const sessions = new AgentSessionManager(rig.hocuspocus as never);
    let refusal: unknown;
    rig.unloadDocument.mockImplementationOnce(async () => {
      refusal = await sessions.getSession('a', 'agent-racing').catch((error: unknown) => error);
      throw new Error('unload failed');
    });
    await expect(
      closeBrainDocuments(rig.hocuspocus, sessions, ['a'], 'deleted-upstream'),
    ).rejects.toBeInstanceOf(AggregateError);
    expect(refusal).toBeInstanceOf(DocumentClosingError);
    expect(sessions.isClosingDocument('a')).toBe(false);
  });

  it('a resident unload closes the document and forces its unload while connections remain', async () => {
    const rig = fixture();
    const target = document('a');
    rig.hocuspocus.shouldUnloadDocument = () => false;
    let unloadAllowed: boolean | undefined;
    rig.unloadDocument.mockImplementationOnce(async () => {
      unloadAllowed = rig.hocuspocus.shouldUnloadDocument(target);
    });
    await brainResidentUnload(rig.hocuspocus, rig.sessionManager)('a', {
      status: 'renamed',
      newPath: 'b.md',
    });
    expect(rig.closeAllForDoc).toHaveBeenCalledWith('a');
    expect(rig.closeConnections).toHaveBeenCalledWith('a');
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
    const later = document('a');
    lifetimes.bind(later, { docId: parseDocId('id-a'), epoch: 'later' });
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    const owner = closing(rig, lifetimes, sessions);

    await closeRemovedResidents(rig.hocuspocus, sessions, owner, ['a'], 'deleted-upstream', [
      { id: parseDocId('id-a'), name: 'a', epoch: 'removed' },
    ]);
    expect(later.getMap('lifecycle').get('status')).toBeUndefined();
    expect(lifetimes.retired.has(later)).toBe(false);
    expect(closeForDocument).not.toHaveBeenCalled();
    expect(rig.unloadDocument).not.toHaveBeenCalled();

    await closeRemovedResidents(rig.hocuspocus, sessions, owner, ['a'], 'deleted-upstream', [
      { id: parseDocId('id-a'), name: 'a', epoch: 'later' },
    ]);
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
    const later = document('a');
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
      await sessions.getSession('a', 'agent-live');
      await sessions.getSession('a', 'agent-closing');
      const closingLater = sessions.closeSession('a', 'agent-closing');

      let closed = false;
      const pending = closeRemovedResidents(
        rig.hocuspocus,
        sessions,
        closing(rig, lifetimes, sessions),
        ['a'],
        'deleted-upstream',
        [{ id: parseDocId('id-a'), name: 'a', epoch: 'removed' }],
      ).then(() => {
        closed = true;
      });
      await settle();
      expect(closed).toBe(true);
      expect(sessions.hasSession('a', 'agent-live')).toBe(true);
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
    const old = document('a');
    lifetimes.bind(old, { docId: parseDocId('id-a'), epoch: 'old' });
    const oldSocket = socket(old);
    let replacementSocket: ReturnType<typeof socket> | undefined;
    let replacement: Document | undefined;
    const sessions = new AgentSessionManager({
      ...rig.hocuspocus,
      openDirectConnection: async () => ({
        document: old,
        disconnect: async () => {
          documents.delete('a');
          replacement = document('a');
          lifetimes.bind(replacement, { docId: parseDocId('id-a'), epoch: 'new' });
          replacementSocket = socket(replacement);
        },
      }),
    } as never);
    try {
      await sessions.getSession('a', 'agent-old');
      const owner = closing(rig, lifetimes, sessions);

      const pending = await closeRemovedResidents(
        rig.hocuspocus,
        sessions,
        owner,
        ['a'],
        'deleted-upstream',
        [{ id: parseDocId('id-a'), name: 'a', epoch: 'old' }],
      ).catch((error: unknown) => error);

      expect(pending).toBeInstanceOf(ResidentRetirementError);
      if (!(pending instanceof ResidentRetirementError)) throw pending;
      expect(pending.blocked).toEqual([
        expect.objectContaining({ name: 'a', docId: 'id-a', epoch: 'old', faults: 1 }),
      ]);
      expect(pending.message).toBe(
        'Documents could not close while their resident retirement is held (documents whose retirement is pending (retried by the next file sync pass): a)',
      );
      expect(replacement).toBeDefined();
      expect(documents.get('a')).toBe(replacement);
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
      await expect(owner.retirement.drain()).resolves.toEqual({ retired: ['a'], blocked: [] });
      expect(documents.get('a')).toBe(replacement);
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
    const target = document('a');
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
        'a',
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
    const target = document('a');
    lifetimes.bind(target, { docId: parseDocId('id-a'), epoch: 'e1' });
    const connection = socket(target);
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    try {
      await brainResidentUnload(rig.hocuspocus, sessions, closing(rig, lifetimes, sessions))('a');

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
    const replacement = document('a');
    lifetimes.bind(replacement, { docId: parseDocId('id-a'), epoch: 'replacement' });
    const connection = socket(replacement);
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    const unload = brainResidentUnload(rig.hocuspocus, sessions, closing(rig, lifetimes, sessions));
    try {
      await unload('a', undefined, { docId: parseDocId('id-a'), epoch: 'settled' });
      expect(lifetimes.retired.has(replacement)).toBe(false);
      expect(closeForDocument).not.toHaveBeenCalled();
      expect(connection.close).not.toHaveBeenCalled();
      expect(rig.unloadDocument).not.toHaveBeenCalled();

      await unload('a', undefined, { docId: parseDocId('id-a'), epoch: 'replacement' });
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
    const target = document('a');
    lifetimes.bind(target, { docId: parseDocId('id-a'), epoch: 'e1' });
    const owner = closing(rig, lifetimes, rig.sessionManager);

    await expect(
      closeRemovedResidents(rig.hocuspocus, rig.sessionManager, owner, ['a'], 'deleted-upstream', [
        { id: parseDocId('id-a'), name: 'a' },
      ]),
    ).rejects.toThrow('does not carry the exact lifetime it removed');
    await expect(
      brainResidentUnload(
        rig.hocuspocus,
        rig.sessionManager,
        owner,
      )('a', {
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
    const unbound = document('dest');
    const unboundSocket = socket(unbound);
    const current = document('already-live');
    lifetimes.bind(current, { docId: parseDocId('id-live'), epoch: 'e-live' });
    const currentSocket = socket(current);
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    const owner = closing(rig, lifetimes, sessions);
    try {
      await closeUnboundResidents(rig.hocuspocus, sessions, owner, ['dest', 'already-live']);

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
    const unbound = document('dest');
    const unboundSocket = socket(unbound);
    const closeForDocument = vi.fn(async (_document: Document) => {});
    const sessions = { ...rig.sessionManager, closeForDocument };
    const owner = closing(rig, lifetimes, sessions);
    let vetoed = true;
    rig.unloadDocument.mockImplementation(async (doc) => {
      if (!vetoed) unloads(rig, doc);
    });
    try {
      const failure = await closeUnboundResidents(rig.hocuspocus, sessions, owner, ['dest']).catch(
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(ResidentRetirementError);
      if (!(failure instanceof ResidentRetirementError)) throw failure;
      expect(isRecognizedResidentRetirement(failure)).toBe(true);
      expect(failure.blocked).toEqual([
        expect.objectContaining({
          name: 'dest',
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
      await expect(owner.retirement.drain()).resolves.toEqual({ retired: ['dest'], blocked: [] });
      expect(unbound.isDestroyed).toBe(true);
    } finally {
      detachSockets(unbound);
    }
  });

  it('closes only unstamped destination residents when resident closing is absent', async () => {
    const rig = fixture();
    const unbound = document('dest');
    const stamped = document('already-live');
    stamped.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'id-live');

    await closeUnboundResidents(rig.hocuspocus, rig.sessionManager, undefined, [
      'dest',
      'already-live',
    ]);

    expect(rig.closeAllForDoc).toHaveBeenCalledWith('dest');
    expect(rig.closeConnections).toHaveBeenCalledWith('dest');
    expect(rig.unloadDocument).toHaveBeenCalledWith(unbound);
    expect(unbound.getMap('lifecycle').get('status')).toBeUndefined();
    expect(rig.closeAllForDoc).not.toHaveBeenCalledWith('already-live');
    expect(rig.closeConnections).not.toHaveBeenCalledWith('already-live');
    expect(rig.unloadDocument).not.toHaveBeenCalledWith(stamped);
  });
});

describe('creating a page inside the write-skill', () => {
  const path = '.agents/skills/openknowledge-write-skill/references/notes';

  it('is admitted on a brain whose read-only skills leave the write-skill editable', async () => {
    const rig = fixture();
    rig.create.mockImplementation(async (name) => ({ ok: true, name, id: parseDocId('id-new') }));
    const lifecycle = createBrainLifecycle({
      ...rig,
      exactCreateNames: true,
      readOnlySkillNames: HOSTED_READ_ONLY_SKILL_NAMES,
    });
    try {
      await lifecycle.createDocument?.(path, '.md', attribution);
      expect(rig.create).toHaveBeenCalledWith(path, '.md', attribution, undefined);
    } finally {
      docExtensions.forgetDocExtension(path);
    }
  });

  it('is refused on a brain that keeps both built-in skills read-only', async () => {
    const rig = fixture();
    const lifecycle = createBrainLifecycle({ ...rig, exactCreateNames: true });
    await expect(lifecycle.createDocument?.(path, '.md', attribution)).rejects.toMatchObject({
      problem: { status: 400, type: 'urn:openknowledge:error:reserved-doc-name' },
    });
    expect(rig.create).not.toHaveBeenCalled();
  });
});
