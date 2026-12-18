import { randomUUID } from 'node:crypto';
import {
  type AgentWriteContext,
  CommittedWriteReplayError,
  getMetrics,
  MAX_DOCUMENT_STATE_BYTES,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { readLogHead } from '../doclog/log-state.ts';
import { UpdateAppender } from './append.ts';
import {
  type AgentWriteCapture,
  captureAgentWrite,
  captureUndoWrite,
  UnadmittedAgentWriteError,
} from './capture.ts';
import { readBinaryPayload } from './payloads.ts';
import { DocumentSizeLimitError, PageGrowthLimitError } from './size-limit.ts';
import { recordMeasuredState } from './state-size.ts';

const SEED = 'seed paragraph\n';
const LINE_GROWTH = 4096;

async function admittedHarness(limits: { maxDocBytes?: number; pageGrowthLimit?: number } = {}) {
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
  const appender = new UpdateAppender({ db, fence: { assertFenceTokenSync() {} } });
  const live = new Y.Doc();
  live.getText('source').insert(0, SEED);
  let stages = 0;
  let permitted = true;
  const capture: AgentWriteCapture = {
    appender,
    doc: live,
    origin: {},
    epoch,
    attribution: {
      actor: 'agent',
      session: 'session',
      workspace: brain,
      doc: id,
      summary: undefined,
    },
    createStage: () => {
      stages++;
      return new Y.Doc();
    },
    authority: {
      assertCurrent() {
        if (!permitted) throw new Error('edit permission revoked');
      },
    },
    maxDocBytes: limits.maxDocBytes ?? 1024 * 1024,
    ...(limits.pageGrowthLimit === undefined ? {} : { pageGrowthLimit: limits.pageGrowthLimit }),
    liveRoute: 'now',
  };
  const appendLine = (line: string) => (doc: Y.Doc, write?: AgentWriteContext) => {
    const text = doc.getText('source');
    write?.admit(text.toString() + line, LINE_GROWTH);
    text.insert(text.length, line);
  };
  const emitted: Uint8Array[] = [];
  live.on('update', (update: Uint8Array) => emitted.push(update));
  return {
    db,
    live,
    capture,
    appendLine,
    emitted,
    stages: () => stages,
    revoke: () => {
      permitted = false;
    },
    head: () => db.transaction((tx) => readLogHead(tx, id, epoch)),
    stored: (seq: number) =>
      db.transaction((tx) => readBinaryPayload(tx, 'update', { docId: id, epoch, seq })),
    dispose: () => {
      appender.destroy();
      live.destroy();
      db.close();
    },
  };
}

test('after one measured write, an admitted agent write edits the live page without a staged copy and stores the change once', async () => {
  const h = await admittedHarness();
  const ownClientId = h.live.clientID;
  try {
    await captureAgentWrite(h.capture, h.appendLine('first\n'));
    expect(h.stages()).toBe(1);
    const beforeSecond = Y.encodeStateAsUpdate(h.live);

    const result = await captureAgentWrite(h.capture, h.appendLine('second\n'));

    expect(h.stages()).toBe(1);
    expect(h.live.clientID).toBe(ownClientId);
    expect(result?.rows).toBe(1);
    expect(await h.head()).toBe(2);
    const replayed = new Y.Doc();
    Y.applyUpdate(replayed, beforeSecond);
    Y.applyUpdate(replayed, await h.stored(2));
    expect(replayed.getText('source').toString()).toBe(`${SEED}first\nsecond\n`);
    expect(h.live.getText('source').toString()).toBe(`${SEED}first\nsecond\n`);
  } finally {
    h.dispose();
  }
});

test.each(['write', 'undo'])(
  'an oversized session cannot change the live page on %s',
  async (action) => {
    const h = await admittedHarness();
    onTestFinished(h.dispose);
    await captureAgentWrite(h.capture, h.appendLine('first\n'));
    const capture = {
      ...h.capture,
      attribution: { ...h.capture.attribution, session: 'x'.repeat(70 * 1024) },
    };
    const change =
      action === 'write'
        ? captureAgentWrite(capture, h.appendLine('second\n'))
        : captureUndoWrite(capture, () => {
            h.live.getText('source').delete(SEED.length, 'first\n'.length);
            return true;
          });
    await expect(change).rejects.toThrow(/session/i);
    expect(h.live.getText('source').toString()).toBe(`${SEED}first\n`);
    expect(await h.head()).toBe(1);
  },
);

test('an admitted write over the page size cap is refused before it touches the live page', async () => {
  const h = await admittedHarness({ maxDocBytes: 64 });
  const ownClientId = h.live.clientID;
  try {
    await captureAgentWrite(h.capture, h.appendLine('first\n'));
    const emittedBefore = h.emitted.length;

    await expect(captureAgentWrite(h.capture, h.appendLine('x'.repeat(80)))).rejects.toBeInstanceOf(
      DocumentSizeLimitError,
    );

    expect(h.stages()).toBe(1);
    expect(h.live.clientID).toBe(ownClientId);
    expect(h.emitted.length).toBe(emittedBefore);
    expect(h.live.getText('source').toString()).toBe(`${SEED}first\n`);
    expect(await h.head()).toBe(1);
  } finally {
    h.dispose();
  }
});

test('an admitted write past the page growth line is refused before it touches the live page', async () => {
  const h = await admittedHarness({ pageGrowthLimit: 48 });
  try {
    await captureAgentWrite(h.capture, h.appendLine('first\n'));
    const emittedBefore = h.emitted.length;

    await expect(captureAgentWrite(h.capture, h.appendLine('y'.repeat(40)))).rejects.toBeInstanceOf(
      PageGrowthLimitError,
    );

    expect(h.emitted.length).toBe(emittedBefore);
    expect(h.live.getText('source').toString()).toBe(`${SEED}first\n`);
    expect(await h.head()).toBe(1);
  } finally {
    h.dispose();
  }
});

test('an admitted write is held to the growth line against the page as its edit finds it, after waiting for the append queue', async () => {
  const h = await admittedHarness({ pageGrowthLimit: 48 });
  const appender = h.capture.appender;
  const queued = appender.appendAuthorizedMutation.bind(appender);
  const browserText = 'b'.repeat(60);
  try {
    await captureAgentWrite(h.capture, h.appendLine('first\n'));
    const text = h.live.getText('source');
    text.insert(text.length, browserText);
    const waitedFor = vi
      .spyOn(appender, 'appendAuthorizedMutation')
      .mockImplementationOnce((input, authority, edit) => {
        text.delete(text.length - 40, 40);
        return queued(input, authority, edit);
      });
    onTestFinished(() => {
      waitedFor.mockRestore();
    });

    await expect(captureAgentWrite(h.capture, h.appendLine('x'.repeat(20)))).rejects.toBeInstanceOf(
      PageGrowthLimitError,
    );

    expect(waitedFor).toHaveBeenCalledTimes(1);
    expect(h.live.getText('source').toString()).toBe(`${SEED}first\n${'b'.repeat(20)}`);
  } finally {
    h.dispose();
  }
});

test('a live agent edit carries its own client id only while it edits, not while observers react to it', async () => {
  const h = await admittedHarness();
  const ownClientId = h.live.clientID;
  const seen: { editing?: number; observing?: number } = {};
  const text = h.live.getText('source');
  const observe = (): void => {
    seen.observing = h.live.clientID;
  };
  try {
    await captureAgentWrite(h.capture, h.appendLine('first\n'));
    text.observe(observe);

    await captureAgentWrite(h.capture, (doc, write) => {
      h.appendLine('second\n')(doc, write);
      seen.editing = doc.clientID;
    });

    expect(h.stages()).toBe(1);
    expect(seen.editing).not.toBe(ownClientId);
    expect(seen.observing).toBe(ownClientId);
    expect(h.live.clientID).toBe(ownClientId);
  } finally {
    text.unobserve(observe);
    h.dispose();
  }
});

test('an admitted write whose edit permission is revoked by the append transaction leaves the live page untouched', async () => {
  const h = await admittedHarness();
  try {
    await captureAgentWrite(h.capture, h.appendLine('first\n'));
    const emittedBefore = h.emitted.length;
    let checks = 0;
    const revokingCapture: AgentWriteCapture = {
      ...h.capture,
      authority: {
        assertCurrent() {
          checks++;
          if (checks > 1) throw new Error('edit permission revoked');
        },
      },
      createStage: () => {
        throw new Error('the admitted path must not stage');
      },
    };

    await expect(captureAgentWrite(revokingCapture, h.appendLine('denied\n'))).rejects.toThrow(
      'edit permission revoked',
    );

    expect(checks).toBe(2);
    expect(h.emitted.length).toBe(emittedBefore);
    expect(h.live.getText('source').toString()).toBe(`${SEED}first\n`);
    expect(await h.head()).toBe(1);
  } finally {
    h.dispose();
  }
});

test('an admitted write on a page measured near the state cap goes through a staged copy', async () => {
  const h = await admittedHarness();
  try {
    recordMeasuredState(h.live, MAX_DOCUMENT_STATE_BYTES - 1024);

    const result = await captureAgentWrite(h.capture, h.appendLine('near the cap\n'));

    expect(h.stages()).toBe(1);
    expect(result?.rows).toBe(1);
    expect(h.live.getText('source').toString()).toBe(`${SEED}near the cap\n`);
  } finally {
    h.dispose();
  }
});

test('an edit that changes the live page without admitting its source is stored and reported as committed', async () => {
  const h = await admittedHarness();
  try {
    await captureAgentWrite(h.capture, h.appendLine('first\n'));

    const thrown = await captureAgentWrite(h.capture, (doc) =>
      doc.getText('source').insert(0, 'unadmitted '),
    ).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(CommittedWriteReplayError);
    expect((thrown as Error).cause).toBeInstanceOf(UnadmittedAgentWriteError);
    expect(h.live.getText('source').toString()).toBe(`unadmitted ${SEED}first\n`);
    expect(await h.head()).toBe(2);
  } finally {
    h.dispose();
  }
});

test('a live observer that throws during an admitted edit leaves the write stored once and reported as committed', async () => {
  const h = await admittedHarness();
  const ownClientId = h.live.clientID;
  const observerFailure = new Error('live observer failed');
  const fault = () => {
    throw observerFailure;
  };
  try {
    await captureAgentWrite(h.capture, h.appendLine('first\n'));
    h.live.getText('source').observe(fault);

    const thrown = await captureAgentWrite(h.capture, h.appendLine('observed\n')).catch(
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(CommittedWriteReplayError);
    expect((thrown as Error).cause).toBe(observerFailure);
    expect(h.stages()).toBe(1);
    expect(h.live.clientID).toBe(ownClientId);
    expect(await h.head()).toBe(2);
    expect(h.live.getText('source').toString()).toBe(`${SEED}first\nobserved\n`);
  } finally {
    h.live.getText('source').unobserve(fault);
    h.dispose();
  }
});

test('admitted refusals and the near-cap fallback do not count as agent append errors', async () => {
  const before = getMetrics().ledgerAppendErrorsAgent;
  const refused = await admittedHarness({ maxDocBytes: 64 });
  const nearCap = await admittedHarness();
  try {
    await captureAgentWrite(refused.capture, refused.appendLine('first\n'));
    await expect(
      captureAgentWrite(refused.capture, refused.appendLine('x'.repeat(80))),
    ).rejects.toBeInstanceOf(DocumentSizeLimitError);
    recordMeasuredState(nearCap.live, MAX_DOCUMENT_STATE_BYTES - 1024);
    await captureAgentWrite(nearCap.capture, nearCap.appendLine('near the cap\n'));

    expect(nearCap.stages()).toBe(1);
    expect(getMetrics().ledgerAppendErrorsAgent).toBe(before);
  } finally {
    refused.dispose();
    nearCap.dispose();
  }
});

const NEXT_LINE = 'next\n';
const ceilingEdge = () => MAX_DOCUMENT_STATE_BYTES - LINE_GROWTH;

test('a write at the exact state ceiling edge is admitted without a staged copy', async () => {
  const h = await admittedHarness();
  try {
    recordMeasuredState(h.live, ceilingEdge());

    await captureAgentWrite(h.capture, h.appendLine(NEXT_LINE));

    expect(h.stages()).toBe(0);
  } finally {
    h.dispose();
  }
});

test('an update applied after the measurement raises the ceiling, so the next write at the edge stages', async () => {
  const h = await admittedHarness();
  try {
    recordMeasuredState(h.live, ceilingEdge());
    h.live.getMap('meta').set('note', 'collaborator');

    await captureAgentWrite(h.capture, h.appendLine(NEXT_LINE));

    expect(h.stages()).toBe(1);
  } finally {
    h.dispose();
  }
});

test('an admitted delete-only edit reports a live edit, and a refused write does not', async () => {
  const h = await admittedHarness({ maxDocBytes: 64 });
  let liveEdits = 0;
  const capture: AgentWriteCapture = {
    ...h.capture,
    onLiveEdited: () => {
      liveEdits++;
    },
  };
  try {
    await captureAgentWrite(capture, h.appendLine('first\n'));
    expect(liveEdits).toBe(0);

    await captureAgentWrite(capture, (doc, write) => {
      const text = doc.getText('source');
      write?.admit(text.toString().slice(0, -'first\n'.length), LINE_GROWTH);
      text.delete(text.length - 'first\n'.length, 'first\n'.length);
    });
    expect(liveEdits).toBe(1);

    await expect(captureAgentWrite(capture, h.appendLine('x'.repeat(80)))).rejects.toBeInstanceOf(
      DocumentSizeLimitError,
    );
    expect(liveEdits).toBe(1);
    expect(h.live.getText('source').toString()).toBe(SEED);
  } finally {
    h.dispose();
  }
});

test('an admitted write whose live observer throws settles the page as unsettled and still runs onCommitted', async () => {
  const h = await admittedHarness();
  const settled: string[] = [];
  let committed = 0;
  const capture: AgentWriteCapture = {
    ...h.capture,
    settlement: {
      represented: (seq) => settled.push(`represented ${seq}`),
      unsettled: () => settled.push('unsettled'),
    },
    onCommitted: () => {
      committed++;
    },
  };
  const fault = () => {
    throw new Error('live observer failed');
  };
  try {
    await captureAgentWrite(capture, h.appendLine('first\n'));
    h.live.getText('source').observe(fault);

    await expect(captureAgentWrite(capture, h.appendLine('observed\n'))).rejects.toBeInstanceOf(
      CommittedWriteReplayError,
    );

    expect(h.stages()).toBe(1);
    expect(settled).toEqual(['represented 1', 'unsettled']);
    expect(committed).toBe(2);
  } finally {
    h.live.getText('source').unobserve(fault);
    h.dispose();
  }
});

test('an onCommitted failure on top of a live observer failure reports both causes', async () => {
  const h = await admittedHarness();
  const observerFailure = new Error('live observer failed');
  const bookkeepingFailure = new Error('bookkeeping failed');
  let failBookkeeping = false;
  const capture: AgentWriteCapture = {
    ...h.capture,
    onCommitted: () => {
      if (failBookkeeping) throw bookkeepingFailure;
    },
  };
  const fault = () => {
    throw observerFailure;
  };
  try {
    await captureAgentWrite(capture, h.appendLine('first\n'));
    h.live.getText('source').observe(fault);
    failBookkeeping = true;

    const thrown = await captureAgentWrite(capture, h.appendLine('observed\n')).catch(
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(CommittedWriteReplayError);
    const cause = (thrown as Error).cause;
    expect(cause).toBeInstanceOf(AggregateError);
    expect((cause as AggregateError).errors).toEqual([observerFailure, bookkeepingFailure]);
    expect(h.stages()).toBe(1);
  } finally {
    h.live.getText('source').unobserve(fault);
    h.dispose();
  }
});

test('after a restart, an admitted write does not reuse the ids of a live edit whose append was lost', async () => {
  const h = await admittedHarness();
  const restarted = new Y.Doc();
  try {
    await captureAgentWrite(h.capture, h.appendLine('first\n'));
    const durable = Y.encodeStateAsUpdate(h.live);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, durable);
    const failing = new UpdateAppender({
      db: h.db,
      fence: { assertFenceTokenSync() {} },
      retry: { hotAttempts: 1 },
    });
    await h.db.transaction((tx) => {
      tx.query(
        "CREATE TRIGGER lose_append BEFORE INSERT ON doc_updates BEGIN SELECT RAISE(ABORT, 'append lost'); END",
      );
    });
    const emittedBefore = h.emitted.length;
    await expect(
      captureAgentWrite({ ...h.capture, appender: failing }, h.appendLine('lost\n')),
    ).rejects.toThrow('append lost');
    failing.destroy();
    for (const update of h.emitted.slice(emittedBefore)) Y.applyUpdate(peer, update);
    await h.db.transaction((tx) => {
      tx.query('DROP TRIGGER lose_append');
    });

    Y.applyUpdate(restarted, durable);
    recordMeasuredState(restarted, Y.encodeStateAsUpdate(restarted).byteLength);
    const afterRestart: Uint8Array[] = [];
    restarted.on('update', (update: Uint8Array) => afterRestart.push(update));
    await captureAgentWrite({ ...h.capture, doc: restarted }, h.appendLine('after restart\n'));
    expect(h.stages()).toBe(1);
    for (const update of afterRestart) Y.applyUpdate(peer, update);
    Y.applyUpdate(restarted, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(restarted)));
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(restarted, Y.encodeStateVector(peer)));

    const converged = restarted.getText('source').toString();
    expect(peer.getText('source').toString()).toBe(converged);
    expect(converged).toContain('lost\n');
    expect(converged).toContain('after restart\n');
  } finally {
    restarted.destroy();
    h.dispose();
  }
});

test('the agent durability lag of an admitted write starts when its edit finishes', async () => {
  const h = await admittedHarness();
  try {
    await captureAgentWrite(h.capture, h.appendLine('first\n'));
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const before = getMetrics();
    const slowEdit = (doc: Y.Doc, write?: AgentWriteContext) => {
      h.appendLine('slow\n')(doc, write);
      vi.setSystemTime(Date.now() + 60_000);
    };

    await captureAgentWrite(h.capture, slowEdit);

    const after = getMetrics();
    expect(h.stages()).toBe(1);
    expect(after.ledgerAppendLagCount).toBe(before.ledgerAppendLagCount + 1);
    expect(after.ledgerAppendLagTotalMs - before.ledgerAppendLagTotalMs).toBeLessThan(60_000);
  } finally {
    h.dispose();
  }
});

test('a live edit whose append runs out of storage stays on the page, refuses the page and leaves it unsettled', async () => {
  const h = await admittedHarness();
  const settled: string[] = [];
  const capture: AgentWriteCapture = {
    ...h.capture,
    settlement: {
      represented: (seq) => settled.push(`represented ${seq}`),
      unsettled: () => settled.push('unsettled'),
    },
  };
  const full = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
  const original = h.db.transaction.bind(h.db);
  try {
    await captureAgentWrite(capture, h.appendLine('first\n'));
    const fault = vi.spyOn(h.db, 'transaction').mockImplementation((fn, options) =>
      original((tx) => {
        fn(tx);
        throw full;
      }, options),
    );

    const thrown = await captureAgentWrite(capture, h.appendLine('unsaved\n')).catch(
      (error: unknown) => error,
    );
    fault.mockRestore();

    expect(thrown).toBe(full);
    expect(h.live.getText('source').toString()).toBe(`${SEED}first\nunsaved\n`);
    expect(capture.appender.refusalCause(capture.attribution.doc, capture.epoch)).toBe('capacity');
    expect(settled).toEqual(['represented 1', 'unsettled']);
    expect(await h.head()).toBe(1);
    await expect(captureAgentWrite(capture, h.appendLine('refused\n'))).rejects.toThrow(
      'not accepting writes',
    );
    expect(h.live.getText('source').toString()).toBe(`${SEED}first\nunsaved\n`);
  } finally {
    h.dispose();
  }
});
