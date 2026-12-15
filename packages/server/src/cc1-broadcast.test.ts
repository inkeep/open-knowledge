import { setTimeout as wait } from 'node:timers/promises';
import type { Hocuspocus } from '@hocuspocus/server';
import {
  CC1_CHANNEL_AGENT_REPLY,
  CC1_CHANNEL_CONTENT,
  CC1_CHANNEL_DISK_ACK,
  CC1_CONTRACT_VERSION,
  CC1_MAX_CONTENT_DOCS,
  CC1_MAX_SCOPED_DIRECTORIES,
  CC1AgentReplyPayloadSchema,
  CC1ContentPayloadSchema,
  CC1DerivedViewPayloadSchema,
  CC1DiskAckPayloadSchema,
  CC1ServerInfoPayloadSchema,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  CC1Broadcaster,
  directoryScopeOf,
  isEditableTextDoc,
  isLinkIndexExcludedDoc,
  isPersistenceExcludedDoc,
  isReservedForUserTree,
  isStoredFileSessionDoc,
  isSystemDoc,
  isTextOnlyDoc,
} from './cc1-broadcast.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { getMetrics, resetMetrics } from './metrics.ts';
import { parseDocId } from './storage/doc-id.ts';
import type { CatalogSnapshotEntry, DocFileSuffix } from './storage/providers.ts';

const docExtensions = createDocExtensions();

describe('isSystemDoc', () => {
  test('returns true for __system__', () => {
    expect(isSystemDoc('__system__')).toBe(true);
  });

  test('returns false for regular doc names', () => {
    expect(isSystemDoc('foo')).toBe(false);
    expect(isSystemDoc('__system__.md')).toBe(false);
    expect(isSystemDoc('')).toBe(false);
    expect(isSystemDoc('test-doc')).toBe(false);
  });

  test('SYSTEM_DOC_NAME matches expected value', () => {
    expect(SYSTEM_DOC_NAME).toBe('__system__');
  });

  test('CC1_CONTRACT_VERSION is 1', () => {
    expect(CC1_CONTRACT_VERSION).toBe(1);
  });
});

describe('isReservedForUserTree', () => {
  test('the system document stays reserved', () => {
    expect(isReservedForUserTree(SYSTEM_DOC_NAME)).toBe(true);
  });

  test('user documents, other __config__/ names and lookalike prefixes stay in the user tree', () => {
    for (const name of [
      'notes/intro',
      '__config__/retired-settings',
      '__config__/notes/a',
      'a__config__/x',
      '__configs__/x',
      '__user__/notes',
    ]) {
      expect(isReservedForUserTree(name)).toBe(false);
    }
  });
});

describe('CC1Broadcaster', () => {
  let broadcaster: CC1Broadcaster;
  let broadcasts: string[];
  let filters: Array<((connection: { context?: unknown }) => boolean) | undefined>;
  let mockDoc: {
    broadcastStateless: (
      payload: string,
      filter?: (connection: { context?: unknown }) => boolean,
    ) => void;
    getConnectionsCount: () => number;
  };
  let mockHocuspocus: { documents: Map<string, typeof mockDoc> };

  beforeEach(() => {
    resetMetrics();
    broadcasts = [];
    filters = [];
    mockDoc = {
      broadcastStateless: (payload, filter) => {
        broadcasts.push(payload);
        filters.push(filter);
      },
      getConnectionsCount: () => 2,
    };
    mockHocuspocus = {
      documents: new Map([[SYSTEM_DOC_NAME, mockDoc]]),
    };
    broadcaster = new CC1Broadcaster(mockHocuspocus as unknown as Hocuspocus);
  });

  afterEach(() => {
    broadcaster.destroy();
  });

  test('debounce collapses 10 rapid signal() calls into 1 broadcast', async () => {
    for (let i = 0; i < 10; i++) {
      broadcaster.signal('files');
    }
    await wait(150);
    expect(broadcasts).toHaveLength(1);
    const payload = CC1DerivedViewPayloadSchema.parse(JSON.parse(broadcasts[0]));
    expect(payload).toEqual({ v: 1, ch: 'files', seq: 1 });
  });

  test('unions directory scopes across a debounce window', async () => {
    broadcaster.signal('files', undefined, directoryScopeOf(['a/b/doc', 'a/b/other']));
    broadcaster.signal('files', undefined, directoryScopeOf(['root-doc', 'c/']));
    await wait(150);
    expect(broadcasts).toHaveLength(1);
    expect(CC1DerivedViewPayloadSchema.parse(JSON.parse(broadcasts[0]))).toEqual({
      v: 1,
      ch: 'files',
      seq: 1,
      dirs: ['', 'a/b'],
    });
  });

  test('an unscoped signal in the window makes the broadcast global', async () => {
    broadcaster.signal('files', undefined, directoryScopeOf(['a/doc']));
    broadcaster.signal('files');
    broadcaster.signal('files', undefined, directoryScopeOf(['b/doc']));
    await wait(150);
    expect(JSON.parse(broadcasts[0])).toEqual({ v: 1, ch: 'files', seq: 1 });
  });

  test('an empty directory scope degrades to a global broadcast', async () => {
    broadcaster.signal('files', undefined, directoryScopeOf([]));
    await wait(150);
    expect(JSON.parse(broadcasts[0])).toEqual({ v: 1, ch: 'files', seq: 1 });
  });

  test('more directories than the payload cap degrade to a global broadcast', async () => {
    broadcaster.signal(
      'files',
      undefined,
      directoryScopeOf(
        Array.from({ length: CC1_MAX_SCOPED_DIRECTORIES + 1 }, (_, index) => `d${index}/doc`),
      ),
    );
    await wait(150);
    expect(JSON.parse(broadcasts[0])).toEqual({ v: 1, ch: 'files', seq: 1 });
  });

  test('a principal-scoped signal folds its directories into a pending broadcast to everyone', async () => {
    broadcaster.signal('files', undefined, directoryScopeOf(['a/doc']));
    broadcaster.signal('files', { principalId: 'p1' }, directoryScopeOf(['b/doc']));
    await wait(150);
    expect(broadcasts).toHaveLength(1);
    expect(JSON.parse(broadcasts[0]).dirs).toEqual(['a', 'b']);
    expect(filters[0]).toBeUndefined();
  });

  test('debounce per-channel independence', async () => {
    broadcaster.signal('files');
    await wait(50);
    broadcaster.signal('backlinks');
    await wait(70);

    expect(broadcasts).toHaveLength(1);
    const first = CC1DerivedViewPayloadSchema.parse(JSON.parse(broadcasts[0]));
    expect(first.ch).toBe('files');

    await wait(50);
    expect(broadcasts).toHaveLength(2);
    const second = CC1DerivedViewPayloadSchema.parse(JSON.parse(broadcasts[1]));
    expect(second.ch).toBe('backlinks');
    expect(second.seq).toBe(1);
  });

  test('seq monotonicity per channel', async () => {
    broadcaster.signal('files');
    await wait(120);
    broadcaster.signal('files');
    await wait(120);
    broadcaster.signal('files');
    await wait(120);

    expect(broadcasts).toHaveLength(3);
    const seqs = broadcasts.map((b) => CC1DerivedViewPayloadSchema.parse(JSON.parse(b)).seq);
    expect(seqs).toEqual([1, 2, 3]);
  });

  test('seq is independent per channel', async () => {
    broadcaster.signal('files');
    await wait(120);
    broadcaster.signal('backlinks');
    await wait(120);
    broadcaster.signal('files');
    await wait(120);

    expect(broadcasts).toHaveLength(3);
    const payloads = broadcasts.map((b) => CC1DerivedViewPayloadSchema.parse(JSON.parse(b)));
    expect(payloads[0]).toEqual({ v: 1, ch: 'files', seq: 1 });
    expect(payloads[1]).toEqual({ v: 1, ch: 'backlinks', seq: 1 });
    expect(payloads[2]).toEqual({ v: 1, ch: 'files', seq: 2 });
  });

  test('graceful no-op when Document missing', async () => {
    mockHocuspocus.documents.clear();
    broadcaster.signal('files');
    await wait(150);
    expect(broadcasts).toHaveLength(0);
  });

  test('destroy clears pending timers', async () => {
    broadcaster.signal('files');
    broadcaster.destroy();
    await wait(150);
    expect(broadcasts).toHaveLength(0);
  });

  test('subscriberCount returns connection count', () => {
    expect(broadcaster.subscriberCount).toBe(2);
  });

  test('subscriberCount returns 0 when document missing', () => {
    mockHocuspocus.documents.clear();
    expect(broadcaster.subscriberCount).toBe(0);
  });

  test('metrics updated on broadcast', async () => {
    broadcaster.signal('files');
    await wait(120);
    broadcaster.signal('files');
    await wait(120);
    broadcaster.signal('files');
    await wait(120);

    const m = getMetrics();
    expect(m.cc1BroadcastCount).toBe(3);
    expect(m.cc1LastSeq.files).toBe(3);
    expect(m.cc1SubscriberCount).toBe(2);
  });

  test('payload shape matches CC1 contract v1', async () => {
    broadcaster.signal('files');
    await wait(150);
    const payload = CC1DerivedViewPayloadSchema.parse(JSON.parse(broadcasts[0]));
    expect(payload).toEqual({ v: 1, ch: 'files', seq: 1 });
    expect(Object.keys(payload).sort()).toEqual(['ch', 'seq', 'v']);
  });

  test('a principal audience filters the content-free event by authenticated context', async () => {
    broadcaster.signal('comments', { principalId: 'principal-me' });
    await wait(150);

    expect(broadcasts).toHaveLength(1);
    expect(CC1DerivedViewPayloadSchema.parse(JSON.parse(broadcasts[0]))).toEqual({
      v: 1,
      ch: 'comments',
      seq: 1,
    });
    expect(filters[0]?.({ context: { principalId: 'principal-me' } })).toBe(true);
    expect(filters[0]?.({ context: { principalId: 'principal-other' } })).toBe(false);
    expect(filters[0]?.({ context: {} })).toBe(false);
  });

  test('a principal set audience reaches only authorized authenticated contexts', async () => {
    broadcaster.signal('comments', {
      principalIds: new Set(['principal-me', 'principal-collaborator']),
    });
    await wait(150);

    expect(broadcasts).toHaveLength(1);
    expect(filters[0]?.({ context: { principalId: 'principal-me' } })).toBe(true);
    expect(filters[0]?.({ context: { principalId: 'principal-collaborator' } })).toBe(true);
    expect(filters[0]?.({ context: { principalId: 'principal-outsider' } })).toBe(false);
  });

  test('an agent reply goes at once, only to the people it names', () => {
    broadcaster.emitAgentReply(
      { threadId: 'thread-1', title: 'q3', agentName: "Sam's agent" },
      { principalIds: new Set(['principal-me']) },
    );
    broadcaster.emitAgentReply(
      { threadId: 'thread-2', title: null, agentName: null },
      { principalId: 'principal-me' },
    );

    expect(
      broadcasts.map((payload) => CC1AgentReplyPayloadSchema.parse(JSON.parse(payload))),
    ).toEqual([
      {
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_AGENT_REPLY,
        seq: 1,
        threadId: 'thread-1',
        title: 'q3',
        agentName: "Sam's agent",
      },
      {
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_AGENT_REPLY,
        seq: 2,
        threadId: 'thread-2',
        title: null,
        agentName: null,
      },
    ]);
    for (const filter of filters) {
      expect(filter?.({ context: { principalId: 'principal-me' } })).toBe(true);
      expect(filter?.({ context: { principalId: 'principal-other' } })).toBe(false);
      expect(filter?.({ context: {} })).toBe(false);
    }
    expect(getMetrics().cc1LastSeq[CC1_CHANNEL_AGENT_REPLY]).toBe(2);
  });

  test('a workspace signal supersedes pending principal signals for the same channel', async () => {
    broadcaster.signal('comments', { principalId: 'principal-me' });
    broadcaster.signal('comments', { principalId: 'principal-other' });
    broadcaster.signal('comments');
    await wait(150);

    expect(broadcasts).toHaveLength(1);
    expect(filters).toEqual([undefined]);
  });

  test('emitServerInfo omits the branch when none was supplied', () => {
    broadcaster.emitServerInfo('server-instance');
    const payload = CC1ServerInfoPayloadSchema.parse(JSON.parse(broadcasts[0]));
    expect(payload).not.toHaveProperty('currentBranch');
  });

  test('emitServerInfo includes a real branch when supplied', () => {
    broadcaster.emitServerInfo('server-instance', { currentBranch: 'feat/probe' });
    const payload = CC1ServerInfoPayloadSchema.parse(JSON.parse(broadcasts[0]));
    expect(payload.currentBranch).toBe('feat/probe');
  });

  test('emitServerInfo carries a paused folderSync', () => {
    const folderSync = {
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      action: 'switch',
    } as const;
    broadcaster.emitServerInfo('server-instance', { folderSync });
    const payload = CC1ServerInfoPayloadSchema.parse(JSON.parse(broadcasts[0]));
    expect(payload.folderSync).toEqual(folderSync);
  });

  test('emitDiskAck publishes payload with docName + base64 sv + seq=1 on first call', () => {
    const sv = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    broadcaster.emitDiskAck('notes/intro', sv);
    expect(broadcasts).toHaveLength(1);
    const payload = CC1DiskAckPayloadSchema.parse(JSON.parse(broadcasts[0]));
    expect(payload).toEqual({
      v: 1,
      ch: CC1_CHANNEL_DISK_ACK,
      seq: 1,
      docName: 'notes/intro',
      sv: Buffer.from(sv).toString('base64'),
    });
  });

  test('emitDiskAck round-trips the state vector via base64', () => {
    const sv = new Uint8Array([0x00, 0x7f, 0x80, 0xff, 0x42, 0x10]);
    broadcaster.emitDiskAck('doc-a', sv);
    const payload = CC1DiskAckPayloadSchema.parse(JSON.parse(broadcasts[0]));
    const decoded = Buffer.from(payload.sv, 'base64');
    expect(new Uint8Array(decoded)).toEqual(sv);
  });

  test('emitDiskAck emits synchronously — no debounce', () => {
    broadcaster.emitDiskAck('doc-a', new Uint8Array([1, 2, 3]));
    expect(broadcasts).toHaveLength(1);
  });

  test('emitDiskAck seq increments monotonically across docs', () => {
    broadcaster.emitDiskAck('doc-a', new Uint8Array([1]));
    broadcaster.emitDiskAck('doc-b', new Uint8Array([2]));
    broadcaster.emitDiskAck('doc-a', new Uint8Array([3]));
    expect(broadcasts).toHaveLength(3);
    const seqs = broadcasts.map((b) => CC1DiskAckPayloadSchema.parse(JSON.parse(b)).seq);
    expect(seqs).toEqual([1, 2, 3]);
  });

  test('emitDiskAck graceful no-op when __system__ document missing', () => {
    mockHocuspocus.documents.clear();
    broadcaster.emitDiskAck('doc-a', new Uint8Array([1, 2, 3]));
    expect(broadcasts).toHaveLength(0);
  });

  test('emitDiskAck updates cc1LastSeq metric for disk-ack channel', () => {
    broadcaster.emitDiskAck('doc-a', new Uint8Array([1]));
    broadcaster.emitDiskAck('doc-b', new Uint8Array([2]));
    const m = getMetrics();
    expect(m.cc1LastSeq[CC1_CHANNEL_DISK_ACK]).toBe(2);
    expect(m.cc1BroadcastCount).toBe(2);
  });

  test('emitDiskAck seq independent from other channels', async () => {
    broadcaster.signal('files');
    await wait(120);
    broadcaster.emitDiskAck('doc-a', new Uint8Array([1]));
    broadcaster.emitDiskAck('doc-b', new Uint8Array([2]));

    const ack1 = CC1DiskAckPayloadSchema.parse(JSON.parse(broadcasts[1]));
    const ack2 = CC1DiskAckPayloadSchema.parse(JSON.parse(broadcasts[2]));
    expect(ack1.seq).toBe(1);
    expect(ack2.seq).toBe(2);
  });

  test('a restored acknowledgement publishes like a live one, but never replaces a live one', () => {
    broadcaster.restoreDiskAck('saved', new Uint8Array([1]));
    broadcaster.emitDiskAck('live', new Uint8Array([2]));
    broadcaster.restoreDiskAck('live', new Uint8Array([3]));

    expect(broadcasts.map((b) => CC1DiskAckPayloadSchema.parse(JSON.parse(b)).docName)).toEqual([
      'saved',
      'live',
    ]);
    expect(broadcaster.getLatestDiskAckSVsAsBase64()).toEqual({
      saved: Buffer.from([1]).toString('base64'),
      live: Buffer.from([2]).toString('base64'),
    });
  });

  test('getLatestDiskAckSVsAsBase64 returns empty object before any flush', () => {
    expect(broadcaster.getLatestDiskAckSVsAsBase64()).toEqual({});
  });

  test('getLatestDiskAckSVsAsBase64 returns the latest SV per docName', () => {
    broadcaster.emitDiskAck('notes/intro', new Uint8Array([0xde, 0xad]));
    broadcaster.emitDiskAck('notes/details', new Uint8Array([0xbe, 0xef]));
    const snapshot = broadcaster.getLatestDiskAckSVsAsBase64();
    expect(Object.keys(snapshot).sort()).toEqual(['notes/details', 'notes/intro']);
    expect(snapshot['notes/intro']).toBe(Buffer.from([0xde, 0xad]).toString('base64'));
    expect(snapshot['notes/details']).toBe(Buffer.from([0xbe, 0xef]).toString('base64'));
  });

  test('getLatestDiskAckSVsAsBase64 reflects the most recent emit per docName', () => {
    broadcaster.emitDiskAck('doc', new Uint8Array([0x01]));
    broadcaster.emitDiskAck('doc', new Uint8Array([0x01, 0x02]));
    broadcaster.emitDiskAck('doc', new Uint8Array([0x01, 0x02, 0x03]));
    const snapshot = broadcaster.getLatestDiskAckSVsAsBase64();
    expect(snapshot.doc).toBe(Buffer.from([0x01, 0x02, 0x03]).toString('base64'));
  });

  test('getLatestDiskAckSVsAsBase64 advances even when broadcast is dropped (no __system__ subscribers)', () => {
    mockHocuspocus.documents.clear();
    broadcaster.emitDiskAck('doc', new Uint8Array([0xab, 0xcd]));
    expect(broadcasts).toHaveLength(0);
    const snapshot = broadcaster.getLatestDiskAckSVsAsBase64();
    expect(snapshot.doc).toBe(Buffer.from([0xab, 0xcd]).toString('base64'));
  });

  test('getLatestDiskAckSVsAsBase64 returns a fresh object each call (caller-owned)', () => {
    broadcaster.emitDiskAck('doc', new Uint8Array([0x01]));
    const snapshot1 = broadcaster.getLatestDiskAckSVsAsBase64();
    const snapshot2 = broadcaster.getLatestDiskAckSVsAsBase64();
    expect(snapshot1).not.toBe(snapshot2);
    expect(snapshot1).toEqual(snapshot2);
  });

  describe('content signal', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function contentPayloads() {
      return broadcasts.map((b) => CC1ContentPayloadSchema.parse(JSON.parse(b)));
    }

    test('names every document changed in one window, once, sorted', () => {
      broadcaster.noteContentChanged('notes/b');
      broadcaster.noteContentChanged('notes/a');
      broadcaster.noteContentChanged('notes/b');
      expect(broadcasts).toHaveLength(0);
      vi.advanceTimersByTime(100);
      expect(contentPayloads()).toEqual([
        { v: 1, ch: CC1_CHANNEL_CONTENT, seq: 1, docs: ['notes/a', 'notes/b'] },
      ]);
    });

    test('sends at most one signal a second while edits keep arriving', () => {
      for (let elapsed = 0; elapsed < 3_000; elapsed += 50) {
        broadcaster.noteContentChanged(`doc-${elapsed}`);
        vi.advanceTimersByTime(50);
      }
      vi.advanceTimersByTime(1_000);
      const payloads = contentPayloads();
      expect(payloads.map((payload) => payload.seq)).toEqual([1, 2, 3, 4]);
      expect(payloads.flatMap((payload) => payload.docs ?? [])).toHaveLength(60);
    });

    test('an edit after a quiet second is signalled within the debounce window', () => {
      broadcaster.noteContentChanged('a');
      vi.advanceTimersByTime(100);
      vi.advanceTimersByTime(5_000);
      broadcaster.noteContentChanged('b');
      vi.advanceTimersByTime(100);
      expect(contentPayloads().map((payload) => payload.docs)).toEqual([['a'], ['b']]);
    });

    test('omits the names when more documents changed than a signal may carry', () => {
      for (let index = 0; index <= CC1_MAX_CONTENT_DOCS; index++)
        broadcaster.noteContentChanged(`doc-${index}`);
      vi.advanceTimersByTime(100);
      broadcaster.noteContentChanged('later');
      vi.advanceTimersByTime(1_000);
      expect(contentPayloads()).toEqual([
        { v: 1, ch: CC1_CHANNEL_CONTENT, seq: 1 },
        { v: 1, ch: CC1_CHANNEL_CONTENT, seq: 2, docs: ['later'] },
      ]);
    });

    test('ignores the system document', () => {
      broadcaster.noteContentChanged(SYSTEM_DOC_NAME);
      vi.advanceTimersByTime(1_000);
      expect(broadcasts).toHaveLength(0);
    });

    test('destroy cancels a pending signal', () => {
      broadcaster.noteContentChanged('a');
      broadcaster.destroy();
      vi.advanceTimersByTime(1_000);
      expect(broadcasts).toHaveLength(0);
    });
  });
});

describe('isLinkIndexExcludedDoc', () => {
  test('excludes the system document from the link index', () => {
    expect(isLinkIndexExcludedDoc(SYSTEM_DOC_NAME)).toBe(true);
  });

  test('admits managed-artifact skills and template content docs as link-index sources', () => {
    expect(isLinkIndexExcludedDoc('__skill__/project/my-skill')).toBe(false);
    expect(isLinkIndexExcludedDoc('.openknowledge/templates/daily')).toBe(false);
    expect(isLinkIndexExcludedDoc('docs/.openknowledge/templates/meeting')).toBe(false);
    expect(isLinkIndexExcludedDoc('a/b/c/.openknowledge/templates/note')).toBe(false);
    expect(isLinkIndexExcludedDoc('__template__/docs/my-template')).toBe(false);
  });

  test('admits ordinary documents', () => {
    expect(isLinkIndexExcludedDoc('docs/getting-started')).toBe(false);
    expect(isLinkIndexExcludedDoc('readme')).toBe(false);
  });
});

describe('isEditableTextDoc', () => {
  test('admits text-extension docNames and defers to a registered markdown twin', () => {
    expect(isEditableTextDoc(docExtensions, 'src/util.ts')).toBe(true);
    expect(isEditableTextDoc(docExtensions, 'readme.md')).toBe(false);
    docExtensions.registerDocExtension('twin.ts', '.md');
    expect(isEditableTextDoc(docExtensions, 'twin.ts')).toBe(false);
  });

  test('an allowlisted extensionless name is a text document only while the catalog stores it without a page suffix', () => {
    let entries: CatalogSnapshotEntry[] = [
      catalogEntry('bare-a/Makefile', ''),
      catalogEntry('bare-a/README', '.md'),
    ];
    const listeners = new Set<() => void>();
    const stop = docExtensions.trackCatalogTextDocumentNames({
      catalogSnapshot: () => entries,
      onChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    try {
      expect(isEditableTextDoc(docExtensions, 'bare-a/Makefile')).toBe(true);
      expect(isTextOnlyDoc(docExtensions, 'bare-a/Makefile')).toBe(true);
      expect(isPersistenceExcludedDoc(docExtensions, 'bare-a/Makefile')).toBe(true);
      expect(docExtensions.docNameToRelativePath('bare-a/Makefile')).toBe('bare-a/Makefile');
      expect(isEditableTextDoc(docExtensions, 'bare-a/README')).toBe(false);
      expect(isEditableTextDoc(docExtensions, 'bare-a/LICENSE')).toBe(false);

      entries = [catalogEntry('bare-a/Makefile', '.md'), catalogEntry('bare-a/LICENSE', '')];
      for (const listener of listeners) listener();
      expect(isEditableTextDoc(docExtensions, 'bare-a/Makefile')).toBe(false);
      expect(isEditableTextDoc(docExtensions, 'bare-a/LICENSE')).toBe(true);
    } finally {
      stop();
    }
    expect(isEditableTextDoc(docExtensions, 'bare-a/LICENSE')).toBe(false);
    expect(listeners.size).toBe(0);
  });

  test('catalog suffixes replace provisional observations and follow updates until unsubscribe', () => {
    const extensions = createDocExtensions();
    extensions.registerDocExtension('shared/guide', '.md');
    extensions.registerDocExtension('shared/config.yaml', '.md');
    extensions.registerDocExtension('shared/draft.mmd', '.md');
    let entries = [catalogEntry('shared/guide', '.mdx'), catalogEntry('shared/config.yaml', '')];
    const listeners = new Set<() => void>();
    const stop = extensions.trackCatalogTextDocumentNames({
      catalogSnapshot: () => entries,
      onChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });

    expect(extensions.getDocExtension('shared/guide')).toBe('.mdx');
    expect(extensions.docNameToRelativePath('shared/guide')).toBe('shared/guide.mdx');
    expect(extensions.canonicalDocName('shared/guide.md')).toBe('shared/guide');
    expect(isTextOnlyDoc(extensions, 'shared/guide')).toBe(false);
    expect(extensions.getDocExtension('shared/config.yaml')).toBe('');
    expect(extensions.isRegisteredMarkdownDocName('shared/config.yaml')).toBe(false);
    expect(isTextOnlyDoc(extensions, 'shared/config.yaml')).toBe(true);
    expect(extensions.canonicalDocName('shared/config.yaml.md')).toBe('shared/config.yaml');
    expect(extensions.docNameToRelativePath('shared/config.yaml')).toBe('shared/config.yaml');
    expect(extensions.getDocExtension('shared/draft.mmd')).toBe('.md');
    expect(extensions.docNameToRelativePath('shared/draft.mmd')).toBe('shared/draft.mmd.md');

    entries = [catalogEntry('shared/guide', '.md'), catalogEntry('shared/config.yaml', '.md')];
    for (const listener of listeners) listener();

    expect(extensions.getDocExtension('shared/guide')).toBe('.md');
    expect(extensions.getDocExtension('shared/config.yaml')).toBe('.md');
    expect(isTextOnlyDoc(extensions, 'shared/config.yaml')).toBe(false);

    stop();

    expect(listeners.size).toBe(0);
    expect(extensions.getDocExtension('shared/guide')).toBe('.md');
    expect(extensions.getDocExtension('shared/config.yaml')).toBe('.md');
  });

  test.each([
    ['.md', 'guide'],
    ['.mdx', 'guide.md'],
  ] as const)(
    'the catalog page suffix %s decides whether an observed .md sibling is still shadowed',
    (suffix, expectedName) => {
      const extensions = createDocExtensions();
      extensions.registerDocExtension('guide', '.md');
      extensions.registerDocExtension('guide', '.mdx');
      const stop = extensions.trackCatalogTextDocumentNames({
        catalogSnapshot: () => [catalogEntry('guide', suffix)],
      });
      try {
        expect(extensions.getDocExtension('guide')).toBe(suffix);
        expect(extensions.canonicalDocName('guide.md')).toBe(expectedName);
      } finally {
        stop();
      }
    },
  );

  test('a dotted provisional page yields to the catalog suffix when publication arrives', () => {
    const extensions = createDocExtensions();
    extensions.registerDocExtension('test.py', '.mdx');

    expect(extensions.getDocExtension('test.py')).toBe('.mdx');
    expect(extensions.canonicalDocName('test.py.mdx')).toBe('test.py');
    expect(extensions.docNameToRelativePath('test.py')).toBe('test.py.mdx');
    expect(isTextOnlyDoc(extensions, 'test.py')).toBe(false);

    const stop = extensions.trackCatalogTextDocumentNames({
      catalogSnapshot: () => [catalogEntry('test.py', '.md')],
      onChange: () => () => undefined,
    });

    expect(extensions.getDocExtension('test.py')).toBe('.md');
    expect(extensions.isRegisteredMarkdownDocName('test.py')).toBe(true);
    expect(extensions.canonicalDocName('test.py.md')).toBe('test.py');
    expect(extensions.docNameToRelativePath('test.py')).toBe('test.py.md');
    expect(isTextOnlyDoc(extensions, 'test.py')).toBe(false);

    stop();

    expect(extensions.getDocExtension('test.py')).toBe('.mdx');
    expect(extensions.docNameToRelativePath('test.py')).toBe('test.py.mdx');
  });

  test.each([
    ['flow.mmd', '.md'],
    ['board.excalidraw', '.mdx'],
  ] as const)(
    'a provisionally observed page named %s overrides the diagram text-document shape',
    (name, suffix) => {
      const extensions = createDocExtensions();

      expect(isTextOnlyDoc(extensions, name)).toBe(true);

      extensions.registerDocExtension(name, suffix);

      expect(extensions.isRegisteredMarkdownDocName(name)).toBe(true);
      expect(isTextOnlyDoc(extensions, name)).toBe(false);
      expect(isPersistenceExcludedDoc(extensions, name)).toBe(false);
    },
  );

  test.each(['flow.mmd', 'board.excalidraw'] as const)(
    'co-resident brains classify %s from their own catalog',
    (name) => {
      const text = createDocExtensions();
      const page = createDocExtensions();
      const stopText = text.trackCatalogTextDocumentNames({
        catalogSnapshot: () => [catalogEntry(name, '')],
      });
      const stopPage = page.trackCatalogTextDocumentNames({
        catalogSnapshot: () => [catalogEntry(name, '.mdx')],
      });
      try {
        expect(isTextOnlyDoc(text, name)).toBe(true);
        expect(isPersistenceExcludedDoc(text, name)).toBe(true);
        expect(isTextOnlyDoc(page, name)).toBe(false);
        expect(isPersistenceExcludedDoc(page, name)).toBe(false);
      } finally {
        stopPage();
        stopText();
      }
    },
  );

  test('an extensionless catalog winner retires stale page-shadow aliases', () => {
    const extensions = createDocExtensions();
    extensions.registerDocExtension('README', '.md');
    extensions.registerDocExtension('README', '.mdx');
    const stop = extensions.trackCatalogTextDocumentNames({
      catalogSnapshot: () => [catalogEntry('README', '')],
    });
    try {
      expect(extensions.getDocExtension('README')).toBe('');
      expect(extensions.canonicalDocName('README.md')).toBe('README');
      expect(extensions.docNameToRelativePath('README')).toBe('README');
    } finally {
      stop();
    }
  });

  test.each([
    ['the text document first', ['text', 'page']],
    ['the page first', ['page', 'text']],
  ] as const)(
    'co-resident brains keep their own exact suffix when %s publishes',
    (_label, order) => {
      const extensions = {
        text: createDocExtensions(),
        page: createDocExtensions(),
      };
      const catalogs = {
        text: [catalogEntry('shared/README', ''), catalogEntry('shared/config.yaml', '')],
        page: [catalogEntry('shared/README', '.md'), catalogEntry('shared/config.yaml', '.mdx')],
      };
      for (const owner of Object.values(extensions)) {
        owner.registerDocExtension('shared/README', '.md');
        owner.registerDocExtension('shared/config.yaml', '.md');
      }
      const stops = order.map((side) =>
        extensions[side].trackCatalogTextDocumentNames({
          catalogSnapshot: () => catalogs[side],
          onChange: () => () => undefined,
        }),
      );

      expect(isTextOnlyDoc(extensions.text, 'shared/README')).toBe(true);
      expect(isTextOnlyDoc(extensions.text, 'shared/config.yaml')).toBe(true);
      expect(extensions.text.getDocExtension('shared/README')).toBe('');
      expect(extensions.text.docNameToRelativePath('shared/config.yaml')).toBe(
        'shared/config.yaml',
      );
      expect(isTextOnlyDoc(extensions.page, 'shared/README')).toBe(false);
      expect(isTextOnlyDoc(extensions.page, 'shared/config.yaml')).toBe(false);
      expect(extensions.page.getDocExtension('shared/config.yaml')).toBe('.mdx');
      expect(extensions.page.docNameToRelativePath('shared/config.yaml')).toBe(
        'shared/config.yaml.mdx',
      );

      for (const stop of stops) stop();
    },
  );
});

function catalogEntry(name: string, suffix: DocFileSuffix): CatalogSnapshotEntry {
  return { id: parseDocId(`id-${name}`), name, suffix, canonicalPath: `${name}${suffix}` };
}

describe('stored-file session names', () => {
  test.each([
    '__file__/src/a.ts',
    '__file__/diagram.mmd',
    '__file__/board.excalidraw',
    '__file__/twin.ts',
  ])('%s is a text-only document kept out of persistence and links', (name) => {
    docExtensions.registerDocExtension('__file__/twin.ts', '.md');

    expect(isStoredFileSessionDoc(name)).toBe(true);
    expect(isTextOnlyDoc(docExtensions, name)).toBe(true);
    expect(isPersistenceExcludedDoc(docExtensions, name)).toBe(true);
    expect(isLinkIndexExcludedDoc(name)).toBe(true);
    expect(isReservedForUserTree(name)).toBe(false);
  });

  test('a page whose name only resembles a file is not a session', () => {
    expect(isStoredFileSessionDoc('src/a.ts')).toBe(false);
    expect(isStoredFileSessionDoc('notes/__file__/a.ts')).toBe(false);
    expect(isLinkIndexExcludedDoc('notes/__file__/a')).toBe(false);
  });
});
