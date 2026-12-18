import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { getLogger } from '../logger.ts';
import {
  acpThreadStoreRoots,
  acpThreadsDir,
  type PersistedThreadMeta,
  ThreadPersistenceStore,
} from './thread-persistence.ts';

const log = getLogger('acp-persist-test');

const T1 = '0a1b2c3d-0000-4000-8000-000000000001';
const MINE = '0a1b2c3d-0000-4000-8000-000000000002';
const OTHER = '0a1b2c3d-0000-4000-8000-000000000003';
const LEGACY = '0a1b2c3d-0000-4000-8000-000000000004';
const TL = '0a1b2c3d-0000-4000-8000-000000000005';
const TN = '0a1b2c3d-0000-4000-8000-000000000006';
const TD = '0a1b2c3d-0000-4000-8000-000000000007';
const NEVER = '0a1b2c3d-0000-4000-8000-000000000008';
const NOSESSION = '0a1b2c3d-0000-4000-8000-000000000009';
const NUMERIC = '0a1b2c3d-0000-4000-8000-00000000000a';
const NOCWD = '0a1b2c3d-0000-4000-8000-00000000000b';
const NOAGENT = '0a1b2c3d-0000-4000-8000-00000000000c';

let dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'acp-persist-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

async function makeStore(): Promise<ThreadPersistenceStore> {
  const store = new ThreadPersistenceStore({ primaryDir: tmp(), log });
  await store.init();
  return store;
}

const info = (threadId: string): ThreadInfo => ({
  threadId,
  agent: { id: 'a', name: 'A', source: 'custom' },
  title: 'T',
  status: 'exited',
  createdAt: 1,
  lastActivityAt: 2,
  modes: null,
  configOptions: null,
  lastSeq: -1,
  archived: true,
});

const meta = (threadId: string): PersistedThreadMeta => ({
  version: 1,
  info: info(threadId),
  sessionId: 'sess-1',
  cwd: '/tmp/x',
  agentRef: { source: 'custom', id: 'a' },
});

const ev = (i: number): ThreadEvent => ({ kind: 'user_message', content: `m${i}`, ts: i });

async function readAll(
  store: ThreadPersistenceStore,
  threadId: string,
  from: number,
  to: number,
): Promise<Array<{ seq: number; event: ThreadEvent }>> {
  const out: Array<{ seq: number; event: ThreadEvent }> = [];
  await store.readEvents(threadId, from, to, (chunkFrom, events) => {
    for (const [i, event] of events.entries()) out.push({ seq: chunkFrom + i, event });
  });
  return out;
}

describe('ThreadPersistenceStore', () => {
  test('discovers and rebases only an explicitly verified old workbench for resume without rewriting shared metadata', async () => {
    const primaryDir = tmp();
    const oldCwd = '/home/test/.ok/agents/projects/demo/workbench';
    const newCwd = '/home/test/.openknowledge/agents/projects/demo/workbench';
    const writer = new ThreadPersistenceStore({ primaryDir, log });
    await writer.init();
    const original = JSON.stringify({ ...meta(T1), cwd: oldCwd });
    writeFileSync(writer.metaPath(T1), original);
    writeFileSync(
      writer.metaPath(OTHER),
      JSON.stringify({ ...meta(OTHER), cwd: '/unrelated/workbench' }),
    );
    const withoutMapping = new ThreadPersistenceStore({ primaryDir, cwd: newCwd, log });
    expect(await withoutMapping.scan()).toEqual([]);
    const reader = new ThreadPersistenceStore({
      primaryDir,
      cwd: newCwd,
      legacyCwds: [oldCwd],
      log,
    });
    expect(await reader.scan()).toEqual([{ ...meta(T1), cwd: newCwd }]);
    expect(readFileSync(writer.metaPath(T1), 'utf8')).toBe(original);
  });

  test('append → read round-trips with line index == seq', async () => {
    const store = await makeStore();
    store.appendEvents(T1, [ev(0), ev(1)]);
    store.appendEvents(T1, [ev(2)]);
    await store.whenIdle(T1);
    const all = await readAll(store, T1, 0, 100);
    expect(all.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(all.map((e) => (e.event.kind === 'user_message' ? e.event.content : ''))).toEqual([
      'm0',
      'm1',
      'm2',
    ]);
    const window = await readAll(store, T1, 1, 2);
    expect(window).toHaveLength(1);
    expect(window[0]?.seq).toBe(1);
  });

  test('persisted passage attachments keep their existing wire shape and exact bytes', async () => {
    const store = await makeStore();
    const event: ThreadEvent = {
      kind: 'user_message',
      content: 'Review this selection',
      attachments: [
        {
          kind: 'blob',
          data: '\uFEFFfirst\r\nsecond',
          textPayload: true,
          mimeType: 'text/markdown',
          name: 'setup (3-5)',
          source: {
            docName: 'guides/setup',
            selection: { kind: 'lines', startLine: 3, endLine: 5 },
          },
          note: 'Check the boundary.',
        },
      ],
      ts: 7,
    };
    store.appendEvents(T1, [event]);
    await store.whenIdle(T1);

    await expect(readAll(store, T1, 0, 1)).resolves.toEqual([{ seq: 0, event }]);
  });

  test('a torn final line (crash mid-append) is dropped, not surfaced', async () => {
    const store = await makeStore();
    store.appendEvents(T1, [ev(0), ev(1)]);
    await store.whenIdle(T1);
    appendFileSync(store.eventsPath(T1), '{"kind":"user_message","content":"tor');
    const resolved = await store.resolveEventLog(T1);
    expect(resolved.count).toBe(2);
    const all = await readAll(store, T1, 0, 100);
    expect(all).toHaveLength(2);
  });

  test('resolveEventLog reports when the turn a log leaves open last wrote', async () => {
    const store = await makeStore();
    store.appendEvents(T1, [
      ev(0),
      { kind: 'turn_started', ts: 1 },
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 2 },
      { kind: 'turn_started', ts: 3 },
      {
        kind: 'session_update',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'half an answer' },
        },
        ts: 7,
      },
    ]);
    await store.whenIdle(T1);
    expect((await store.resolveEventLog(T1)).openTurn).toEqual({ lastTs: 7 });
    store.appendEvents(T1, [{ kind: 'turn_ended', stopReason: 'cancelled', ts: 8 }]);
    await store.whenIdle(T1);
    expect((await store.resolveEventLog(T1)).openTurn).toBeNull();
    const missing = await store.resolveEventLog('missing');
    expect(missing.count).toBe(0);
    expect(missing.openTurn).toBeNull();
  });

  test('resolveEventLog reports an open turn whose last entry a torn write left unreadable', async () => {
    const store = await makeStore();
    store.appendEvents(T1, [ev(0), { kind: 'turn_started', ts: 1 }]);
    await store.whenIdle(T1);
    appendFileSync(store.eventsPath(T1), '{"kind":"session_update","update":{"sessionUp');
    store.appendEvents(T1, [{ kind: 'title_changed', title: 'Renamed', ts: 3 }]);
    await store.whenIdle(T1);

    const resolved = await store.resolveEventLog(T1);
    await expect(readAll(store, T1, 2, 3)).resolves.toEqual([
      { seq: 2, event: { kind: 'agent_stderr', line: '[unreadable log entry]', ts: 0 } },
    ]);
    expect(resolved.count).toBe(3);
    expect(resolved.openTurn).toEqual({ lastTs: null });
  });

  test.for([
    ['a bare null', 'null'],
    ['an entry with no time', '{"kind":"session_update"}'],
    ['an entry whose time is not a number', '{"kind":"session_update","ts":"5"}'],
  ])('resolveEventLog reports no time for an open turn ending in %s', async ([, line]) => {
    const store = await makeStore();
    store.appendEvents(T1, [ev(0), { kind: 'turn_started', ts: 1 }]);
    await store.whenIdle(T1);
    appendFileSync(store.eventsPath(T1), `${line}\n`);

    const resolved = await store.resolveEventLog(T1);
    expect(resolved.count).toBe(3);
    expect(resolved.openTurn).toEqual({ lastTs: null });
  });

  test('thread metadata keeps the path key used by earlier builds', async () => {
    const store = await makeStore();
    await store.writeMeta(T1, meta(T1));
    const stored = { ...meta(T1), docName: 'guides/setup.md' };
    writeFileSync(store.metaPath(T1), JSON.stringify(stored));
    const [restored] = await store.scan();
    expect(restored.documentPath).toBe('guides/setup.md');
    await store.writeMeta(T1, restored);
    expect(JSON.parse(readFileSync(store.metaPath(T1), 'utf8'))).toEqual(stored);
  });

  test('meta round-trips through scan; junk and unknown versions are skipped', async () => {
    const store = await makeStore();
    store.queueMetaWrite(T1, meta(T1));
    await store.whenIdle(T1);
    writeFileSync(store.metaPath('junk'), 'not json');
    writeFileSync(store.metaPath('future'), JSON.stringify({ ...meta('future'), version: 99 }));
    const metas = await store.scan();
    expect(metas).toHaveLength(1);
    expect(metas[0]?.info.threadId).toBe(T1);
    expect(metas[0]?.sessionId).toBe('sess-1');
    expect(metas[0]?.cwd).toBe('/tmp/x');
  });

  test('a meta with no usable session id keeps its transcript and reads as unresumable', async () => {
    const store = await makeStore();
    store.queueMetaWrite(T1, meta(T1));
    await store.whenIdle(T1);
    const { sessionId: _sessionId, ...withoutSessionId } = meta(NOSESSION);
    writeFileSync(store.metaPath(NOSESSION), JSON.stringify(withoutSessionId));
    writeFileSync(store.metaPath(NUMERIC), JSON.stringify({ ...meta(NUMERIC), sessionId: 7 }));
    writeFileSync(store.metaPath(NEVER), JSON.stringify({ ...meta(NEVER), sessionId: null }));

    const metas = await store.scan();
    expect(metas.map((m) => m.info.threadId).sort()).toEqual(
      [NEVER, NOSESSION, NUMERIC, T1].sort(),
    );
    for (const threadId of [NEVER, NOSESSION, NUMERIC]) {
      expect(metas.find((m) => m.info.threadId === threadId)?.sessionId).toBeNull();
    }
    expect(metas.find((m) => m.info.threadId === T1)?.sessionId).toBe('sess-1');
  });

  test('a saved log failure is read back only when it has a known reason and a real time', async () => {
    const store = await makeStore();
    const failure = { reason: 'disk-full', since: 1_700_000_000_000 };
    writeFileSync(
      store.metaPath(T1),
      JSON.stringify({
        ...meta(T1),
        savedLogFailure: { ...failure, state: 'not-saving', note: 'planted' },
      }),
    );
    for (const [threadId, savedLogFailure] of [
      [MINE, null],
      [OTHER, { reason: 'quota-exceeded', since: 1 }],
      [LEGACY, { reason: 'disk-full', since: 'yesterday' }],
    ] as const) {
      writeFileSync(
        store.metaPath(threadId),
        JSON.stringify({ ...meta(threadId), savedLogFailure }),
      );
    }

    const byId = new Map((await store.scan()).map((m) => [m.info.threadId, m]));

    expect(byId.get(T1)?.savedLogFailure).toEqual(failure);
    for (const threadId of [MINE, OTHER, LEGACY]) {
      expect(byId.get(threadId)).toBeDefined();
      expect(byId.get(threadId)?.savedLogFailure).toBeUndefined();
    }
  });

  test('a meta missing a field with no safe substitute is still skipped', async () => {
    const store = await makeStore();
    store.queueMetaWrite(T1, meta(T1));
    await store.whenIdle(T1);
    const { cwd: _cwd, ...withoutCwd } = meta(NOCWD);
    writeFileSync(store.metaPath(NOCWD), JSON.stringify(withoutCwd));
    const { agentRef: _agentRef, ...withoutAgent } = meta(NOAGENT);
    writeFileSync(store.metaPath(NOAGENT), JSON.stringify(withoutAgent));

    const metas = await store.scan();
    expect(metas.map((m) => m.info.threadId)).toEqual([T1]);
  });

  test('a meta whose id OpenKnowledge did not mint is skipped, so the id never becomes a path', async () => {
    const store = await makeStore();
    store.queueMetaWrite(T1, meta(T1));
    await store.whenIdle(T1);
    const dir = dirname(store.metaPath(T1));
    for (const [i, threadId] of ['../../..', '', '.', `${T1}/..`, 'thread-1'].entries()) {
      writeFileSync(join(dir, `planted-${i}.meta.json`), JSON.stringify(meta(threadId)));
    }
    writeFileSync(store.metaPath(MINE), JSON.stringify(meta(OTHER)));

    const metas = await store.scan();
    expect(metas.map((m) => m.info.threadId)).toEqual([T1]);
  });

  test('an unparseable middle line is substituted, preserving later seqs', async () => {
    const store = await makeStore();
    store.appendEvents(T1, [ev(0)]);
    await store.whenIdle(T1);
    appendFileSync(store.eventsPath(T1), 'garbage line\n');
    store.appendEvents(T1, [ev(2)]);
    await store.whenIdle(T1);
    const all = await readAll(store, T1, 0, 100);
    expect(all.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(all[1]?.event.kind).toBe('agent_stderr');
    expect(all[2]?.event.kind === 'user_message' && all[2].event.content).toBe('m2');
  });

  test('delete removes both files; scan and reads go empty', async () => {
    const store = await makeStore();
    store.appendEvents(T1, [ev(0)]);
    store.queueMetaWrite(T1, meta(T1));
    await store.whenIdle(T1);
    expect(readFileSync(store.eventsPath(T1), 'utf8')).toContain('m0');
    await store.delete(T1);
    expect(await store.scan()).toHaveLength(0);
    expect(await readAll(store, T1, 0, 100)).toHaveLength(0);
    expect((await store.resolveEventLog(T1)).count).toBe(0);
  });
});

describe('ThreadPersistenceStore saved log lifecycle', () => {
  test('a write that arrives after delete never brings the thread back', async () => {
    const store = await makeStore();
    store.appendEvents(T1, [ev(0)]);
    store.queueMetaWrite(T1, meta(T1));
    await store.whenIdle(T1);
    await store.delete(T1);

    store.appendEvents(T1, [ev(1)]);
    store.queueMetaWrite(T1, meta(T1));
    await store.whenIdle(T1);

    expect(existsSync(store.eventsPath(T1))).toBe(false);
    expect(existsSync(store.metaPath(T1))).toBe(false);
    expect(await store.scan()).toEqual([]);
    expect(store.savedLogState(T1)).toEqual({ kind: 'deleted' });
  });

  test('delete leaves no files behind when writes are queued before it and sent while it drains', async () => {
    const store = await makeStore();
    store.appendEvents(T1, [ev(0)]);
    store.queueMetaWrite(T1, meta(T1));
    const deleting = store.delete(T1);
    store.appendEvents(T1, [ev(1)]);
    store.queueMetaWrite(T1, meta(T1));

    expect(await deleting).toBe('deleted');
    await store.whenIdle(T1);

    expect(existsSync(store.eventsPath(T1))).toBe(false);
    expect(existsSync(store.metaPath(T1))).toBe(false);
    expect(await store.scan()).toEqual([]);
    expect(store.savedLogState(T1)).toEqual({ kind: 'deleted' });
  });

  test('a delete whose files cannot be removed ends delete-failed instead of deleted', async () => {
    const store = await makeStore();
    store.appendEvents(T1, [ev(0)]);
    await store.whenIdle(T1);
    mkdirSync(store.metaPath(T1));
    writeFileSync(join(store.metaPath(T1), 'blocker'), '');

    expect(await store.delete(T1)).toBe('delete-failed');
    expect(store.savedLogState(T1)).toEqual({ kind: 'delete-failed' });
    store.appendEvents(T1, [ev(1)]);
    await store.whenIdle(T1);
    expect(existsSync(store.eventsPath(T1))).toBe(false);
  });

  test('a failed append breaks the saved log under a named reason, tells its owner once and stops later appends', async () => {
    const logged: unknown[] = [];
    const quiet = () => {};
    const captureLog = { info: (data: unknown) => logged.push(data), warn: quiet, error: quiet };
    const broken: unknown[] = [];
    const store = new ThreadPersistenceStore({
      primaryDir: tmp(),
      log: captureLog as unknown as typeof log,
      onSavedLogBroken: (threadId, failure) => broken.push({ threadId, failure }),
    });
    await store.init();
    mkdirSync(store.eventsPath(T1));

    store.appendEvents(T1, [ev(0)]);
    store.appendEvents(T1, [ev(1)]);
    store.queueMetaWrite(T1, meta(T1));
    await store.whenIdle(T1);

    const failure = { reason: 'write-failed', since: expect.any(Number) };
    expect(broken).toEqual([{ threadId: T1, failure }]);
    expect(store.savedLogState(T1)).toEqual({ kind: 'broken', failure });
    expect(logged).toContainEqual(
      expect.objectContaining({
        event: 'acp.saved_log.transition',
        threadId: T1,
        trigger: 'append-failed',
        from: 'open',
        to: 'broken',
        reason: 'write-failed',
      }),
    );
    expect(existsSync(store.metaPath(T1))).toBe(true);

    rmSync(store.eventsPath(T1), { recursive: true });
    store.appendEvents(T1, [ev(2)]);
    await store.whenIdle(T1);
    expect(existsSync(store.eventsPath(T1))).toBe(false);
    expect(broken).toHaveLength(1);

    await store.delete(T1);
    expect(store.savedLogState(T1)).toEqual({ kind: 'deleted' });
    expect(existsSync(store.metaPath(T1))).toBe(false);
  });
});

const metaCwd = (threadId: string, cwd: string): PersistedThreadMeta => ({
  version: 1,
  info: info(threadId),
  sessionId: 'sess-1',
  cwd,
  agentRef: { source: 'custom', id: 'a' },
});

describe('ThreadPersistenceStore global dir + legacy fallback', () => {
  test('scan cwd-filters the shared global dir (by realpath) but never the legacy dir', async () => {
    const global = tmp();
    const legacy = tmp();
    const rawCwd = tmp();
    const canonCwd = realpathSync(rawCwd);
    const otherCwd = realpathSync(tmp());

    const globalWriter = new ThreadPersistenceStore({
      primaryDir: global,
      legacyDir: legacy,
      cwd: canonCwd,
      log,
    });
    await globalWriter.init();
    globalWriter.queueMetaWrite(MINE, metaCwd(MINE, rawCwd));
    globalWriter.queueMetaWrite(OTHER, metaCwd(OTHER, otherCwd));
    await globalWriter.whenIdle(MINE);
    await globalWriter.whenIdle(OTHER);

    const legacyWriter = new ThreadPersistenceStore({ primaryDir: legacy, log });
    await legacyWriter.init();
    legacyWriter.queueMetaWrite(LEGACY, metaCwd(LEGACY, otherCwd));
    await legacyWriter.whenIdle(LEGACY);

    const reader = new ThreadPersistenceStore({
      primaryDir: global,
      legacyDir: legacy,
      cwd: canonCwd,
      log,
    });
    const ids = (await reader.scan()).map((m) => m.info.threadId).sort();
    expect(ids).toEqual([LEGACY, MINE].sort());
  });

  test('a store with an owner lists the chats saved for it wherever they ran, and none saved for another owner', async () => {
    const global = tmp();
    const cwd = realpathSync(tmp());
    const elsewhere = realpathSync(tmp());
    const writer = new ThreadPersistenceStore({ primaryDir: global, log });
    await writer.init();
    writer.queueMetaWrite(MINE, { ...metaCwd(MINE, elsewhere), owner: 'cloud:wine' });
    writer.queueMetaWrite(OTHER, { ...metaCwd(OTHER, cwd), owner: 'cloud:beer' });
    await writer.whenIdle(MINE);
    await writer.whenIdle(OTHER);

    const wine = new ThreadPersistenceStore({ primaryDir: global, cwd, owner: 'cloud:wine', log });
    expect((await wine.scan()).map((m) => m.info.threadId)).toEqual([MINE]);
    const unowned = new ThreadPersistenceStore({ primaryDir: global, cwd, log });
    expect((await unowned.scan()).map((m) => m.info.threadId)).toEqual([OTHER]);
  });

  test('a store finds chats with no owner under its folder roots, even once their folder is gone, and none outside them', async () => {
    const global = tmp();
    const cwd = realpathSync(tmp());
    const rawRoot = tmp();
    const outside = tmp();
    const writer = new ThreadPersistenceStore({ primaryDir: global, log });
    await writer.init();
    writer.queueMetaWrite(MINE, metaCwd(MINE, join(rawRoot, MINE, 'scratch')));
    writer.queueMetaWrite(OTHER, metaCwd(OTHER, join(outside, OTHER, 'scratch')));
    writer.queueMetaWrite(LEGACY, metaCwd(LEGACY, `${rawRoot}-sibling`));
    await Promise.all([MINE, OTHER, LEGACY].map((id) => writer.whenIdle(id)));

    const owned = new ThreadPersistenceStore({
      primaryDir: global,
      cwd,
      owner: 'cloud:wine',
      cwdRoots: [realpathSync(rawRoot)],
      log,
    });
    expect((await owned.scan()).map((m) => m.info.threadId)).toEqual([MINE]);
    const withoutRoots = new ThreadPersistenceStore({ primaryDir: global, cwd, log });
    expect(await withoutRoots.scan()).toEqual([]);
  });

  test('a chat whose saved owner is unusable is logged and matched to a project by its folder', async () => {
    const global = tmp();
    const cwd = realpathSync(tmp());
    const root = realpathSync(tmp());
    const writer = new ThreadPersistenceStore({ primaryDir: global, log });
    await writer.init();
    writeFileSync(
      writer.metaPath(MINE),
      JSON.stringify({ ...metaCwd(MINE, join(root, MINE, 'scratch')), owner: 7 }),
    );
    const warn = vi.spyOn(log, 'warn');
    try {
      const owned = new ThreadPersistenceStore({
        primaryDir: global,
        cwd,
        owner: 'cloud:wine',
        cwdRoots: [root],
        log,
      });
      expect((await owned.scan()).map((m) => m.info.threadId)).toEqual([MINE]);
      expect(warn).toHaveBeenCalledWith(
        { path: writer.metaPath(MINE), invalidOwner: 7 },
        expect.stringContaining('unusable owner'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('scan keeps a thread saved in its own gone folder under the cwd and drops one under another cwd', async () => {
    const global = tmp();
    const rawCwd = tmp();
    const otherCwd = tmp();

    const store = new ThreadPersistenceStore({ primaryDir: global, cwd: rawCwd, log });
    await store.init();
    store.queueMetaWrite(MINE, metaCwd(MINE, join(rawCwd, MINE, 'scratch')));
    store.queueMetaWrite(OTHER, metaCwd(OTHER, join(otherCwd, OTHER, 'scratch')));
    await store.whenIdle(MINE);
    await store.whenIdle(OTHER);

    const ids = (await store.scan()).map((m) => m.info.threadId);
    expect(ids).toEqual([MINE]);
  });

  test('scan drops the threads a brain nested inside the cwd saved', async () => {
    const global = tmp();
    const cwd = realpathSync(tmp());
    const nested = join(cwd, 'sub');
    mkdirSync(nested);

    const inner = new ThreadPersistenceStore({ primaryDir: global, cwd: nested, log });
    await inner.init();
    inner.queueMetaWrite(OTHER, metaCwd(OTHER, nested));
    inner.queueMetaWrite(TD, metaCwd(TD, join(nested, TD, 'scratch')));
    await inner.whenIdle(OTHER);
    await inner.whenIdle(TD);

    const outer = new ThreadPersistenceStore({ primaryDir: global, cwd, log });
    await outer.init();
    outer.queueMetaWrite(MINE, metaCwd(MINE, cwd));
    await outer.whenIdle(MINE);

    const innerIds = (await inner.scan()).map((m) => m.info.threadId).sort();
    expect(innerIds).toEqual([OTHER, TD].sort());
    const outerIds = (await outer.scan()).map((m) => m.info.threadId);
    expect(outerIds).toEqual([MINE]);
  });

  test('scan keeps a thread saved in its own gone folder under a symlinked cwd', async () => {
    const global = tmp();
    const target = realpathSync(tmp());
    const cwd = join(realpathSync(tmp()), 'project');
    symlinkSync(target, cwd, 'dir');
    const scratch = join(cwd, MINE, 'scratch');

    const store = new ThreadPersistenceStore({ primaryDir: global, cwd, log });
    await store.init();
    store.queueMetaWrite(MINE, metaCwd(MINE, scratch));
    await store.whenIdle(MINE);

    expect(realpathSync(cwd)).toBe(target);
    expect(existsSync(scratch)).toBe(false);
    const ids = (await store.scan()).map((m) => m.info.threadId);
    expect(ids).toEqual([MINE]);
  });

  test('scan keeps a thread saved through a symlinked alias of the cwd', async () => {
    const global = tmp();
    const cwd = realpathSync(tmp());
    const alias = join(realpathSync(tmp()), 'alias');
    symlinkSync(cwd, alias, 'dir');

    const store = new ThreadPersistenceStore({ primaryDir: global, cwd, log });
    await store.init();
    store.queueMetaWrite(MINE, metaCwd(MINE, alias));
    await store.whenIdle(MINE);

    const ids = (await store.scan()).map((m) => m.info.threadId);
    expect(ids).toEqual([MINE]);
  });

  test('a legacy-homed thread stays in legacy for append and delete (never split)', async () => {
    const global = tmp();
    const legacy = tmp();
    const cwd = realpathSync(tmp());

    const seed = new ThreadPersistenceStore({ primaryDir: legacy, log });
    await seed.init();
    seed.queueMetaWrite(TL, metaCwd(TL, cwd));
    seed.appendEvents(TL, [ev(0), ev(1)]);
    await seed.whenIdle(TL);

    const store = new ThreadPersistenceStore({
      primaryDir: global,
      legacyDir: legacy,
      cwd,
      log,
    });
    await store.init();
    expect((await store.scan()).map((m) => m.info.threadId)).toContain(TL);

    store.appendEvents(TL, [ev(2)]);
    await store.whenIdle(TL);
    expect(store.eventsPath(TL)).toContain(legacy);
    expect(existsSync(join(global, 'threads', `${TL}.ndjson`))).toBe(false);
    expect((await store.resolveEventLog(TL)).count).toBe(3);

    await store.delete(TL);
    expect(existsSync(join(legacy, 'threads', `${TL}.ndjson`))).toBe(false);
    expect((await store.resolveEventLog(TL)).count).toBe(0);
  });

  test("a delete retried after its files could not be removed still removes them from the thread's own folder", async () => {
    const global = tmp();
    const legacy = tmp();
    const cwd = realpathSync(tmp());
    const seed = new ThreadPersistenceStore({ primaryDir: legacy, log });
    await seed.init();
    seed.appendEvents(TL, [ev(0)]);
    seed.queueMetaWrite(TL, metaCwd(TL, cwd));
    await seed.whenIdle(TL);
    const store = new ThreadPersistenceStore({ primaryDir: global, legacyDir: legacy, cwd, log });
    await store.init();
    expect((await store.scan()).map((m) => m.info.threadId)).toContain(TL);
    const legacyEvents = join(legacy, 'threads', `${TL}.ndjson`);
    rmSync(legacyEvents);
    mkdirSync(legacyEvents);
    writeFileSync(join(legacyEvents, 'blocker'), '');

    expect(await store.delete(TL)).toBe('delete-failed');
    rmSync(legacyEvents, { recursive: true });
    writeFileSync(legacyEvents, '{}\n');

    expect(await store.delete(TL)).toBe('deleted');
    expect(existsSync(legacyEvents)).toBe(false);
    expect(existsSync(join(legacy, 'threads', `${TL}.meta.json`))).toBe(false);
  });

  test('new threads write to the global primary dir', async () => {
    const global = tmp();
    const legacy = tmp();
    const cwd = realpathSync(tmp());
    const store = new ThreadPersistenceStore({ primaryDir: global, legacyDir: legacy, cwd, log });
    await store.init();
    store.queueMetaWrite(TN, metaCwd(TN, cwd));
    store.appendEvents(TN, [ev(0)]);
    await store.whenIdle(TN);
    expect(store.eventsPath(TN)).toContain(global);
    expect(existsSync(join(global, 'threads', `${TN}.ndjson`))).toBe(true);
  });

  test('an unwritable primary dir degrades to legacy without failing init', async () => {
    const fileAsDir = join(tmp(), 'not-a-dir');
    writeFileSync(fileAsDir, 'x');
    const legacy = tmp();
    const store = new ThreadPersistenceStore({
      primaryDir: fileAsDir,
      legacyDir: legacy,
      cwd: null,
      log,
    });
    await store.init();
    store.queueMetaWrite(TD, metaCwd(TD, '/x'));
    store.appendEvents(TD, [ev(0)]);
    await store.whenIdle(TD);
    expect(store.eventsPath(TD)).toContain(legacy);
    expect(existsSync(join(legacy, 'threads', `${TD}.ndjson`))).toBe(true);
  });

  test('acpThreadStoreRoots lists the global store before the brain store and leaves out an unknown one', () => {
    const global = tmp();
    const local = tmp();

    expect(acpThreadStoreRoots(global, local)).toEqual([global, local]);
    expect(acpThreadStoreRoots(null, local)).toEqual([local]);
    expect(acpThreadStoreRoots(global, null)).toEqual([global]);
  });

  test('acpThreadsDir names the directory each base dir keeps its transcripts and metadata in', async () => {
    const global = tmp();
    const legacy = tmp();
    const cwd = realpathSync(tmp());
    const seed = new ThreadPersistenceStore({ primaryDir: legacy, log });
    await seed.init();
    seed.queueMetaWrite(TL, metaCwd(TL, cwd));
    await seed.whenIdle(TL);

    const store = new ThreadPersistenceStore({ primaryDir: global, legacyDir: legacy, cwd, log });
    await store.init();
    await store.scan();
    store.queueMetaWrite(TN, metaCwd(TN, cwd));
    store.appendEvents(TN, [ev(0)]);
    await store.whenIdle(TN);

    expect(dirname(store.eventsPath(TN))).toBe(acpThreadsDir(global));
    expect(dirname(store.metaPath(TN))).toBe(acpThreadsDir(global));
    expect(dirname(store.eventsPath(TL))).toBe(acpThreadsDir(legacy));
    expect(dirname(store.metaPath(TL))).toBe(acpThreadsDir(legacy));
  });
});

test('stored session directories preserve their order while malformed historical metadata is refused', async () => {
  const store = await makeStore();
  const first = join(realpathSync(tmp()), 'first');
  const second = join(realpathSync(tmp()), 'second');
  const saved = { ...meta(T1), additionalDirectories: [second, first] };
  writeFileSync(store.metaPath(T1), JSON.stringify(saved));
  expect(await store.scan()).toEqual([saved]);
  for (const additionalDirectories of ['not-an-array', [7], ['relative/path'], [first, null]]) {
    writeFileSync(store.metaPath(T1), JSON.stringify({ ...meta(T1), additionalDirectories }));
    expect(await store.scan()).toEqual([]);
  }
  writeFileSync(store.metaPath(T1), JSON.stringify(meta(T1)));
  expect(await store.scan()).toEqual([meta(T1)]);
});
