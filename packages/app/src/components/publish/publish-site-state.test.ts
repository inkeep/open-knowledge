import { describe, expect, test, vi } from 'vitest';
import type { SitePage, SiteResult } from '@/lib/publish/site-api';
import type { PublishMode } from './publish-attempt-state';
import {
  attemptOf,
  createPublishSiteStore,
  INITIAL_PUBLISH_SITE,
  type PublishAccess,
  type PublishSiteEvent,
  type PublishSiteState,
  pageReadOf,
  publishAccessOf,
  publishSiteMovesOf,
  readVersionOf,
  type SiteReadState,
  transitionPublishSite,
  transitionSiteRead,
} from './publish-site-state';

const SITE_URL = 'https://handbook-calm-river.openknowledge.page';

const BUILD = {
  brainId: 'brain-handbook',
  pageId: 'page-roadmap',
  snapshotId: 's1',
  mode: 'page',
  pageTitle: 'Roadmap',
  documentPath: 'roadmap',
} as const;

const UNAVAILABLE: SiteResult<never> = { ok: false, reason: 'unavailable', status: 503 };

function readSequence(...steps: Parameters<typeof transitionSiteRead>[1][]): SiteReadState {
  return steps.reduce(transitionSiteRead, { kind: 'unread', reading: null });
}

const pageId = '00000000-0000-4000-8000-000000000001';
const ROADMAP: SitePage = {
  id: pageId,
  documentId: '00000000-0000-4000-8000-000000000002',
  documentPath: `${BUILD.documentPath}.md`,
  url: `${SITE_URL}/${pageId}`,
  title: BUILD.pageTitle,
  status: 'published',
  liveSnapshotId: 'previous-snapshot',
  liveSourceHash: null,
  lastSnapshotId: 'previous-snapshot',
  publishedAt: '2026-10-20T09:00:00.000Z',
  publishedBy: null,
  unpublishedAt: null,
  createdAt: '2026-10-20T09:00:00.000Z',
};

const UNPUBLISHED_ROADMAP: SitePage = {
  ...ROADMAP,
  status: 'unpublished',
  liveSnapshotId: null,
  unpublishedAt: '2026-10-21T09:00:00.000Z',
};

describe('publish confirmation ordering', () => {
  function roadmapIn(state: PublishSiteState) {
    const read = pageReadOf(state, ROADMAP.documentId);
    return read.kind === 'read' ? read.page : null;
  }

  function startWatch(page: SitePage, mode: PublishMode) {
    const store = createPublishSiteStore({ now: () => 0 });
    const { documentId: docId, id: pageId, url } = page;
    store.send({ kind: 'page-read-started', docId, read: 1 });
    store.send({
      kind: 'page-read-answered',
      docId,
      read: 1,
      answer: { ok: true, value: page },
    });
    store.send({ kind: 'attempt', docId, event: { kind: 'publish-started', run: 1 } });
    const build = { ...BUILD, pageId, mode };
    const watching = store.send({
      kind: 'attempt',
      docId,
      event: { kind: 'publish-accepted', run: 1, build },
    });
    expect(attemptOf(watching, docId).kind).toBe('building');

    const confirmation = {
      kind: 'snapshot-live',
      docId,
      snapshotId: build.snapshotId,
      url,
      readVersion: readVersionOf(pageReadOf(watching, docId)),
    } satisfies PublishSiteEvent;
    return { store, confirmation };
  }

  test('records a first publish with the address of its live snapshot', () => {
    const store = createPublishSiteStore({ now: () => 0 });
    const docId = ROADMAP.documentId;
    const liveUrl = `${SITE_URL}/${pageId}`;
    store.send({ kind: 'page-read-started', docId, read: 1 });
    store.send({
      kind: 'page-read-answered',
      docId,
      read: 1,
      answer: { ok: true, value: null },
    });
    store.send({ kind: 'attempt', docId, event: { kind: 'publish-started', run: 1 } });
    const build = { ...BUILD, pageId };
    const watching = store.send({
      kind: 'attempt',
      docId,
      event: { kind: 'publish-accepted', run: 1, build },
    });

    const confirmed = store.send({
      kind: 'snapshot-live',
      docId,
      snapshotId: build.snapshotId,
      url: liveUrl,
      readVersion: readVersionOf(pageReadOf(watching, docId)),
    });

    expect(roadmapIn(confirmed)).toMatchObject({
      id: pageId,
      url: liveUrl,
      status: 'published',
      liveSnapshotId: build.snapshotId,
    });
  });

  test('keeps a confirmed republish live when the site reread fails', () => {
    const { store, confirmation } = startWatch(UNPUBLISHED_ROADMAP, 'page');
    expect(roadmapIn(store.getSnapshot())?.status).toBe('unpublished');

    store.send(confirmation);
    store.send({ kind: 'page-read-started', docId: ROADMAP.documentId, read: 2 });
    const afterReread = store.send({
      kind: 'page-read-answered',
      docId: ROADMAP.documentId,
      read: 2,
      answer: UNAVAILABLE,
    });

    expect(roadmapIn(afterReread)).toMatchObject({
      status: 'published',
      liveSnapshotId: BUILD.snapshotId,
    });
  });

  test('a second document read cannot cancel the first read or prevent its build going live', () => {
    const { store, confirmation } = startWatch(ROADMAP, 'changes');
    const docId = 'doc_other';
    store.send({ kind: 'page-read-started', docId: ROADMAP.documentId, read: 2 });
    store.send({ kind: 'page-read-started', docId, read: 3 });
    store.send({ kind: 'page-read-answered', docId, read: 3, answer: { ok: true, value: null } });
    expect(pageReadOf(store.getSnapshot(), ROADMAP.documentId).reading).toBe(2);
    const building = { ...ROADMAP, status: 'publishing', lastSnapshotId: BUILD.snapshotId };
    const refreshed = store.send({
      kind: 'page-read-answered',
      docId: ROADMAP.documentId,
      read: 2,
      answer: { ok: true, value: building },
    });
    expect(roadmapIn(refreshed)).toEqual(building);
    const confirmed = store.send(confirmation);
    expect(roadmapIn(confirmed)?.liveSnapshotId).toBe(BUILD.snapshotId);
    expect(pageReadOf(confirmed, docId)).toMatchObject({ kind: 'read', page: null });
  });

  test('keeps a page unpublished when a watch started before withdrawal confirms', () => {
    const { store, confirmation } = startWatch(ROADMAP, 'changes');
    store.send({
      kind: 'unpublish-answered',
      page: UNPUBLISHED_ROADMAP,
      docId: ROADMAP.documentId,
      liveSnapshotId: ROADMAP.liveSnapshotId,
    });
    expect(roadmapIn(store.getSnapshot())).toEqual(UNPUBLISHED_ROADMAP);
    expect(roadmapIn(store.send(confirmation))).toEqual(UNPUBLISHED_ROADMAP);
  });

  test('a late unpublish for the previous snapshot leaves a newer publication live', () => {
    const { store, confirmation } = startWatch(ROADMAP, 'changes');
    const republished = store.send(confirmation);
    expect(roadmapIn(republished)?.liveSnapshotId).toBe(BUILD.snapshotId);
    const after = store.send({
      kind: 'unpublish-answered',
      page: UNPUBLISHED_ROADMAP,
      docId: ROADMAP.documentId,
      liveSnapshotId: ROADMAP.liveSnapshotId,
    });
    expect(after).toBe(republished);
  });

  test('closing a document drops its read without stopping its build or restoring Live on a late reply', () => {
    const { store, confirmation } = startWatch(ROADMAP, 'changes');
    const docId = ROADMAP.documentId;
    store.send({ kind: 'page-read-started', docId, read: 2 });
    store.send({ kind: 'page-read-started', docId: 'notes', read: 3 });
    const closed = store.send({ kind: 'page-closed', docId });
    expect([...closed.pageReads.keys()]).toEqual(['notes']);
    expect(attemptOf(closed, docId).kind).toBe('building');
    expect(store.send(confirmation)).toBe(closed);
    expect(
      store.send({
        kind: 'page-read-answered',
        docId,
        read: 2,
        answer: { ok: true, value: ROADMAP },
      }),
    ).toBe(closed);

    store.send({ kind: 'page-read-started', docId, read: 4 });
    store.send({ kind: 'page-read-answered', docId, read: 4, answer: UNAVAILABLE });
    expect(pageReadOf(store.send(confirmation), docId).kind).toBe('unreadable');
  });

  test('a fresh read after reopening takes precedence over an earlier build', () => {
    const { store, confirmation } = startWatch(ROADMAP, 'changes');
    const docId = ROADMAP.documentId;
    store.send({ kind: 'page-closed', docId });
    store.send({ kind: 'page-read-started', docId, read: 2 });
    const withdrawn = { ...ROADMAP, status: 'unpublished', liveSnapshotId: null };
    store.send({
      kind: 'page-read-answered',
      docId,
      read: 2,
      answer: { ok: true, value: withdrawn },
    });
    expect(roadmapIn(store.send(confirmation))).toBe(withdrawn);
  });
});

describe('reading a page', () => {
  test('a first answer records the page, and a later failure keeps it', () => {
    const read = readSequence(
      { kind: 'page-read-started', read: 1 },
      { kind: 'page-read-answered', read: 1, answer: { ok: true, value: ROADMAP } },
    );
    expect(read).toEqual({ kind: 'read', page: ROADMAP, reading: null, version: 1 });
    expect(
      readSequence(
        { kind: 'page-read-started', read: 1 },
        { kind: 'page-read-answered', read: 1, answer: { ok: true, value: ROADMAP } },
        { kind: 'page-read-started', read: 2 },
        { kind: 'page-read-answered', read: 2, answer: UNAVAILABLE },
      ),
    ).toEqual(read);
  });

  test('a missing brain cannot be mistaken for a document without a publication', () => {
    const read = readSequence(
      { kind: 'page-read-started', read: 1 },
      {
        kind: 'page-read-answered',
        read: 1,
        answer: { ok: false, reason: 'not-found', status: 404 },
      },
    );
    expect(read).toMatchObject({ kind: 'unreadable', reason: 'not-found' });
  });

  test('a failure with no site known is unreadable until another read starts', () => {
    const failed = readSequence(
      { kind: 'page-read-started', read: 1 },
      { kind: 'page-read-answered', read: 1, answer: UNAVAILABLE },
    );
    expect(failed).toEqual({ kind: 'unreadable', reason: 'unavailable', reading: null });
    expect(transitionSiteRead(failed, { kind: 'page-read-started', read: 2 })).toEqual({
      kind: 'unreadable',
      reason: 'unavailable',
      reading: 2,
    });
  });

  test('only the latest read is answered, and an abandoned latest read stops reading', () => {
    const racing = readSequence(
      { kind: 'page-read-started', read: 1 },
      { kind: 'page-read-started', read: 2 },
    );
    expect(
      transitionSiteRead(racing, {
        kind: 'page-read-answered',
        read: 1,
        answer: { ok: true, value: null },
      }),
    ).toBe(racing);
    const abandoned = transitionSiteRead(racing, { kind: 'page-read-abandoned', read: 2 });
    expect(abandoned).toEqual({ kind: 'unread', reading: null });
    expect(transitionSiteRead(abandoned, { kind: 'page-read-abandoned', read: 1 })).toBe(abandoned);
  });
});

describe('what the Publish tab can show', () => {
  const READ: SiteReadState = { kind: 'read', page: ROADMAP, reading: null, version: 1 };
  const UNREAD: SiteReadState = { kind: 'unread', reading: 1 };
  const FAILED: SiteReadState = { kind: 'unreadable', reason: 'gateway', reading: null };
  const RETRYING: SiteReadState = { kind: 'unreadable', reason: 'gateway', reading: 2 };

  test.each<[string, boolean | undefined, SiteReadState, PublishAccess]>([
    ['refused, site read', false, READ, { kind: 'refused' }],
    ['refused, site unread', false, UNREAD, { kind: 'loading' }],
    [
      'refused, site failed',
      false,
      FAILED,
      { kind: 'unreadable', reason: 'gateway', retrying: false },
    ],
    [
      'allowed, site failed',
      true,
      FAILED,
      { kind: 'unreadable', reason: 'gateway', retrying: false },
    ],
    [
      'reading, site failed',
      undefined,
      FAILED,
      { kind: 'unreadable', reason: 'gateway', retrying: false },
    ],
    [
      'allowed, site read again after a failure',
      true,
      RETRYING,
      { kind: 'unreadable', reason: 'gateway', retrying: true },
    ],
    ['permission unknown, site read', undefined, READ, { kind: 'loading' }],
    ['allowed, site unread', true, UNREAD, { kind: 'loading' }],
    ['allowed, site read', true, READ, { kind: 'ready' }],
    [
      'allowed, no site yet',
      true,
      { kind: 'read', page: null, reading: null, version: 1 },
      { kind: 'ready' },
    ],
  ])('%s', (_name, right, site, access) => {
    expect(publishAccessOf(right, site)).toEqual(access);
  });
});

describe('the publish site store', () => {
  test('tells subscribers about a change, keeps the state for an event that changes nothing, and forgets settled pages', () => {
    const store = createPublishSiteStore();
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    const before = store.getSnapshot();

    expect(store.send({ kind: 'page-read-abandoned', docId: 'doc-1', read: 1 })).toBe(before);
    expect(listener).not.toHaveBeenCalled();

    store.send({ kind: 'attempt', docId: 'doc-1', event: { kind: 'publish-started', run: 1 } });
    expect(attemptOf(store.getSnapshot(), 'doc-1')).toEqual({ kind: 'preparing', run: 1 });
    expect(listener).toHaveBeenCalledTimes(1);

    store.send({
      kind: 'attempt',
      docId: 'doc-1',
      event: { kind: 'publish-failed', run: 1, failure: { kind: 'not-sent' } },
    });
    store.send({
      kind: 'attempt',
      docId: 'doc-1',
      event: { kind: 'tab-hidden', pageLive: false },
    });
    expect(store.getSnapshot().attempts.has('doc-1')).toBe(false);

    stop();
    store.send({ kind: 'page-read-started', docId: 'doc-1', read: 1 });
    expect(listener).toHaveBeenCalledTimes(3);
  });
});

describe('the moves the publish machines report', () => {
  test('a store reports each change of a machine state once, with its trigger, reason and the time spent in the state it left', () => {
    let clock = 100;
    const reported: unknown[] = [];
    const store = createPublishSiteStore({
      now: () => clock,
      onTransition: (transition) => reported.push(transition),
    });

    clock = 150;
    store.send({ kind: 'page-read-started', docId: 'doc-1', read: 1 });
    clock = 400;
    store.send({ kind: 'page-read-answered', docId: 'doc-1', read: 1, answer: UNAVAILABLE });
    clock = 500;
    store.send({ kind: 'attempt', docId: 'doc-1', event: { kind: 'publish-started', run: 1 } });
    clock = 2_500;
    store.send({
      kind: 'attempt',
      docId: 'doc-1',
      event: { kind: 'publish-failed', run: 1, failure: { kind: 'refused', reason: 'forbidden' } },
    });

    expect(reported).toEqual([
      {
        machine: 'page_read',
        trigger: 'page-read-answered',
        from: 'unread',
        to: 'unreadable',
        reason: 'unavailable',
        snapshotId: null,
        durationMs: 250,
      },
      {
        machine: 'attempt',
        trigger: 'publish-started',
        from: 'idle',
        to: 'preparing',
        reason: null,
        snapshotId: null,
        durationMs: 400,
      },
      {
        machine: 'attempt',
        trigger: 'publish-failed',
        from: 'preparing',
        to: 'failed',
        reason: 'refused:forbidden',
        snapshotId: null,
        durationMs: 2_000,
      },
    ]);
  });

  test.each([
    [
      { kind: 'building', build: BUILD } as const,
      { kind: 'build-failed', snapshotId: 's1', errorCode: null } as const,
      'build-failed:none',
      's1',
    ],
    [
      { kind: 'building', build: BUILD } as const,
      { kind: 'build-unconfirmed', snapshotId: 's1', cause: 'site-unreadable' } as const,
      'site-unreadable',
      's1',
    ],
    [
      { kind: 'preparing', run: 1 } as const,
      { kind: 'publish-failed', run: 1, failure: { kind: 'app-outdated' } } as const,
      'app-outdated',
      null,
    ],
  ])(
    'an attempt ending as %o on %o reports the reason %s and snapshot %s',
    (from, event, reason, snapshotId) => {
      const before = { ...INITIAL_PUBLISH_SITE, attempts: new Map([['doc-1', from]]) };
      const wrapped = { kind: 'attempt', docId: 'doc-1', event } as const;
      const [move] = publishSiteMovesOf(before, transitionPublishSite(before, wrapped), wrapped);
      expect(move?.reason).toBe(reason);
      expect(move?.snapshotId).toBe(snapshotId);
    },
  );

  test('a change inside a state reports nothing', () => {
    const started = { kind: 'page-read-started', docId: 'doc-1', read: 1 } as const;
    expect(
      publishSiteMovesOf(
        INITIAL_PUBLISH_SITE,
        transitionPublishSite(INITIAL_PUBLISH_SITE, started),
        started,
      ),
    ).toEqual([]);
  });
});
