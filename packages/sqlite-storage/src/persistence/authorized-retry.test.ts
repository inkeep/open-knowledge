import { randomUUID } from 'node:crypto';
import {
  type AgentWriteAuthorization,
  CommittedWriteReplayError,
  MAX_DOCUMENT_STATE_BYTES,
  parseDocId,
  setRuntimeLoggerFactory,
} from '@inkeep/openknowledge-server/storage-runtime';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { agentAppendFailure } from '../../../server/src/brain-responses.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { FenceTokenChangedError } from '../lease/lease.ts';
import { type MutationOutcome, StaleLineageAppendError, UpdateAppender } from './append.ts';
import { captureAgentWrite, captureUndoWrite, createSocketCaptureHook } from './capture.ts';
import { SOCKET_EDITOR_CONTEXT } from './socket-context.test-helper.ts';

async function fixture() {
  const db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  const brain = randomUUID();
  const id = parseDocId(randomUUID());
  const epoch = randomUUID();
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      id,
      brain,
      'notes.md',
      epoch,
    ]);
  });
  const doc = new Y.Doc();
  const origin = {};
  const text = doc.getText('source');
  text.insert(0, 'initial');
  doc.transact(() => text.insert(text.length, ' edited'), origin);
  const before = Y.encodeStateAsUpdate(doc);
  const attribution = {
    actor: 'editor',
    session: 'session',
    workspace: brain,
    doc: id,
    summary: undefined,
  };
  return {
    db,
    doc,
    epoch,
    id,
    before,
    attribution,
    close() {
      doc.destroy();
      db.close();
    },
  };
}

test('staged append retries storage but does not retain a stage after authority expires', async () => {
  const f = await fixture();
  const original = f.db.transaction.bind(f.db);
  let admitted = true;
  const fault = vi.spyOn(f.db, 'transaction').mockImplementation((fn, options) =>
    original((tx) => {
      fn(tx);
      admitted = false;
      throw new Error('injected commit failure');
    }, options),
  );
  const refused = vi.fn();
  const retried = vi.fn();
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { sleep: async () => {}, onRefusal: refused, onRetryAttempt: retried },
  });
  try {
    await expect(
      appender.appendAuthorized(
        { epoch: f.epoch, bytes: f.before, metadata: { ...f.attribution, timestamp: Date.now() } },
        {
          assertCurrent() {
            if (!admitted) throw new Error('authority expired');
          },
        },
      ),
    ).rejects.toThrow('authority expired');
    fault.mockRestore();
    expect(retried).toHaveBeenCalledTimes(1);
    expect(refused).not.toHaveBeenCalled();
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
  } finally {
    fault.mockRestore();
    appender.destroy();
    f.close();
  }
});

test('an exhausted staged append leaves the segment accepting writes without retaining discarded bytes', async () => {
  const f = await fixture();
  const original = f.db.transaction.bind(f.db);
  const fault = vi.spyOn(f.db, 'transaction').mockImplementation((fn, options) =>
    original((tx) => {
      fn(tx);
      throw new Error('injected commit failure');
    }, options),
  );
  const refused = vi.fn();
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { hotAttempts: 2, sleep: async () => {}, onRefusal: refused },
  });
  try {
    await expect(
      appender.appendAuthorized(
        { epoch: f.epoch, bytes: f.before, metadata: { ...f.attribution, timestamp: Date.now() } },
        {
          assertCurrent() {},
        },
      ),
    ).rejects.toThrow('injected commit failure');
    fault.mockRestore();
    expect(refused).not.toHaveBeenCalled();
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    await appender.drain(50);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  } finally {
    fault.mockRestore();
    appender.destroy();
    f.close();
  }
});

test('authority expiring after staging leaves the live document, updates and search queue unchanged', async () => {
  const f = await fixture();
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  let admitted = true;
  const before = Y.encodeStateAsUpdate(f.doc);
  try {
    await expect(
      captureAgentWrite(
        {
          appender,
          doc: f.doc,
          origin: {},
          epoch: f.epoch,
          attribution: f.attribution,
          createStage: () => new Y.Doc(),
          authority: {
            assertCurrent() {
              if (!admitted) throw new Error('authority expired');
            },
          },
        },
        (draft) => {
          draft.getText('source').insert(0, 'denied ');
          admitted = false;
        },
      ),
    ).rejects.toThrow('authority expired');
    expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
    expect((await f.db.query('SELECT * FROM search_jobs')).rows).toEqual([]);
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
  } finally {
    appender.destroy();
    f.close();
  }
});

test('authorized concurrent writes serialize one staged actor and persist before live replay', async () => {
  const f = await fixture();
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  const origin = {};
  const actors = new Set<number>();
  const write = (suffix: string) =>
    captureAgentWrite(
      {
        appender,
        doc: f.doc,
        origin,
        epoch: f.epoch,
        attribution: f.attribution,
        createStage: () => new Y.Doc(),
        authority: { assertCurrent() {} },
      },
      (draft) => {
        actors.add(draft.clientID);
        const text = draft.getText('source');
        text.insert(text.length, suffix);
      },
    );
  try {
    await Promise.all([write(' one'), write(' two')]);
    expect(f.doc.getText('source').toString()).toBe('initial edited one two');
    expect(actors.size).toBe(1);
    expect(actors.has(f.doc.clientID)).toBe(false);
    const rows = (
      await f.db.query<{ bytes0: Uint8Array }>('SELECT bytes0 FROM doc_updates ORDER BY seq')
    ).rows;
    expect(rows).toHaveLength(2);
    const replay = new Y.Doc();
    try {
      Y.applyUpdate(replay, f.before);
      for (const row of rows) Y.applyUpdate(replay, row.bytes0);
      expect(replay.getText('source').toString()).toBe(f.doc.getText('source').toString());
    } finally {
      replay.destroy();
    }
    expect((await f.db.query('SELECT * FROM search_jobs')).rows).toHaveLength(1);
  } finally {
    appender.destroy();
    f.close();
  }
});

test('unbound writes preserve the existing live mutation and append path', async () => {
  const f = await fixture();
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  try {
    await captureAgentWrite(
      { appender, doc: f.doc, origin: {}, epoch: f.epoch, attribution: f.attribution },
      (document) => {
        expect(document).toBe(f.doc);
        document.getText('source').insert(0, 'local ');
      },
    );
    expect(f.doc.getText('source').toString()).toBe('local initial edited');
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toHaveLength(1);
  } finally {
    appender.destroy();
    f.close();
  }
});

test.each(['SQLITE_FULL', 'SQLITE_CONSTRAINT_CHECK'])(
  'discarded %s stages do not prevent subsequent writes',
  async (code) => {
    const f = await fixture();
    const fault = vi
      .spyOn(f.db, 'transaction')
      .mockRejectedValue(Object.assign(new Error('injected database refusal'), { code }));
    const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
    const input = {
      epoch: f.epoch,
      bytes: f.before,
      metadata: { ...f.attribution, timestamp: Date.now() },
    };
    try {
      await expect(appender.appendAuthorized(input, { assertCurrent() {} })).rejects.toThrow(
        'injected database refusal',
      );
      fault.mockRestore();
      expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
      expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
      await appender.appendAuthorized(input, { assertCurrent() {} });
      expect((await f.db.query('SELECT * FROM doc_updates')).rows).toHaveLength(1);
    } finally {
      fault.mockRestore();
      appender.destroy();
      f.close();
    }
  },
);

test.each([
  ['fence', new FenceTokenChangedError('slot', 1, 2), /lease moved to another holder/],
  ['unusable', new Error('database connection is not open'), /no retry can reach a dead handle/],
] as const)(
  'authorized %s failure logs its recovery requirement once without retaining a stage',
  async (cause, failure, message) => {
    const f = await fixture();
    const error = vi.fn();
    const runtimeLoggers = setRuntimeLoggerFactory(() => ({
      error,
      warn() {},
      info() {},
      debug() {},
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(runtimeLoggers);
    });
    const fault = vi.spyOn(f.db, 'transaction').mockRejectedValue(failure);
    const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
    try {
      const input = {
        epoch: f.epoch,
        bytes: f.before,
        metadata: { ...f.attribution, timestamp: Date.now() },
      };
      await expect(appender.appendAuthorized(input, { assertCurrent() {} })).rejects.toBe(failure);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toMatchObject({ cause, doc: f.id, epoch: f.epoch });
      expect(error.mock.calls[0][1]).toMatch(message);
      expect(error.mock.calls[0][1]).toMatch(/persists until.*restart/);
      expect(error.mock.calls[0][1]).toContain('; no staged bytes were applied or retained');
      fault.mockRestore();
      expect(appender.isRefusing(f.id, f.epoch)).toBe(true);
      await expect(appender.appendAuthorized(input, { assertCurrent() {} })).rejects.toThrow(
        'not accepting writes',
      );
      expect(error).toHaveBeenCalledTimes(1);
      expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
    } finally {
      fault.mockRestore();
      appender.destroy();
      f.close();
    }
  },
);

test('a mutation refused at the transaction boundary never runs and writes no row', async () => {
  const f = await fixture();
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  const mutate = vi.fn((): MutationOutcome => ({ kind: 'applied', bytes: f.before }));
  try {
    await expect(
      appender.appendAuthorizedMutation(
        { epoch: f.epoch, metadata: { ...f.attribution, timestamp: Date.now() } },
        {
          assertCurrent() {
            throw new Error('authority expired');
          },
        },
        mutate,
      ),
    ).rejects.toThrow('authority expired');
    expect(mutate).not.toHaveBeenCalled();
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
    expect((await f.db.query('SELECT * FROM search_jobs')).rows).toEqual([]);
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
  } finally {
    appender.destroy();
    f.close();
  }
});

test('an admitted mutation commits its bytes in one row', async () => {
  const f = await fixture();
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  try {
    expect(
      await appender.appendAuthorizedMutation(
        { epoch: f.epoch, metadata: { ...f.attribution, timestamp: Date.now() } },
        { assertCurrent() {} },
        () => ({ kind: 'applied', bytes: f.before }),
      ),
    ).toEqual({
      append: { rows: 1, bytes: expect.any(Number), firstSeq: 1, lastSeq: 1 },
      failure: undefined,
    });
    expect(
      await appender.appendAuthorizedMutation(
        { epoch: f.epoch, metadata: { ...f.attribution, timestamp: Date.now() } },
        { assertCurrent() {} },
        () => ({ kind: 'applied', bytes: undefined }),
      ),
    ).toEqual({ append: { rows: 0, bytes: 0, firstSeq: null, lastSeq: null }, failure: undefined });
    expect((await f.db.query('SELECT seq FROM doc_updates')).rows).toEqual([{ seq: 1 }]);
  } finally {
    appender.destroy();
    f.close();
  }
});

test('a storage failure after the mutation ran retries its applied bytes without running it again', async () => {
  const f = await fixture();
  const original = f.db.transaction.bind(f.db);
  let failures = 1;
  const fault = vi.spyOn(f.db, 'transaction').mockImplementation((fn, options) =>
    original((tx) => {
      const result = fn(tx);
      if (failures-- > 0) throw new Error('injected commit failure');
      return result;
    }, options),
  );
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { sleep: async () => {} },
  });
  const mutate = vi.fn((): MutationOutcome => ({ kind: 'applied', bytes: f.before }));
  try {
    expect(
      await appender.appendAuthorizedMutation(
        { epoch: f.epoch, metadata: { ...f.attribution, timestamp: Date.now() } },
        { assertCurrent() {} },
        mutate,
      ),
    ).toEqual({
      append: { rows: 1, bytes: expect.any(Number), firstSeq: 1, lastSeq: 1 },
      failure: undefined,
    });
    expect(mutate).toHaveBeenCalledTimes(1);
    const rows = (await f.db.query<{ bytes0: Uint8Array }>('SELECT bytes0 FROM doc_updates')).rows;
    expect(rows.map((row) => Buffer.from(row.bytes0))).toEqual([Buffer.from(f.before)]);
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
  } finally {
    fault.mockRestore();
    appender.destroy();
    f.close();
  }
});

test('an exhausted append after the mutation ran parks the segment and lands the retained bytes in order', async () => {
  const f = await fixture();
  const original = f.db.transaction.bind(f.db);
  let failing = true;
  const fault = vi.spyOn(f.db, 'transaction').mockImplementation((fn, options) =>
    original((tx) => {
      const result = fn(tx);
      if (failing) throw new Error('injected commit failure');
      return result;
    }, options),
  );
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { hotAttempts: 2, sleep: async () => {}, parkSleep: async () => {} },
  });
  const mutate = vi.fn((): MutationOutcome => ({ kind: 'applied', bytes: f.before }));
  const authority = { assertCurrent: vi.fn() };
  try {
    await expect(
      appender.appendAuthorizedMutation(
        { epoch: f.epoch, metadata: { ...f.attribution, timestamp: Date.now() } },
        authority,
        mutate,
      ),
    ).rejects.toThrow('injected commit failure');
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(authority.assertCurrent).toHaveBeenCalledTimes(1);
    expect(appender.isRefusing(f.id, f.epoch)).toBe(true);
    await expect(
      appender.appendAuthorized(
        { epoch: f.epoch, bytes: f.before, metadata: { ...f.attribution, timestamp: Date.now() } },
        { assertCurrent() {} },
      ),
    ).rejects.toThrow('not accepting writes');
    failing = false;
    await appender.drain(1_000);
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    const rows = (await f.db.query<{ bytes0: Uint8Array }>('SELECT bytes0 FROM doc_updates')).rows;
    expect(rows.map((row) => Buffer.from(row.bytes0))).toEqual([Buffer.from(f.before)]);
    expect(mutate).toHaveBeenCalledTimes(1);
  } finally {
    fault.mockRestore();
    appender.destroy();
    f.close();
  }
});

test('a retained head whose document was deleted while parked is dropped with a warning when the appender stops', async () => {
  const f = await fixture();
  const warn = vi.fn();
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error() {},
    warn,
    info() {},
    debug() {},
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  const original = f.db.transaction.bind(f.db);
  let failing = true;
  const fault = vi.spyOn(f.db, 'transaction').mockImplementation((fn, options) =>
    original((tx) => {
      const result = fn(tx);
      if (failing) throw new Error('injected commit failure');
      return result;
    }, options),
  );
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { hotAttempts: 2, sleep: async () => {}, parkCadenceMs: 3_600_000 },
  });
  const dropped = expect.stringContaining('lineage was deleted or replaced');
  try {
    await expect(
      appender.appendAuthorizedMutation(
        { epoch: f.epoch, metadata: { ...f.attribution, timestamp: Date.now() } },
        { assertCurrent() {} },
        (): MutationOutcome => ({ kind: 'applied', bytes: f.before }),
      ),
    ).rejects.toThrow('injected commit failure');
    expect(appender.isRefusing(f.id, f.epoch)).toBe(true);
    failing = false;
    await f.db.query('UPDATE docs SET deleted_at = 1 WHERE doc_id = ?', [f.id]);
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), dropped);
    await appender.drain(1_000);
    expect(warn).toHaveBeenCalledWith({ doc: f.id, epoch: f.epoch, retainedBatches: 1 }, dropped);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  } finally {
    fault.mockRestore();
    appender.destroy();
    f.close();
  }
});

test('a storage failure before the mutation ran retries the whole check and leaves nothing retained', async () => {
  const f = await fixture();
  const original = f.db.transaction.bind(f.db);
  const fault = vi
    .spyOn(f.db, 'transaction')
    .mockImplementation(() => Promise.reject(new Error('injected begin failure')));
  const retried = vi.fn();
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { hotAttempts: 2, sleep: async () => {}, onRetryAttempt: retried },
  });
  const mutate = vi.fn((): MutationOutcome => ({ kind: 'applied', bytes: f.before }));
  try {
    await expect(
      appender.appendAuthorizedMutation(
        { epoch: f.epoch, metadata: { ...f.attribution, timestamp: Date.now() } },
        { assertCurrent() {} },
        mutate,
      ),
    ).rejects.toThrow('injected begin failure');
    expect(fault).toHaveBeenCalledTimes(2);
    expect(retried).toHaveBeenCalledTimes(2);
    expect(mutate).not.toHaveBeenCalled();
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    fault.mockImplementation(original);
    expect(
      await appender.appendAuthorizedMutation(
        { epoch: f.epoch, metadata: { ...f.attribution, timestamp: Date.now() } },
        { assertCurrent() {} },
        mutate,
      ),
    ).toEqual({
      append: { rows: 1, bytes: expect.any(Number), firstSeq: 1, lastSeq: 1 },
      failure: undefined,
    });
  } finally {
    fault.mockRestore();
    appender.destroy();
    f.close();
  }
});

test.each([
  ['an authorized', { assertCurrent() {} }],
  ['an unbound', undefined],
])(
  '%s undo that throws before changing the document returns its error once without a storage retry',
  async (_arm, authority) => {
    const f = await fixture();
    const retried = vi.fn();
    const refused = vi.fn();
    const appender = new UpdateAppender({
      db: f.db,
      fence: { assertFenceTokenSync() {} },
      retry: { sleep: async () => {}, onRetryAttempt: retried, onRefusal: refused },
    });
    const conflict = new Error('document is in conflict');
    const runUndo = vi.fn((): boolean => {
      throw conflict;
    });
    try {
      expect(
        await captureUndoWrite(
          { authority, appender, doc: f.doc, epoch: f.epoch, attribution: f.attribution },
          runUndo,
        ),
      ).toEqual({
        undone: false,
        append: null,
        failure: expect.objectContaining({ error: conflict }),
      });
      expect(runUndo).toHaveBeenCalledTimes(1);
      expect(retried).not.toHaveBeenCalled();
      expect(refused).not.toHaveBeenCalled();
      expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
      expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
    } finally {
      appender.destroy();
      f.close();
    }
  },
);

test.each([
  ['an authorized', { assertCurrent() {} }],
  ['an unbound', undefined],
])(
  '%s undo that throws after changing the document records the applied change and returns its error',
  async (_arm, authority) => {
    const f = await fixture();
    const retried = vi.fn();
    const appender = new UpdateAppender({
      db: f.db,
      fence: { assertFenceTokenSync() {} },
      retry: { sleep: async () => {}, onRetryAttempt: retried },
    });
    const failure = new Error('fragment derivation failed');
    const runUndo = vi.fn((): boolean => {
      f.doc.transact(() => {
        const text = f.doc.getText('source');
        text.insert(text.length, '!');
        throw failure;
      });
      return true;
    });
    try {
      const captured = await captureUndoWrite(
        { authority, appender, doc: f.doc, epoch: f.epoch, attribution: f.attribution },
        runUndo,
      );
      expect(captured.failure?.error).toBe(failure);
      expect(captured.append).toEqual({
        rows: 1,
        bytes: expect.any(Number),
        firstSeq: 1,
        lastSeq: 1,
      });
      expect(runUndo).toHaveBeenCalledTimes(1);
      expect(retried).not.toHaveBeenCalled();
      expect(f.doc.getText('source').toString()).toBe('initial edited!');
      const rows = (await f.db.query<{ bytes0: Uint8Array }>('SELECT bytes0 FROM doc_updates'))
        .rows;
      expect(rows).toHaveLength(1);
      const replica = new Y.Doc();
      Y.applyUpdate(replica, f.before);
      Y.applyUpdate(replica, rows[0]?.bytes0 ?? new Uint8Array());
      expect(replica.getText('source').toString()).toBe('initial edited!');
      replica.destroy();
      expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    } finally {
      appender.destroy();
      f.close();
    }
  },
);

test('a mutation that throws runs once, writes no row and surfaces its own error', async () => {
  const f = await fixture();
  const retried = vi.fn();
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { sleep: async () => {}, onRetryAttempt: retried },
  });
  const thrown = new Error('mutation threw');
  const mutate = vi.fn((): MutationOutcome => {
    throw thrown;
  });
  try {
    await expect(
      appender.appendAuthorizedMutation(
        { epoch: f.epoch, metadata: { ...f.attribution, timestamp: Date.now() } },
        { assertCurrent() {} },
        mutate,
      ),
    ).rejects.toBe(thrown);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(retried).not.toHaveBeenCalled();
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  } finally {
    appender.destroy();
    f.close();
  }
});

test.each([
  ['an authorized', { assertCurrent() {} }],
  ['an unbound', undefined],
])(
  '%s undo whose changed bytes cannot be persisted logs its own error before the storage error surfaces',
  async (_arm, authority) => {
    const f = await fixture();
    const error = vi.fn();
    const runtimeLoggers = setRuntimeLoggerFactory(() => ({
      error,
      warn() {},
      info() {},
      debug() {},
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(runtimeLoggers);
    });
    const storage = Object.assign(new Error('injected database refusal'), {
      code: 'SQLITE_CONSTRAINT_CHECK',
    });
    const original = f.db.transaction.bind(f.db);
    const fault = vi.spyOn(f.db, 'transaction').mockImplementation((fn, options) =>
      original((tx) => {
        fn(tx);
        throw storage;
      }, options),
    );
    const appender = new UpdateAppender({
      db: f.db,
      fence: { assertFenceTokenSync() {} },
      retry: { sleep: async () => {} },
    });
    const failure = new Error('fragment derivation failed');
    try {
      await expect(
        captureUndoWrite(
          { authority, appender, doc: f.doc, epoch: f.epoch, attribution: f.attribution },
          () => {
            f.doc.transact(() => {
              const text = f.doc.getText('source');
              text.insert(text.length, '!');
              throw failure;
            });
            return true;
          },
        ),
      ).rejects.toBe(storage);
      const logged = error.mock.calls.find(
        ([, message]) => typeof message === 'string' && message.startsWith('agent undo failed'),
      );
      expect(logged?.[1]).toBe(
        'agent undo failed after changing the document, and its changes could not be persisted',
      );
      expect(logged?.[0]).toMatchObject({
        err: { message: 'injected database refusal', code: 'SQLITE_CONSTRAINT_CHECK' },
        error: failure,
        doc: f.id,
      });
      expect(logged?.[0].err).not.toBe(storage);
    } finally {
      fault.mockRestore();
      appender.destroy();
      f.close();
    }
  },
);

test('an authorized undo that fails without changing the document does not claim lost changes when its commit fails', async () => {
  const f = await fixture();
  const error = vi.fn();
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error,
    warn() {},
    info() {},
    debug() {},
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  const storage = Object.assign(new Error('injected database refusal'), {
    code: 'SQLITE_CONSTRAINT_CHECK',
  });
  const original = f.db.transaction.bind(f.db);
  const fault = vi.spyOn(f.db, 'transaction').mockImplementation((fn, options) =>
    original((tx) => {
      fn(tx);
      throw storage;
    }, options),
  );
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { sleep: async () => {} },
  });
  const conflict = new Error('document is in conflict');
  try {
    await expect(
      captureUndoWrite(
        {
          authority: { assertCurrent() {} },
          appender,
          doc: f.doc,
          epoch: f.epoch,
          attribution: f.attribution,
        },
        () => {
          throw conflict;
        },
      ),
    ).rejects.toBe(storage);
    const logged = error.mock.calls.find(
      ([, message]) => typeof message === 'string' && message.startsWith('agent undo failed'),
    );
    expect(logged?.[1]).toBe(
      'agent undo failed without changing the document, and its append transaction also failed',
    );
    expect(logged?.[0]).toMatchObject({ error: conflict, doc: f.id });
    expect(f.doc.getText('source').toString()).toBe('initial edited');
  } finally {
    fault.mockRestore();
    appender.destroy();
    f.close();
  }
});

test('socket authority revoked after admission commits nothing, logs no closing error and leaves the segment writable', async () => {
  const f = await fixture();
  const error = vi.fn();
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error,
    warn() {},
    info() {},
    debug() {},
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  const hook = createSocketCaptureHook({
    appender,
    capacity: f.db.capacity,
    registry: { lookupForLoad: () => ({ id: f.id, epoch: f.epoch }) },
    brainId: f.attribution.workspace,
  });
  const server = new Y.Doc();
  const transactions = vi.spyOn(f.db, 'transaction');
  let current = true;
  const authority = {
    assertCurrent() {
      if (!current) throw new Error('revoked inside the commit');
    },
  };
  const frame = {
    type: 2,
    payload: f.before,
    documentName: 'notes.md',
    context: SOCKET_EDITOR_CONTEXT,
    document: server,
    authority,
  };
  try {
    current = false;
    await expect(hook(frame)).rejects.toThrow('revoked inside the commit');
    expect(transactions).toHaveBeenCalledTimes(1);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
    expect((await f.db.query('SELECT * FROM search_jobs')).rows).toEqual([]);
    expect(server.getText('source').toString()).toBe('');
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    expect(error).not.toHaveBeenCalled();
    current = true;
    await hook(frame);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toHaveLength(1);
  } finally {
    transactions.mockRestore();
    server.destroy();
    appender.destroy();
    f.close();
  }
});

test('an authorized socket frame that loses the fence fails once without parking the segment', async () => {
  const f = await fixture();
  const error = vi.fn();
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error,
    warn() {},
    info() {},
    debug() {},
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  const hook = createSocketCaptureHook({
    appender,
    capacity: f.db.capacity,
    registry: { lookupForLoad: () => ({ id: f.id, epoch: f.epoch }) },
    brainId: f.attribution.workspace,
  });
  const server = new Y.Doc();
  const failure = new FenceTokenChangedError('slot', 1, 2);
  const fault = vi.spyOn(f.db, 'transaction').mockRejectedValueOnce(failure);
  const frame = {
    type: 2,
    payload: f.before,
    documentName: 'notes.md',
    context: SOCKET_EDITOR_CONTEXT,
    document: server,
    authority: { assertCurrent() {} },
  };
  try {
    await expect(hook(frame)).rejects.toBe(failure);
    expect(fault).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure, documentName: 'notes.md' }),
      'cloud socket append failed; closing connection',
    );
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    await hook(frame);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toHaveLength(1);
  } finally {
    fault.mockRestore();
    server.destroy();
    appender.destroy();
    f.close();
  }
});

test.each([
  { authorized: false, source: 'x'.repeat(129), sourceBytes: 129 },
  { authorized: true, source: 'x'.repeat(129), sourceBytes: 129 },
  { authorized: false, source: 'é'.repeat(65), sourceBytes: 130 },
  { authorized: true, source: 'é'.repeat(65), sourceBytes: 130 },
])(
  'a refused oversized agent write leaves stored and resident text intact (authority=$authorized, bytes=$sourceBytes)',
  async ({ authorized, source }) => {
    const f = await fixture();
    const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
    try {
      const initial = f.doc.getText('source').toString();
      const authorization: AgentWriteAuthorization = authorized
        ? { authority: { assertCurrent() {} }, createStage: () => new Y.Doc() }
        : {};
      await expect(
        captureAgentWrite(
          {
            appender,
            doc: f.doc,
            origin: {},
            epoch: f.epoch,
            attribution: f.attribution,
            maxDocBytes: 128,
            ...authorization,
          },
          (draft) => draft.getText('source').insert(0, source),
        ),
      ).rejects.toMatchObject({
        name: 'DocumentSizeLimitError',
      });
      expect(f.doc.getText('source').toString()).toBe(initial);
      expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
    } finally {
      appender.destroy();
      f.close();
    }
  },
);

test('encoded state is bounded separately from source text in an agent write', async () => {
  const f = await fixture();
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  try {
    f.doc.getMap('metadata').set('payload', 'x'.repeat(MAX_DOCUMENT_STATE_BYTES));
    const initial = f.doc.getText('source').toString();
    await expect(
      captureAgentWrite(
        {
          appender,
          doc: f.doc,
          origin: {},
          epoch: f.epoch,
          attribution: f.attribution,
          maxDocBytes: 32,
        },
        (draft) => draft.getText('source').insert(0, 'a'),
      ),
    ).rejects.toThrow('encoded document state');
    expect(f.doc.getText('source').toString()).toBe(initial);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  } finally {
    appender.destroy();
    f.close();
  }
});

test('a failed bounded unbound write cannot be persisted by a later drain', async () => {
  const f = await fixture();
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  const failure = new Error('injected storage failure');
  const fault = vi.spyOn(f.db, 'transaction').mockImplementation(() => {
    throw failure;
  });
  try {
    const initial = f.doc.getText('source').toString();
    await expect(
      captureAgentWrite(
        {
          appender,
          doc: f.doc,
          origin: {},
          epoch: f.epoch,
          attribution: f.attribution,
          maxDocBytes: 128,
        },
        (draft) => draft.getText('source').insert(0, 'a'),
      ),
    ).rejects.toBe(failure);
    fault.mockRestore();
    await appender.drain(50);
    expect(f.doc.getText('source').toString()).toBe(initial);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  } finally {
    fault.mockRestore();
    appender.destroy();
    f.close();
  }
});

test('a replay observer failure still commits bookkeeping before a queued writer runs', async () => {
  const f = await fixture();
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  const failure = new Error('injected replay observer failure');
  const origin = {};
  let committed = false;
  const observer = (transaction: Y.Transaction) => {
    if (transaction.origin === origin) throw failure;
  };
  f.doc.on('afterTransaction', observer);
  const capture = {
    appender,
    doc: f.doc,
    origin,
    epoch: f.epoch,
    attribution: f.attribution,
    maxDocBytes: 128,
  };
  try {
    const first = captureAgentWrite(
      {
        ...capture,
        onCommitted: () => {
          committed = true;
        },
      },
      (draft) => {
        draft.getText('source').insert(0, 'first ');
      },
    );
    const second = captureAgentWrite({ ...capture, origin: {} }, (draft) => {
      expect(committed).toBe(true);
      draft.getText('source').insert(0, 'second ');
    });
    const results = await Promise.allSettled([first, second]);
    expect(results[0]).toMatchObject({
      status: 'rejected',
      reason: { name: 'CommittedWriteReplayError', cause: failure },
    });
    expect(results[1].status).toBe('fulfilled');
    expect(f.doc.getText('source').toString()).toBe('second first initial edited');
    const rows = (
      await f.db.query<{ bytes0: Uint8Array }>('SELECT bytes0 FROM doc_updates ORDER BY seq')
    ).rows;
    expect(rows).toHaveLength(2);
    const persisted = new Y.Doc();
    try {
      Y.applyUpdate(persisted, f.before);
      for (const row of rows) Y.applyUpdate(persisted, row.bytes0);
      expect(persisted.getText('source').toString()).toBe('second first initial edited');
    } finally {
      persisted.destroy();
    }
  } finally {
    f.doc.off('afterTransaction', observer);
    appender.destroy();
    f.close();
  }
});

test.each([undefined, 128])(
  'committed bookkeeping failures are reported as saved and release queued writers (limit=%s)',
  async (maxDocBytes) => {
    const f = await fixture();
    const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
    const failure = new Error('injected bookkeeping failure');
    const capture = {
      appender,
      doc: f.doc,
      origin: {},
      epoch: f.epoch,
      attribution: f.attribution,
      maxDocBytes,
    };
    try {
      const first = captureAgentWrite(
        {
          ...capture,
          onCommitted: () => {
            throw failure;
          },
        },
        (draft) => {
          draft.getText('source').insert(0, 'first ');
        },
      );
      const second = captureAgentWrite(capture, (draft) => {
        draft.getText('source').insert(0, 'second ');
      });
      const results = await Promise.allSettled([first, second]);
      expect(results[0]).toMatchObject({
        status: 'rejected',
        reason: { name: 'CommittedWriteBookkeepingError', cause: failure },
      });
      if (results[0].status === 'rejected') {
        expect(agentAppendFailure(results[0].reason, true)).toMatchObject({
          options: { extensions: { committed: true } },
        });
        expect(results[0].reason.cause).toBe(failure);
        expect(results[0].reason).not.toBeInstanceOf(CommittedWriteReplayError);
      }
      expect(results[1].status).toBe('fulfilled');
      expect(f.doc.getText('source').toString()).toBe('second first initial edited');
      expect((await f.db.query('SELECT * FROM doc_updates')).rows).toHaveLength(2);
    } finally {
      appender.destroy();
      f.close();
    }
  },
);

test('replay and bookkeeping failures preserve both causes and report the durable commit', async () => {
  const f = await fixture();
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  const replayCause = new Error('replay observer failed');
  const callbackCause = new Error('bookkeeping failed');
  const observer = () => {
    throw replayCause;
  };
  f.doc.once('afterTransaction', observer);
  try {
    const result = await captureAgentWrite(
      {
        appender,
        doc: f.doc,
        origin: {},
        epoch: f.epoch,
        attribution: f.attribution,
        maxDocBytes: 128,
        onCommitted: () => {
          throw callbackCause;
        },
      },
      (draft) => draft.getText('source').insert(0, 'saved '),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(result).toBeInstanceOf(CommittedWriteReplayError);
    if (!(result instanceof CommittedWriteReplayError))
      throw new Error('expected committed replay failure');
    expect(result.cause).toBeInstanceOf(AggregateError);
    if (!(result.cause instanceof AggregateError)) throw new Error('expected both original causes');
    expect(result.cause.errors).toEqual([replayCause, callbackCause]);
    expect(agentAppendFailure(result, true)).toMatchObject({
      options: { extensions: { committed: true } },
    });
    expect(f.doc.getText('source').toString()).toBe('saved initial edited');
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toHaveLength(1);
  } finally {
    f.doc.off('afterTransaction', observer);
    appender.destroy();
    f.close();
  }
});

async function endLineage(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  await f.db.transaction((tx) => {
    tx.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), f.id]);
  });
}

test('an append to a lineage the store ended is refused without being retried or retained', async () => {
  const f = await fixture();
  await endLineage(f);
  const refused = vi.fn();
  const retried = vi.fn();
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { sleep: async () => {}, onRefusal: refused, onRetryAttempt: retried },
  });
  try {
    await expect(
      appender.append({
        epoch: f.epoch,
        bytes: f.before,
        metadata: { ...f.attribution, timestamp: Date.now() },
      }),
    ).rejects.toBeInstanceOf(StaleLineageAppendError);
    expect(retried).not.toHaveBeenCalled();
    expect(refused).not.toHaveBeenCalled();
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  } finally {
    appender.destroy();
    f.close();
  }
});

test('an authorized mutation on a lineage the store ended never runs its mutation', async () => {
  const f = await fixture();
  await endLineage(f);
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  const mutate = vi.fn((): MutationOutcome => ({ kind: 'applied', bytes: f.before }));
  try {
    await expect(
      appender.appendAuthorizedMutation(
        {
          epoch: f.epoch,
          metadata: { ...f.attribution, timestamp: Date.now() },
        },
        { assertCurrent() {} },
        mutate,
      ),
    ).rejects.toBeInstanceOf(StaleLineageAppendError);
    expect(mutate).not.toHaveBeenCalled();
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  } finally {
    appender.destroy();
    f.close();
  }
});

test('a mutation whose retry finds its lineage ended is refused without being retained', async () => {
  const f = await fixture();
  const original = f.db.transaction.bind(f.db);
  const fault = vi.spyOn(f.db, 'transaction').mockImplementationOnce((fn, options) =>
    original((tx) => {
      fn(tx);
      throw new Error('injected commit failure');
    }, options),
  );
  const refused = vi.fn();
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { sleep: () => endLineage(f), onRefusal: refused },
  });
  const mutate = vi.fn((): MutationOutcome => ({ kind: 'applied', bytes: f.before }));
  try {
    await expect(
      appender.appendAuthorizedMutation(
        {
          epoch: f.epoch,
          metadata: { ...f.attribution, timestamp: Date.now() },
        },
        { assertCurrent() {} },
        mutate,
      ),
    ).rejects.toBeInstanceOf(StaleLineageAppendError);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(refused).not.toHaveBeenCalled();
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  } finally {
    fault.mockRestore();
    appender.destroy();
    f.close();
  }
});

test('an append to a lineage absent from the store is refused as stale without being retried or retained', async () => {
  const f = await fixture();
  await f.db.transaction((tx) => {
    tx.query('DELETE FROM docs WHERE doc_id = ?', [f.id]);
  });
  const refused = vi.fn();
  const retried = vi.fn();
  const appender = new UpdateAppender({
    db: f.db,
    fence: { assertFenceTokenSync() {} },
    retry: { sleep: async () => {}, onRefusal: refused, onRetryAttempt: retried },
  });
  try {
    await expect(
      appender.append({
        epoch: f.epoch,
        bytes: f.before,
        metadata: { ...f.attribution, timestamp: Date.now() },
      }),
    ).rejects.toBeInstanceOf(StaleLineageAppendError);
    expect(retried).not.toHaveBeenCalled();
    expect(refused).not.toHaveBeenCalled();
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  } finally {
    appender.destroy();
    f.close();
  }
});

test('a fail-fast append to a lineage absent from the store is refused as stale without parking its segment', async () => {
  const f = await fixture();
  await f.db.transaction((tx) => {
    tx.query('DELETE FROM docs WHERE doc_id = ?', [f.id]);
  });
  const appender = new UpdateAppender({ db: f.db, fence: { assertFenceTokenSync() {} } });
  try {
    const appended = appender.append(
      { epoch: f.epoch, bytes: f.before, metadata: { ...f.attribution, timestamp: Date.now() } },
      'fail-fast',
    );
    await expect(appended).rejects.toBeInstanceOf(StaleLineageAppendError);
    expect(appender.isRefusing(f.id, f.epoch)).toBe(false);
    expect((await f.db.query('SELECT * FROM doc_updates')).rows).toEqual([]);
  } finally {
    appender.destroy();
    f.close();
  }
});
